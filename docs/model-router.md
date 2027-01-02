# OMP 风格 LLM Model Router 与多运行时规范

> 返回总览：[architecture.md](./architecture.md) · 使用指南：[user-guide.md](./user-guide.md) · 相关配置：[config.example.yml](../config.example.yml) · 工具契约：[mcp-tools-contract.md](./mcp-tools-contract.md)

## 1. 设计动机

配置字段见 [config.example.yml](../config.example.yml) 和 [Zod 配置定义](../packages/schema/src/config.ts)。模型名为示例，具体可用性取决于本机配置和账户。`shrike router test` 默认检查本地路由，显式添加 `--live` 才会向服务发起探测。

Strix 的多模型策略强制所有子 Agent 与主模型位于同一 Provider 下，难以兼顾以下两个核心诉求：

1. **成本与能力分层**：跨文件业务逻辑推理、状态机建模与最小安全 Patch 需要前沿闭源强模型（或复用工程师已有的 BYOS 订阅 CLI）；语义去重、日志摘要等辅助任务只需低成本快模型。
2. **合规与验证解耦**：防御性白盒审计必须在闭源模型的安全绿区运行；隔离沙箱中的动态 PoC 验证与并发重放交给自托管开源无审查模型（如 `deepseek-flash-1214`）。

Shrike 借鉴 **OMP (`oh-my-pi`)** 的 `modelRoles` 抽象，将「**逻辑角色（Role）**」、「**安全策略域（PolicyZone）**」与「**底层运行时（AgentRuntime）**」三层彻底解耦：**所有业务 Agent 代码禁止硬编码任何模型名称，只声明所需 Role**。

---

## 2. 逻辑角色矩阵（7 角色 `modelRoles`）

| Role | 所属阶段与核心职责 | 推荐模型形态 | 默认 `effort` | 默认 `policyZone` |
| :--- | :--- | :--- | :--- | :--- |
| `brief_architect` | Stage 1：测绘源码结构，生成/修订对齐 Prompt 2 §1 的 `AuditBrief` | 强闭源中档模型（Claude Sonnet / BYOS） | `medium` | `defensive_frontier` |
| `sast_triage` | Stage 2a：常规低风险路由与外部 SAST/SCA 告警初筛分诊；遇疑难调用 `escalate_to_deep` | 自托管 Flash 模型或轻量云端快模型（Haiku） | `low` | `fast_utility` |
| `auditor_deep` | Stage 2b：跨文件业务逻辑、AuthN/AuthZ、并发竞态深审 + 反证自证（Prompt 1） | 强闭源推理模型（Claude Opus/Sonnet / GPT-5.x / Codex） | `high` | `defensive_frontier` |
| `poc_verifier` | Stage 3.5：隔离沙箱动态 PoC 验证、并发竞态触发与状态核验 | 自托管开源无审查模型（`local_deepseek/deepseek-flash-1214`） | `medium` | `sandbox_verifier` |
| `patch_author` | Stage 4a：在独立 Git Worktree 编写最小安全 Patch 与回归单测 | 强闭源 Coding 模型（Codex / Claude Code BYOS） | `high` | `defensive_frontier` |
| `patch_reviewer` | Stage 4b：`inherit_context=false` 无上下文独立盲审 Diff | **异构**强闭源模型（与 `patch_author` 尽量不同厂商，消除同源盲区） | `high` | `defensive_frontier` |
| `smol` | 语义去重、覆盖率条目归档、前置条件聚类、超长日志摘要 | 自托管 Flash 模型或轻量级闭源快模型 | `low` | `fast_utility` |

### 2.1 确定性分级门控（`classifyAuditUnitTier`）与自动升级

- **直入 `auditor_deep`**：命中 `potential_unlocked_write` / `shared_state_sibling_writers` / `missing_or_unlinked_middleware`、存在共享资源兄弟写路径、深层跨文件写操作（`sinks > 0 && callees >= 2`）、命中敏感业务或鉴权路由关键词，或存在 `high`/`critical` 静态告警，或用户显式传入 `--force-deep`。
- **先走 `sast_triage`**：常规表面单元先由低成本模型分诊；若发现隐藏业务逻辑/鉴权/竞态风险，调用 **`escalate_to_deep`** 工具即刻切换并触发 `auditor_deep` 跟进深审。

