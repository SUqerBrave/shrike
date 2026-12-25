use std::collections::BTreeSet;
use tree_sitter::{Language, Node, Parser};

#[derive(Debug, Clone)]
pub struct ParsedImport {
    pub module_spec: String,
    /// Optional (local_alias, original_symbol) pairs for precise cross-file resolution.
    pub bindings: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub struct ParsedFunction {
    pub name: String,
    pub start_line: usize,
    pub end_line: usize,
    pub snippet: String,
    pub called_symbols: BTreeSet<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedRoute {
    pub method: String,
    pub path: String,
    pub middlewares: Vec<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub snippet: String,
    pub called_symbols: BTreeSet<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedSink {
    pub resource: String,
    pub operation: String,
    pub start_line: usize,
    pub end_line: usize,
    pub symbol: String,
    pub snippet: String,
    pub has_lock_or_tx: bool,
}

#[derive(Debug, Clone)]
pub struct ParsedFileAst {
    pub imports: Vec<ParsedImport>,
    pub functions: Vec<ParsedFunction>,
    pub routes: Vec<ParsedRoute>,
    pub sinks: Vec<ParsedSink>,
}

fn language_for(lang: &str) -> Option<Language> {
    match lang {
        "ts" => Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "tsx" => Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "js" => Some(tree_sitter_javascript::LANGUAGE.into()),
        "py" => Some(tree_sitter_python::LANGUAGE.into()),
        "go" => Some(tree_sitter_go::LANGUAGE.into()),
        "java" => Some(tree_sitter_java::LANGUAGE.into()),
        _ => None,
    }
}

fn node_text<'a>(node: Node<'a>, src: &'a str) -> &'a str {
    node.utf8_text(src.as_bytes()).unwrap_or("")
}

fn strip_quotes(text: &str) -> String {
    text.trim()
        .trim_matches(['\'', '"', '`'])
        .to_string()
}

fn normalize_route_method(raw: &str) -> Option<String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "get" | "getmapping" => Some("GET".to_string()),
        "post" | "postmapping" => Some("POST".to_string()),
        "put" | "putmapping" => Some("PUT".to_string()),
        "patch" | "patchmapping" => Some("PATCH".to_string()),
        "delete" | "deletemapping" => Some("DELETE".to_string()),
        "requestmapping" | "handlefunc" | "handle" => Some("ANY".to_string()),
        _ => None,
    }
}

fn extract_sql_table(upper: &str, keyword: &str) -> String {
    let Some(pos) = upper.find(keyword) else {
        return String::new();
    };
    let rest = upper[pos + keyword.len()..].trim_start();
    rest.chars()
        .take_while(|c| c.is_alphanumeric() || *c == '_')
        .collect::<String>()
        .to_lowercase()
}

fn scope_has_lock_or_tx(scope_text: &str) -> bool {
    let upper = scope_text.to_ascii_uppercase();
    upper.contains("FOR UPDATE")
        || upper.contains("$TRANSACTION")
        || upper.contains("WITHTRANSACTION")
        || upper.contains("TRANSACTION")
        || upper.contains("BEGIN")
        || upper.contains("LOCK")
        || upper.contains("VERSION")
        || (upper.contains("WHERE") && upper.contains("USED = FALSE"))
        || (upper.contains("WHERE") && upper.contains("STATUS ="))
}

fn collect_called_symbols(node: Node, src: &str, lang: &str, out: &mut BTreeSet<String>) {
    let kind = node.kind();
    let is_call = matches!(kind, "call_expression" | "call" | "method_invocation");
    if is_call {
        let callee_name = match lang {
            "java" => node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).to_string()),
            _ => node.child_by_field_name("function").and_then(|f| {
                let fkind = f.kind();
                if fkind == "identifier" {
                    Some(node_text(f, src).to_string())
                } else if fkind == "member_expression" || fkind == "attribute" || fkind == "selector_expression" {
                    f.child_by_field_name("property")
                        .or_else(|| f.child_by_field_name("attribute"))
                        .or_else(|| f.child_by_field_name("field"))
                        .map(|p| node_text(p, src).to_string())
                } else {
                    None
                }
            }),
        };
        if let Some(name) = callee_name {
            if !matches!(
                name.as_str(),
                "if" | "for" | "while" | "json" | "status" | "send" | "log" | "error" | "warn" | "query" | "execute" | "print" | "println" | "len"
            ) && !name.is_empty()
            {
                out.insert(name);
            }
        }
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.is_extra() {
            continue;
        }
        collect_called_symbols(child, src, lang, out);
    }
}

