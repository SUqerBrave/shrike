# Shrike 总体架构与核心工作流规范

> **版本**：v0.1 Design Baseline  
> **定位**：CLI-First 的防御性白盒代码审计与动态验证框架（TypeScript Control Plane + Rust 加速层 + OMP 风格多模型路由）

## 文档导航

| 文档 | 说明 |
| :--- | :--- |
| [architecture.md](./architecture.md) | 总体架构、TS + Rust 分工、6 阶段流水线、状态机、落盘契约与 CLI 规范（本文） |
| [model-router.md](./model-router.md) | OMP 风格 `modelRoles` 路由、`policyZone` 硬隔离、统一 `AgentRuntime` 与 DeepSeek `TurnGuard` |
| [sandbox-protocol.md](./sandbox-protocol.md) | Strix vs Shannon 沙箱取舍、Docker 工程防坑、Rust `shrike-proxy` 与三模动态验证协议 |
| [mcp-tools-contract.md](./mcp-tools-contract.md) | 内部 MCP 工具矩阵、Zod 契约、`shrike-guard` 核验规则与 Prompt 1 / Prompt 2 模板规范 |
| [config.example.yml](../config.example.yml) | 可直接复制使用的 OMP 风格完整配置示例 |

---

## 1. 产品定位与设计取舍

Shrike 旨在结合前沿闭源模型的**跨文件深度推理与代码加固能力**与自托管开源无审查模型（如 `deepseek-flash-1214`）的**隔离沙箱动态验证能力**，完整对标 Strix 的「静态扫描 + 动态验证 + 多 Agent 协同 + 覆盖率与断点续跑」能力，同时解决现有工具的三大痛点：

1. **闭源强模型的合规拒答壁垒**：进攻性渗透框架要求输出真实 Exploit / Payload，触发主流云端模型拒答。Shrike 在闭源通道严格坚持**防御导向、禁止生成攻击脚本**（仅做状态机推演、鉴权路径追踪、竞态分析、反证自证与最小安全 Patch）。
2. **静态误报与前置条件黑盒**：传统 SAST 与纯 LLM 白盒审计容易产生大量假阳性，且无法回答“没报出来是已安全还是缺上下文”。Shrike 引入**反证闭合纪律**、`coverage.json` 覆盖率账本、`preconditions.json` 人工确认队列，以及**动态沙箱实锤消误报**机制。
3. **重型基础设施负担**：早期阶段无需部署 Temporal 集群或 Electron 桌面端。短期采用 **CLI-First** 交付，但 Control Plane 与 CLI 之间通过清晰 EventBus 与持久化落盘契约解耦，确保未来可平滑扩展 TUI / Web Workbench / Desktop UI。

### 跨项目设计借鉴矩阵

| 参考项目 | 核心借鉴 | Shrike 落地方式 |
| :--- | :--- | :--- |
| **Strix** | 多 Agent 协作、共享威胁模型、反证闭合、覆盖率账本、独立盲审 Patch、语义去重、`DeferredSandboxSession`、容器防坑细节 | 将威胁模型升级为对齐业务假设的 `AuditBrief`；用 Rust `shrike-proxy` 替代 Caido 降低冷启动开销并内置并发竞态引擎 |
| **Shannon** | 源码**只读挂载**、Durable 阶段化流水线、严格区分已验证与未验证产物 | 审计与验证阶段目标仓库严格只读挂载；用宿主 SQLite 状态机替代 Temporal 实现轻量级断点续跑 |
| **T3 Code / Orca** | Local-First 控制面与客户端分离、**BYOS（自带订阅）** CLI 编排、Per-Thread Git Worktree | 通过统一 `AgentRuntime` 支持 Claude Code / Codex / Gemini CLI 驱动，Patch 修复全部在独立 Git Worktree 内完成 |
| **OMP (`oh-my-pi`)** | `modelRoles` 角色路由与有序 `fallbackChains` | 引入安全审计专属角色表，并新增 **`policyZone` 硬隔离**（修复 OMP 未配置角色自动跳云端的问题） |