### 2.2 OMP 风格交互式配置（`shrike models`）

运行 `shrike init -i` 或 `shrike models`（别名 `shrike config`）即可在终端交互式配置 7 个角色的主模型、`effort`、同域 Fallback 链、Provider 端点，或一键切换 `hybrid-byos` / `direct-api` / `max-quality` / `budget-saver` 四套预设方案。每次保存前都会强制执行 `ShrikeConfigSchema` + `validatePolicyZoneIsolation()` 校验并原子落盘。

---

## 3. PolicyZone 硬隔离机制（核心安全规则）

### 3.1 三个策略域定义

| PolicyZone | 语义与工具边界 | 允许的 Provider 类型 |
| :--- | :--- | :--- |
| `defensive_frontier` | 仅限防御性白盒分析、假设建模、Patch 编写与盲审；**严禁**接收原始动态攻击脚本 | 云端闭源 API（Direct API）与本地 BYOS 订阅 CLI（Claude Code / Codex / Gemini CLI） |
| `sandbox_verifier` | 专用于隔离沙箱内的动态 PoC 验证、代理重放与并发竞态触发 | **仅限**自托管/私有部署开源推理端点（vLLM / SGLang / LiteLLM 本地网关） |
| `fast_utility` | 无敏感执行权限的纯文本归类、去重、聚类与摘要任务 | 任意已显式授权的低延迟模型（默认优先本地自托管） |

### 3.2 `strictZoneIsolation: true` 硬约束

> [!IMPORTANT]
> OMP 的原生行为中，若只配置了 `modelRoles.default` 而未显式配置次级 Role，解析器会静默回退到内置的云端模型优先级列表。在安全审计工具中，这会导致沙箱动态验证流量意外发往云端触发拒答或数据外泄，或导致深度审计静默降级为小模型。

Shrike 的 `ModelRouter` 强制执行以下三条不可绕过的隔离规则：

1. **配置校验**。加载时校验角色、Provider 引用和策略域。通过配置校验不代表上游账户可调用该模型。
2. **禁止跨 Zone Fallback**：`retry.fallbackChains` 中列出的每一个备选模型必须归属于与主模型**相同的 `policyZone`**。若配置中出现跨 Zone 回退条目，配置加载器在启动期直接拒绝。
3. **验证域不可用**。同域候选耗尽时，路由层会抛出 `VerifierUnavailableError`。上层负责记录未验证状态，不应把服务不可用解释为验证成功。

```mermaid
flowchart LR
    Role["业务请求: resolveRole(role)"] --> Lookup["读取 modelRoles[role] + fallbackChains[role]"]
    Lookup --> Check{"目标 provider.zone == role.policyZone ?"}
    Check -->|"否"| Reject["启动期直接抛错: PolicyZoneViolation"]
    Check -->|"是"| Probe{"目标模型健康且未超配额?"}
    Probe -->|"是"| Dispatch["返回绑定的 AgentRuntime + TurnGuard"]
    Probe -->|"否"| Next{"同 Zone 内是否还有备选?"}
    Next -->|"是"| Probe
    Next -->|"否 (poc_verifier)"| Graceful["返回 VerifierUnavailable -> 降级为 static_only"]
    Next -->|"否 (其他 Role)"| Fail["返回调用错误，由上层记录状态"]
```

---

## 4. 统一 `AgentRuntime` 抽象接口

[运行时类型](../packages/router/src/types.ts)定义 `SessionSpec`、`AgentSession`、`AgentRuntime` 和 `CostLedgerEntry`。[ModelRouter](../packages/router/src/router.ts) 解析角色并创建会话，调用方通过会话接收事件、取消请求和释放资源。

