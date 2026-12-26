# 动态沙箱、`shrike-proxy` 与三模验证协议

> 返回总览：[architecture.md](./architecture.md) · 模型路由：[model-router.md](./model-router.md) · 工具契约：[mcp-tools-contract.md](./mcp-tools-contract.md)

## 1. Strix vs Shannon 沙箱架构对比与取舍

Shrike 的动态验证引擎同时参考了 **Strix**（本地源码实读）与 **Shannon (`KeygraphHQ/shannon`)** 的沙箱设计，取长补短：

| 维度 | Strix | Shannon | Shrike 取舍与升级 |
| :--- | :--- | :--- | :--- |
| **容器拓扑** | 单次扫描 1 个长生命周期 Kali 容器（`tail -f /dev/null` + `init=True`），宿主经 `docker exec` / PTY 调度 | Docker Compose 拉起 Temporal Server + Ephemeral Worker 容器 | **采用 Strix 极简单容器模式**，绝不引入 Temporal 重底座；使用宿主 SQLite 状态机实现同等断点续跑 |
| **源码挂载** | 目标目录**可写** bind mount，单独将 `.git`/`.agents`/`.codex` 叠加只读挂载 | 目标仓库严格**只读挂载**，PoC 与日志写入独立目录 | **采用 Shannon 严格只读挂载**：动态验证阶段源码只读，中间脚本与证据写入 `/workspace/work`；仅 Patch 阶段在宿主机使用独立 Git Worktree |
| **冷启动优化** | `DeferredSandboxSession`：容器后台异步拉起，首次 `exec` 才阻塞等待 | 每次启动完整 Compose 栈 | **必采纳 `DeferredSandboxSession`**：Stage 0~2 静态分析期间后台静默预热容器；若 `--verify static-only` 则完全不启动容器 |
| **HTTP 流量取证** | 容器内启动 **Caido CLI**（`48080`），注入自签 CA 与全局 `http_proxy`，报告核验 `http_exchange_id` | 无统一 MITM 代理，依赖 Playwright + `curl` 文本证据 | **保留透明代理 + CA 注入 + `exchange_id` 证据链**，改用 **Rust `shrike-proxy`** 替代 Caido（冷启动 <50ms、内存 <20MB，内置微秒级并发竞态引擎） |
| **活靶依赖** | 同时支持源码、活靶 URL、OpenAPI 与 `host.docker.internal` | 强依赖活靶 URL（*No Exploit, No Report*），擅长 Playwright SPA 登录态 | **扩展为三模验证**：`live_target` + `container_boot` + **`harness_test`**（无活靶内部模块也能自动生成隔离集成/并发测试实锤） |
| **基础镜像** | `kalilinux/kali-rolling`（全能渗透工具箱，镜像重达数 GB） | `cgr.dev/chainguard/wolfi-base`（极小攻击面、高供应链安全性） | **精简多阶段双层镜像**：默认 `debian:bookworm-slim`（可选 `chainguard/wolfi-base`），剔除 Kali 黑盒全家桶 |
| **浏览器方案** | `agent-browser` + apt `chromium` + NSSDB 注入自签 CA | Playwright 复用系统 `apk` `chromium`（`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`） | **双层解耦**：`sandbox-base` 不带浏览器，`sandbox-browser` 扩展层按需安装系统 `chromium` + 环境变量指定路径 |
| **版本/供应链契约** | 按 `uname -m` 下载并用 `sha256sum` 校验二进制；离线打包 `opengrep-rules` | `pnpm --ignore-scripts`、`--prod` 裁剪与 `LABEL shannon.worker-protocol` 握手校验 | **两者兼取**：二进制全量 `sha256sum -c` + 离线规则集 + `LABEL shrike.sandbox-protocol="v1"` 启动握手校验 |
| **容器工程防坑** | `init=True`、`timeout -k 5`、日志轮转 `50m×3`、cgroup 限流、Linux `setpriv` 对齐 UID | 限制仅针对本地/Staging，禁止扫描生产 | **全盘继承 6 项容器防坑规范** + 显式目标授权护栏 |