---

## 2. 技术栈与 TS + Rust 加速层分工

遵循“**TypeScript 掌控编排与生态，Rust 只做有 10x 性能或底层能力收益的确定性模块**”的原则。

### 2.1 TypeScript Control Plane 层
- **运行时与工具链**：`Node 22+`（兼容 `Bun`）、`TypeScript 5.8+`（strict ESM）、`pnpm workspace`、`Zod v4`、`oxlint` / `oxfmt`、`Vitest`。
- **核心职责**：CLI 入口与流式终端输出、OMP 风格 `ModelRouter`、4 类 `AgentRuntime` 适配、`AgentCoordinator` 多 Agent 编排、SQLite Durable 会话与 Run Artifacts 持久化、MCP Server 工具总线、Prompt 1/2 模板渲染、Git Worktree 调度、Markdown / JSON / SARIF 报告生成。

### 2.2 Rust 加速层（`crates/`）

| Crate | 交付形态 | 核心职责 | 选择 Rust 的原因 |
| :--- | :--- | :--- | :--- |
| `shrike-indexer` | 宿主机 `napi-rs` 原生插件（`@shrike/native`） | 基于 `ignore` + `tree-sitter` + `ast-grep-core` 的高速源码扫描、入口/中间件/Sink 提取、跨文件调用链切片（`AuditUnit`）与兄弟写路径关联 | 十万行仓库百毫秒级完成切片，相比纯 TS AST 遍历提速 20~50x |
| `shrike-guard` | 宿主机 `napi-rs` 原生插件（`@shrike/native`） | 确定性 **Fact Guard**（核验 `file:startLine-endLine`、函数名、代码片段指纹）、**Compliance Guard**（禁 Exploit 规则与凭据脱敏） | 每次 `submit_finding` 同步毫秒级校验，消除 LLM 行号幻觉 |
| `shrike-proxy` | 容器内 `musl` 静态单文件二进制 | 透明 MITM HTTP/HTTPS 录制代理（签发不可伪造 `exchange_id`）+ **微秒级并发竞态引擎**（HTTP/1.1 Last-Byte Sync / HTTP/2 Single-Packet Attack） | 启动 <50ms、内存 <20MB（替代 Caido）；微秒级并发同步释放远超 Python `asyncio` |

---

## 3. 系统架构与 Monorepo 目录蓝图

### 3.1 总体架构图

```mermaid
flowchart TB
    CLI["apps/cli (shrike CLI: audit / brief / confirm / resume / patch / router)"]
    FutureUI["未来扩展: Web Workbench / TUI / Desktop (通过同一 EventBus 接入)"]

    subgraph CP["Control Plane 核心层 (TypeScript)"]
        Orch["packages/core (Orchestrator / AgentCoordinator / Lifecycle / Dedupe / SARIF)"]
        Store["packages/store (SQLite sessions.db / 原子落盘 / Resume)"]
        MCP["packages/mcp-server (按 PolicyZone 裁剪工具集)"]
        Prompts["packages/prompts (Prompt 1 & 2 模板 / Skills 库)"]
        WT["packages/worktree (Git Worktree 隔离 Patch + 仓库单测验证)"]
    end

    subgraph Routing["OMP 风格模型路由层"]
        Router["packages/router (RoleResolver / PolicyZoneGuard / FallbackChain)"]
        Harness["BYOS Harness (Claude Code / Codex / Gemini CLI)"]
        DirectAPI["Direct API (Anthropic / OpenAI / Gemini)"]
        LocalLLM["Local OpenAI-Compat (DeepSeek Flash 1214 + TurnGuard)"]
    end

    subgraph Rust["Rust 加速层 (crates/*)"]
        Indexer["shrike-indexer (napi-rs: AST 与调用链切片)"]
        Guard["shrike-guard (napi-rs: Fact Guard & Compliance Guard)"]
        Proxy["shrike-proxy (musl 二进制: MITM 录制 + Last-Byte Sync)"]
    end

    subgraph Engines["双引擎执行层"]
        Static["packages/static-engine (opengrep / ast-grep / gitleaks / trivy)"]
        Sandbox["packages/sandbox (Dockerode / DeferredSandboxSession / 三模验证)"]
    end

    CLI <-->|"EventBus / Local API"| Orch
    FutureUI -.->|"预留接口"| Orch
    Orch --> Store
    Orch --> Prompts
    Orch --> Static
    Orch --> Sandbox
    Orch --> WT
    Orch --> Router
    Static --> Indexer
    Sandbox --> Proxy
    Router --> Harness
    Router --> DirectAPI
    Router --> LocalLLM
    Harness <-->|"MCP stdio/http"| MCP
    DirectAPI <-->|"Tool Call"| MCP
    LocalLLM <-->|"Tool Call"| MCP
    MCP --> Guard
    MCP --> Store
```

