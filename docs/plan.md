# Shrike 动态调查与验证派发设计（Follow-up Dispatch）

2026-12-28 · 已完成（Phase 1–4 实现与验证通过）

## 目标

在安全审计过程中，无论是**调查阶段（`auditor_deep` / `sast_triage`）**还是**验证阶段（`poc_verifier`）**，只要 Agent 发现值得独立追查的新线索或可验证的漏洞假设，都能**立即通过统一闸门派发新的子 Agent 并行执行**，并在 TUI 中清晰呈现完整的委派关系、证据状态和待办线索。

核心原则：**把「提出线索（Proposal）」和「启动子 Agent（Spawn）」彻底解耦**。Agent 只负责结构化声明“发现了什么、为什么值得查/验证、证据在哪”，由中心调度闸门统一决定：去重合并、立即派发、排队等待，还是因预算/深度限制降级记录为 `needs_follow_up`。

---

## 当前基础与改造点

| 组件 | 现有行为 | 本方案改造 |
| --- | --- | --- |
| [TaskScheduler](../packages/core/src/task-scheduler.ts) | 执行器**返回后**才读取 `followUpTasks`，队列空即退出 worker | 支持**运行中实时入队（`enqueueLive`）**与条件唤醒；只要仍有在途任务或待处理任务就不退出 |
| [AgentCoordinator](../packages/core/src/coordinator.ts) | 支持 `parentId`，但调度器目前统一挂在 `root` 下 | 透传真实发起者 `parentId` 与 `depth`，在 TUI 展示真实委派树 |
| [RunStore](../packages/store/src/run-store.ts) | 按 `task_id` 粗暴去重（`INSERT OR IGNORE`），已有 `agent_checkpoints` | 增加语义去重键 `dedupe_key` 与来源列表 `sources_json`；派生任务复用同一套 checkpoint/resume 机制 |
| [RunControl](../packages/core/src/run-control.ts) | 共享累计预算、暂停、取消状态 | 增加派生任务并发与总量计数，支持“主 Agent 结束但仍有在途子任务”时的收尾等待 |
| [worker-stage.ts](../packages/core/src/worker-stage.ts) / [verify-stage.ts](../packages/core/src/verify-stage.ts) | 仅支持 `escalate_to_deep`；`poc_verifier` 需等 Stage 3 全部结束才批量启动 | 统一接入动态派发闸门；`StaticConfirmed` finding 可**流式触发**验证任务 |

---

## 总体架构

```mermaid
flowchart LR
    A["调查 Agent (auditor_deep / sast_triage)"] -->|"request_investigation / request_verification"| G["Dispatch Gate (统一派发闸门)"]
    V["验证 Agent (poc_verifier)"] -->|"request_investigation (新绕过/新攻击面)"| G
    S["submit_finding (StaticConfirmed)"] -->|"自动投递 verification"| G
    G --> D{"语义去重 & 已有结论?"}
    D -->|"已有/进行中"| M["合并来源 (linked_sources)"]
    D -->|"超出深度/预算/已取消"| F["记录 needs_follow_up (保留线索)"]
    D -->|"通过"| Q["TaskScheduler (实时入队)"]
    Q --> W1["Follow-up 调查 Agent (auditor_deep)"]
    Q --> W2["动态验证 Agent (poc_verifier)"]
```

### 两个窄而清晰的一等工具

不开放任意 `spawn_agent` 自由口子，只提供职责明确的审计原语：

#### 1. `request_investigation`（派发新一轮安全调查）
- **适用场景**：
  - 调查中发现关联但独立的新入口、越权分支、共享状态竞态、隐蔽 sink。
  - 验证（PoC）过程中发现新绕过链路、二级攻击面或前置防御漏洞。
- **输入**：
  - `targetRef`：`file:line` 或 `unitId` / 接口路由
  - `riskArea`：`business_logic | authnz | race_condition | injection | ssrf | path_traversal | other`
  - `hypothesis`：具体可证伪的调查假设（一句话）
  - `evidenceRefs`：支撑该线索的已读代码/响应证据
  - `priority`：`high | medium | low`