---

## 2. Docker 沙箱生命周期与 6 项工程防坑规范

### 2.1 `DeferredSandboxSession` 异步预热生命周期

```mermaid
sequenceDiagram
    participant Orch as Orchestrator
    participant Def as DeferredSandboxSession
    participant Docker as Docker Engine
    participant Ver as poc_verifier (DeepSeek 1214)

    Orch->>Def: createOrReuse(runId, readonlySource, proxy=true) [立即返回]
    par 后台静默拉起
        Def->>Docker: create container (shrike-sandbox) + start docker-entrypoint.sh
        Docker->>Docker: UID 对齐 + 启动 shrike-proxy + 注入 CA 证书
        Def-->>Def: ready
    and 前台闭源静态分析 (Stage 0~2)
        Orch->>Orch: shrike-indexer + brief_architect + auditor_deep
    end

    alt 无需动态验证
        Orch->>Def: teardown() (取消未完成预热或直接回收容器)
    else 进入 Stage 3.5 动态验证
        Ver->>Def: 首次 sandbox_exec / run_race_burst -> await resolve()
        Def-->>Ver: 已就绪会话句柄
    end
```

### 2.2 6 项强制工程防坑规范

1. **严格只读源码 + 隔离工作目录**：目标源码挂载为 `/workspace/repo`（`read_only: true`）；`/workspace/work` 与 `/workspace/.shrike-spill` 为可写临时卷，杜绝验证脚本篡改被审仓库。
2. **PID 1 进程回收（`init: true`）**：容器创建时强制开启 `init: true`（tini），防止验证脚本衍生的后台子进程变成僵尸进程打满 `pids_limit`。
3. **安全超时终止（禁用 `pkill -f`）**：任何带超时的 `exec` 命令统一由 `timeout -k 5 <ceil(timeout)+1> <cmd...>` 包装，避免某些 SDK 使用 `pkill -f` 正则匹配命令行（遇到含 `||` 的脚本会误杀容器内所有进程）。
4. **日志防爆与 cgroup 限流**：强制默认配置 `json-file` 日志轮转（`max-size: 50m`，`max-file: 3`），并支持通过配置约束 `mem_limit`、`nano_cpus`、`pids_limit` 与 `shm_size`。
5. **宿主机服务可达与网络控制**：默认注入 `extra_hosts: { "host.docker.internal": "host-gateway" }`，方便测试运行在宿主机上的 Staging / Dev 服务；允许指定自定义 Docker network（接入靶机 Compose 网络）。
6. **Linux UID/GID 对齐**：在 Linux 宿主机上通过环境变量传递 `SHRIKE_HOST_UID` / `SHRIKE_HOST_GID`，由 `docker-entrypoint.sh` 通过 `setpriv` 映射沙箱运行用户，避免落盘产物产生 root 权限残留。

---

## 3. Rust `shrike-proxy` 详细设计

`shrike-proxy` 是编译为 Linux `musl` 静态单文件的容器内 Sidecar 二进制，同时承担**流量取证代理**与**微秒级并发竞态引擎**两大核心职责，替代沉重的 Caido CLI。

### 3.1 透明 MITM 录制代理
- **监听与证书注入**：默认监听 `127.0.0.1:48080`（代理端口）与 `127.0.0.1:48081`（本地控制/查询 API，仅宿主与沙箱内工具可访问，需 Bearer Token）。`docker-entrypoint.sh` 启动时生成或加载临时 CA 证书，并写入：
  - 系统证书库（`update-ca-certificates`）
  - Python / Node / curl 环境变量（`REQUESTS_CA_BUNDLE`、`SSL_CERT_FILE`、`NODE_EXTRA_CA_CERTS`）
  - 全局代理变量（`/etc/profile.d/proxy.sh`，并将 `localhost,127.0.0.1` 加入 `NO_PROXY` 以防代理自身与浏览器 CDP 回环）
  - Chromium NSSDB（若镜像启用 Playwright / `agent-browser`）