### 3.2 Monorepo 目录蓝图

```text
shrike/
├── package.json                       # pnpm workspace + TS 工具链 (oxlint / oxfmt / vitest)
├── Cargo.toml                         # Rust workspace (crates/*)
├── config.example.yml                 # OMP 风格 modelRoles / policyZones / sandbox 配置模板
├── docs/
│   ├── architecture.md                # 本文：总体架构、流水线、状态机与 CLI 规范
│   ├── model-router.md                # 模型路由、PolicyZone 隔离与 TurnGuard 规范
│   ├── sandbox-protocol.md            # 动态沙箱、shrike-proxy 与三模验证规范
│   └── mcp-tools-contract.md          # 内部 MCP 工具契约、防幻觉校验与 Prompt 模板
├── crates/
│   ├── shrike-indexer/                # napi-rs: tree-sitter + ignore 跨文件调用链切片器
│   ├── shrike-guard/                  # napi-rs: file:line 事实核验 + 合规/凭据过滤
│   └── shrike-proxy/                  # musl 静态二进制: MITM 录制代理 + 并发竞态引擎
├── packages/
│   ├── schema/                        # Zod v4 共享契约 (AuditBrief / Finding / Ticket / Coverage)
│   ├── native/                        # napi-rs TS 绑定封装 (@shrike/native)
│   ├── router/                        # Role Router / PolicyZoneGuard / 4 类 Runtime / TurnGuard
│   ├── store/                         # SQLite 会话、Run Artifacts 原子写、断点续跑
│   ├── static-engine/                 # @shrike/native + opengrep / gitleaks / trivy 归一化
│   ├── sandbox/                       # Dockerode + DeferredSandboxSession + shrike-proxy SDK
│   ├── worktree/                      # Git Worktree 隔离 Patch + lint/typecheck/test 执行器
│   ├── mcp-server/                    # 内部 MCP 工具总线（按 PolicyZone + 阶段裁剪白名单）
│   ├── prompts/                       # Prompt 1 / Prompt 2 / Blind Review + Skills 模板库
│   └── core/                          # Orchestrator / AgentCoordinator / 去重 / 报告与 SARIF
├── apps/
│   └── cli/                           # shrike CLI（短期唯一前端）
└── containers/
    ├── Dockerfile                     # Debian-slim 沙箱镜像（预装 shrike-proxy 与静动工具链）
    └── docker-entrypoint.sh           # UID 映射 + shrike-proxy 自启 + CA 注入 + proxy env
```

---

## 4. 端到端 6 阶段审计与加固流水线

