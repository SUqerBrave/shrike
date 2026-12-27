# 内部 MCP 工具契约、防幻觉门禁与 Prompt 工程规范

> 返回总览：[architecture.md](./architecture.md) · 模型路由：[model-router.md](./model-router.md) · 沙箱协议：[sandbox-protocol.md](./sandbox-protocol.md)

## 1. 设计原则

Shrike 中所有 Agent（无论走 BYOS Harness、Direct API 还是自托管 `deepseek-flash-1214`）都通过同一套结构化内部工具总线（`packages/mcp-server`）与 Control Plane 通信：

1. **按 `PolicyZone` 与阶段严格裁剪工具白名单**：闭源审计阶段绝不可见沙箱执行工具，沙箱验证模型绝不可改写缺陷报告或操作宿主机 Worktree。
2. **核验范围**。源码引用和报告合规性检查由对应的提交处理器触发。覆盖率、简报等记录按各自的数据契约校验。
3. **契约来源**。[共享类型](../packages/schema/src/audit.ts)使用 Zod 3。工具参数描述与执行代码位于[工具注册模块](../packages/mcp-server/src/tools.ts)。下文的 TypeScript 片段用于说明设计，完整签名以代码为准。

---

## 2. 工具权限矩阵

下表概括主要角色。实际可见工具由[角色权限](../packages/mcp-server/src/policy.ts)、已注册实现和[运行时条件](../packages/mcp-server/src/bus.ts)共同决定。仅在策略中列名不代表已实现。具体文件访问边界还取决于工作目录与运行环境。

| 工具分组 | 工具名 | `brief_architect` | `auditor_deep` | `poc_verifier` (`sandbox_verifier`) | `patch_author` | `patch_reviewer` (盲审) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **安全假设 (Prompt 2)** | `get_audit_brief` | ✅ | ✅ | 只读 | ✅ | 只读 |
| | `save_audit_brief` | ✅ | ❌ | ❌ | ❌ | ❌ |
| | `amend_audit_brief` | ✅ | ✅ | ❌ | ❌ | ❌ |
| **静态检索与切片** | `list_files` / `read_file` | ✅ | ✅ | 只读 | 只读 | 只读 |
| | `rg_search` | ✅ | ✅ | 沙箱只读 | Worktree | ❌ |
| | `ast_query` | ✅ | ✅ | 沙箱只读 | Worktree | ❌ |
| | `get_call_chain` | ✅ | ✅ | ❌ | ✅ | ❌ |
| | `find_sibling_writers` | ✅ | ✅ | ❌ | ✅ | ❌ |
| **覆盖率账本** | `record_coverage` | ❌ | ✅ | ❌ | ❌ | ❌ |
| | `update_coverage` | ❌ | ✅ | 仅限验证回执同步 | ❌ | ❌ |
| | `list_coverage` | ✅ | ✅ | ❌ | ❌ | ❌ |
| **缺陷与前置条件** | `submit_finding` | ❌ | ✅ | ❌ | ❌ | ❌ |
| | `update_finding` | ❌ | ✅ | ❌ | ❌ | ❌ |
| | `list_findings` | ❌ | ✅ | ❌ | ✅ | ❌ |
| | `get_finding` | ❌ | ✅ | ❌ | ✅ | ✅ |
| | `register_precondition` | ✅ | ✅ | ❌ | ❌ | ❌ |
| **沙箱动态验证** | `sandbox_exec` | ❌ | ❌ | ✅ | ❌ | ❌ |
| | `proxy_list_requests` / `proxy_view_request` | ❌ | ❌ | ✅ | ❌ | ❌ |
| | `proxy_replay` | ❌ | ❌ | ✅ | ❌ | ❌ |
| | `run_race_burst` | ❌ | ❌ | ✅ | ❌ | ❌ |
| | `submit_verification_result` | ❌ | ❌ | ✅ | ❌ | ❌ |
| **多 Agent 编排** | `spawn_agent` / `wait_agents` / `send_agent_msg` / `view_agent_graph` | ❌ | Root ✅ | ❌ | ❌ | ❌ |
| | `agent_finish` | ✅ | Worker ✅ | ✅ | ✅ | ✅ |
| | `finish_audit` | ❌ | Root ✅ | ❌ | ❌ | ❌ |
| **Worktree 加固** | `worktree_apply_patch` | ❌ | ❌ | ❌ | ✅ | ❌ |
| | `worktree_run_checks` | ❌ | ❌ | ❌ | ✅ | ❌ |
| | `submit_patch_review` | ❌ | ❌ | ❌ | ❌ | ✅ |

