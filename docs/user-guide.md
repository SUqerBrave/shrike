# Shrike 使用指南

适用版本为 [9368078](https://github.com/SUqerBrave/shrike/tree/9368078)。第 8 节单列本地开发版的差异。参见[架构与命令表](architecture.md)、[终端快捷键](tui-and-webui.md)和[实施计划](plan.md)。

Shrike 是一款 CLI 优先的防御性白盒代码审计与动态验证框架，结合：

- **强闭源模型（BYOS 订阅复用或 Direct API）**：负责跨文件业务逻辑、鉴权越权（AuthN/AuthZ）与并发竞态深度白盒审计与安全补丁编写；
- **自托管开源模型（如 `deepseek-flash-1214`）**：负责低成本初筛分诊（`sast_triage`）以及在隔离沙箱内执行动态 PoC 验证与并发竞态实锤；
- **Rust 加速层**：`shrike-indexer`（tree-sitter AST 跨文件切片）、`shrike-guard`（事实与合规守卫）、`shrike-proxy`（HTTP 录包与 Last-Byte Sync 并发发包引擎）。

---

## 1. 环境要求与安装构建

### 必备依赖

- **Bun** ≥ 1.2（运行 TypeScript 控制面、CLI 与测试）
- **Rust** (`cargo` / `rustc`)（构建底层 `crates/*` 原生加速组件）
- **Git**（用于隔离 Git Worktree 补丁修复与 Pre-fix/Post-fix 评测）

### 可选依赖（按需开启）

- **Docker**（启用 `--verify dynamic` / `--verify auto` 容器沙箱时必需）
- **Opengrep / ast-grep / Gitleaks / Trivy**（补充静态 SAST、密钥泄露与 SCA 依赖漏洞信号；亦可直接使用沙箱容器镜像）

### 构建步骤

```bash
bun install
cargo build --workspace --release --locked   # 本地已有完整依赖缓存时可追加 --offline

# 可选：安装全局 shrike 命令到 ~/.local/bin（便于在任意业务仓库直接执行 shrike）
bun run install:local
```

以下 `bun run shrike` 命令在仓库根目录执行。安装本地启动器并将安装目录加入 PATH 后，可在其他项目中直接使用 `shrike`。启动器引用本仓库，移动仓库后需要重新安装。

`doctor` 检查本地可执行文件和配置路径。它不能确认镜像可用或模型服务在线。

```bash
bun run shrike doctor
```

---

## 2. 快速上手（全屏 TUI / 交互式配置）

`init` 写入当前目录下的 `.shrike/config.yml`。普通 CLI 命令按以下顺序读取首个可用配置：显式 `--config`、项目 `.shrike/config.yml`、用户 `~/.shrike/config.yml`、当前目录 `config.example.yml`。显式指定的文件不存在时直接报错。

可以直接启动 **Strix + OMP 风格全屏 TUI**（详见 [tui-and-webui.md](./tui-and-webui.md)），在单个界面内完成审计监控、7 角色模型切换、前置条件确认、评测与环境体检：

```bash
shrike              # 交互式终端直接启动全屏 TUI（输入 / 查看命令）
shrike tui --tab models
```

也可以使用轻量命令行配置器（`shrike init -i` / `shrike models`）：

```bash
# 方式 A：首次初始化并立即进入交互式配置
bun run shrike init -i

# 方式 B：已有配置时随时打开交互式配置面板
bun run shrike models
# 或
bun run shrike config --config .shrike/config.yml
```

进入后会看到完整的 **7 角色路由表** 与 **Provider 状态**（自动检测本地 CLI 是否安装、环境变量是否已设置）：

- 输入 **`1`–`7`**（或角色名）：为该角色选择**同域**的 Provider/模型预设或自定义 `<provider>/<model>`、调整推理档位（`low|medium|high|xhigh`）与同域 Fallback 链；若误选跨 PolicyZone 的模型，会被立即拦截并提示原因。
- 输入 **`p`**：修改已有 Provider 的 `baseUrl` / `apiKeyEnv` / `command`，或新增自定义 `openai_compat` 本地模型网关。
- 输入 **`k`**：一键切换 **4 套预设方案**（`hybrid-byos` / `direct-api` / `max-quality` / `budget-saver`）。
- 输入 **`t`**：对当前配置执行 **PolicyZone 硬隔离校验 + 实机连通性探测**。
- 输入 **`s`**：通过 Schema 与硬隔离校验后，原子写入 `.shrike/config.yml` 并退出。

### 也支持非交互式脚本命令（适合 CI/CD）

```bash
# 查看当前 7 角色与 Provider
bun run shrike models list

# 实时从各 Provider /models 接口拉取真实可用模型（并写入本地缓存 ~/.shrike/model-cache.json）
bun run shrike models discover
bun run shrike models discover --provider local_deepseek

# 一键切换预设方案
bun run shrike models preset hybrid-byos
bun run shrike models preset direct-api
bun run shrike models preset max-quality
bun run shrike models preset budget-saver

# 单独调整某个角色
bun run shrike models set sast_triage anthropic_utility/claude-haiku-4.5 --effort low
bun run shrike models set auditor_deep claude_code/claude-opus-4.5 --effort xhigh \
  --fallbacks claude_code/claude-opus-4.5,codex_local/gpt-5.4,anthropic_api/claude-sonnet-4.5

# 更新本地 vLLM / SGLang 端点地址
bun run shrike models provider set local_deepseek --base-url http://10.0.0.8:8000/v1 --api-key-env LOCAL_VLLM_API_KEY

# 校验路由隔离与连通性
bun run shrike router test --live
```

---

## 3. 7 角色路由与 PolicyZone 硬隔离

代码只引用**逻辑角色名**，不硬编码模型名；`strictZoneIsolation: true` 硬禁止跨 Zone 静默 Fallback：

| # | 角色 | 默认 PolicyZone | 默认主模型 | 默认 Effort | 职责 |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | `brief_architect` | `defensive_frontier` | `claude_code/claude-sonnet-4.5` | `medium` | 生成与维护 `AuditBrief`（业务背景、角色权限、信任边界） |
| 2 | `sast_triage` | `fast_utility` | `local_utility/deepseek-flash-1214` | `low` | 对常规路由与外部 SAST/SCA 告警初筛分诊；遇疑难自动调用 `escalate_to_deep` |
| 3 | `auditor_deep` | `defensive_frontier` | `claude_code/claude-opus-4.5` | `high` | 核心跨文件业务逻辑、AuthN/AuthZ 与并发竞态深度白盒审计 |
| 4 | `poc_verifier` | `sandbox_verifier` | `local_deepseek/deepseek-flash-1214` | `medium` | 在隔离沙箱内做动态复现与竞态实锤 |
| 5 | `patch_author` | `defensive_frontier` | `codex_local/gpt-5.4` | `high` | 在隔离 Git Worktree 中生成最小化安全修复 Patch |
| 6 | `patch_reviewer` | `defensive_frontier` | `anthropic_api/claude-sonnet-4.5` | `high` | 异构独立盲审候选 Patch 与 Diff SHA-256 校验 |
| 7 | `smol` | `fast_utility` | `local_utility/deepseek-flash-1214` | `low` | 轻量摘要、归类与辅助任务 |

### 确定性分级门控与自动升级（降本不降质）

Stage 2 启动前，系统会通过确定性规则 `classifyAuditUnitTier` 评估每个入口调用链单元：

- **直接进入 `auditor_deep`**：命中 `potential_unlocked_write`、`shared_state_sibling_writers`、`missing_or_unlinked_middleware`、存在共享资源兄弟写路径、深层跨文件写操作（`sinks > 0 && callees >= 2`）、命中敏感业务/鉴权关键词（`pay`/`order`/`refund`/`coupon`/`wallet`/`admin`/`role`/`auth` 等），或存在 `high`/`critical` 静态告警。
- **先走 `sast_triage`**：常规只读或低风险路由；一旦 `sast_triage` 模型发现隐藏业务逻辑/越权/竞态线索，可调用 **`escalate_to_deep`** 工具立即无缝升级给 `auditor_deep` 深审。
- **强制全量深审**：在 `shrike audit` 中加 `--force-deep` 可跳过分诊层，全部单元直入 `auditor_deep`（适合发版前最终安全门禁）。

### 4 套内置预设方案

| 预设 ID | 适用场景 | 策略摘要 |
| :--- | :--- | :--- |
| `hybrid-byos` | 个人/研发本地（推荐） | 复用 Claude Code / Codex 订阅做深审与 Patch；本地 DeepSeek 做分诊与沙箱验证；API 做异构盲审 |
| `direct-api` | CI/CD 无人值守 | 闭源角色全走 Anthropic/OpenAI Direct API；沙箱仍硬锁定本地 DeepSeek |
| `max-quality` | 上线前全量重审 | 测绘/深审/盲审全部升档 Opus + `xhigh`/`high`，追求最高检出与最低误报 |
| `budget-saver` | 日常增量省钱档 | 测绘/深审降档 Sonnet；分诊/验证/杂务全部走零边际成本本地模型 |

---

## 4. 常见模型接入配置

### A. 复用本地 Claude Code / Codex 订阅（BYOS）

默认模板已预置 `claude_code`（`harness_acp`）与 `codex_local`（`harness_jsonrpc`），只需确保本地终端已登录：

```bash
which claude && which codex
bun run shrike router test
```

### B. 订阅与 Provider 统一登录（推荐：`shrike login` / TUI `/login`）

无需手动在每个终端 `export` 环境变量。Shrike 提供统一的本地凭据库（`~/.shrike/auth.db`，权限 `0600`），并严格遵循 **`.shrike/config.yml` 不存任何明文密钥** 的原则：

```bash
# 交互式选择订阅或 API Provider 登录（支持 region / 协议切换 + 掩码输入 + /models 实时验活）
shrike login
shrike login qwen_token_plan          # QwenCloud / 阿里云百炼 Token Plan（OpenAI / Anthropic 双协议）
shrike login anthropic_api            # Anthropic Direct API
shrike login claude_code              # 复用本地官方 claude CLI（Pro / Max 订阅）
shrike login codex_local              # 复用本地官方 codex CLI（ChatGPT Plus / Pro 订阅）
shrike login aimlapi                  # AIML API 多模型网关（自动过滤 chat-completions 模型）
shrike login local_self_hosted        # 自托管 vLLM / SGLang / Ollama（sandbox_verifier）

# 查看全部 Provider 登录态与来源（不回显任何明文密钥）
shrike auth status
shrike auth status --json

# 注销某个或全部已保存凭据
shrike logout qwen_token_plan
shrike logout --all
```

凭据解析优先级：**显式环境变量 `ENV` > `~/.shrike/auth.db` 中保存的 OAuth / API Key**（同源 `*_fast` / `*_utility` 辅助 Provider 自动继承主订阅登录态）。

内置支持：`qwen_token_plan`、`claude_code`、`codex_local`、`anthropic_api`、`openai_api`、`deepseek_api`、`zhipu_glm`、`moonshot_kimi`、`openrouter`、`aimlapi`（仅保留 `openai/chat-completions` 模型）、`github_models`（支持导入 `gh auth token`）、`local_self_hosted`。

若在 CI/CD 中运行，仍可直接使用环境变量：

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
export OPENAI_API_KEY="sk-..."
bun run shrike models preset direct-api
```

### C. 自托管开源模型（vLLM / SGLang 部署 `deepseek-flash-1214`）

确保你的推理网关兼容 OpenAI Chat Completions 接口，并暴露 `/v1`：

```bash
export LOCAL_VLLM_API_KEY="local-token"
bun run shrike models provider set local_deepseek --base-url http://127.0.0.1:8000/v1
bun run shrike models provider set local_utility  --base-url http://127.0.0.1:8000/v1
bun run shrike router test --live --role poc_verifier
```

> **验证模型质量建议**：`poc_verifier` 支持自由选择任意已配置模型，不再强制仅限本地。但为获得更稳定的动态复现与竞态验证效果，**建议使用自部署或无审查模型**（如本地 vLLM/SGLang 部署的 `deepseek-flash-1214`）。若当前配置的验证模型全部不可达，系统会自动安全降级为 `StaticOnlyConfirmed`。

---

## 5. 完整审计工作流

> [!IMPORTANT]
> 仅处理已经授权的项目和测试环境。基线 CLI 省略 `--verify` 时采用 `static-only`，省略 `--fail-on` 时采用 `high`。基线的退出码 0 不能单独证明所有任务成功。合并前还应核对运行目录中的 `state/agents.json` 与报告。

```bash
# 1. 生成可人工审阅的业务背景与调用链简报（Prompt 2 §1）
bun run shrike brief ./my-repo --offline --out .shrike/audit-brief.md
# 审阅后把关键前提从 [inferred] 改为 [verified]，再传入 --brief

# 2. 运行审计
# 仅静态白盒（快速、无 Docker 依赖）
bun run shrike audit -t ./my-repo --brief .shrike/audit-brief.md --verify static-only --format md,json,sarif

# 完整闭环：白盒深审 + 目标联调动态验证 + 隔离 Git Worktree 修复补丁与异构盲审
bun run shrike audit -t ./my-repo -t http://127.0.0.1:8080 --verify auto --patch -n --fail-on high

# 强制全部路由直入 auditor_deep（跳过 sast_triage 分诊）
bun run shrike audit -t ./my-repo --force-deep --mode deep --verify static-only

# 3. 人工确认外部前置条件并增量重判（例如确认外层网关是否已统一鉴权）
bun run shrike confirm <run-id> --set prec-0001=unprotected:"网关未覆盖该内部路由"

# 4. 处理已有运行。基线版本不会重新执行未完成的审计任务。
bun run shrike resume <run-id>

# 5. 查看、预览并应用通过异构盲审的安全补丁
bun run shrike patch list <run-id> --status approved
bun run shrike patch diff <run-id> <finding-id>
bun run shrike patch apply <run-id> <finding-id> --dry-run
bun run shrike patch apply <run-id> <finding-id>
```

---

## 6. 评测 Harness 与对比报表（`shrike bench`）

用于量化 **Recall (TPR)**、**FPR**、**Youden Index (`TPR - FPR`)**、**Pre-fix / Post-fix 成对准确率**、**路由 Token 占比与成本节省**。详见 [benchmarks/README.md](../benchmarks/README.md)。

```bash
# 查看内置黄金回归集（4 组跨文件 TS Pre-fix/Post-fix 配对，共 8 个用例）
bun run shrike bench list --suite golden

# 跑确定性静态基线
bun run shrike bench run --suite golden --label static-v1 --engine static-baseline --out benchmarks/results/static-v1

# 跑完整多模型审计（对比优化前 vs 优化后路由）
bun run shrike bench run --suite golden --label deep-v1 --engine full --config .shrike/config.yml --out benchmarks/results/deep-v1

# 导入外部 XBOW / OWASP crAPI / Juice Shop 或 SARIF 结果
bun run shrike bench import --adapter xbow --source /path/to/validation-benchmarks --out benchmarks/results/xbow-suite.json
bun run shrike bench import --adapter sarif --source /path/to/semgrep.sarif --suite golden --label semgrep-oss --out benchmarks/results/semgrep.json

# 生成 Markdown + JSON + 自包含 HTML 对比报表
bun run shrike bench compare \
  benchmarks/results/static-v1/run-result.json \
  benchmarks/results/deep-v1/run-result.json \
  --out benchmarks/results/cmp-v1 \
  --format md,json,html
```

---

## 7. 常见问题排查（FAQ）

- **提示 `PolicyZoneViolationError`**：说明某个角色的 `primary` 或 `fallbackChains` 引用了不同 `policyZone` 的 Provider，或 `poc_verifier` 指向了非 `self_hosted` `openai_compat` 网关。请运行 `bun run shrike models` 检查并调整到同域 Provider。
- **轮次与防死循环控制（`budget` 配置）**：可在 `config.yml` 通过 `maxTurnsByRole` 按角色分档设置轮次（默认 `auditor_deep: 60`、`poc_verifier: 80`、`patch_author: 25`、`patch_reviewer: 15`、`sast_triage: 20`），并配合 `maxWallClockSecPerAgent: 600`（墙钟熔断）和 `submitGraceTurns: 2`（最后轮提交校验失败自动补轮自纠）。初始 Prompt 自动附带精简文件清单，且所有审计角色均提供只读 `list_files` 工具，减少盲猜文件消耗。
- **提示 `shrike-indexer` 或 `shrike-guard` 二进制未找到**：请先在仓库根目录执行 `cargo build --workspace --offline`（或 `--release`）。
- **无 Docker 环境如何先用起来？**：使用 `--verify static-only` 跑完整的静态扫描、AST 切片、多角色白盒审计、事实核验和报告输出；需要动态复现与并发竞态实锤时再构建沙箱镜像（`./scripts/build-sandbox.sh`）。
- **想看实际省了多少闭源 Token？**：每次审计结束的 `report.json` 中会记录 `costLedger`；用 `shrike bench compare` 则会自动汇总 Frontier 与 Local 的 Token 占比及美元节省百分比。

## 8. 开发版预览：运行统计、取消和报告保护

> [!NOTE]
> 本节命令和行为仅在[本地开发版本](plan.md)中验证。基线 CLI 不提供 `stats`、TUI `/cancel` 或 `resume --max-budget`。

在项目目录执行 `bun run shrike stats` 可读取最近的运行。指定运行目录时无需加载模型配置。

```bash
bun run shrike stats <run-id> --runs-dir .shrike/runs --json
```

- `workers` 统计除 root 外的任务，`completionRate` 是完成数除以任务总数，无任务时为 `null`。
- `stagesMs` 按阶段切换事件计算。同一阶段的进度消息不重置计时。中断的日志只统计到最后一条有效事件。
- `peakSampledRssBytes` 在运行、阶段和任务状态变化时采样当前 Bun 进程的 RSS。旧记录没有采样时为 `null`。子进程内存另记在 `peakChildRssBytes`，采样可能漏掉短时峰值。
- `estimatedUsd` 为日志中模型返回的估算费用之和，包含非按量计费模型报告的估值。预算累计同一运行已上报的按量费用。并发中已发出的请求可能产生额外费用。
- `invalidLines` 和 `sequenceGaps` 提示日志损坏或事件序号不连续。统计不会输出提示词、工具参数或模型原文。
- TUI 的 `/sessions` 只保留最近约一千条可显示的时间线记录，Token 汇总仍读取全部有效事件。

在 TUI 输入 `/cancel` 请求取消审计。`/pause` 仍仅暂停会话视图。非交互式审计可使用 Ctrl+C。取消会通知模型会话，阻止排队中的任务启动，并保留已写入的记录。已启动的外部工具可能需要等到本次操作结束。若在静态准备阶段取消，可能只生成运行记录和事件日志。

达到预算时运行记录为 `paused`。取消时记录为 `cancelled`，审计退出码为 130。能否继续处理取决于已保存的任务记录。

### 续跑预算与报告保护

`resume` 沿用原运行的非交互模式和严重度阈值。旧记录缺少模式标记时按非交互模式检查，缺少阈值时使用当前配置。达到阈值的完整运行返回 2。预算以美元累计，`--max-budget` 表示包含历史已记费用的总上限。例如已记 3 美元、上限为 5 美元时，剩余预算为 2 美元。

历史 `report.json` 无法解析或结构校验失败时，程序会停止覆盖。保留原运行目录并检查备份，避免丢失费用账本和补丁摘要。重新生成报告时会移除 Provider URL 中的凭据、路径及参数，旧备份不会自动更新。