```mermaid
sequenceDiagram
    participant CLI as shrike CLI
    participant Core as Control Plane (TS)
    participant Rust as shrike-indexer / shrike-guard
    participant Frontier as 闭源强模型 (defensive_frontier)
    participant Sandbox as Docker Sandbox + shrike-proxy
    participant Verifier as DeepSeek Flash 1214 (sandbox_verifier)

    CLI->>Core: shrike audit -t ./repo [-t https://staging] --verify auto
    par Stage 0: 确定性静态基线 + 后台预热沙箱
        Core->>Rust: 扫描入口/中间件/Sink/兄弟写路径 -> call_chains.json
        Core->>Core: 运行 opengrep / gitleaks / trivy -> static/signals.json
        Core-->>Sandbox: DeferredSandboxSession 后台拉起容器与 shrike-proxy
    end

    Note over Core,Frontier: Stage 1: 安全假设建模 (Prompt 2 §1)
    Core->>Frontier: brief_architect 生成 AuditBrief (标注 [inferred])
    opt 交互模式且未传 --brief
        CLI-->>Core: 人工审阅确认关键假设 -> 标记 [verified]
    end

    Note over Core,Frontier: Stage 2: 三路并行深审 (Prompt 1)
    Core->>Frontier: auditor_deep 并行审计 (业务逻辑 / AuthNZ / 竞态) + 反证自证
    Frontier->>Core: submit_finding / record_coverage / register_precondition

    Note over Core,Rust: Stage 3: 事实校验 + 去重 + 前置条件队列
    Core->>Rust: shrike-guard 核验 file:line 与代码片段指纹
    Core->>Core: smol 语义去重，生成 preconditions.json 与 coverage.json
    opt 交互模式存在待确认前置条件
        CLI-->>Core: shrike confirm 回写外部假设并增量重判
    end

    alt 存在待动态验证候选 && --verify != static-only
        Note over Core,Verifier: Stage 3.5: 隔离沙箱动态 PoC 验证
        Core->>Sandbox: await sandbox.resolve() (已完成预热)
        Core->>Verifier: 派发脱敏 VerificationTicket (无闭源历史上下文)
        Verifier->>Sandbox: sandbox_exec / proxy_replay / run_race_burst
        Sandbox-->>Verifier: 返回 exchange_id 与状态 Diff
        Verifier->>Core: submit_verification_result (reproduced | blocked_by_control | env_blocked)
    end

    opt 开启 --patch
        Note over Core,Frontier: Stage 4: Worktree 隔离加固与异构盲审
        Core->>Frontier: patch_author 在独立 Git Worktree 编写 Patch + 回归测试并跑单测
        Core->>Frontier: patch_reviewer (inherit_context=false) 异构闭源盲审 Diff
    end

    Core->>CLI: 渲染 report.md + coverage.json + report.sarif
```

### 各阶段职责要点

