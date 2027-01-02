mod ast;

use ast::{parse_source_ast, ParsedFileAst};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeLocation {
    pub file: String,
    pub start_line: usize,
    pub end_line: usize,
    pub symbol: String,
    pub role: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditUnitSibling {
    pub resource: String,
    pub file: String,
    pub line: usize,
    pub symbol: String,
    pub operation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditUnit {
    pub unit_id: String,
    pub title: String,
    pub language: String,
    pub entry: CodeLocation,
    pub middlewares: Vec<CodeLocation>,
    pub callees: Vec<CodeLocation>,
    pub sinks: Vec<CodeLocation>,
    pub siblings: Vec<AuditUnitSibling>,
    pub risk_hints: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct IndexOptions {
    pub root: PathBuf,
    pub ignore_globs: Vec<String>,
    pub max_depth: usize,
}

struct FileInfo {
    rel_path: String,
    language: String,
    ast: ParsedFileAst,
}

fn detect_language(path: &Path) -> Option<&'static str> {
    match path.extension().and_then(|e| e.to_str()) {
        Some("ts" | "mts" | "cts") => Some("ts"),
        Some("tsx") => Some("tsx"),
        Some("js" | "jsx" | "mjs" | "cjs") => Some("js"),
        Some("go") => Some("go"),
        Some("py") => Some("py"),
        Some("java") => Some("java"),
        _ => None,
    }
}

const MAX_SOURCE_FILE_BYTES: u64 = 1_048_576; // 1 MiB: skip minified bundles / generated dumps
const MAX_INDEXED_FILES: usize = 5_000;

fn should_skip_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "dist"
            | "target"
            | ".shrike"
            | "__pycache__"
            | ".venv"
            | "venv"
            | "vendor"
            | ".next"
            | ".nuxt"
            | ".cache"
            | ".playwright-cli"
            | ".scout"
            | "coverage"
            | "wordlists"
    )
}

fn matches_ignore(rel: &str, patterns: &[String]) -> bool {
    for pat in patterns {
        let needle = pat.trim_matches('*').trim_matches('/');
        if !needle.is_empty() && rel.contains(needle) {
            return true;
        }
    }
    false
}

fn collect_git_files(root: &Path, ignore: &[String]) -> Option<Vec<PathBuf>> {
    if !root.join(".git").exists() {
        return None;
    }
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut out = Vec::new();
    for raw in output.stdout.split(|b| *b == 0) {
        if raw.is_empty() || out.len() >= MAX_INDEXED_FILES {
            continue;
        }
        let Ok(rel) = std::str::from_utf8(raw) else {
            continue;
        };
        if rel.split('/').any(should_skip_dir) || matches_ignore(rel, ignore) {
            continue;
        }
        let path = root.join(rel);
        if detect_language(&path).is_none() {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_SOURCE_FILE_BYTES {
            continue;
        }
        out.push(path);
    }
    out.sort();
    Some(out)
}

fn collect_files(root: &Path, dir: &Path, ignore: &[String], out: &mut Vec<PathBuf>) {
    if out.len() >= MAX_INDEXED_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
    paths.sort();
    for path in paths {
        if out.len() >= MAX_INDEXED_FILES {
            return;
        }
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if path.is_dir() {
            if should_skip_dir(name) || matches_ignore(&rel, ignore) {
                continue;
            }
            collect_files(root, &path, ignore, out);
        } else if detect_language(&path).is_some() {
            if matches_ignore(&rel, ignore) {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.len() > MAX_SOURCE_FILE_BYTES {
                continue;
            }
            out.push(path);
        }
    }
}

fn resolve_import(
    from_file: &str,
    import_spec: &str,
    all_files: &BTreeMap<String, FileInfo>,
) -> Option<String> {
    if !import_spec.starts_with('.') {
        let stem = import_spec.rsplit(['/', '.']).next().unwrap_or(import_spec);
        return all_files
            .keys()
            .find(|k| {
                k.rsplit('/')
                    .next()
                    .map(|f| {
                        f == format!("{stem}.ts")
                            || f == format!("{stem}.tsx")
                            || f == format!("{stem}.js")
                            || f == format!("{stem}.py")
                            || f == format!("{stem}.go")
                            || f == format!("{stem}.java")
                    })
                    .unwrap_or(false)
            })
            .cloned();
    }

    let base_dir = Path::new(from_file).parent().unwrap_or_else(|| Path::new(""));
    let joined = base_dir.join(import_spec);
    let mut parts: Vec<String> = Vec::new();
    for comp in joined.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().to_string()),
            Component::ParentDir => {
                parts.pop();
            }
            Component::CurDir => {}
            _ => {}
        }
    }
    let norm = parts.join("/");
    for candidate in [
        norm.clone(),
        format!("{norm}.ts"),
        format!("{norm}.tsx"),
        format!("{norm}.js"),
        format!("{norm}.mjs"),
        format!("{norm}/index.ts"),
        format!("{norm}/index.js"),
    ] {
        if all_files.contains_key(&candidate) {
            return Some(candidate);
        }
    }
    None
}