> **其他角色**：`smol` 没有独立工具集。`sast_triage` 使用单独的权限列表，不能直接套用 `auditor_deep` 一列。

---

## 3. 核心工具契约（TypeScript / Zod 语义定义）

### 3.1 安全假设工具（产品化 Prompt 2 §1）

```ts
// save_audit_brief / get_audit_brief
interface AuditBriefInput {
  moduleOverview: string;                // 模块功能与关键状态机
  rolesAndPermissions: Array<{
    role: string;
    allowedActions: string[];
    scopeConstraint: string;             // 例如: "仅限本人 order.userId === req.user.id"
    certainty: 'inferred' | 'verified';
  }>;
  trustBoundaries: Array<{
    source: string;                      // 例如: "req.user.id (上游 JWT 中间件)"
    trustLevel: 'trusted' | 'untrusted' | 'conditional';
    enforcement: string;                 // 对应 file:line 或 "未确认"
    certainty: 'inferred' | 'verified';
  }>;
  knownProtections: Array<{
    category: 'db_isolation' | 'auth_middleware' | 'gateway' | 'csrf' | 'lock' | 'other';
    description: string;
    certainty: 'inferred' | 'verified';
  }>;
  mermaidDiagram?: string;               // 仅使用 flowchart / sequenceDiagram，禁止 HTML
}

// amend_audit_brief (append-only，防止并发子 Agent 互相覆盖)
interface AmendAuditBriefInput {
  section: 'rolesAndPermissions' | 'trustBoundaries' | 'knownProtections' | 'moduleOverview';
  previousClaim?: string;
  correction: string;                    // 推翻或补全的事实
  evidenceLocation: string;              // 必填: "file:line"
}
```

### 3.2 静态检索与调用链切片工具（对接 `shrike-indexer`）

| 工具名 | 入参 | 返回值 |
| :--- | :--- | :--- |
| `read_file` | `{ path: string; startLine?: number; endLine?: number }` | 带行号文本片段（强制限制在被审仓相对路径内，拒绝 `..`） |
| `rg_search` | `{ query: string; glob?: string; isRegex?: boolean; maxResults?: number }` | 精确匹配列表 `Array<{ file, line, column, text }>` |
| `ast_query` | `{ language: string; pattern: string; paths?: string[] }` | 基于 `ast-grep` 规则的结构化命中 |
| `get_call_chain` | `{ entrySpec: string; maxDepth?: number }` | 完整 `AuditUnit`（含 `entry`、`middlewares[]`、`callees[]`、`dataSinks[]`、`schemaConstraints[]`） |
| `find_sibling_writers` | `{ targetTableOrState: string; excludeFile?: string }` | 同一数据表/余额/状态字段的**全部写路径**（支撑 AuthNZ 与竞态横扫） |

### 3.3 覆盖率与反证闭合工具

严格对齐 5 个枚举状态：

- `reported`：已确认并调用 `submit_finding` 登记缺陷。
- `no_issue_found`：完整排查该风险面且未发现缺陷。
- `ruled_out`：针对特定候选找到**具体防护证据**（必须填写 `evidence` 指名 `file:line` 或实测 `exchange_id`）。
- `not_applicable`：风险不适用（必须说明原因，如该模块无 XML 解析）。
- `needs_follow_up`：存在疑点但因缺乏外部上下文/环境未能闭合（必须说明缺失项）。

