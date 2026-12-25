# Shrike

CLI-First 的防御性白盒代码审计与动态验证框架（TypeScript Control Plane + Rust 加速层 + OMP 风格多模型路由）。

## 设计文档

- [docs/architecture.md](./docs/architecture.md) — 总体架构、6 阶段流水线、状态机、落盘契约与 CLI 规范
- [docs/model-router.md](./docs/model-router.md) — OMP 风格 `modelRoles`、`policyZone` 硬隔离与 DeepSeek `TurnGuard`
- [docs/sandbox-protocol.md](./docs/sandbox-protocol.md) — Strix vs Shannon 沙箱对比、容器三阶段双层构建、`shrike-proxy` 与三模验证
- [docs/mcp-tools-contract.md](./docs/mcp-tools-contract.md) — MCP 工具矩阵、`shrike-guard` 核验与 Prompt 1 / Prompt 2 模板
- [config.example.yml](./config.example.yml) — 完整配置模板

## 快速开始

```bash
bun install
cargo build --workspace --offline

# 环境与路由检测
bun run shrike init
bun run shrike doctor
bun run shrike router test --config ./config.example.yml

# 静态测绘 AuditBrief（Prompt 2 §1）
bun run shrike brief ./tests/fixtures/vuln-shop --offline --out /tmp/audit-brief.md

# 完整审计 / 动态验证 / 隔离 Patch 加固
bun run shrike audit -t ./my-repo -t https://staging.internal --verify auto --patch -n --fail-on high --format md,json,sarif

# 人工确认外部前置条件并增量重判
bun run shrike confirm <run-id>

# 断点续跑
bun run shrike resume [run-id]

# 查看与合入通过异构盲审的安全补丁
bun run shrike patch list <run-id>
bun run shrike patch diff <run-id> <finding-id>
bun run shrike patch apply <run-id> <finding-id> --dry-run
```

## 测试

```bash
cargo test --workspace --offline
bun run typecheck
bun test
```