pub fn index_repository(options: &IndexOptions) -> Result<Vec<AuditUnit>, String> {
    let root = fs::canonicalize(&options.root)
        .map_err(|e| format!("Failed to access root {}: {e}", options.root.display()))?;

    let mut file_paths = collect_git_files(&root, &options.ignore_globs).unwrap_or_else(|| {
        let mut walked = Vec::new();
        collect_files(&root, &root, &options.ignore_globs, &mut walked);
        walked
    });

    let mut files: BTreeMap<String, FileInfo> = BTreeMap::new();
    for path in file_paths {
        let Some(lang) = detect_language(&path) else {
            continue;
        };
        let Ok(content) = fs::read_to_string(&path) else {
            continue;
        };
        let rel_path = path
            .strip_prefix(&root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let ast = parse_source_ast(&content, lang);
        files.insert(
            rel_path.clone(),
            FileInfo {
                rel_path,
                language: lang.to_string(),
                ast,
            },
        );
    }

    // Index all writers across the entire repository by resource/table
    let mut writers_by_resource: BTreeMap<String, Vec<AuditUnitSibling>> = BTreeMap::new();
    for (rel, info) in &files {
        for s in &info.ast.sinks {
            writers_by_resource
                .entry(s.resource.clone())
                .or_default()
                .push(AuditUnitSibling {
                    resource: s.resource.clone(),
                    file: rel.clone(),
                    line: s.start_line,
                    symbol: s.symbol.clone(),
                    operation: s.operation.clone(),
                });
        }
    }

    let mut units = Vec::new();
    let mut unit_counter = 0usize;

    for (rel, info) in &files {
        for route in &info.ast.routes {
            unit_counter += 1;
            let entry = CodeLocation {
                file: rel.clone(),
                start_line: route.start_line,
                end_line: route.end_line,
                symbol: format!("{} {}", route.method, route.path),
                role: "entry".to_string(),
                snippet: route.snippet.clone(),
            };

            // BFS across imports using AST alias bindings
            let mut visited_files: BTreeSet<String> = BTreeSet::new();
            visited_files.insert(rel.clone());
            let mut queue: Vec<(String, usize)> = vec![(rel.clone(), 0)];
            let mut middlewares: Vec<CodeLocation> = Vec::new();
            let mut callees: Vec<CodeLocation> = Vec::new();
            let mut active_symbols: BTreeSet<String> = route.called_symbols.clone();
            for mw in &route.middlewares {
                active_symbols.insert(mw.clone());
            }

            while let Some((cur_file, depth)) = queue.pop() {
                if depth >= options.max_depth {
                    continue;
                }
                let Some(cur_info) = files.get(&cur_file) else {
                    continue;
                };
                for imp in &cur_info.ast.imports {
                    let Some(resolved) = resolve_import(&cur_file, &imp.module_spec, &files) else {
                        continue;
                    };
                    // Expand aliases referenced by active_symbols to their original exported symbol names
                    for (local_alias, original_name) in &imp.bindings {
                        if active_symbols.contains(local_alias) {
                            active_symbols.insert(original_name.clone());
                        }
                    }

                    if let Some(target_info) = files.get(&resolved) {
                        for func in &target_info.ast.functions {
                            let is_mw = route.middlewares.iter().any(|m| {
                                m == &func.name
                                    || imp
                                        .bindings
                                        .iter()
                                        .any(|(alias, orig)| alias == m && orig == &func.name)
                            });
                            let is_ref = active_symbols.contains(&func.name);
                            if is_mw
                                && !middlewares
                                    .iter()
                                    .any(|m| m.file == target_info.rel_path && m.symbol == func.name)
                            {
                                middlewares.push(CodeLocation {
                                    file: target_info.rel_path.clone(),
                                    start_line: func.start_line,
                                    end_line: func.end_line,
                                    symbol: func.name.clone(),
                                    role: "middleware".to_string(),
                                    snippet: func.snippet.clone(),
                                });
                                active_symbols.extend(func.called_symbols.iter().cloned());
                            } else if is_ref
                                && !callees
                                    .iter()
                                    .any(|c| c.file == target_info.rel_path && c.symbol == func.name)
                            {
                                callees.push(CodeLocation {
                                    file: target_info.rel_path.clone(),
                                    start_line: func.start_line,
                                    end_line: func.end_line,
                                    symbol: func.name.clone(),
                                    role: "control".to_string(),
                                    snippet: func.snippet.clone(),
                                });
                                active_symbols.extend(func.called_symbols.iter().cloned());
                            }
                        }
                    }

                    if visited_files.insert(resolved.clone()) {
                        queue.push((resolved, depth + 1));
                    }
                }
            }

            // Collect AST sinks across visited files
            let mut sinks = Vec::new();
            let mut resources = BTreeSet::new();
            let mut risk_hints = BTreeSet::new();
            let mut saw_unlocked_sink = false;
            for vf in &visited_files {
                if let Some(finfo) = files.get(vf) {
                    for s in &finfo.ast.sinks {
                        resources.insert(s.resource.clone());
                        if !s.has_lock_or_tx {
                            saw_unlocked_sink = true;
                        }
                        sinks.push(CodeLocation {
                            file: finfo.rel_path.clone(),
                            start_line: s.start_line,
                            end_line: s.end_line,
                            symbol: s.symbol.clone(),
                            role: "sink".to_string(),
                            snippet: s.snippet.clone(),
                        });
                    }
                }
            }

            if middlewares.is_empty() {
                risk_hints.insert("missing_or_unlinked_middleware".to_string());
            }
            if saw_unlocked_sink {
                risk_hints.insert("potential_unlocked_write".to_string());
            }

            let mut siblings = Vec::new();
            for res in &resources {
                if let Some(all_writers) = writers_by_resource.get(res) {
                    for w in all_writers {
                        let already_sink = sinks
                            .iter()
                            .any(|s| s.file == w.file && s.start_line == w.line);
                        if !already_sink {
                            siblings.push(w.clone());
                        }
                    }
                }
            }
            if !siblings.is_empty() {
                risk_hints.insert("shared_state_sibling_writers".to_string());
            }

            units.push(AuditUnit {
                unit_id: format!("unit-{unit_counter:03}"),
                title: format!("{} {}", route.method, route.path),
                language: info.language.clone(),
                entry,
                middlewares,
                callees,
                sinks,
                siblings,
                risk_hints: risk_hints.into_iter().collect(),
            });
        }
    }

    Ok(units)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("shrike-ast-{name}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn indexes_multiline_ts_aliased_imports_and_skips_comments() {
        let root = make_temp_dir("ts-alias");
        fs::create_dir_all(root.join("routes")).unwrap();
        fs::create_dir_all(root.join("middleware")).unwrap();
        fs::create_dir_all(root.join("services")).unwrap();
        fs::create_dir_all(root.join("dao")).unwrap();

        fs::write(
            root.join("middleware/auth.ts"),
            "export function jwtAuth(req: any, res: any, next: any) { next(); }\n",
        )
        .unwrap();
        fs::write(
            root.join("dao/order.ts"),
            "// UPDATE coupons SET fake = true\nexport async function markCouponUsed(id: string) {\n  return db.query('UPDATE coupons SET used = true WHERE id = $1', [id]);\n}\n",
        )
        .unwrap();
        fs::write(
            root.join("services/coupon.ts"),
            "import { markCouponUsed } from '../dao/order';\n// comment mentioning update orders\nexport async function redeemCoupon(id: string) {\n  return markCouponUsed(id);\n}\n",
        )
        .unwrap();
        fs::write(
            root.join("services/refund.ts"),
            "export async function restoreCoupon(id: string) {\n  return db.query('UPDATE coupons SET used = false WHERE id = $1', [id]);\n}\n",
        )
        .unwrap();
        fs::write(
            root.join("routes/order.ts"),
            "import { jwtAuth } from '../middleware/auth';\nimport { redeemCoupon as rc } from '../services/coupon';\nrouter.post(\n  '/api/orders/:id/pay',\n  jwtAuth,\n  async (req: any, res: any) => {\n    await rc(req.body.couponId);\n  }\n);\n",
        )
        .unwrap();

        let units = index_repository(&IndexOptions {
            root: root.clone(),
            ignore_globs: vec![],
            max_depth: 5,
        })
        .unwrap();
        let _ = fs::remove_dir_all(&root);

        assert_eq!(units.len(), 1);
        let u = &units[0];
        assert_eq!(u.entry.symbol, "POST /api/orders/:id/pay");
        assert_eq!(u.middlewares.len(), 1);
        assert_eq!(u.middlewares[0].symbol, "jwtAuth");
        assert!(u.callees.iter().any(|c| c.symbol == "redeemCoupon"));
        assert_eq!(u.sinks.len(), 1);
        assert_eq!(u.sinks[0].file, "dao/order.ts");
        assert!(u.siblings.iter().any(|s| s.file == "services/refund.ts" && s.resource == "coupons"));
    }

    #[test]
    fn recognizes_locked_or_conditional_atomic_sink_as_protected() {
        let root = make_temp_dir("ts-safe");
        fs::write(
            root.join("safe.ts"),
            "router.post('/safe', async (req: any) => {\n  return db.query('UPDATE coupons SET used = true WHERE id = $1 AND used = false', [req.id]);\n});\n",
        )
        .unwrap();

        let units = index_repository(&IndexOptions {
            root: root.clone(),
            ignore_globs: vec![],
            max_depth: 3,
        })
        .unwrap();
        let _ = fs::remove_dir_all(&root);

        assert_eq!(units.len(), 1);
        assert!(!units[0].risk_hints.contains(&"potential_unlocked_write".to_string()));
    }

    #[test]
    fn parses_python_go_and_java_routes_with_tree_sitter() {
        let py = "@app.post('/py/pay')\ndef pay(db):\n    db.execute('UPDATE orders SET paid = 1 WHERE id = 1')\n";
        let py_ast = parse_source_ast(py, "py");
        assert_eq!(py_ast.routes.len(), 1);
        assert_eq!(py_ast.routes[0].method, "POST");
        assert_eq!(py_ast.routes[0].path, "/py/pay");
        assert_eq!(py_ast.sinks.len(), 1);
        assert_eq!(py_ast.sinks[0].resource, "orders");

        let go = "package main\nfunc setup(r *gin.Engine) {\n  r.POST(\"/go/pay\", authMw, handlePay)\n}\nfunc handlePay() {\n  db.Exec(\"UPDATE orders SET paid = 1\")\n}\n";
        let go_ast = parse_source_ast(go, "go");
        assert_eq!(go_ast.routes.len(), 1);
        assert_eq!(go_ast.routes[0].path, "/go/pay");
        assert_eq!(go_ast.routes[0].middlewares, vec!["authMw"]);
        assert_eq!(go_ast.sinks.len(), 1);

        let java = "class OrderController {\n  @PostMapping(\"/java/pay\")\n  public void pay() {\n    orderRepo.save(order);\n  }\n}\n";
        let java_ast = parse_source_ast(java, "java");
        assert_eq!(java_ast.routes.len(), 1);
        assert_eq!(java_ast.routes[0].method, "POST");
        assert_eq!(java_ast.routes[0].path, "/java/pay");
        assert_eq!(java_ast.sinks.len(), 1);
        assert_eq!(java_ast.sinks[0].operation, "SAVE");
    }
}