- **Stage 0（确定性静态基线与调用链切片）**：并行执行 `shrike-indexer` 与 `opengrep` / `ast-grep` / `gitleaks` / `trivy fs`，将所有原始告警归一化为 `StaticSignal[]`（仅作线索，绝不直接报高危）；同时按 `[Entry -> Middlewares -> Service -> Data/Lock -> Sibling Writers]` 装填为 `AuditUnit[]`。支持 `--scope diff` 仅提取 PR 变更波及的调用链。此时同步触发 `DeferredSandboxSession` 在后台预热容器。
- **Stage 1（业务背景与安全假设建模）**：`brief_architect` 产出结构化 `AuditBrief`（对应 Prompt 2 §1 的模块功能、角色与权限、信任边界、已知前置防护）。模型自动推断的条目强制标记 `[inferred]`，人工确认后变为 `[verified]`；深审期间发现假设被源码推翻时，子 Agent 通过 `amend_audit_brief` 追加修正，不互相覆盖。
- **Stage 2（三路并行深审）**：针对高风险 `AuditUnit`，`auditor_deep` 并行加载三套专项 Skill——**跨文件业务逻辑**、**AuthN / AuthZ**、**并发与竞态条件**——并执行兄弟路径横扫与反证闭合纪律。
- **Stage 3（Fact Guard、覆盖率账本与人工确认闭环）**：`shrike-guard` 同步拦截不存在的文件路径、越界行号与不匹配的片段；`smol` 执行语义去重；所有未能在源码内闭合的外部前置条件（如上游网关策略、DB 隔离级别）写入 `preconditions.json`，供工程师通过 `shrike confirm` 批量确认并仅对受影响候选触发增量重判。
- **Stage 3.5（动态 PoC 验证消误报）**：Control Plane 将静态确认的高/中危候选包装为只读 `VerificationTicket`，交给 `sandbox_verifier` 域的 `deepseek-flash-1214`。实锤后（`verified_reproducible`）升级为 `confidence: high` 并提炼最小回归断言；被 DB 约束/框架拦截（`blocked_by_control`）则自动移入 `RuledOut` 并在 `coverage.json` 记录实证拦截点。详见 [sandbox-protocol.md](./sandbox-protocol.md)。
- **Stage 4（Worktree 隔离加固与无上下文盲审）**：发现与修复严格解耦。`patch_author` 在独立 Git Worktree 编写最小修复代码与回归单测，并真实执行仓库自身的 formatter / linter / typecheck / 相关单测；随后由异构闭源模型担任 `patch_reviewer`（`inherit_context=false`）盲审 Diff，校验“安全闭合 + 兄弟路径全覆盖 + 不破坏合法调用方”，通过后才标记为 `PatchApproved`。

---

## 5. 核心实体生命周期状态机（Finding）

```mermaid
stateDiagram-v2
    [*] --> Candidate
    Candidate --> RuledOut: 反证定位明确 file:line 防护 (写入 coverage.json)
    Candidate --> NeedsConfirmation: 依赖源码外前置条件 (写入 preconditions.json)
    NeedsConfirmation --> RuledOut: shrike confirm 确认外层已防护
    NeedsConfirmation --> StaticConfirmed: shrike confirm 确认未防护
    Candidate --> StaticConfirmed: 静态调用链与反证闭合

    StaticConfirmed --> QueuedForPoC: --verify dynamic 或 auto
    QueuedForPoC --> DynamicallyVerified: DeepSeek 1214 沙箱实锤 (confidence=high)
    QueuedForPoC --> RuledOut: blocked_by_control (实测被拦截，消除误报)
    QueuedForPoC --> StaticOnlyConfirmed: env_blocked 或 VerifierUnavailable (confidence=medium)

    StaticConfirmed --> StaticOnlyConfirmed: --verify static-only
    DynamicallyVerified --> PatchDrafted: 开启 --patch (Worktree 生成 Patch + 跑单测)
    StaticOnlyConfirmed --> PatchDrafted: 人工指定加固
    PatchDrafted --> PatchApproved: 异构闭源 patch_reviewer 盲审 approve
    PatchDrafted --> PatchWithheld: 盲审 veto (保留文字修复建议)
```

> **约束**：任何处于 `RuledOut` 状态的条目必须附带具体 `file:line` 或 `exchange_id` 证据；任何处于 `StaticOnlyConfirmed` 或 `NeedsConfirmation` 状态的条目必须在最终报告与 `coverage.json` 中显式注明未闭环原因（Gap）。

---

## 6. Run Artifacts 落盘契约

每次执行生成独立目录 `.shrike/runs/<run-id>/`，所有状态原子写入（先写临时文件再 `rename`），保障任意时刻中断后均可通过 `shrike resume` 无损恢复：