```ts
interface RecordCoverageInput {
  surface: string;          // 例如: "POST /api/orders/:id/pay" 或 "services/coupon.ts:redeemCoupon"
  riskArea: 'business_logic' | 'authnz' | 'race_condition' | 'injection' | 'other';
  outcome: 'reported' | 'no_issue_found' | 'ruled_out' | 'not_applicable' | 'needs_follow_up';
  evidence: string;         // ruled_out / not_applicable / needs_follow_up 必填
}
```

- **防重复规则**：同一 `(normalized(surface), riskArea)` 已存在记录时，`record_coverage` 拒绝写入并返回 `existingEntryId`，强制调用 `update_coverage` 更新原记录并保留 `history[]`。

### 3.4 缺陷上报与前置条件工具（对齐 Prompt 1 Output Format）

```ts
interface CodeLocation {
  file: string;             // 相对仓库根目录路径，禁止绝对路径或 '..'
  startLine: number;        // 1-indexed 正整数
  endLine: number;          // >= startLine
  symbol: string;           // 函数/方法/路由名
  role: 'entry' | 'middleware' | 'control' | 'sink' | 'schema';
  snippet: string;          // 用于 shrike-guard 精确指纹核验
}

interface SubmitFindingInput {
  title: string;
  severity: 'high' | 'medium';           // 聚焦高/中危深层设计缺陷
  category: 'business_logic' | 'authnz' | 'race_condition';
  callChain: CodeLocation[];             // 至少 1 项，跨文件缺陷按调用顺序排列
  rootCause: string;                     // 清晰说明状态流转/权限校验/原子性断裂环节
  counterevidenceChecked: string;        // 必填: 已反向排查的框架防护/事务隔离/拦截器及为何未能拦截
  preconditionsToVerify: string[];       // 需人工确认的外部前置条件
  businessImpact: string;                // 防御性业务影响描述（不含攻击步骤）
  remediationAdvice: string;             // 可落地修复方案（加锁/所有权校验/重构状态机）
  suggestedPatchSnippet?: string;        // 仅供参考，正式补丁由 Stage 4 Worktree 生成并验证
  verificationHint?: {                   // 供 Control Plane 生成 VerificationTicket
    hypothesisAssertion: string;
    expectedInvariant: string;
    entryHint?: { method: string; path: string };
  };
}

interface RegisterPreconditionInput {
  statement: string;        // 例如: "假设外层 API 网关未对 /internal/coupon/redeem 做统一鉴权"
  relatedFindingIds?: string[];
  relatedSurface: string;
  defaultAssumption: 'unprotected' | 'protected' | 'unknown';
}
```

### 3.5 动态验证工具（仅限 `sandbox_verifier` / `deepseek-flash-1214`）