| 接口 | 作用 |
| --- | --- |
| `AgentRuntime.healthCheck` | 探测指定 Provider 的可用性 |
| `AgentRuntime.spawnSession` | 按会话描述创建运行实例 |
| `AgentSession.send` | 返回异步事件流，包含文本、用量和错误等事件 |
| `AgentSession.cancel`、`close` | 请求停止或结束会话 |

### 4.1 BYOS Harness 模式的只读安全约束

在 `harness_acp` / `harness_jsonrpc` 模式下，Shrike 直接拉起本机已认证的 Coding Agent CLI，并执行三层约束：

1. **挂载 Shrike 内部 MCP Server**：将当前 `PolicyZone` 与阶段允许的工具白名单（如 Stage 2 仅暴露 `get_audit_brief`、`get_call_chain`、`find_sibling_writers`、`record_coverage`、`submit_finding` 等）注入 CLI 会话。
2. **审计阶段禁用写文件与任意 Shell**：Stage 1 / Stage 2 / Stage 4b（盲审）中 `workspaceMode` 强制为 `readonly`，关闭宿主 CLI 内置的 `Edit`、`Write`、`Bash` 等写权限工具。
3. **加固阶段放开受限 Worktree**：仅 Stage 4a（`patch_author`）将 `workspacePath` 指向隔离创建的 Git Worktree，并开启 `worktree_writable`，避免污染主分支工作目录。

---

## 5. 自托管开源模型 `TurnGuard` 中间件栈

自托管推理引擎（vLLM / SGLang 等）运行 `deepseek-flash-1214` 等模型执行长程多轮 Tool-Use（如沙箱动态验证通常需 10~30 轮命令交互）时，存在 5 类高频协议稳定性问题。Shrike 在 `openai_compat` 运行时内置可按 Provider 配置的 `TurnGuard` 中间件栈，对上层业务透明：

| 顺序 | 中间件名称 | 配置开关（`capabilities.*`） | 解决的问题与处理策略 |
| :---: | :--- | :--- | :--- |
| 1 | `ReasoningReplayMiddleware` | `replayReasoningContent` | DeepSeek 等推理模型在多轮 tool-call 间若丢弃 `reasoning_content` 会导致推理连贯性明显下降。按 Provider 策略在请求历史中保留并回放思考链字段 |
| 2 | `ToolCallIdRewriter` | `rewriteToolCallIds` | 部分自托管引擎每轮从 `call_0` 重新编号，导致多轮历史出现重复 ID 进而引发后续请求 400。自动注入轮次前缀（如 `t03_call_0`）并同步维护响应映射 |
| 3 | `ToolArgRepairMiddleware` | `repairMalformedToolJson` | 开源模型偶发漏闭合括号、尾逗号或未转义换行。先执行确定性 JSON 修复；仍无法解析时，**不中断会话**，而是生成清晰格式错误作为 `tool_result` 回传给模型自纠 |
| 4 | `StreamWatchdogMiddleware` | `firstEventTimeoutSec` / `streamIdleTimeoutSec` / `totalTimeoutSec` / `disableStreamingFallback` | 自托管服务高并发下易出现“吐几个 token 后流式卡死”，普通 HTTP timeout 无法捕获。分别监控首字、chunk 间隔与总时长；若流式连续失败且允许降级，自动切 `stream: false` 重放该轮 |
| 5 | `OutputSpillMiddleware` | `maxToolOutputLines` / `maxToolOutputBytes` | 沙箱测试日志或并发抓包易产生数十 KB 输出撑爆上下文。超限文本自动原子落盘至沙箱 `.shrike-spill/<output-id>.txt`，仅向模型返回头尾摘要、总行数与文件路径供按需检索 |

> **单轮工具调用上限**：`TurnGuard` 同时强制限制 `maxToolCallsPerTurn`（默认 `16`），防止开源模型退化时单轮排队数百个重复 tool call 拖垮执行循环。

---

## 6. Prompt Caching、成本账本与暂停恢复

### 6.1 `<cache_point>` 分段渲染（最大化闭源模型缓存命中）
借鉴 Strix 的前缀缓存策略，系统提示词按稳定性从高到低严格分层，并用 `<cache_point>` 标记静态前缀边界（发送前移除标记并转换为对应 Provider 的缓存指令，如 Anthropic `cache_control`）：