- **不可伪造 `exchange_id` 证据链**：每条经由代理的 HTTP/HTTPS 请求-响应对按顺序分配递增数字 `exchange_id`，连同时间戳、Method、URL、脱敏后的 Request/Response Headers 与 Body（超长截断并落盘 blob）写入容器内本地 SQLite 索引。
- **控制 API 接口**：
  - `GET /api/exchanges`：按 host、path、method、status 过滤查询已录制流量（对应 MCP 工具 `proxy_list_requests`）
  - `GET /api/exchanges/:id`：查看单条完整请求/响应（对应 `proxy_view_request`）
  - `POST /api/exchanges/:id/replay`：基于录制请求替换 Header / Cookie / Body / Path 字段后重放，并记录新的 `exchange_id`（对应 `proxy_replay`）
  - `POST /api/race/burst`：触发微秒级并发竞态测试（对应 `run_race_burst`）

### 3.2 微秒级并发竞态引擎（专为 Prompt 1 §3 设计）
普通 Python `asyncio.gather` 在解释器调度和 TCP 拥塞窗口影响下存在毫秒级抖动，容易漏报严格的 TOCTOU 与优惠券/余额重复扣减漏洞。`shrike-proxy` 原生内置两种同步屏障（Barrier）攻击面检测模式：

- **HTTP/1.1 Last-Byte Sync（默认兼容模式）**：
  1. 预先并行建立 `N` 条独立 TLS/TCP 连接（默认 `2 <= N <= 50`）；
  2. 将每条请求的 Headers 与 Body **除最后一个字节外**全部提前写出并 `flush`；
  3. 等待所有连接全部到达 `barrier`，在微秒级窗口内同时释放最后一个字节；
  4. 收集全部 `N` 个响应（含状态码、耗时、Body 摘要、各自生成的 `exchange_id`），输出聚合统计（如“20 次并发中 4 次返回 HTTP 200”）。
- **HTTP/2 Single-Packet Attack（目标支持 H2 时优先）**：
  1. 在单条 HTTP/2 连接上预置 `N` 个并发 Stream，除最后一个 `DATA` / `END_STREAM` 帧外全部缓冲；
  2. 将全部尾帧打包在尽量少的 TCP 包内一次性刷新至内核发送队列，最大限度消除网络往返抖动。

---

## 4. 三级动态验证模式

Shrike 支持按目标环境自动选择验证模式（`--verify auto`），确保既有 Strix/Shannon 级的活靶验证能力，又能覆盖难以完整启动的企业内部微服务：

| 模式 | 触发条件 | 执行方式 | 典型验证手段 |
| :--- | :--- | :--- | :--- |
| **`live_target`** | 传参包含授权测试 URL（`-t https://staging.internal`） | 沙箱通过 `shrike-proxy` 直连活靶，结合 `--openapi` 与测试凭据（User A / User B / Admin） | 多角色对比测 IDOR/越权、状态机跳步重放、`run_race_burst` 并发核销、可选 `agent-browser` SPA 流验证 |
| **`container_boot`** | 无外部活靶，但仓库内包含可识别的 `Dockerfile` / `docker-compose.yml` 或启动脚本 | 沙箱内隔离拉起目标服务及临时依赖（SQLite / Postgres / Redis），种子化多角色测试账号 | 端到端 HTTP 验证 + 数据库事务前后状态 Diff |
| **`harness_test`** | 无外部活靶且无 `Dockerfile`/`docker-compose.yml` 的仓库 | 保持 `/workspace/repo:ro` 只读，先复制一份到 `/workspace/work/app`：**若为 Node/Bun/TS/Python/PHP 服务，直接在沙箱内以 `setsid` 后台自启动（Strix 模式）并通过 `--proxy http://127.0.0.1:48080 --noproxy ""` 与 `run_race_burst` 实锤**；若为纯类库则写隔离集成/并发测试脚本 | 端到端 HTTP 验证 + 并发竞态实锤 + 不变量断言 |