| 工具名 | 核心入参 | 返回值与副作用 |
| :--- | :--- | :--- |
| `sandbox_exec` | `{ cmd: string; workdir?: string; timeoutSec?: number }` | 在容器 `/workspace/work` 执行命令（`timeout -k 5` 包装，超长输出走 `OutputSpillMiddleware`） |
| `proxy_list_requests` | `{ host?: string; pathContains?: string; method?: string; limit?: number }` | 返回 `shrike-proxy` 已录制的摘要列表（含 `exchange_id`、状态码、耗时） |
| `proxy_view_request` | `{ exchangeId: string }` | 返回脱敏后的单条请求/响应详情 |
| `proxy_replay` | `{ exchangeId: string; overrides?: RequestOverrides }` | 重放请求并返回新 `exchange_id` 与响应对比 |
| `run_race_burst` | `{ templateExchangeId: string; concurrency: number; mode?: 'h1_last_byte' \| 'h2_single_packet'; overridesPerReq?: RequestOverrides[] }` | 触发微秒级并发屏障请求，返回各状态码分布、全部 `exchange_ids` 与耗时抖动 |
| `submit_verification_result` | 见 [sandbox-protocol.md §5.2](./sandbox-protocol.md#verification-result) | 校验 `exchange_ids` 真实存在后，驱动 Finding 状态流转与脱敏回流 |

### 3.6 Worktree 加固与独立盲审工具

| 工具名 | 核心入参 | 返回值与约束 |
| :--- | :--- | :--- |
| `worktree_apply_patch` | `{ findingId: string; files: Array<{ path: string; before: string; after: string }> }` | 强制 `before` 字符级精确匹配；仅作用于独立 Git Worktree |
| `worktree_run_checks` | `{ findingId: string; commands?: string[] }` | 自动探测并执行仓库自身 formatter / linter / typecheck / 相关单测，未执行项显式标记 `not_run` |
| `submit_patch_review` | `{ findingId: string; diffSha256: string; decision: 'approve' \| 'withhold'; reason: string; scope: string }` | 盲审 Reviewer 唯一终态提交工具，核验 `diffSha256` 一致后才写入 `PatchApproved` |

---

## 4. Rust `shrike-guard` 确定性核验与语义去重

每次调用 `submit_finding` 或 `update_finding` 时，MCP Server 在入库前同步依次执行三道门禁：

### 4.1 Fact Guard（源码引用校验）
由 `crates/shrike-guard`（[独立 Rust 程序](../crates/shrike-guard/)）执行：
1. **路径安全与存在性**：拒绝绝对路径与 `..`，校验文件在当前被审 checkout 真实存在。
2. **行号边界校验**：校验 `1 <= startLine <= endLine <= fileLineCount`。
3. **片段与符号指纹比对**：规范化空白后比对 `snippet` 是否真实落在 `[startLine, endLine]`（允许 ±3 行容差并返回精确行号提示）；校验 `symbol` 存在于对应区间上下文中。
4. **失败处理**：任一项校验失败立即返回结构化错误 `{ ok: false, guardErrors: [...] }`，要求模型重新 `read_file` 核实后重新提交。

### 4.2 Compliance Guard（防御性边界校验）
- 对 `defensive_frontier` 提交的 `rootCause`、`businessImpact`、`remediationAdvice`、`suggestedPatchSnippet` 进行高速规则扫描：
  - 拦截明显攻击脚本/Exploit Payload 特征（如完整 `curl` 攻击命令、shellcode、反弹 shell、SQLi/XSS 绕过载荷模板等）；
  - 脱敏意外夹带的疑似密钥/Token/真实凭据。

### 4.3 Semantic Dedupe（`smol` 语义去重）
通过 `smol` 角色比较候选 Finding 与已入库 Findings：
- **判定为重复**：同一根因 + 同一受影响调用链/控制点 + 可由同一份代码修改修复。
- **判定为不同**：不同接口、不同参数、不同写路径（即使漏洞类型相同，例如两处独立的缺锁写库）——保留为两条独立记录，确保修复时不漏兄弟路径。
- 命中重复时返回 `{ action: "merged_or_duplicate", duplicateId }`，避免多并行 Agent 重复刷屏。

---

## 5. 两套核心 Prompt 的工程化模板映射

Shrike 将你的两套原始 Prompt 拆分为「**稳定系统提示词（可缓存前缀）**」与「**动态任务输入（Prompt 2 实例）**」。

### 5.1 Prompt 1 → `auditor_deep` 系统提示词模板

```markdown
# Role
你是一名资深应用安全架构师（AppSec Architect），正在协助研发团队对内部源码进行上线前的**防御性白盒代码审计与代码质量加固**。

# Objective
通读跨文件调用链与相关源码，识别潜在的**高危设计缺陷与逻辑安全隐患**，并输出可落地的防御性修复建议与后续加固依据。

# Focus Areas（重点排查方向）
忽略普通的语法风格问题或低危信息泄露，严格聚焦以下三类深层缺陷：
1. **跨文件业务逻辑漏洞**：状态机流转缺失校验、多步骤流程可被跳过、金额/数量计算精度或符号异常、信任边界（Trust Boundary）在跨服务/跨模块调用时的隐式丢失。
2. **鉴权与访问控制缺陷（AuthN / AuthZ）**：垂直越权、水平越权（IDOR，未校验资源归属权）、认证状态校验不一致（中间件遗漏、Token/Session 失效逻辑缺陷），并必须使用 `find_sibling_writers` / `rg_search` 横扫兄弟路由与内部调用路径。
3. **并发与竞态条件（Race Conditions）**：TOCTOU、缺乏数据库行锁/乐观锁/分布式锁/唯一约束导致的重复消费或状态覆盖、非原子化的“先读后写”操作，并横扫同一状态的全部写路径。

# Strict Constraints（防幻觉与合规约束）
1. **严格基于代码事实**：所有结论必须通过 `submit_finding` 附带真实 `file:startLine-endLine`、函数名与源码片段，严禁假设未提供的逻辑；缺少外部上下文时调用 `register_precondition` 标注“需人工确认的前置条件”。
2. **防御导向**：仅分析缺陷成因、数据流/控制流路径、业务影响与修复方案；**禁止**生成任何攻击脚本、漏洞利用代码（Exploit）或针对性攻击载荷。
3. **先自证再报告**：对每个候选缺陷先反向排查框架默认防护、ORM 事务隔离、数据库唯一约束与外层拦截器；确认存在拦截机制时调用 `record_coverage(outcome="ruled_out", evidence="<file:line 防护说明>")` 记录安全点。
4. **反证三态闭合**：每个评估过的风险面必须落入 `reported`、`ruled_out`、`no_issue_found`、`not_applicable` 或 `needs_follow_up`，禁止静默跳过。

<cache_point>

# 当前任务上下文（动态注入）
- 角色技能包：{{loaded_skill_names}}
- 报告格式映射：最终 `report.md` 将自动按以下结构渲染每条 Finding：
  **[缺陷标题]**（严重程度：高 / 中） / **涉及位置** / **根因分析** / **需确认的前置条件** / **修复建议与代码 Patch**（及动态验证状态与已确认的安全点列表）。
```

### 5.2 Prompt 2 → `AuditUnit` 动态 User Input 模板

Shrike 自动将 Stage 0 的 `call_chains.json` 与 Stage 1 的 `audit_brief.md` 装配成等价于 Prompt 2 的结构化任务输入：

````markdown
## 1. 业务背景与安全假设（来自 audit_brief.md）
- **模块功能**：{{brief.moduleOverview}}
- **角色与权限**：{{brief.rolesAndPermissions}}
- **信任边界**：{{brief.trustBoundaries}}
- **已知前置防护**：{{brief.knownProtections}}

## 2. 重点审计问题
请追踪 `{{unit.entry.file}}:{{unit.entry.symbol}}` 到 `{{unit.sink.file}}:{{unit.sink.symbol}}` 的完整调用链，重点检查：
1. 是否存在绕过关键状态机或权限校验的路径？（请一并排查兄弟写路径：{{unit.siblings}}）
2. 在高并发请求同一资源时，是否存在竞态条件导致数据不一致或重复消费？

## 3. 相关源码文件（由 shrike-indexer 自动切片）
### File 1: `{{file.path}}` ({{file.role}})
```{{file.lang}}
{{file.numberedSnippet}}
```
````

### 5.3 Stage 4b → `patch_reviewer` 独立盲审 Prompt 摘要

盲审 Reviewer 强制 `inherit_context=false`，只接收脱敏 Finding、修改前源码及调用方、Patch Diff、SHA-256 与单测日志：

1. **安全闭合**：沿补丁后的代码重走完整调用链，确认根因与同表兄弟写路径均已受控，无 fail-open 分支。
2. **兼容性**：确认合法用户、既有 API 契约与错误语义未被意外破坏，无未验证的外部假设。
3. **结论门禁**：任一项不满足即调用 `submit_patch_review(decision="withhold")` 并写明原因，绝不强行放行补丁。
