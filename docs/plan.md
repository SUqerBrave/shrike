# Shrike 实施进度与后续计划

更新于 2026-12-28。本文对照 [GitHub 代码基线 9368078](https://github.com/SUqerBrave/shrike/tree/9368078) 与本地开发版。安装和常用命令见[使用指南](user-guide.md)，系统结构见[架构文档](architecture.md)。

> [!IMPORTANT]
> 本次发布仅更新文档。下文 P0–P2 的“已实现”和测试数据对应本地开发版。尚未提交的文件以仓库相对路径标注，基线中没有这些文件。远端 Linux CI 和定时基准尚未验证。

## 版本差异速查

| 能力 | GitHub 基线 | 本地开发版 |
| --- | --- | --- |
| CLI 和 TUI | 模型配置、审计、会话浏览、评测 | 增加 `stats` 与 TUI `/cancel` |
| 运行状态 | CLI 使用 0、1、2，部分失败可能未反映在退出码中 | 增加部分完成和取消状态，返回 3 或 130 |
| 运行恢复 | 读取历史记录并处理后续阶段 | 任务级恢复依赖持久化记录，不保证还原进程的每个中间状态 |
| 预算与报告 | 按调用计费，各命令的报告字段可能不同 | 记录累计费用、继承门禁、保护历史报告并校验多格式输出 |
| 测试和基准 | Bun 和 Cargo 测试、黄金集 | 新增回归用例、监控与存储基准、CI 工作流配置 |

| 标记 | 含义 |
| --- | --- |
| 已实现 | 当前代码提供该能力，适用范围见对应条目 |
| 部分实现 | 已有可用功能，仍有明确缺口 |
| 待验证 | 已有代码或配置，目标环境中的结果尚未确认 |
| 未实现 | 仍处于规划或建议阶段 |

## 本地开发版架构

| 层次 | 当前能力 | 主要入口 |
| --- | --- | --- |
| 交互与配置 | Bun CLI、全屏 TUI、登录与 Model Hub 子控制器、布局拆分、会话历史 | [CLI](../apps/cli/src/index.ts)、[TUI](../packages/tui/src/controller.ts)、登录控制器（`packages/tui/src/login-controller.ts`）、Model Hub（`packages/tui/src/model-hub-controller.ts`） |
| 业务编排 | 静态基线、审计简报、持久化任务队列、独立调度器、Worker/Verify 阶段模块、报告一致性校验 | [Core](../packages/core/src/audit-orchestrator.ts)、TaskScheduler（`packages/core/src/task-scheduler.ts`）、WorkerStage（`packages/core/src/worker-stage.ts`）、VerifyStage（`packages/core/src/verify-stage.ts`） |
| 模型与资源管理 | 角色路由、策略域、请求重试、限流、跨进程 Provider 配额协调、费用账本 | [Router](../packages/router/src/router.ts)、[路由设计](model-router.md) |
| 工具与执行环境 | 分域工具注册、权限隔离、容器隔离、Git Worktree、流式原生 JSON 桥接 | [工具注册](../packages/mcp-server/src/tools.ts)、[工具契约](mcp-tools-contract.md)、[沙箱协议](sandbox-protocol.md)、[原生桥接](../packages/native/src/index.ts) |
| 数据与评测 | Zod 契约、SQLite、任务队列、JSON/JSONL、Markdown、SARIF、黄金集与端到端基准 | [Schema](../packages/schema/src/audit.ts)、[RunStore](../packages/store/src/run-store.ts)、E2E 基准（`scripts/bench-e2e.ts`） |

## P0 · 运行可靠性

| 状态 | 事项 | 当前行为与剩余工作 |
| --- | --- | --- |
| 已实现 | 执行结果与 CI 退出码 | 结果汇总（`packages/core/src/run-result.ts`）区分完成、部分完成、失败、预算暂停和取消。未完成单元不计入已审计数量，评测器拒绝将未完成的运行当作成功样本。 |
| 已实现 | CLI 参数优先级 | [audit 命令](../apps/cli/src/commands/audit.ts)校验模式、范围、严重度和输出格式。省略 `--verify`、`--fail-on` 时采用配置值，显式参数优先。 |
| 已实现 | 报告统一生成 | 报告服务（`packages/core/src/report-service.ts`）供 audit、resume、confirm 共用。新运行保存格式选择，人工确认保留既有费用和补丁摘要。旧记录缺少格式配置时默认生成三种格式。 |
| 已实现 | 续跑保护 | [resume](../packages/core/src/resume.ts)检查运行状态、任务队列和 Agent 快照。旧记录缺少任务队列且无法证明完成时保留原记录并报错。新审计拒绝复用已有运行 ID。 |
| 已实现 | 中断后的任务级恢复 | TaskScheduler（`packages/core/src/task-scheduler.ts`） 与 SQLite `task_queue` 持久化任务规格与状态。`resumeAuditRun` 支持从失败、暂停、预算耗尽或 `SIGKILL` 中断位置跳过已完成 Worker 并继续执行未完成任务。 |
| 已实现 | 报告可追溯性 | report-service.ts（`packages/core/src/report-service.ts`） 统一写入 `reportVersion`、目标 Git 修订信息（`gitRevision`）与脱敏配置快照（`configSnapshot`），并在 `confirm`/`resume` 后保留；`loadReportJson()` 兼容旧版报告；`verifyReportConsistency()` 校验 `run.json`、SQLite 与多格式报告一致性。 |
| 已实现 | 异常回归 | run-integrity.test.ts（`tests/run-integrity.test.ts`） 已覆盖模型不可用、部分失败重试、断点恢复、预算累计、取消、旧库迁移、报告保留、子进程 `SIGKILL` 中断恢复、只读目录写失败（无孤儿 `.tmp`）及多文件写入撕裂检测。 |

### 退出码与恢复语义

| 审计退出码 | 含义 |
| --- | --- |
| `0` | 完成。非交互模式下未命中严重度阈值。 |
| `1` | 运行失败、配置错误或预算暂停等未完成情况。 |
| `2` | 非交互模式下运行完成，且命中严重度阈值。 |
| `3` | 部分任务未完成，结果只能作为部分证据。 |
| `130` | 审计已取消。 |

运行未完成时优先返回相应错误码。TUI 的 `/pause` 和 `/resume` 用于会话视图，后台任务可继续运行。CLI 的 `shrike resume` 对带有持久化 `task_queue` 与 `audit_plan.json` 的中断运行可跳过已完成 Worker 继续执行剩余阶段；对缺少任务队列的旧运行仅在审计任务全部完成时允许后续处理。事件回放只读取历史记录，不执行历史任务。

## P1 · 模块拆分与运行控制

| 状态 | 事项 | 已交付与剩余工作 |
| --- | --- | --- |
| 已实现 | 增量持久化 | [Coordinator](../packages/core/src/coordinator.ts)按变更节点更新 SQLite，阶段边界和关闭时刷新 `agents.json`。读取优先使用数据库，支持迁移旧版摘要。 |
| 已实现 | 编排层拆分 | 已抽出输入准备（`packages/core/src/audit-inputs.ts`）、任务调度器（`packages/core/src/task-scheduler.ts`）、Worker 阶段（`packages/core/src/worker-stage.ts`）、Verify 阶段（`packages/core/src/verify-stage.ts`）、运行控制、状态汇总、日志和报告服务；`audit-orchestrator.ts` 与 `resume.ts` 共用阶段执行模块。 |
| 已实现 | 生命周期与预算 | RunControl（`packages/core/src/run-control.ts`）支持 `initialSpentUsd` 与 `onSpend` 回调，将累计费用持久化到 `run.json` 并在 `resume` 时继承跨调用累计预算；预算超限时立即阻止新任务启动。 |
| 已实现 | 取消与暂停 | CLI Ctrl+C 和 TUI `/cancel` 传递中止信号至模型会话并阻止等待中的任务启动；`RunControl.pause()` 支持 `operator_pause` 标记并与持久化队列配合实现可恢复暂停。 |
| 已实现 | 持久化任务队列与独立调度器 | [RunStore](../packages/store/src/run-store.ts) 新增 `task_queue` 表与 `audit_plan.json` 存取；TaskScheduler（`packages/core/src/task-scheduler.ts`） 独立负责有界并发、动态升级入队、优雅中止与断点续跑。 |
| 已实现 | TUI 解耦 | 已抽出审计事件视图（`packages/tui/src/audit-events.ts`）、登录与退出子控制器（`packages/tui/src/login-controller.ts`）、Model Hub 子控制器（`packages/tui/src/model-hub-controller.ts`）及布局与树形辅助模块（`packages/tui/src/layout.ts`），保持现有命令与快捷键兼容。 |
| 已实现 | 工具注册拆分 | [tools.ts](../packages/mcp-server/src/tools.ts) 拆分为仓库工具（`packages/mcp-server/src/repo-tools.ts`）、缺陷工具（`packages/mcp-server/src/finding-tools.ts`）、工作流工具（`packages/mcp-server/src/workflow-tools.ts`）、记录工具（`packages/mcp-server/src/record-tools.ts`）、沙箱工具（`packages/mcp-server/src/sandbox-tools.ts`）与Worktree 工具（`packages/mcp-server/src/worktree-tools.ts`），并由 tool-registry.test.ts（`tests/tool-registry.test.ts`） 验证 32 项工具及角色权限。 |

## P2 · 性能、统计与回归

| 状态 | 事项 | 已交付与剩余工作 |
| --- | --- | --- |
| 已实现 | 运行统计 | stats 命令（`apps/cli/src/commands/stats.ts`）支持文本和 JSON，汇总阶段耗时、任务完成率、Token、估算/实录费用、控制进程与子进程峰值 RSS 及完整性警告。 |
| 已实现 | 日志读取与续写 | 事件读取器（`packages/store/src/event-log.ts`）分块读取 UTF-8，支持序号游标和异常行计数。续写逻辑（`packages/core/src/run-log.ts`）沿用历史序号，隔离残缺尾行，并在生命周期节点记录内核峰值 RSS 与子进程树 RSS。 |
| 已实现 | 指标完整性 | 统计逻辑（`packages/core/src/run-metrics.ts`）输出 `completeness`（`complete`、`hasStartEvent`、`hasTerminalEvent`、`hasUsageEvents`、`hasChildRssSamples`、`warnings`），标记缺失终止事件、损坏行、序号缺口与 `spentUsd` 费用偏差，并区分控制进程峰值与子进程峰值 RSS。 |
| 已实现 | 原生数据传输 | [原生桥接](../packages/native/src/index.ts)统一 `shrike-indexer` 与 `shrike-guard` 的 JSON 进程通道，采用流式 `Response.json()` 解析与有界 `stderr` 排空，并提供 `runNativeIndexerWithStats()` 输出字节量、耗时与内存统计。 |
| 已实现 | 存储性能基准 | 基准脚本（`scripts/bench-run-store.ts`）检查写入次数、事件总数、完成数及序号连续性，输出耗时与进程峰值 RSS。 |
| 已实现 | 大型仓库端到端基准 | 端到端基准脚本（`scripts/bench-e2e.ts`）（`bun run bench:e2e`）支持固定合成仓库或自定义目标路径的重复测量，输出中位数、P95、控制进程与子进程峰值内存范围、历史快照归档及基线回归阈值校验（`--baseline` / `--max-regression-pct`）。 |
| 待验证 | 远端自动化回归 | GitHub Actions（`.github/workflows/regression.yml`）已配置 push、PR 和手动触发，覆盖 Rust 构建与测试、类型检查、Bun 测试及存储基准。远端 Linux 运行结果尚未确认。 |
| 待验证 | 定期趋势分析 | 已新增 定时基准工作流（`.github/workflows/scheduled-bench.yml`）（每周定时与手动触发），结合 `bench:e2e` 的 `--baseline` / `--history-dir` 归档历史快照并检查回归阈值；远端定时执行结果待确认。 |

## P3 · 产品化待办

| 状态 | 事项 | 当前基础与缺口 |
| --- | --- | --- |
| 未实现 | WebUI 与服务端 | 已有事件总线和本地日志，`shrike serve`、Web 服务与浏览器界面仍在[路线图](tui-and-webui.md)中。 |
| 部分实现 | 多项目运行管理 | 可指定运行目录、查看会话和历史运行，缺少统一的跨项目索引及管理界面。 |
| 部分实现 | 历史报告比较 | 已支持 benchmark 对比，普通审计报告之间的差异视图尚未实现。 |
| 未实现 | 版本管理 | 报告已具备 `reportVersion`，仍缺少统一的配置、Prompt、报告版本策略及跨版本兼容性测试。 |
| 部分实现 | 安装与发行 | 已有本地安装脚本，仍依赖 Bun 和原生程序。独立发行包及跨平台安装验证待完成。 |

## 代码审查修复记录

| 项目 | 已实施的行为与边界 |
| --- | --- |
| 配置脱敏 | 对新快照和重新落盘的历史快照使用字段白名单。Provider 地址仅保存 HTTP(S) 源，不含账户、密码、路径、查询参数或片段。未批量改写已有文件。 |
| CI 门禁 | audit 和 resume 共享严重度判断。持久化交互模式及阈值，旧记录缺少模式时按非交互处理。已排除的结果不触发门禁。 |
| 累计预算 | 收到按量费用后同步更新 SQLite 与 `run.json`。续跑继承已记费用与上限，`--max-budget` 指定新的累计上限。并发请求或尚未上报的费用仍可能导致偏差。 |
| 一致性 | audit、resume、confirm 在返回成功前校验运行记录与所选格式。JSON 比较记录内容，当前版 Markdown 和 SARIF 与重新渲染的内容比较。多文件写入仍是各自原子替换，不提供跨文件事务。 |
| 损坏保护 | 重写前检查历史 JSON，解析失败、结构异常、版本不支持或运行 ID 不符时停止并保留原文件。 |
| 采样开销 | 子进程 RSS 改为异步采样，每次运行最多每秒发起一次，不并发采样。下一条事件记录结果，短时进程的峰值可能漏采。 |

新增回归见报告与门禁保护测试（`tests/report-safeguards.test.ts`）。强制中断测试（`tests/run-integrity.test.ts`）核对费用在 SQLite 和 `run.json` 中的持久化结果。

### 监控对照基准

`bun run bench:monitor` 在本机交替运行 7 轮，每轮写入 2,000 条阶段事件。关闭子进程采样的中位耗时为 40.29 ms，开启后为 41.36 ms。两组均保留控制进程采样与日志写入，仅比较子进程采样开销。此结果不代表端到端耗时变化。

## 验证记录

以下为 2026-12-27 开发工作区的本地结果。涉及本机端口和跨进程通信的测试在允许这些操作的环境中执行。

| 验证项 | 结果 |
| --- | --- |
| TypeScript 类型检查 | 通过 |
| Bun 测试 | 18 个文件，145 项通过，0 项失败，1,164 次断言 |
| Rust 工作区测试 | 8 项通过，0 项失败 |
| Git 差异空白检查 | 通过 |

重点回归用例见运行完整性测试（`tests/run-integrity.test.ts`）、可观测性测试（`tests/run-observability.test.ts`）、工具注册测试（`tests/tool-registry.test.ts`）和 [TUI 测试](../tests/tui.test.ts)。

### 合成存储基准

| 任务数 | 额外事件 | SQLite 变更 | 事件总数 | 任务写入 | 额外事件追加 | 回放 | 进程峰值 RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 10,000 | 3,000 | 13,000 | 112 ms | 229 ms | 7 ms | 37,296 KiB |
| 5,000 | 100,000 | 15,000 | 115,000 | 757 ms | 3,061 ms | 49 ms | 53,248 KiB |

每个合成任务产生等待、运行、完成三次状态变化。数据为本机测量，适合核对写入规模和事件完整性，耗时不作为跨机器验收阈值。

### 端到端重复基准（`bun run bench:e2e --runs 3 --files 400`）

| 指标 | 最小值 | 中位数 | P95 | 最大值 |
| --- | ---: | ---: | ---: | ---: |
| 端到端总耗时 | 271 ms | 272 ms | 287 ms | 287 ms |
| 原生索引耗时（400 单元 / 252,343 B） | 124 ms | 125 ms | 128 ms | 128 ms |
| 编排+落盘+报告校验耗时 | 19 ms | 22 ms | 27 ms | 27 ms |
| 控制进程峰值 RSS | 22.39 MiB | 24.88 MiB | 26.13 MiB | 26.13 MiB |
| 索引子进程峰值 RSS | 5.38 MiB | 5.39 MiB | 5.41 MiB | 5.41 MiB |

3 轮重复执行均通过报告跨文件一致性校验与指标完整性校验。

### 本地复核（需要开发版源码）

安装依赖并完成 Rust 构建后，在仓库根目录运行以下命令。

```bash
bun run typecheck
cargo test --workspace --offline --locked
bun run test
bun run bench:store --workers 5000 --events 100000
bun run bench:monitor
bun run bench:e2e --runs 3 --files 400
git diff --check
```

已有运行记录时，可用 `bun run shrike stats --json` 查看最近一次运行的统计信息与完整性检查结果。

## 下一轮建议与验收条件

1. **验证远端 CI 与定时基准。** 在干净的 Linux runner 完成 `regression.yml` 与 `scheduled-bench.yml` 首次运行，记录依赖版本、历史快照归档与回归告警效果。
2. **推进 P3 产品化事项。** 按需启动 WebUI/服务端（`shrike serve`）、跨项目运行索引、审计报告差异视图及跨平台独立发行包。