fn find_enclosing_function_node<'a>(node: Node<'a>, lang: &str) -> Option<(Node<'a>, String)> {
    let mut cur = node.parent();
    while let Some(p) = cur {
        let kind = p.kind();
        let is_fn = match (lang, kind) {
            ("ts" | "tsx" | "js", "function_declaration" | "method_definition") => {
                p.child_by_field_name("name").is_some()
            }
            ("ts" | "tsx" | "js", "arrow_function") => p
                .parent()
                .filter(|gp| gp.kind() == "variable_declarator")
                .and_then(|gp| gp.child_by_field_name("name"))
                .is_some(),
            ("py", "function_definition") => true,
            ("go", "function_declaration" | "method_declaration") => true,
            ("java", "method_declaration") => true,
            _ => false,
        };
        if is_fn {
            return Some((p, String::new()));
        }
        cur = p.parent();
    }
    None
}

fn enclosing_symbol_and_scope(node: Node, src: &str, lang: &str) -> (String, String) {
    if let Some((fn_node, _)) = find_enclosing_function_node(node, lang) {
        let sym = match (lang, fn_node.kind()) {
            ("ts" | "tsx" | "js", "arrow_function") => fn_node
                .parent()
                .and_then(|gp| gp.child_by_field_name("name"))
                .map(|n| node_text(n, src).to_string())
                .unwrap_or_else(|| format!("line_{}", node.start_position().row + 1)),
            _ => fn_node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).to_string())
                .unwrap_or_else(|| format!("line_{}", node.start_position().row + 1)),
        };
        return (sym, node_text(fn_node, src).to_string());
    }
    (
        format!("line_{}", node.start_position().row + 1),
        node_text(node, src).to_string(),
    )
}

fn parse_ts_imports(node: Node, src: &str) -> Option<ParsedImport> {
    if node.kind() != "import_statement" {
        return None;
    }
    let source_node = node.child_by_field_name("source")?;
    let module_spec = strip_quotes(node_text(source_node, src));
    let mut bindings = Vec::new();

    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.kind() == "import_specifier" {
            let orig = cur
                .child_by_field_name("name")
                .map(|n| node_text(n, src).to_string());
            let alias = cur
                .child_by_field_name("alias")
                .map(|n| node_text(n, src).to_string());
            if let Some(original) = orig {
                bindings.push((alias.unwrap_or_else(|| original.clone()), original));
            }
            continue;
        }
        let mut cursor = cur.walk();
        for ch in cur.children(&mut cursor) {
            stack.push(ch);
        }
    }

    Some(ParsedImport {
        module_spec,
        bindings,
    })
}

fn parse_py_import(node: Node, src: &str) -> Option<ParsedImport> {
    if node.kind() != "import_from_statement" {
        return None;
    }
    let module_spec = node
        .child_by_field_name("module_name")
        .map(|n| node_text(n, src).to_string())?;
    let mut bindings = Vec::new();
    let mut cursor = node.walk();
    for ch in node.children_by_field_name("name", &mut cursor) {
        if ch.kind() == "aliased_import" {
            let orig = ch.child_by_field_name("name").map(|n| node_text(n, src).to_string());
            let alias = ch.child_by_field_name("alias").map(|n| node_text(n, src).to_string());
            if let Some(o) = orig {
                bindings.push((alias.unwrap_or_else(|| o.clone()), o));
            }
        } else if ch.kind() == "dotted_name" {
            let name = node_text(ch, src).to_string();
            bindings.push((name.clone(), name));
        }
    }
    Some(ParsedImport {
        module_spec,
        bindings,
    })
}

fn parse_go_imports(node: Node, src: &str, out: &mut Vec<ParsedImport>) {
    if node.kind() != "import_spec" {
        return;
    }
    if let Some(path_node) = node.child_by_field_name("path") {
        out.push(ParsedImport {
            module_spec: strip_quotes(node_text(path_node, src)),
            bindings: Vec::new(),
        });
    }
}

