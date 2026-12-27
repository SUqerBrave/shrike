# Shrike 总体架构与核心工作流规范

> **代码基线**：[9368078](https://github.com/SUqerBrave/shrike/tree/9368078)。第 4 节展示设计流程，第 7 节列出该版本的 CLI 行为。未合入的变更单列在[实施计划](plan.md)。
>
> **定位**：CLI-First 的防御性白盒代码审计与动态验证框架（TypeScript Control Plane + Rust 加速层 + OMP 风格多模型路由）

## 文档导航

| 文档 | 说明 |
| :--- | :--- |
| [user-guide.md](user-guide.md) | 安装、配置、命令与排障 |
| [tui-and-webui.md](tui-and-webui.md) | 终端交互、历史会话和 WebUI 规划 |
| [plan.md](plan.md) | 已发布基线和本地开发进度 |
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

Bun 进程负责调度与状态管理，Rust 工作区构建三个独立可执行文件。

### 2.1 TypeScript Control Plane 层
- **运行时与工具链**：Bun workspaces、TypeScript strict ESM、Zod 3、Bun Test 和 Cargo workspace。脚本见 [package.json](../package.json)。
- **核心职责**：CLI 入口与流式终端输出、OMP 风格 `ModelRouter`、4 类 `AgentRuntime` 适配、`AgentCoordinator` 多 Agent 编排、SQLite Durable 会话与 Run Artifacts 持久化、MCP Server 工具总线、Prompt 1/2 模板渲染、Git Worktree 调度、Markdown / JSON / SARIF 报告生成。

### 2.2 Rust 加速层（`crates/`）

| Crate | 交付形态 | 职责 |
| --- | --- | --- |
| `shrike-indexer` | 宿主机可执行文件 | 使用 Tree-sitter 构建静态索引，输出 JSON |
| `shrike-guard` | 宿主机可执行文件 | 检查源码引用和报告字段 |
| `shrike-proxy` | 容器构建阶段编译的可执行文件 | 沙箱代理组件，设计范围见[沙箱协议](sandbox-protocol.md) |

[`@shrike/native`](../packages/native/src/index.ts) 通过子进程调用宿主机程序，依次检查 `SHRIKE_NATIVE_BIN_DIR`、`target/release`、`target/debug` 和 PATH。

---

## 3. 系统架构与 Monorepo 目录蓝图

### 3.1 总体架构图

```mermaid
flowchart TB
    CLI["apps/cli (shrike CLI: audit / brief / confirm / resume / patch / router)"]
    TUI["packages/tui (终端会话与事件展示)"]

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
        Indexer["shrike-indexer (CLI: AST 与调用链切片)"]
        Guard["shrike-guard (CLI: Fact Guard & Compliance Guard)"]
        Proxy["shrike-proxy (容器代理组件)"]
    end

    subgraph Engines["双引擎执行层"]
        Static["packages/static-engine (opengrep / ast-grep / gitleaks / trivy)"]
        Sandbox["packages/sandbox (Docker CLI / DeferredSandboxSession / 三模验证)"]
    end

    CLI <-->|"EventBus / Local API"| Orch
    TUI -->|"事件订阅"| Orch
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
├── package.json                       # Bun workspaces + TypeScript + Bun Test
├── Cargo.toml                         # Rust workspace (crates/*)
├── config.example.yml                 # OMP 风格 modelRoles / policyZones / sandbox 配置模板
├── docs/
│   ├── user-guide.md
│   ├── tui-and-webui.md
│   ├── plan.md
│   ├── architecture.md                # 本文：总体架构、流水线、状态机与 CLI 规范
│   ├── model-router.md                # 模型路由、PolicyZone 隔离与 TurnGuard 规范
│   ├── sandbox-protocol.md            # 动态沙箱、shrike-proxy 与三模验证规范
│   └── mcp-tools-contract.md          # 内部 MCP 工具契约、防幻觉校验与 Prompt 模板
├── crates/
│   ├── shrike-indexer/                # CLI: tree-sitter 跨文件调用链切片器
│   ├── shrike-guard/                  # CLI: file:line 事实核验 + 合规/凭据过滤
│   └── shrike-proxy/                  # 容器代理组件
├── packages/
│   ├── schema/                        # Zod 3 共享契约 (AuditBrief / Finding / Ticket / Coverage)
│   ├── native/                        # Rust 子进程桥接 (@shrike/native)
│   ├── router/                        # Role Router / PolicyZoneGuard / 4 类 Runtime / TurnGuard
│   ├── store/                         # SQLite 会话、Run Artifacts 原子写、断点续跑
│   ├── static-engine/                 # @shrike/native + opengrep / gitleaks / trivy 归一化
│   ├── sandbox/                       # Docker CLI + DeferredSandboxSession + shrike-proxy SDK
│   ├── worktree/                      # Git Worktree 隔离 Patch + lint/typecheck/test 执行器
│   ├── mcp-server/                    # 内部 MCP 工具总线（按 PolicyZone + 阶段裁剪白名单）
│   ├── prompts/                       # Prompt 1 / Prompt 2 / Blind Review + Skills 模板库
│   ├── tui/                           # 终端界面和会话历史
│   ├── bench/                         # 评测与对比
│   └── core/                          # Orchestrator / AgentCoordinator / 去重 / 报告与 SARIF
├── apps/
│   └── cli/                           # shrike CLI 和 TUI 启动入口
└── containers/
    ├── Dockerfile                     # Debian-slim 沙箱镜像（预装 shrike-proxy 与静动工具链）
    └── docker-entrypoint.sh           # UID 映射 + shrike-proxy 自启 + CA 注入 + proxy env
```

---

## 4. 端到端 6 阶段审计与加固流水线

下图是阶段职责示意。实际执行受配置、候选结果和运行环境影响。基线中 `brief` 与 `confirm` 可以独立执行，图中的人工步骤并非每次运行都会弹出的提示。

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

默认运行目录为 `.shrike/runs/<run-id>/`，可用 `--runs-dir` 指定父目录。下列文件随阶段、数据和输出格式按需产生。单个文件通过临时文件重命名写入，多个文件之间没有统一事务。

```text
.shrike/runs/<run-id>/
├── run.json                        # 目标、运行模式、状态和时间戳
├── audit_brief.md                  # Prompt 2 §1：业务背景、角色、信任边界（含 [inferred]/[verified]）
├── audit_brief_amendments.jsonl    # Append-only 的假设修正日志
├── static/
│   ├── signals.json                # opengrep / ast-grep / gitleaks / trivy 归一化 StaticSignal[]
│   └── call_chains.json            # shrike-indexer 生成的跨文件 AuditUnit[] 与兄弟写路径索引
├── state/
│   ├── agents.json                 # Agent Graph 拓扑与运行状态快照
│   ├── sessions.db                 # SQLite：运行、Agent、消息及审计结果
│   ├── audit_brief.json            # 结构化简报
│   ├── events.jsonl                # 按行记录的运行事件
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
├── report.md                       # Markdown 报告
├── report.json                     # 结构化报告，字段依生成命令而异
└── report.sarif                    # 标准 SARIF 2.1.0（供 GitHub Security / GitLab CI 消费）
```

---

## 7. CLI 命令规范与退出码

### 7.1 子命令清单

| 命令 | 核心参数 | 用途 |
| :--- | :--- | :--- |
| `shrike init` | `[-i]`、`[--force]` | 写入当前目录的 `.shrike/config.yml`，可选择启动交互配置 |
| `shrike doctor` | `[--json]` | 检查配置及可执行文件路径，不验证 Docker 服务、镜像或模型连通性 |
| `shrike router test` | `[--role <name>] [--live] [--json]` | 默认检查路由配置，`--live` 才发起在线探测 |
| `shrike brief <path>` | `[--out <file>] [--offline]` | 生成可供人工审阅的简报 |
| `shrike audit` | 见下表 | 执行完整 6 阶段审计与（可选）动态验证、Patch 生成 |
| `shrike confirm <run-id>` | `[--set <id>=<status>]` | 确认外部假设并更新报告 |
| `shrike resume [run-id]` | `[--runs-dir <dir>] [--config <path>]` | 基线仅支持后续处理及重新生成报告，不保证补跑中断的任务 |
| `shrike tui` | `[--tab <name>]` | 打开[终端工作台](tui-and-webui.md) |
| `shrike models`、`shrike config` | `[--config <path>]` | 查看和修改模型配置 |
| `shrike login`、`shrike logout`、`shrike auth` | 见[使用指南](user-guide.md) | 管理本机凭据 |
| `shrike bench` | 见[评测说明](../benchmarks/README.md) | 运行评测、导入结果和生成对比报告 |
| `shrike patch list <run-id>` | `[--status approved\|withheld]` | 列出生成的 Patch 状态与检查结果 |
| `shrike patch diff <run-id> <finding-id>` | — | 查看指定漏洞的最小 Diff、单测日志与盲审意见 |
| `shrike patch apply <run-id> <finding-id>` | `[--dry-run]` | 将已通过盲审（`PatchApproved`）的 Diff 应用到当前工作区 |

### 7.2 `shrike audit` 核心参数

| 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `-t, --target <target>` | 需要本地目录 | 可重复指定，单独提供 URL 不能替代源码目录 |
| `--brief <path>` | — | 注入已人工确认的 `AuditBrief`（跳过 Stage 1 自动推断或仅作增量核验） |
| `--entry <spec>` | — | 按单元 ID 或文件、符号等字段匹配，不解析完整调用链表达式 |
| `--scope <mode>` | `auto` | 支持 `auto`、`diff`、`full`。仅显式 `diff` 进入 Git 差异过滤 |
| `--diff-base <ref>` | `HEAD` | Git 差异比较的基准 |
| `--mode <depth>` | `deep` | `quick` / `standard` / `deep` |
| `--verify <mode>` | `static-only` | 基线 CLI 支持 `auto`、`dynamic`、`static-only`，与配置模板中的默认值存在差异 |
| `--patch` | `false` | 审计结束后自动在独立 Git Worktree 生成 Patch 并执行异构盲审 |
| `--max-budget <usd>` | `budget.maxUsd` | 按量计费预算，基线不保证跨调用累计 |
| `-n, --non-interactive` | `false` | Headless CI 模式（无交互提示，完成后自动退出） |
| `--fail-on <severity>` | `high` | Headless 模式下命中达到或高于该严重度（`high` / `medium`）的缺陷时返回退出码 `2` |
| `--format <list>` | `md,json` | 报告格式组合：`md`、`json`、`sarif` |
| `--config <path>` | 见[查找顺序](../packages/router/src/config-loader.ts) | 显式路径优先，其次为项目配置、用户配置和当前目录的示例文件 |

### 7.3 标准退出码（Exit Codes）

| 退出码 | 含义 | 适用场景 |
| :--- | :--- | :--- |
| `0` | 成功完成，且无命中 `--fail-on` 阈值的缺陷 | 正常审计或 CI 门禁通过 |
| `1` | 命令失败 | 检查参数、依赖和错误日志 |
| `2` | 非交互审计命中严重度阈值 | 阻断合并 |

> [!WARNING]
> 在基线版本中，部分任务失败时整体仍可能返回 0，`resume` 也不会重新判断严重度。请同时核对任务状态和报告。[开发版变更](plan.md)另行记录了新增退出码和门禁修复。

---

## 8. 实施进度

[实施计划](plan.md)按优先级记录运行可靠性、模块拆分、性能指标和产品化工作，并列出本地测试与远端验证的区别。