### `--verify auto` 自动决策与降级顺序
1. 存在 `-t http(s)://...` 且目标健康检查可达 → 选择 `live_target`。
2. 否则探测仓库存在可执行启动配置且沙箱资源足够 → 选择 `container_boot`。
3. 否则回退到 `harness_test` 针对目标调用链执行模块级动态断言。
4. 若某候选漏洞在当前模式下因缺外部服务/缺凭据/缺编译工具无法运行 → 如实返回 `env_blocked`，**不伪造验证结果**，保留为 `StaticOnlyConfirmed` 并注明环境 gap。

---

## 5. 闭源审计 ↔ 开源验证的上下文隔离交接协议

> [!CAUTION]
> **硬隔离原则**：`defensive_frontier`（闭源强模型）与 `sandbox_verifier`（自托管 `deepseek-flash-1214`）**严禁共享对话历史 Transcript**。一切交接均由 Control Plane 通过结构化 JSON 契约完成；`poc_verifier` 生成的原始验证脚本、Payload 与完整 HTTP Body 仅留存在本地 `.shrike/runs/<run-id>/verifications/` 目录中，**绝不回传给闭源模型**。

### 5.1 Control Plane → `poc_verifier`：`VerificationTicket`

```json
{
  "ticket_id": "vt-vuln-0001",
  "finding_id": "vuln-0001",
  "category": "race_condition",
  "verification_mode": "live_target",
  "target_base_url": "https://staging.internal.app",
  "entry_hint": {
    "method": "POST",
    "path": "/api/orders/:id/pay",
    "file": "routes/order.ts",
    "line": 42
  },
  "call_chain_summary": [
    "routes/order.ts:42 payCallback",
    "services/coupon.ts:54 redeemCoupon",
    "dao/coupon.ts:88 markUsed"
  ],
  "hypothesis_assertion": "同一张优惠券在并发请求下，used 状态校验与 UPDATE 缺乏行锁或原子条件更新，预期出现超过 1 次成功核销。",
  "expected_invariant": "并发 N 次核销同一 coupon_id 时，最多 1 次成功，其余应返回业务拒绝或冲突错误。",
  "test_accounts_ref": ["user_a", "user_b"],
  "constraints": {
    "timeout_sec": 180,
    "max_concurrency": 20,
    "readonly_repo_path": "/workspace/repo",
    "work_dir": "/workspace/work/vt-vuln-0001"
  }
}
```

### 5.2 `poc_verifier` → Control Plane：`VerificationResult`

```json
{
  "ticket_id": "vt-vuln-0001",
  "finding_id": "vuln-0001",
  "outcome": "verified_reproducible",
  "mode_used": "live_target",
  "exchange_ids": ["1042", "1043", "1044", "1045"],
  "summary_for_frontier": "使用 20 并发屏障同时触发 POST /api/orders/:id/pay，观察到 3 个请求返回 HTTP 200 且优惠券核销计数增加 3 次，违背“最多 1 次成功”不变量。",
  "control_observed": null,
  "state_diff_summary": {
    "before": { "coupon_used_count": 0 },
    "after": { "coupon_used_count": 3 }
  },
  "regression_assertion": "Concurrent 20 calls to redeemCoupon(sameCouponId) MUST yield exactly 1 success and 19 conflicts; final used_count MUST equal 1.",
  "artifact_paths": [
    "verifications/vuln-0001/probe.py",
    "verifications/vuln-0001/exchanges/burst-summary.json"
  ]
}
```

### 5.3 回执自动驱动状态流转