- **目标角色**：`auditor_deep`（默认只读工作区）

#### 2. `request_verification`（派发动态验证 / PoC）
- **适用场景**：
  - 调查中刚提交了不依赖人工前置条件的 `StaticConfirmed` / `QueuedForPoC` finding（也可由 `submit_finding` 自动触发）。
  - 已有某个具体假设需要尽快在沙箱/测试里做动态验证。
- **输入**：
  - `findingId`（可选，关联既有 finding）
  - `targetRef` & `hypothesis`
  - `strategy`：`live_target | container_boot | harness_test`
  - `expectedOutcome`：什么观测结果算验证成功/证伪
- **目标角色**：`poc_verifier`

---

## Dispatch Gate 决策表

每次收到 `request_investigation` / `request_verification` 或自动验证触发时，按以下顺序裁决并立即返回结构化回执（发起者**无需阻塞等待**子任务完成）：

| 情况 | 裁决状态 | 行为与持久化 |
| --- | --- | --- |
| 已有完成结论（同一版本、同一假设） | `already_covered` | 返回已有 finding / `ruled_out` 引用，不重复派发 |
| 队列中或运行中已有等价任务 | `merged` | 将本次 `callerAgentId` 和 `evidenceRefs` 追加到原任务的 `sources` |
| 深度 ≥ `maxDelegationDepth` | `deferred` | 写入 `needs_follow_up`（附原因 `depth_limit`），保留完整线索供人工接管 |
| 动态派生总量 ≥ `maxDynamicTasksPerRun` 或预算不足 | `deferred` | 写入 `needs_follow_up`（附原因 `budget_limit`） |
| Run 已暂停 / 已取消 | `deferred` | 不启动新任务；暂停恢复后可继续调度排队项 |
| 条件全部满足、有并发槽位 | `dispatched` | 立即写入 `task_queue` 并唤醒空闲 worker 执行，挂在发起者 `parentId` 下 |
| 条件满足但并发已满 | `queued` | 按 `priority` 排队等待空闲槽位，发起者继续自身工作 |

---

## 语义去重与防失控约束

1. **语义去重键（`dedupeKey`）**：
   - 调查任务：`inv:<normalized_target>:<riskArea>:<normalized_hypothesis_hash>`
   - 验证任务：`ver:<findingId_or_target>:<strategy>`
   - 相同文件但不同入口/不同参数条件/不同风险域不会误合并。

2. **默认配额（可在 `config.yml` 配置）**：
   ```yaml
   dispatch:
     enabled: true
     maxDelegationDepth: 2          # root(0) -> auditor(1) -> follow-up/verifier(2)
     maxDynamicTasksPerRun: 24      # 单次审计动态派生任务上限（防裂变）
     maxConcurrentVerifiers: 2      # 并行 PoC 验证上限（避免打爆沙箱资源）
     autoVerifyStaticConfirmed: true # submit_finding 达到 StaticConfirmed 时自动入队验证
   ```

3. **优雅收尾与断点续跑兼容**：
   - 每个动态派生任务都是 `task_queue` 中的正规记录，自动复用 `agent_checkpoints`。
   - 若某个派生子 Agent 撞了 `maxTurns` 或中途失败，用户可在 TUI 中直接选中它并执行 `/continue [turns] [提示]`，无需整轮重跑。
   - 若发起者已结束但名下仍有 `queued` / `running` 的子任务，父节点状态显示为 `waiting_children` 直到子任务全部收尾。

---

## TUI 展示草图

沿用现有 `Agents` 分屏树，用真实 `parentId` 缩进展示派发链：

```text
▾ Root Audit Coordinator
  ✓ authnz_auditor@module-crates-server    t32/90  ▲1
    ✓ ver:vuln-0004 (PoC verified)         t14/80
    ⠙ inv:AxScriptRun::bypass              t08/90
  ✓ business_logic_auditor@module-webui    t41/90  ▲2
    ◌ ver:vuln-0006 (queued: sandbox full)
    ✗ inv:ws-auth-race                     t60/90  ← 可选中 /continue
```