```text
.shrike/runs/<run-id>/
├── run.json                        # 目标、模式、配置快照、各 Role 耗时/Token/USD 成本统计
├── audit_brief.md                  # Prompt 2 §1：业务背景、角色、信任边界（含 [inferred]/[verified]）
├── audit_brief_amendments.jsonl    # Append-only 的假设修正日志
├── static/
│   ├── signals.json                # opengrep / ast-grep / gitleaks / trivy 归一化 StaticSignal[]
│   └── call_chains.json            # shrike-indexer 生成的跨文件 AuditUnit[] 与兄弟写路径索引
├── state/
│   ├── agents.json                 # Agent Graph 拓扑与运行状态快照
│   ├── sessions.db                 # SQLite：Agent 完整消息历史、工具调用与事件流（支持 resume）
│   └── preconditions.json          # 聚类的「需人工确认的前置条件」清单与确认态
├── findings/
│   └── vuln-0001.json              # 单个 Finding 完整结构（调用链、根因、反证、验证引用）
├── verifications/
│   └── vuln-0001/                  # DeepSeek 1214 的沙箱脚本、HTTP 流量片段与状态 Diff（闭源不可见）
│       ├── ticket.json             # 派发给 Verifier 的只读 VerificationTicket
│       ├── result.json             # 脱敏回执 VerificationResult
│       └── exchanges/              # shrike-proxy 导出的证据交换记录
├── patches/
│   ├── vuln-0001.diff              # 独立 Worktree 生成并通过盲审的最小 Patch
│   └── vuln-0001.review.json       # 单测检查日志 + 异构盲审决策与理由
├── coverage.json                   # 覆盖率账本（agent_reported 安全点 + machine_observed 盲区）
├── report.md                       # 严格按 Prompt 1 Output Format 渲染的防御性审计报告
└── report.sarif                    # 标准 SARIF 2.1.0（供 GitHub Security / GitLab CI 消费）
```

---

## 7. CLI 命令规范与退出码

### 7.1 子命令清单

| 命令 | 核心参数 | 用途 |
| :--- | :--- | :--- |
| `shrike init` | `[--force]` | 生成 `~/.shrike/config.yml` 与项目级 `.shrike/` 模板 |
| `shrike doctor` | `[--json]` | 校验 Docker、`shrike-proxy` 镜像、`opengrep`/`ast-grep`/`gitleaks`/`trivy` 与原生插件状态 |
| `shrike router test` | `[--role <name>]` | 逐一探测每个 `modelRole` 连通性，并校验 `policyZone` 硬隔离规则不会跨区回退 |
| `shrike brief <path>` | `--out <file>` / `--mode quick\|deep` | 仅执行 Stage 0 + Stage 1，生成可供人工提前审阅修订的 `AuditBrief` |
| `shrike audit` | 见下表 | 执行完整 6 阶段审计与（可选）动态验证、Patch 生成 |
| `shrike confirm <run-id>` | `[--auto-export]` | 交互式逐条确认 `preconditions.json` 中的外部假设，写回 `AuditBrief` 并对受影响候选增量重判 |
| `shrike resume [run-id]` | `[--max-budget <usd>]` | 从 SQLite `sessions.db` 与 `agents.json` 恢复未完成的审计运行 |
| `shrike patch list <run-id>` | `[--status approved\|withheld]` | 列出生成的 Patch 状态与检查结果 |
| `shrike patch diff <run-id> <finding-id>` | — | 查看指定漏洞的最小 Diff、单测日志与盲审意见 |
| `shrike patch apply <run-id> <finding-id>` | `[--dry-run]` | 将已通过盲审（`PatchApproved`）的 Diff 应用到当前工作区 |