| `outcome` | Finding 状态流转 | 覆盖率账本更新 | 传给 Stage 4（闭源修复）的脱敏信息 |
| :--- | :--- | :--- | :--- |
| `verified_reproducible` | 升级为 `DynamicallyVerified`（`confidence: high`） | `reported`（附加验证摘要与 `exchange_ids` 数量） | 仅传递 `summary_for_frontier` + `state_diff_summary` + `regression_assertion`（**剥离** `artifact_paths` 中的原始脚本） |
| `blocked_by_control` | 自动降级为 `RuledOut`（消除静态误报） | 更新为 `ruled_out`，写入实测拦截机制（`control_observed`） | 无需修复 |
| `env_blocked` | 保持 `StaticOnlyConfirmed`（`confidence: medium`） | 更新为 `needs_follow_up`，记录环境缺失原因 | 若用户强制 `--patch`，仅附带静态根因分析 |

---

## 6. 容器多阶段构建架构与工具清单

Shrike 结合 **Strix 的容器定位与运行保活机制** 和 **Shannon 的现代精简多阶段构建规范**，采用**三阶段双层镜像**设计（默认基础 API 审计镜像轻量秒启，浏览器扩展层按需拉取）。

### 6.1 三阶段双层镜像架构

```mermaid
flowchart LR
    S1["Stage 1: rust-builder (rust:1.85-bookworm / musl 静态编译)"]
    S2["Stage 2: sandbox-base (debian:bookworm-slim, 可选 wolfi-base)"]
    S3["Stage 3: sandbox-browser (按需扩展层)"]

    S1 -->|"仅 COPY shrike-proxy 静态二进制"| S2
    S2 -->|"FROM sandbox-base"| S3
```

1. **Stage 1: `rust-builder`（编译期隔离）**
   - 基础镜像：`rust:1.85-bookworm`（配置 `musl` target）。
   - 仅静态编译 `crates/shrike-proxy` 为零依赖单文件二进制；Rust 工具链与 Cargo 缓存完全留在 builder 层，不进入运行时镜像。

2. **Stage 2: `sandbox-base`（默认生产沙箱镜像）**
   - **基础镜像**：`debian:bookworm-slim`（或追求极致攻击面收敛时切换为 `cgr.dev/chainguard/wolfi-base`）。
   - **协议版本契约标签**：写入 `LABEL shrike.sandbox-protocol="v1"`，供宿主 `packages/sandbox` 在启动容器前执行兼容性握手。
   - **非 root 运行用户**：创建 `shrike` 非特权用户，工作目录挂载为 `/workspace/repo`（只读）与 `/workspace/work`（可写）。
   - **构建期预签自签 CA**：构建时通过 `openssl` 生成 EC 根证书（`ca.key` / `ca.crt` / `ca.p12`）并执行 `update-ca-certificates` 写入系统信任库，运行时仅由 `shrike-proxy` 加载，避免每次启动现签证书。
   - **双架构 + SHA256 强校验二进制**：按 `uname -m`（`x86_64` / `aarch64`）下载并强制执行 `sha256sum -c` 校验以下工具：
     - **Shrike 自研**：`shrike-proxy`（`musl` 静态二进制，替代 Caido CLI）
     - **静态分析与基线工具**：`opengrep`（含离线打包至 `/opt/opengrep-rules` 的社区规则集，剔除测试文件与 proprietary 规则，并合入 Shrike 自研规则）、`ast-grep`（`sg` 做软链去重）、`gitleaks`、`trivy`、`ripgrep`、`jq`
     - **可选轻量符号工具**：按需内置 `tree-sitter-cli` 与常用语言 parser（JS/TS/Python/Go/Java/Bash/JSON/YAML）
   - **动态验证与测试脚本环境**：
     - 独立 Python venv `/app/.venv`（预装 `httpx`、`requests`、`pyjwt`、`cryptography`）
     - `nodejs` 22（用于运行 JS/TS 模块的 `harness_test` 隔离集成/并发测试）
     - `curl` 等轻量诊断工具
   - **刻意剔除与镜像瘦身**：
     - **不安装** Kali 重型黑盒全家桶（`nmap`、`sqlmap`、`wapiti`、`subfinder`、`ffuf`）与 `caido-cli`
     - 清理非英语 locale 及 `/usr/share/doc`、`/usr/share/man`

