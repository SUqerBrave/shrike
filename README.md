# Shrike

CLI-First 的防御性白盒代码审计与动态验证框架（TypeScript Control Plane + Rust 加速层 + OMP 风格多模型路由）。

> **新手请先阅读：[完整使用指南 (docs/user-guide.md)](./docs/user-guide.md)** · **全屏交互界面：[TUI 与 WebUI 路线 (docs/tui-and-webui.md)](./docs/tui-and-webui.md)**

## 设计文档

- [docs/user-guide.md](./docs/user-guide.md) — 安装、交互式配置（`shrike models`）、常见模型接入与实战流程
- [docs/tui-and-webui.md](./docs/tui-and-webui.md) — Strix + OMP 风格全屏 TUI、事件总线与后续 WebUI 路线
- [docs/architecture.md](./docs/architecture.md) — 总体架构、6 阶段流水线、状态机、落盘契约与 CLI 规范
- [docs/model-router.md](./docs/model-router.md) — OMP 风格 7 角色 `modelRoles`、`policyZone` 硬隔离与 DeepSeek `TurnGuard`
- [docs/sandbox-protocol.md](./docs/sandbox-protocol.md) — Strix vs Shannon 沙箱对比、容器三阶段双层构建、`shrike-proxy` 与三模验证
- [docs/mcp-tools-contract.md](./docs/mcp-tools-contract.md) — MCP 工具矩阵、`shrike-guard` 核验与 Prompt 1 / Prompt 2 模板
- [benchmarks/README.md](./benchmarks/README.md) — 评测 Harness、内置黄金回归集与对比报表
- [config.example.yml](./config.example.yml) — 完整配置模板

## 快速开始

```bash
bun install
cargo build --workspace --offline

# 安装全局 shrike 命令到 ~/.local/bin（之后可在任意目录直接运行 shrike）
bun run install:local

# 初始化并进入 OMP 风格交互式模型/角色配置器
bun run shrike init -i
# 或随时打开配置器
bun run shrike models

# 环境与 7 角色路由检测
bun run shrike doctor
bun run shrike router test --config ./config.example.yml

# 静态测绘 AuditBrief（Prompt 2 §1）
bun run shrike brief ./tests/fixtures/vuln-shop --offline --out /tmp/audit-brief.md

# 完整审计（默认分级路由，--force-deep 强制全量深审） / 动态验证 / 隔离 Patch 加固
bun run shrike audit -t ./my-repo -t https://staging.internal --verify auto --patch -n --fail-on high --format md,json,sarif

# 运行黄金集评测与生成对比报表
bun run shrike bench list --suite golden
bun run shrike bench run --suite golden --label static-v1 --engine static-baseline

# 人工确认外部前置条件并增量重判
bun run shrike confirm <run-id>

# 只读查看最近一次运行的阶段耗时、采样内存、费用与任务完成率
bun run shrike stats --json

# 继续已有运行，继承原门禁及累计费用
bun run shrike resume [run-id]

# 查看与合入通过异构盲审的安全补丁
bun run shrike patch list <run-id>
bun run shrike patch diff <run-id> <finding-id>
bun run shrike patch apply <run-id> <finding-id> --dry-run
```

## 任务数量与并发

默认最多同时运行 5 个工作 Agent。TUI 左栏分别显示运行中的工作 Agent 数和累计注册的任务数，根协调器单独显示。新建扫描时，审计阶段的时间线会列出初始任务数。恢复已有扫描会继续使用原任务队列。

默认情况下，超过 24 个入口时按文件分组，每批最多列出 40 个入口，超出部分另起一批。分组不限制任务总量。deep 模式下，每个深审单元会创建 3 到 4 个专项任务。可用 `--mode quick` 合并专项任务，检查深度会相应降低。

```yaml
budget:
  maxConcurrentAgents: 5
  maxLlmAttemptsPerRun: null
  maxUsd: null
dispatch:
  maxAuditUnits: null
  maxDynamicTasksPerRun: null
```

上述 `null` 表示默认不设置本地总量上限，费用可在 Provider 侧管理。已有配置显式指定的限额仍然生效。会话发送尝试次数包含重试，随运行保存到 `run.json` 的 `llmAttempts`，与 Provider 实际计费的请求数可能不同。

## 测试

```bash
cargo test --workspace --offline
bun run typecheck
bun run test
bun run bench:store
```