1. **稳定前缀（跨 Agent 与跨 Run 共享）**：角色定义、Prompt 1 核心约束、反证闭合纪律、严重度校准规则。
2. **中层前缀（同类型子 Agent 共享）**：专项 Skill（业务逻辑 / AuthNZ / 竞态）。
3. **动态尾部（每次运行/单元变化）**：`AuditBrief` 摘要、当前 `AuditUnit` 调用链、MCP 连接状态。

### 6.2 跨 Provider 多维成本与配额账本
费用由 Provider 的 `billing` 字段决定。账本按角色、Provider 和模型汇总调用次数、输入输出 Token、缓存读写、耗时和估算费用。基线首次审计选择 JSON 格式时可查看 `report.json` 的 `costLedger`。

| 计费方式 | 预算行为 |
| --- | --- |
| `subscription` | 记录用量，不计入按量美元上限 |
| `metered_usd` | 使用上游返回或运行时估算的费用，不等同于供应商账单 |
| `self_hosted` | 不计入按量美元上限 |

轮次受 `budget.maxTurnsPerAgent` 和 `budget.maxTurnsByRole` 控制。基线的 Provider 请求重试与 CLI 续跑相互独立。跨调用累计费用及新版门禁见[开发版说明](plan.md)。

### 6.3 Provider 在途限流、瞬态重试与恢复策略
同一配置目录下的 CLI 与 TUI 进程通过本机 daemon 共享额度。未配置 `rateLimits` 或设置 `mode: off` 时保留原有行为。`maxInFlightRequests` 限制单个 Provider 的在途请求数，`budget.maxConcurrentAgents` 限制单次审计的并行 Agent 数。

例如，若两个 Provider 共用一个上游账号，在各自的 `providers.<id>` 下添加 `rateLimitGroup: team`，再配置以下规则。独立配额直接用 Provider ID 作为规则名。

```yaml
requestLimits:
  maxInFlightRequests:
    anthropic_api: 4
    anthropic_utility: 2
  rateLimits:
    team:
      mode: adaptive
      requestsPerMinute: 60
      tokensPerMinute: 200000
      burst: 3
  maxQueueWaitMs: 120000
```

- **排队**。调度器一次分配并发名额、请求令牌与 Token 预算。组内按入队顺序放行，已达在途上限的 Provider 不阻塞其他有名额的 Provider。取消或超时会移除等待项。`maxQueueWaitMs` 单独限制每次限速排队，设为 0 可关闭该上限。Agent 截止时间及运行时超时仍然有效。排队超时会结束本轮，避免重复排队。
- **速率**。`fixed` 使用连续补充的令牌桶，每分钟补充 `requestsPerMinute` 次，最多积累 `burst` 次（默认 1）。突发流量可能使任意 60 秒窗口内的请求数短时高于 RPM。普通 429 触发组内冷却，优先采用服务端等待提示。剩余请求数与重置时间可进一步拉开发送间隔。余额不足由凭据恢复逻辑处理。
- **自适应**。`adaptive` 默认从 30 RPM 开始，有排队需求并收到健康响应时每 30 秒加 5，最高达到配置值。遇到 429 时减半，最低 5 RPM，始终服从配置上限。同一冷却期只降低一次。连续两次 503 会下调已配置的并发上限，健康 60 秒后逐步恢复。参数见 `requestLimits.adaptive`。
- **Token**。省略 `tokensPerMinute` 时不设本地 TPM 上限。可通过 `ModelRouter` 的 `countInputTokens` 注入模型分词器。默认使用上一轮实际输入量与请求体字节增量估算，首次按每 3 个 UTF-8 字节约 1 Token 估算。输出预留取 `maxOutputTokens` 或 4096。收到 usage 后按实际消耗补扣或返还，没有 usage 时保留预扣。单次估算超过整桶容量时需等到满桶，超额部分从后续补充中扣除。估算与上游实际计量可能存在差异。
- **统计范围**。通过 ModelRouter 发出的 OpenAI 兼容与 Anthropic 模型请求逐次申请额度，包含重试、切换模型和流式降级。外部 Harness 只能按每次调用计量。健康探测、模型发现和其他工具流量不计入。
- **跨进程**。daemon 仅接收调度所需的标识、数值及策略。断开连接会释放在途名额并取消排队，已经消耗的速率额度会保留至令牌补满、冷却结束且最近一分钟的统计过期。daemon 重启后客户端重新登记在途请求，历史计数保存在内存中，重启后会丢失。连接不可用时回退为进程内限流。仅使用在途限制时默认空闲 3 秒退出。