3. **Stage 3: `sandbox-browser`（按需扩展层，`FROM sandbox-base`）**
   - 仅当目标涉及前端 SPA、复杂 OAuth/2FA 登录流或 `agent-browser` 交互验证时构建/启用（对应配置 `sandbox.enableBrowser: true`）。
   - 借鉴 Shannon 的浏览器避坑方式：直接通过系统包管理器安装 `chromium` 及最小渲染依赖（`nss`、`freetype`、`harfbuzz`、`libx11`、`mesa-gbm`、`fontconfig` 等），通过环境变量 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`（及 `agent-browser` 配置）指向系统浏览器二进制，避免运行时另行下载浏览器。
   - 使用 `certutil` 将构建期预签的自签 CA 注入 Chromium NSSDB（`/home/shrike/.pki/nssdb`）。

### 6.2 `containers/docker-entrypoint.sh` 4 项启动保活规范

1. **Linux UID/GID 动态对齐**：当宿主传入 `SHRIKE_HOST_UID` / `SHRIKE_HOST_GID`（且非 root）时，使用 `setpriv --reuid/--regid --init-groups` 切换运行用户并修正 `/workspace/work` 等可写目录属主，防止落盘验证产物变为 root 权限。
2. **启动 `shrike-proxy` 并轮询就绪**：后台拉起 `shrike-proxy` 加载构建期预签 CA，轮询本地控制端口 `127.0.0.1:48081` 健康接口（目标 <50ms 就绪，设置合理超时上限）；若进程异常退出则打印启动日志并立即失败退出（或按配置进入降级分支）。
3. **全链路环境与 Login Shell `PATH` 保活**：写入 `/etc/profile.d/proxy.sh`、`/etc/environment`、`~/.bashrc` 与 `~/.profile`（统一使用 POSIX `.` 语法而非 `source`），确保 `bash -lc` 登录 shell 不会重置 `PATH` 丢失 `/app/.venv/bin`，并完整注入：
   - `http_proxy` / `https_proxy` / `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（指向 `http://127.0.0.1:48080`）
   - `NO_PROXY=localhost,127.0.0.1`（防止 `shrike-proxy` 控制面与浏览器 CDP 通信回环）
   - `REQUESTS_CA_BUNDLE`、`SSL_CERT_FILE`、`NODE_EXTRA_CA_CERTS`
4. **保活与子进程回收**：入口脚本末尾执行 `exec "$@"`，配合宿主机 `command: ["tail", "-f", "/dev/null"]` 与 `init: true` 维持容器长驻并回收僵尸进程。

### 6.3 宿主启动握手校验

`packages/sandbox` 在创建容器前检查目标镜像的 `LABEL shrike.sandbox-protocol` 与当前 CLI 配置要求（`sandbox.requiredProtocolLabel`，默认 `"v1"`）是否一致：

- **标签匹配**：正常创建并挂载容器，启动 `DeferredSandboxSession`。
- **标签缺失或版本不兼容**：直接中止容器启动并提示用户更新/重建对应版本的沙箱镜像（避免静默以错配的代理端口或入口参数运行）。

---

## 7. 授权安全边界

> [!WARNING]
> 仅限对**本人拥有或已获明确书面授权**的源码仓库、本地环境与测试/Staging 靶机执行动态验证。

1. **显式目标白名单**：`shrike-proxy` 默认只允许向 `-t` 显式指定的目标域名/IP 及 `host.docker.internal` 发起测试请求，阻止验证脚本误触未授权第三方域名。
2. **禁止直指生产特征警告**：CLI 检测到疑似生产域名或非隔离凭据时，在交互模式要求二次确认，并在 Headless 模式下必须显式传入 `--allow-live-target`。
3. **证据脱敏**：落盘与终端输出的 HTTP Exchange 默认自动掩码 `Authorization`、`Cookie`、`Set-Cookie` 及常见 API Token 字段。
