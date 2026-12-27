# Shrike TUI（OMP 风格交互设计）与 WebUI 演进路线

[基线版本](https://github.com/SUqerBrave/shrike/tree/9368078)提供 CLI 和全屏 TUI。界面通过 [ShrikeEventBus](../packages/core/src/events.ts) 接收运行事件，并读取本地运行记录。WebUI、`shrike serve` 和远程订阅接口仍在规划中。

---

## 1. 交互设计原则（对齐 `oh-my-pi`）

`@shrike/tui` 的主要交互如下。

1. **Always-Focused Composer（始终聚焦底部输入框 `❯`）**：
   - 启动即输入，无须先按 `/` 切模式，也不会被单字母快捷键误吞输入。
   - 输入 `/` 自动在输入框上方弹出 **实时模糊筛选的命令补全浮层**（`↑/↓` 选择、`Tab` 补全、`Enter` 执行）。
   - 基线中，`Ctrl+C` 优先关闭浮层，其次清空草稿，输入框为空时退出。`Ctrl+D` 直接退出。
2. **Welcome Card + 可滚动 Transcript**：
   - 顶部紧凑圆角欢迎卡（显示 `cwd`、`deep` / `triage` / `sandbox` 当前模型与快捷键提示）。
   - 中间为自然流动的可滚动消息流（`PageUp` / `PageDown` 翻页），实时展示审计阶段、路由分级、工具调用、缺陷卡片、体检报告与系统通知。
3. **动态 Dock HUD（运行期按需出现）**：
   - 空闲时完全隐藏，保持屏幕极简；仅在审计或评测运行期间出现在输入框上方（动画 Spinner + 阶段 + 活跃 Agent + 发现缺陷数 + 耗时）。
4. **居中悬浮 Overlays（`Esc` 秒回输入框）**：
   - **`Ctrl+P` / `/models` — Model Hub 悬浮窗**（`Tab` 切换 4 个子视图；非 Requests 视图也可用 `←/→`）：
     - **`Roles (7)`**：`↑/↓` 选角色、`Enter` 打开 **可模糊搜索 + 支持直接输入 `<provider>/<model>` 的同域选择器**、`e` 切换 `effort`、`t` 实测连通、`s` 校验 PolicyZone 并保存。
     - **`Providers`**：实时显示 `AUTH:STORED` / `AUTH:OAUTH` / `ENV` / `CLI` / `UNAUTH` 状态；`l` 打开登录向导、`x` 注销已存凭据、`Enter` 内联修改字段（`baseUrl` / `apiKeyEnv` / `command`）、`a` 直接新增本地 `openai_compat` Provider。
     - **`Presets (4)`**：一键应用 `hybrid-byos` / `direct-api` / `max-quality` / `budget-saver`。
     - **`Requests`**：查看 HTTP/retry/额度统计；`↑/↓` 选择设置，`←/→` 调整，`PgUp/PgDn` 滚动统计，`s` 保存。Agent/PoC 上限在**下次审计**生效；每 Provider 在途请求限制与 retry/fallback 策略由当前运行的**后续请求和恢复决策**读取。选择配额组即可调整 off / fixed / adaptive、RPM、TPM 和突发容量，修改后重新计算排队请求。面板显示 daemon 状态、近一分钟的请求数与 Token 用量、有效 RPM、排队 P50/P95、429、重试和冷却倒计时。分组方式见 [模型路由](model-router.md)。
   - **`Ctrl+O` / `/findings` — 缺陷与前置条件确认窗**（`p` 设为 `protected` / `u` 设为 `unprotected`）。
   - **`Ctrl+B` / `/bench` — 评测中心**（`r` 直接实跑 `golden-appsec` `static-baseline`）。
   - **`Ctrl+G` / `/agents` — 实时 Agent 拓扑树**。
5. **无闪烁同步渲染**：每帧包裹 DEC 同步输出序列 `\x1b[?2026h ... \x1b[?2026l`。

---

## 2. 启动方式与斜杠命令

```bash
shrike                              # 交互式终端直接启动 OMP 风格全屏 TUI
shrike tui --tab models             # 启动时直接打开 Model Hub 悬浮窗
shrike tui -t ./my-repo             # 指定目标工作目录
```

| 斜杠命令 | 快捷键 | 说明 |
| :--- | :---: | :--- |
| `/audit [path] [--deep]` | — | 启动白盒审计（`--deep` 跳过分诊层直入 `auditor_deep`） |
| `/login [provider]` | `l`（Providers 内） | 打开 Provider 登录向导（区域/协议选择、掩码输入、`/models` 验活，存 `~/.shrike/auth.db`） |
| `/logout [provider]` | `x`（Providers 内） | 注销已保存的 Provider 凭据 |
| `/pause` | `Ctrl+Z` | 保存并暂停当前会话视图，后台任务继续 |
| `/resume [ID]` | — | 返回实时视图或打开历史会话 |
| `/sessions [搜索词]` | — | 按名称或 ID 搜索会话和运行日志 |
| `/brief [path]` | — | 显示生成简报的命令提示 |
| `/models` | `Ctrl+P` | 打开 Model Hub（Roles / Providers / Presets / Requests） |
| `/requests` | — | 查看请求统计并调整 Provider 限流、重试与恢复策略；`s` 保存 |
| `/discover [provider]` | `r`（Model Hub 内） | 实时调用各 Provider `/models`（或 Anthropic `/v1/models`）拉取真实可用模型并缓存至 `~/.shrike/model-cache.json` |
| `/findings` | `Ctrl+O` | 打开缺陷详情与前置条件确认窗 |
| `/bench [run]` | `Ctrl+B` | 打开评测汇总（加 `run` 立即运行 `static-baseline`） |
| `/agents` | `Ctrl+G` | 打开实时多 Agent 拓扑图 |
| `/doctor` | — | 在消息流输出 Bun / Rust 引擎 / 扫描器 / PolicyZone 体检报告 |
| `/preset <name>` | — | 一键应用 4 套预设之一 |
| `/set <role> <ref> [effort]` | — | 修改角色主模型（硬拦截跨 PolicyZone） |
| `/save` | `s`（Model Hub 内） | 校验 PolicyZone 并原子保存配置 |
| `/clear` | `Ctrl+L` | 清空消息流（保留 Welcome 卡片） |
| `/help` | — | 查看全部命令 |
| `/quit` | `Ctrl+D` | 退出并恢复终端 |

### 会话视图与运行状态

`/pause` 和 `/resume` 操作的是视图与草稿。独立 CLI 命令 `shrike resume` 处理磁盘中的运行记录。打开历史会话不会重新执行历史工具调用。会话文件由 [sessions.ts](../packages/tui/src/sessions.ts) 管理，按项目保存在 `~/.shrike/sessions/` 下。

[开发版变更](plan.md)增加了 `/cancel`。基线用户请以界面中的 `/help` 为准。

---

## 3. 共享事件总线架构（TUI + 未来 WebUI）

```mermaid
flowchart LR
    Core["@shrike/core<br/>(audit-orchestrator / coordinator / agent-loop)"] --> Bus["ShrikeEventBus<br/>(单调 seq + Ring Buffer)"]
    Bus --> Persist["RunStore<br/>state/events.jsonl (NDJSON)"]
    Bus --> TUI["@shrike/tui<br/>(进程内订阅 · 零网络开销)"]
    Bus --> Server["未来: @shrike/server<br/>(shrike serve · HTTP + WS/SSE)"]
    Persist --> Server
    Server --> WebUI["未来: apps/web<br/>(React + Vite + Tailwind)"]
```

| 阶段 | 模块 | 核心内容 |
| :--- | :--- | :--- |
| **Phase 1（已完成）** | `@shrike/core` + `@shrike/store` + `@shrike/tui` | `ShrikeEventBus`、`state/events.jsonl`、OMP 风格全屏 TUI（Always-Focused Composer + Overlays） |
| **Phase 2（规划）** | `packages/server`（`shrike serve --port 4317`） | `Bun.serve` REST API + WebSocket `/ws/runs/:id` 实时推送与 `seq` 断点回放 |
| **Phase 3（规划）** | `apps/web`（React + Vite + Tailwind） | 可视化 Agent DAG、Model Router Studio、双栏 Patch Diff 审阅器与评测趋势图表 |