右侧详情面板顶部显示该子任务的**来源线索**（谁派发的、`hypothesis`、`dedupe` 合并来源数）和**当前状态**，保持 Findings 列表本身整洁。

---

## 分阶段推进计划

### Phase 1：底层动态调度与真实父子树（已完成）
- [TaskScheduler](../packages/core/src/task-scheduler.ts) 支持 `enqueueLive(task)`、优先级出队（`high` > `medium` > `low`）、空队列但在途任务 > 0 时条件变量唤醒、`maxConcurrentVerifiers` 独立验证槽位上限及 `waiting_children` 父节点生命周期。
- 透传 `parentId`、`depth` 与 `dispatchMeta` 到 [AgentCoordinator](../packages/core/src/coordinator.ts)、[events.ts](../packages/core/src/events.ts) 与 [RunStore](../packages/store/src/run-store.ts)。

### Phase 2：Dispatch Gate 与两个工具（已完成）
- 新增 [DispatchGate](../packages/core/src/dispatch-gate.ts) 实现语义去重（`dedupeKey`）、来源合并（`sources_json`）、`already_covered` / `merged` / `deferred`（`depth_limit`、`budget_limit`、`run_stopped`、`dispatch_disabled`）落盘 `needs_follow_up` 及实时入队。
- 在 [workflow-tools.ts](../packages/mcp-server/src/workflow-tools.ts) 与 [policy.ts](../packages/mcp-server/src/policy.ts) 注册 `request_investigation` 与 `request_verification`；在 [finding-tools.ts](../packages/mcp-server/src/finding-tools.ts) 接入 `submit_finding` 自动验证投递。
- 在 [config.ts](../packages/schema/src/config.ts) 与 [config.example.yml](../config.example.yml) 新增 `dispatch` 配置段。

### Phase 3：TUI 可视化与 `/continue` 联动（已完成）
- 在 [state.ts](../packages/tui/src/state.ts)、[audit-events.ts](../packages/tui/src/audit-events.ts) 与 [renderer.ts](../packages/tui/src/renderer.ts) 渲染真实 `parentId` 树缩进、`◷`（`waiting_children`）、`×N` 合并徽标及右侧来源线索（`from:`、`kind:`、`prio:`、`sources:`、`hypothesis:`）。
- 在 [continue-agent.ts](../packages/core/src/continue-agent.ts) 与 [managed-session.ts](../packages/router/src/managed-session.ts) 打通动态派生子 Agent（含 `poc_verifier`）的 checkpoint 持久化与 `/continue` / `shrike continue` 续跑。
- 新增完整闭环测试 [tests/follow-up-dispatch.test.ts](../tests/follow-up-dispatch.test.ts)。

### Phase 4：基准对比与调优（已完成）
- 新增可复现基准脚本 [scripts/bench-dispatch.ts](../scripts/bench-dispatch.ts)（`bun run bench:dispatch`），实测对比结果：

| 模式 | 总耗时 (ms) | 首次验证 TTV (ms) | 已验证漏洞 | 重复合并/覆盖 | 模拟总成本 | 单已验证结论成本 |
| --- | --- | --- | --- | --- | --- | --- |
| `static_staged` | 196.5 | 194.5 | 1 | 0 / 2 | $0.1250 | $0.1250 |
| `dynamic_dispatch` | 162.8 | 75.6（-61.1%） | 2 | 1 / 4（25%） | $0.1950 | $0.0975（-22.0%） |

### 验证记录（2026-12-28）
- `bun run typecheck`：通过（0 errors）
- `cargo test --workspace --offline --locked`：8 passed, 0 failed
- `bun test tests/follow-up-dispatch.test.ts tests/tool-registry.test.ts tests/container-boot.test.ts`：24 passed, 0 failed（182 assertions）
- `bun run bench:dispatch`：通过
