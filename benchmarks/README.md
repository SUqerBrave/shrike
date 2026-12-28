# Shrike Benchmark Harness

A lightweight evaluation harness (`@shrike/bench`) for measuring **recall (TPR)**, **false positive rate (FPR)**, **Youden Index (`TPR - FPR`)**, **pre-fix / post-fix pair accuracy**, **dynamic verification & patch approval rates**, and **Frontier vs. Local LLM routing cost efficiency**.

## 1. Built-in Golden Suite (`golden-appsec`)

Contains 4 multi-file TypeScript pre-fix / post-fix pairs (8 cases):

- `pair-coupon-race`: TOCTOU coupon redemption (`race_condition`)
- `pair-order-idor`: Horizontal IDOR on order detail (`authnz`)
- `pair-refund-state`: Refund status/ownership/amount bypass (`business_logic`)
- `pair-admin-bfla`: Missing admin authorization middleware (`authnz`)

```bash
# List cases in the built-in golden suite
bun run shrike bench list --suite golden

# Run deterministic static baseline (no LLM cost)
bun run shrike bench run --suite golden --label static-v1 --engine static-baseline --out benchmarks/results/static-v1

# Run full LLM audit pipeline
bun run shrike bench run --suite golden --label deep-v1 --engine full --mode deep --verify static-only --config shrike.yml --out benchmarks/results/deep-v1

# Compare two or more runs and generate Markdown + JSON + self-contained HTML reports
bun run shrike bench compare \
  benchmarks/results/static-v1/run-result.json \
  benchmarks/results/deep-v1/run-result.json \
  --out benchmarks/results/cmp-v1 \
  --format md,json,html
```

## 2. External Benchmark Adapters

### XBOW Validation Benchmarks (`xbow-engineering/validation-benchmarks`)

```bash
bun run shrike bench import --adapter xbow --source /path/to/validation-benchmarks --out benchmarks/results/xbow-suite.json
bun run shrike bench run --suite benchmarks/results/xbow-suite.json --label xbow-run1 --engine full --config shrike.yml --out benchmarks/results/xbow-run1
```

### OWASP crAPI & Juice Shop Catalogs

```bash
bun run shrike bench import --adapter owasp-crapi --source /path/to/crAPI --live-url http://localhost:8888 --out benchmarks/results/crapi-suite.json
bun run shrike bench import --adapter owasp-juice-shop --source /path/to/juice-shop --live-url http://localhost:3000 --out benchmarks/results/juice-shop-suite.json
```

### Import External SARIF 2.1.0 (e.g., Semgrep / Opengrep / CodeQL / Strix / Shannon)

```bash
bun run shrike bench import --adapter sarif --source /path/to/results.sarif --suite golden --label semgrep-oss --out benchmarks/results/semgrep-result.json
bun run shrike bench compare benchmarks/results/semgrep-result.json benchmarks/results/static-v1/run-result.json --out benchmarks/results/cmp-sarif
```

## 3. Git Pre-fix / Post-fix Pairs (Programmatic)

Use `materializeGitPairSuite(specPath, workBaseDir)` from `@shrike/bench` to automatically check out detached `git worktree` snapshots for real CVE/security-fix commits and clean them up after scoring.

## 本地状态存储与日志回放基准

```bash
bun run bench:store --workers 5000 --events 100000
```

脚本在临时目录生成合成记录，不调用模型或 Docker。每个任务会记录等待、运行、完成三次状态变化，额外事件数由 `--events` 指定。输出包含 SQLite 变更次数、日志大小、写入时间、回放时间和当前进程峰值 RSS。脚本检查变更次数、事件总数、完成数及序号连续性，异常时以非零退出码结束。

CI 采用 1,000 个任务和 10,000 条额外事件。时间指标只用于同一环境下的趋势比较。此基准覆盖存储和日志回放，不包含真实仓库的分析、模型推理和网络开销。