fn try_extract_ts_route(node: Node, src: &str) -> Option<ParsedRoute> {
    if node.kind() != "call_expression" {
        return None;
    }
    let func = node.child_by_field_name("function")?;
    if func.kind() != "member_expression" {
        return None;
    }
    let prop = func.child_by_field_name("property")?;
    let method = normalize_route_method(node_text(prop, src))?;
    let obj = func
        .child_by_field_name("object")
        .map(|n| node_text(n, src).to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(obj.as_str(), "router" | "app" | "fastify" | "r" | "api")
        && !obj.ends_with("router")
    {
        return None;
    }

    let args_node = node.child_by_field_name("arguments")?;
    let mut cursor = args_node.walk();
    let named: Vec<Node> = args_node.named_children(&mut cursor).collect();
    if named.is_empty() {
        return None;
    }
    let first_text = node_text(named[0], src);
    let path = strip_quotes(first_text);
    if !path.starts_with('/') {
        return None;
    }

    let mut middlewares = Vec::new();
    if named.len() > 2 {
        for mw_node in &named[1..named.len() - 1] {
            let txt = node_text(*mw_node, src).trim();
            if mw_node.kind() == "identifier" {
                middlewares.push(txt.to_string());
            } else if mw_node.kind() == "call_expression" {
                if let Some(f) = mw_node.child_by_field_name("function") {
                    middlewares.push(node_text(f, src).trim().to_string());
                }
            }
        }
    }

    let mut called_symbols = BTreeSet::new();
    collect_called_symbols(node, src, "ts", &mut called_symbols);

    Some(ParsedRoute {
        method,
        path,
        middlewares,
        start_line: node.start_position().row + 1,
        end_line: node.end_position().row + 1,
        snippet: node_text(node, src).to_string(),
        called_symbols,
    })
}

fn try_extract_py_route(node: Node, src: &str) -> Option<ParsedRoute> {
    if node.kind() != "decorated_definition" {
        return None;
    }
    let mut cursor = node.walk();
    let mut route_meta: Option<(String, String)> = None;
    for ch in node.children(&mut cursor) {
        if ch.kind() != "decorator" {
            continue;
        }
        let mut dc = ch.walk();
        for dch in ch.named_children(&mut dc) {
            if dch.kind() == "call" {
                let func = dch.child_by_field_name("function")?;
                if func.kind() != "attribute" {
                    continue;
                }
                let attr = func.child_by_field_name("attribute")?;
                let Some(method) = normalize_route_method(node_text(attr, src)) else {
                    continue;
                };
                if let Some(args) = dch.child_by_field_name("arguments") {
                    if let Some(first) = args.named_child(0) {
                        let p = strip_quotes(node_text(first, src));
                        if p.starts_with('/') {
                            route_meta = Some((method, p));
                            break;
                        }
                    }
                }
            }
        }
    }
    let (method, path) = route_meta?;
    let mut called_symbols = BTreeSet::new();
    collect_called_symbols(node, src, "py", &mut called_symbols);
    Some(ParsedRoute {
        method,
        path,
        middlewares: Vec::new(),
        start_line: node.start_position().row + 1,
        end_line: node.end_position().row + 1,
        snippet: node_text(node, src).to_string(),
        called_symbols,
    })
}

fn try_extract_go_route(node: Node, src: &str) -> Option<ParsedRoute> {
    if node.kind() != "call_expression" {
        return None;
    }
    let func = node.child_by_field_name("function")?;
    if func.kind() != "selector_expression" {
        return None;
    }
    let field = func.child_by_field_name("field")?;
    let method = normalize_route_method(node_text(field, src))?;
    let args = node.child_by_field_name("arguments")?;
    let mut ac = args.walk();
    let named: Vec<Node> = args.named_children(&mut ac).collect();
    if named.is_empty() {
        return None;
    }
    let path = strip_quotes(node_text(named[0], src));
    if !path.starts_with('/') {
        return None;
    }
    let mut middlewares = Vec::new();
    if named.len() > 2 {
        for mw in &named[1..named.len() - 1] {
            middlewares.push(node_text(*mw, src).trim().to_string());
        }
    }
    let mut called_symbols = BTreeSet::new();
    for h in &named[1..] {
        if h.kind() == "identifier" {
            called_symbols.insert(node_text(*h, src).to_string());
        }
    }
    collect_called_symbols(node, src, "go", &mut called_symbols);
    Some(ParsedRoute {
        method,
        path,
        middlewares,
        start_line: node.start_position().row + 1,
        end_line: node.end_position().row + 1,
        snippet: node_text(node, src).to_string(),
        called_symbols,
    })
}

fn try_extract_java_route(node: Node, src: &str) -> Option<ParsedRoute> {
    if node.kind() != "method_declaration" {
        return None;
    }
    let mut cursor = node.walk();
    let modifiers = node.children(&mut cursor).find(|c| c.kind() == "modifiers")?;
    let mut mc = modifiers.walk();
    let mut route_meta: Option<(String, String)> = None;
    for ch in modifiers.children(&mut mc) {
        if ch.kind() == "annotation" || ch.kind() == "marker_annotation" {
            let name = ch
                .child_by_field_name("name")
                .map(|n| node_text(n, src))
                .unwrap_or("");
            let Some(method) = normalize_route_method(name) else {
                continue;
            };
            let mut path = "/".to_string();
            if let Some(args) = ch.child_by_field_name("arguments") {
                let mut ac = args.walk();
                for arg in args.named_children(&mut ac) {
                    let t = node_text(arg, src);
                    let cleaned = if let Some((_, rhs)) = t.split_once('=') {
                        strip_quotes(rhs)
                    } else {
                        strip_quotes(t)
                    };
                    if cleaned.starts_with('/') {
                        path = cleaned;
                        break;
                    }
                }
            }
            route_meta = Some((method, path));
            break;
        }
    }
    let (method, path) = route_meta?;
    let mut called_symbols = BTreeSet::new();
    collect_called_symbols(node, src, "java", &mut called_symbols);
    Some(ParsedRoute {
        method,
        path,
        middlewares: Vec::new(),
        start_line: node.start_position().row + 1,
        end_line: node.end_position().row + 1,
        snippet: node_text(node, src).to_string(),
        called_symbols,
    })
}

fn try_extract_sink(node: Node, src: &str, lang: &str) -> Option<ParsedSink> {
    let kind = node.kind();
    if !matches!(kind, "call_expression" | "call" | "method_invocation") {
        return None;
    }

    let call_text = node_text(node, src);
    let upper = call_text.to_ascii_uppercase();

    let sql_hit = if upper.contains("UPDATE ") {
        let tbl = extract_sql_table(&upper, "UPDATE ");
        (!tbl.is_empty()).then_some(("UPDATE".to_string(), tbl))
    } else if upper.contains("INSERT INTO ") {
        let tbl = extract_sql_table(&upper, "INSERT INTO ");
        (!tbl.is_empty()).then_some(("INSERT".to_string(), tbl))
    } else if upper.contains("DELETE FROM ") {
        let tbl = extract_sql_table(&upper, "DELETE FROM ");
        (!tbl.is_empty()).then_some(("DELETE".to_string(), tbl))
    } else {
        None
    };

    let orm_hit = if sql_hit.is_none() {
        let method_info = match lang {
            "java" => node.child_by_field_name("name").and_then(|n| {
                let obj = node.child_by_field_name("object")?;
                Some((node_text(obj, src).to_string(), node_text(n, src).to_string()))
            }),
            _ => node.child_by_field_name("function").and_then(|f| {
                if matches!(f.kind(), "member_expression" | "attribute" | "selector_expression") {
                    let obj = f
                        .child_by_field_name("object")
                        .or_else(|| f.child_by_field_name("operand"))?;
                    let prop = f
                        .child_by_field_name("property")
                        .or_else(|| f.child_by_field_name("attribute"))
                        .or_else(|| f.child_by_field_name("field"))?;
                    Some((node_text(obj, src).to_string(), node_text(prop, src).to_string()))
                } else {
                    None
                }
            }),
        };
        method_info.and_then(|(obj_raw, meth)| {
            let op = match meth.as_str() {
                "update" | "updateOne" | "updateMany" => "UPDATE",
                "save" => "SAVE",
                "create" | "insert" => "INSERT",
                "upsert" => "UPSERT",
                "delete" | "deleteOne" | "deleteMany" => "DELETE",
                "decrement" => "DECREMENT",
                "increment" => "INCREMENT",
                _ => return None,
            };
            let resource = obj_raw
                .rsplit(['.', '?'])
                .next()
                .unwrap_or(&obj_raw)
                .trim()
                .to_lowercase();
            if resource.is_empty()
                || matches!(resource.as_str(), "console" | "map" | "set" | "headers" | "url")
            {
                return None;
            }
            Some((op.to_string(), resource))
        })
    } else {
        None
    };

    let (operation, resource) = sql_hit.or(orm_hit)?;
    let (symbol, scope_text) = enclosing_symbol_and_scope(node, src, lang);
    let has_lock_or_tx = scope_has_lock_or_tx(&scope_text);

    Some(ParsedSink {
        resource,
        operation,
        start_line: node.start_position().row + 1,
        end_line: node.end_position().row + 1,
        symbol,
        snippet: call_text.to_string(),
        has_lock_or_tx,
    })
}

fn try_extract_function(node: Node, src: &str, lang: &str) -> Option<ParsedFunction> {
    let name = match (lang, node.kind()) {
        ("ts" | "tsx" | "js", "function_declaration" | "method_definition") => {
            node.child_by_field_name("name").map(|n| node_text(n, src).to_string())?
        }
        ("ts" | "tsx" | "js", "variable_declarator") => {
            let val = node.child_by_field_name("value")?;
            if !matches!(val.kind(), "arrow_function" | "function_expression") {
                return None;
            }
            node.child_by_field_name("name").map(|n| node_text(n, src).to_string())?
        }
        ("py", "function_definition") => {
            node.child_by_field_name("name").map(|n| node_text(n, src).to_string())?
        }
        ("go", "function_declaration" | "method_declaration") => {
            node.child_by_field_name("name").map(|n| node_text(n, src).to_string())?
        }
        ("java", "method_declaration") => {
            node.child_by_field_name("name").map(|n| node_text(n, src).to_string())?
        }
        _ => return None,
    };

    if name.is_empty() {
        return None;
    }

    let mut called_symbols = BTreeSet::new();
    collect_called_symbols(node, src, lang, &mut called_symbols);

    Some(ParsedFunction {
        name,
        start_line: node.start_position().row + 1,
        end_line: node.end_position().row + 1,
        snippet: node_text(node, src).to_string(),
        called_symbols,
    })
}

fn walk_ast(node: Node, src: &str, lang: &str, out: &mut ParsedFileAst) {
    // Skip comment nodes cleanly at AST level
    if node.kind() == "comment" || node.kind() == "line_comment" || node.kind() == "block_comment" {
        return;
    }

    match lang {
        "ts" | "tsx" | "js" => {
            if let Some(imp) = parse_ts_imports(node, src) {
                out.imports.push(imp);
            }
            if let Some(route) = try_extract_ts_route(node, src) {
                out.routes.push(route);
            }
        }
        "py" => {
            if let Some(imp) = parse_py_import(node, src) {
                out.imports.push(imp);
            }
            if let Some(route) = try_extract_py_route(node, src) {
                out.routes.push(route);
            }
        }
        "go" => {
            parse_go_imports(node, src, &mut out.imports);
            if let Some(route) = try_extract_go_route(node, src) {
                out.routes.push(route);
            }
        }
        "java" => {
            if let Some(route) = try_extract_java_route(node, src) {
                out.routes.push(route);
            }
        }
        _ => {}
    }

    if let Some(func) = try_extract_function(node, src, lang) {
        out.functions.push(func);
    }

    if let Some(sink) = try_extract_sink(node, src, lang) {
        out.sinks.push(sink);
    }

    let mut cursor = node.walk();
    for ch in node.children(&mut cursor) {
        walk_ast(ch, src, lang, out);
    }
}

pub fn parse_source_ast(src: &str, lang: &str) -> ParsedFileAst {
    let mut result = ParsedFileAst {
        imports: Vec::new(),
        functions: Vec::new(),
        routes: Vec::new(),
        sinks: Vec::new(),
    };
    let Some(ts_lang) = language_for(lang) else {
        return result;
    };
    let mut parser = Parser::new();
    if parser.set_language(&ts_lang).is_err() {
        return result;
    }
    let Some(tree) = parser.parse(src, None) else {
        return result;
    };
    walk_ast(tree.root_node(), src, lang, &mut result);
    result
}