### 7.2 `shrike audit` 核心参数

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `-t, --target <target>` | 必填（可重复） | 本地源码目录、Git 仓库路径，或授权动态测试 URL（如 `https://staging.internal.app`） |
| `--openapi <path>` | — | OpenAPI / Swagger / Postman 契约文件，辅助静态入口对齐与动态接口覆盖 |
| `--brief <path>` | — | 注入已人工确认的 `AuditBrief`（跳过 Stage 1 自动推断或仅作增量核验） |
| `--entry <spec>` | — | 定向追踪调用链，格式 `"file:fn -> file:fn"`（如 `"routes/order.ts:payCallback -> dao/order.ts:updateStatus"`） |
| `--scope <mode>` | `auto` | `auto`（CI 下自动开启 diff）/ `diff`（PR 增量）/ `full`（全量） |
| `--diff-base <ref>` | 仓默认分支 | `--scope diff` 时的对比基准（如 `origin/main`） |
| `--mode <depth>` | `deep` | `quick` / `standard` / `deep` |
| `--verify <mode>` | `auto` | `auto`（按环境选择三模）/ `dynamic`（强制动态验证）/ `static-only`（仅静态深审） |
| `--patch` | `false` | 审计结束后自动在独立 Git Worktree 生成 Patch 并执行异构盲审 |
| `--max-budget <usd>` | 无上限 | Direct API USD 预算上限，接近时发送收尾提示，达到后优雅暂停支持 `resume` |
| `-n, --non-interactive` | `false` | Headless CI 模式（无交互提示，完成后自动退出） |
| `--fail-on <severity>` | `high` | Headless 模式下命中达到或高于该严重度（`high` / `medium`）的缺陷时返回退出码 `2` |
| `--format <list>` | `md,json` | 报告格式组合：`md`、`json`、`sarif` |
| `--config <path>` | `~/.shrike/config.yml` | 指定自定义配置文件 |

### 7.3 标准退出码（Exit Codes）

| 退出码 | 含义 | 适用场景 |
| :--- | :--- | :--- |
| `0` | 成功完成，且无命中 `--fail-on` 阈值的缺陷 | 正常审计或 CI 门禁通过 |
| `1` | 运行时错误、配置非法、依赖缺失或预算超限未完成 | 需要排查日志或使用 `shrike resume` 续跑 |
| `2` | Headless 模式下发现达到或高于 `--fail-on` 严重度的缺陷 | GitHub Actions / GitLab CI 阻断合并 |

---

## 8. 4 个 Sprint 渐进式实施路线图

| Sprint | 交付范围 | 验收里程碑 |
| :--- | :--- | :--- |
| **Sprint 1：骨架 + Router + 静态切片** | 初始化 pnpm + Cargo Monorepo；实现 `packages/schema`、`packages/router`（Direct API + Local OpenAI-Compat + `TurnGuard` + `PolicyZone` 硬隔离）、`crates/shrike-indexer`（`napi-rs`）与 `shrike router test` / `shrike brief` | 一条命令验证闭源模型与本地 `deepseek-flash-1214` 路由隔离，并对真实仓库毫秒级输出 `call_chains.json` 与 `audit_brief.md` |
| **Sprint 2：闭源白盒审计闭环 + CLI** | 实现 `AgentCoordinator`、`packages/mcp-server`（只读审计工具）、`crates/shrike-guard`（Fact Guard）、`coverage.json`、`preconditions.json`、`shrike audit --verify static-only` 与 `shrike confirm` | 完成三类专项深审，产出严格对齐 Prompt 1 格式的 `report.md`、`coverage.json` 与零幻觉行号校验 |
| **Sprint 3：Docker 沙箱 + `shrike-proxy` + DeepSeek 验证** | 实现 `crates/shrike-proxy`（musl MITM 录制 + Last-Byte Sync 并发竞态）、精简沙箱镜像、`DeferredSandboxSession`、`VerificationTicket` 交接与三模验证 | 对含 IDOR + 并发竞态的靶场项目，实现“闭源发现 → DeepSeek 1214 实锤 → 误报自动降级 `RuledOut`” |
| **Sprint 4：BYOS Harness + Worktree 加固 + CI** | 接入 Claude Code / Codex JSON-RPC/ACP BYOS 驱动；实现 `packages/worktree` 隔离 Patch + 仓库单测验证 + 异构闭源盲审 + `shrike resume` + SARIF 2.1.0 | 跑通“发现 → 实锤 → 隔离 Patch → 盲审通过 → `shrike patch apply`”，接入 CI PR 增量卡点 |