- daemon 默认运行目录为 `$XDG_RUNTIME_DIR/shrike/daemon`（无 XDG 时为 `~/.shrike/daemon`），也可用 `SHRIKE_DAEMON_DIR` 隔离；`SHRIKE_DISABLE_DAEMON=1` 仅保留本进程限流；`SHRIKE_DAEMON_IDLE_EXIT_GRACE_MS` 可调整空闲退出时间（`-1` 为不退出）。
- 可在 TUI `/requests` 中调整 Provider 限流以及 `retry.maxAttemptsPerModel`、`backoffBaseMs`、`backoffMaxMs`、`maxWaitMs` 与 `pauseOnQuotaExhausted`。这些值由后续请求和恢复决策实时读取，不 retroactively 改变已发出的请求。
- **瞬态错误**（429 速率限制、5xx、`streamIdleTimeout`）：使用带 jitter 的指数退避；同时读取 `retry-after-ms`、`retry-after`、`x-ratelimit-reset-ms` 与 `x-ratelimit-reset`，服务端等待提示优先。同一轮内跨凭据、跨模型累计的退避时间将超过 `retry.maxWaitMs` 时先尝试凭据或模型恢复，无法恢复则 fail-fast；设为 0 可取消等待上限。退避等待可由 Session 的 AbortSignal 中断。
- **分层恢复**：同一 turn 内先按策略重试当前模型；账号/配额错误可遍历未使用的同 Provider 凭据；同模型预算耗尽或等待过长时切换同 `policyZone` 的下一个 `fallbackChain` 节点。每个模型单独计算尝试次数，恢复时跳过冷却中的候选模型。API Session 会迁移 user/assistant/tool 历史。已有对话历史时会跳过无法导入历史的 Harness。主模型冷却到期后可在下一轮恢复。
- **重放安全**：已返回 server-side tool result、context overflow 或 payload 过大的失败 turn 不做整轮重放；普通流式 tool call 只有在 Agent 尚未执行它时才可重试。Brief、finding dedupe 与主 Agent Loop 使用同一恢复策略。
- **账户配额耗尽**。默认开启 `retry.pauseOnQuotaExhausted`。收到明确的配额错误（包括 OpenCode Go 的 `GoUsageLimitError`）且能确定恢复时间时，同一个 ModelRouter 下共享额度的请求暂停。优先使用响应头中的等待时间，缺少响应头时解析消息中的 `resets in 1h 38m` 等时长。没有重置时间时沿用原有错误恢复策略。
- **分组**。优先按 `providers.<id>.rateLimitGroup`，其次按 `apiKeyEnv` 的变量名，最后按 Provider ID。多个别名共用同一额度时可以显式配置相同的组名。不同账号共用变量名时，应显式配置不同组名。分组不会改变策略域或共享凭据。
- **暂停与恢复**。队列保留受影响的任务。已运行的 Agent 释放请求槽位，保留会话，并将当前历史和待发送输入写入检查点。TUI 底栏显示倒计时。到期后在同一轮重试，等待时间不计入 `retry.maxWaitMs`，仍受显式配置的 Agent 墙钟时限约束。使用 `/cancel` 可中断等待。自动重试要求进程保持运行，退出后不会在后台自动重启，运行中的倒计时也不跨进程共享。
- **备用模型**。原生 Anthropic 和需要凭据的 OpenAI 兼容备用 API 未配置凭据时，直接跳过该候选。自托管的匿名接口和本地命令行运行时保留自己的认证方式。
