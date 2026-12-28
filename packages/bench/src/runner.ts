import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runAuditPipeline } from '@shrike/core';
import type { CostLedgerEntry, ModelRouter } from '@shrike/router';
import {
  TargetContainerRunner,
  detectTargetBootManifest,
  type TargetContainerSession,
} from '@shrike/sandbox';
import type {
  FindingCategory,
  FindingSeverity,
  PatchReview,
  ShrikeConfig,
  VerificationResult,
} from '@shrike/schema';
import { runStaticBaseline } from '@shrike/static-engine';
import { RunStore, atomicWriteJson, atomicWriteText } from '@shrike/store';
import { aggregateMetrics, scoreCase, toObservedFindings } from './scorer';
import type {
  BenchmarkCase,
  BenchmarkRunEngine,
  BenchmarkRunResult,
  BenchmarkSuite,
  CaseRunResult,
  ObservedFinding,
} from './types';

function mapRiskHintToCategory(hint: string): FindingCategory | null {
  if (hint === 'potential_unlocked_write' || hint === 'shared_state_sibling_writers') {
    return 'race_condition';
  }
  if (hint === 'missing_or_unlinked_middleware') {
    return 'authnz';
  }
  return null;
}

function mapScannerSignalToCategory(ruleId: string, message: string, scanner: string): FindingCategory {
  if (scanner === 'trivy') return 'dependency_cve';
  const text = `${ruleId} ${message}`.toLowerCase();
  if (/(race|toctou|lock|concurrent)/.test(text)) return 'race_condition';
  if (/(idor|bola|bfla|auth|jwt|access.?control|permission|privilege)/.test(text)) return 'authnz';
  if (/(ssrf|server.?side.?request)/.test(text)) return 'ssrf';
  if (/(path.?traversal|lfi|directory.?traversal)/.test(text)) return 'path_traversal';
  if (/(deserializ|pickle|unserialize)/.test(text)) return 'deserialization';
  if (/(business|logic|workflow|refund|coupon|negative)/.test(text)) return 'business_logic';
  return 'injection';
}

function mapSeverity(sev: string): FindingSeverity {
  return sev === 'critical' || sev === 'high' ? 'high' : 'medium';
}

export async function runStaticBaselineAsFindings(
  targetPath: string,
  config?: ShrikeConfig['staticEngine'],
): Promise<{ findings: ObservedFinding[]; unitsAudited: number }> {
  const baseline = await runStaticBaseline({
    targetPath,
    config,
  });

  const findings: ObservedFinding[] = [];
  let idx = 0;

  for (const unit of baseline.units) {
    const unitFiles = [
      ...new Set([
        unit.entry.file,
        ...unit.middlewares.map((m) => m.file),
        ...unit.callees.map((c) => c.file),
        ...unit.sinks.map((s) => s.file),
      ]),
    ];
    const unitSymbols = [
      ...new Set([
        unit.entry.symbol,
        ...unit.middlewares.map((m) => m.symbol),
        ...unit.callees.map((c) => c.symbol),
        ...unit.sinks.map((s) => s.symbol),
      ]),
    ];

    for (const hint of unit.riskHints) {
      const cat = mapRiskHintToCategory(hint);
      if (!cat) continue;
      idx += 1;
      findings.push({
        id: `static-hint-${idx}`,
        title: `Static hypothesis (${hint}) on ${unit.entry.symbol}`,
        category: cat,
        severity: hint === 'missing_or_unlinked_middleware' ? 'high' : 'medium',
        state: 'StaticOnlyConfirmed',
        files: unitFiles,
        symbols: unitSymbols,
      });
    }
  }

  for (const sig of baseline.signals) {
    if (sig.scanner === 'shrike-indexer') continue;
    idx += 1;
    findings.push({
      id: `static-sig-${idx}`,
      title: `${sig.scanner}:${sig.ruleId} - ${sig.message}`,
      category: mapScannerSignalToCategory(sig.ruleId, sig.message, sig.scanner),
      severity: mapSeverity(sig.severity),
      state: 'StaticOnlyConfirmed',
      files: [sig.file],
      symbols: [sig.ruleId],
    });
  }

  return { findings, unitsAudited: baseline.units.length };
}

export interface CaseExecutionOutput {
  readonly findings: ObservedFinding[];
  readonly unitsAudited: number;
  readonly ledgerEntries?: readonly CostLedgerEntry[];
  readonly runId?: string;
}

export type CaseExecutor = (benchCase: BenchmarkCase) => Promise<CaseExecutionOutput>;

export interface RunBenchmarkSuiteOptions {
  readonly suite: BenchmarkSuite;
  readonly label: string;
  readonly engine: Exclude<BenchmarkRunEngine, 'sarif-import'>;
  readonly config?: ShrikeConfig;
  readonly routerFactory?: (benchCase: BenchmarkCase) => ModelRouter;
  readonly mode?: 'quick' | 'standard' | 'deep';
  readonly verifyMode?: 'auto' | 'dynamic' | 'static-only';
  readonly enablePatch?: boolean;
  readonly maxBudgetUsd?: number | null;
  readonly filter?: string;
  readonly concurrency?: number;
  readonly outDir?: string;
  readonly runsDir?: string;
  readonly caseExecutor?: CaseExecutor;
}

function matchesFilter(c: BenchmarkCase, filter?: string): boolean {
  if (!filter || filter.trim() === '') return true;
  const needle = filter.toLowerCase();
  return (
    c.id.toLowerCase().includes(needle) ||
    (c.pairId?.toLowerCase().includes(needle) ?? false) ||
    c.category.toLowerCase().includes(needle) ||
    (c.tags?.some((t) => t.toLowerCase().includes(needle)) ?? false)
  );
}

function renderRunSummaryMarkdown(result: BenchmarkRunResult): string {
  const m = result.metrics;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const lines = [
    `# Benchmark Run: ${result.label}`,
    '',
    `- **Suite**: ${result.suiteName} (\`${result.suiteId}\`)`,
    `- **Engine**: \`${result.engine}\``,
    `- **Run ID**: \`${result.runId}\``,
    `- **Created**: ${result.createdAt}`,
    '',
    '## Overall Metrics',
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Cases | ${m.totalCases} (Errors: ${m.errorCount}) |`,
    `| TP / FP / TN / FN | ${m.tp} / ${m.fp} / ${m.tn} / ${m.fn} |`,
    `| Recall (TPR) | ${pct(m.tpr)} |`,
    `| FPR | ${pct(m.fpr)} |`,
    `| Precision | ${pct(m.precision)} |`,
    `| F1 | ${pct(m.f1)} |`,
    `| Youden Index (TPR - FPR) | ${pct(m.youdenIndex)} |`,
    `| Pair Accuracy | ${m.pairPassed}/${m.pairTotal} (${pct(m.pairAccuracy)}) |`,
    `| Location Accuracy (on TP) | ${pct(m.locationAccuracy)} |`,
    `| Total Cost (USD) | $${m.costAndLatency.totalUsd.toFixed(4)} |`,
    `| Avg Latency (ms/case) | ${m.costAndLatency.avgDurationMs.toFixed(1)} |`,
    '',
    '## Per-Case Results',
    '',
    '| Case | Pair | Expected | Category | Verdict | Active/RuledOut | Time (ms) | Cost ($) |',
    '|---|---|---|---|---|---|---|---|',
    ...result.cases.map(
      (c) =>
        `| \`${c.caseId}\` | ${c.pairId ?? '-'} | ${c.expected} | ${c.category} | **${c.verdict}** | ${c.activeFindingCount}/${c.ruledOutCount} | ${c.durationMs.toFixed(1)} | $${c.costUsd.toFixed(4)} |`,
    ),
    '',
  ];
  return lines.join('\n');
}

export async function runBenchmarkSuite(
  opts: RunBenchmarkSuiteOptions,
): Promise<BenchmarkRunResult> {
  const selectedCases = opts.suite.cases.filter((c) => matchesFilter(c, opts.filter));
  if (selectedCases.length === 0) {
    throw new Error(
      `No benchmark cases in suite "${opts.suite.suiteId}" matched filter "${opts.filter}"`,
    );
  }

  const benchRunId = `bench-${opts.label.replace(/[^a-zA-Z0-9_-]/g, '-')}-${Date.now()}`;
  const concurrency = Math.max(1, opts.concurrency ?? 1);
  const allLedgerEntries: CostLedgerEntry[] = [];
  const results: CaseRunResult[] = new Array(selectedCases.length);

  const executeOne = async (benchCase: BenchmarkCase): Promise<CaseRunResult> => {
    const start = performance.now();
    try {
      let execOut: CaseExecutionOutput;

      if (opts.caseExecutor) {
        execOut = await opts.caseExecutor(benchCase);
      } else if (opts.engine === 'static-baseline') {
        const res = await runStaticBaselineAsFindings(
          benchCase.targetPath,
          opts.config?.staticEngine,
        );
        execOut = {
          findings: res.findings,
          unitsAudited: res.unitsAudited,
          ledgerEntries: [],
        };
      } else if (opts.engine === 'full') {
        if (!opts.config || !opts.routerFactory) {
          throw new Error('engine="full" requires both config and routerFactory');
        }
        const router = opts.routerFactory(benchCase);
        const runsDir =
          opts.runsDir ??
          (opts.outDir
            ? join(resolve(opts.outDir), 'audit-runs')
            : join(resolve(opts.config.reporting.runsDir), benchRunId));
        const verifyMode = opts.verifyMode ?? 'static-only';
        let bootedTarget: TargetContainerSession | null = null;
        let effectiveLiveUrl = benchCase.liveTargetUrl;
        const bootRoot = benchCase.bootPath ?? benchCase.targetPath;

        try {
          if (!effectiveLiveUrl && verifyMode !== 'static-only' && detectTargetBootManifest(bootRoot)) {
            bootedTarget = await TargetContainerRunner.start({
              runId: `${benchRunId}-${benchCase.id}`,
              bootRoot,
              healthPath: benchCase.healthPath,
            });
            effectiveLiveUrl = bootedTarget.hostUrl;
          }

          const pipelineRes = await runAuditPipeline({
            targetPath: benchCase.targetPath,
            config: opts.config,
            router,
            runsDir,
            runId: `${benchRunId}-${benchCase.id}`,
            briefPath: benchCase.briefPath,
            entryFilter: benchCase.entryFilter,
            mode: opts.mode ?? 'deep',
            verifyMode,
            maxBudgetUsd: opts.maxBudgetUsd,
            liveTargetUrl: effectiveLiveUrl,
            enablePatch: opts.enablePatch,
            nonInteractive: true,
          });

          if (pipelineRes.meta.status !== 'completed') {
            throw new Error(`Run ${pipelineRes.runId} ended with status ${pipelineRes.meta.status}`);
          }
          let verifications: VerificationResult[] = [];
          let patchReviews: PatchReview[] = [];
          try {
            const store = RunStore.openExisting(runsDir, pipelineRes.runId);
            verifications = store.listVerifications();
            patchReviews = store.listPatchReviews();
            store.close();
          } catch {
            // Optional auxiliary metadata
          }

          execOut = {
            findings: toObservedFindings(pipelineRes.findings, verifications, patchReviews),
            unitsAudited: pipelineRes.unitsAudited,
            ledgerEntries: router.ledger.snapshot(),
            runId: pipelineRes.runId,
          };
        } finally {
          if (bootedTarget) {
            await bootedTarget.teardown();
          }
        }
      } else {
        throw new Error(`engine="custom" requires caseExecutor`);
      }

      const durationMs = performance.now() - start;
      const scored = scoreCase(benchCase, execOut.findings);
      const ledger = execOut.ledgerEntries ?? [];
      allLedgerEntries.push(...ledger);

      const costUsd = ledger
        .filter((e) => e.billing === 'metered_usd')
        .reduce((acc, e) => acc + e.estimatedUsd, 0);
      const inputTokens = ledger.reduce((acc, e) => acc + e.inputTokens, 0);
      const outputTokens = ledger.reduce((acc, e) => acc + e.outputTokens, 0);

      return {
        caseId: benchCase.id,
        pairId: benchCase.pairId,
        expected: benchCase.expected,
        category: benchCase.category,
        verdict: scored.verdict,
        status: 'ok',
        durationMs,
        unitsAudited: execOut.unitsAudited,
        activeFindingCount: scored.activeFindingCount,
        ruledOutCount: scored.ruledOutCount,
        matchedFindingIds: scored.matchedFindingIds,
        locationMatched: scored.locationMatched,
        symbolMatched: scored.symbolMatched,
        dynamicallyVerified: scored.dynamicallyVerified,
        patchApproved: scored.patchApproved,
        costUsd,
        inputTokens,
        outputTokens,
        observedFindings: execOut.findings,
        runId: execOut.runId,
      };
    } catch (err) {
      const durationMs = performance.now() - start;
      return {
        caseId: benchCase.id,
        pairId: benchCase.pairId,
        expected: benchCase.expected,
        category: benchCase.category,
        verdict: 'ERROR',
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        durationMs,
        unitsAudited: 0,
        activeFindingCount: 0,
        ruledOutCount: 0,
        matchedFindingIds: [],
        locationMatched: false,
        symbolMatched: false,
        dynamicallyVerified: false,
        patchApproved: false,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        observedFindings: [],
      };
    }
  };

  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const current = nextIdx;
      nextIdx += 1;
      if (current >= selectedCases.length) break;
      results[current] = await executeOne(selectedCases[current]!);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, selectedCases.length) }, () => worker()),
  );

  const effectiveSuite: BenchmarkSuite =
    selectedCases.length === opts.suite.cases.length
      ? opts.suite
      : { ...opts.suite, cases: selectedCases };
  const metrics = aggregateMetrics(effectiveSuite, results, allLedgerEntries);

  const runResult: BenchmarkRunResult = {
    schemaVersion: '1.0',
    runId: benchRunId,
    label: opts.label,
    suiteId: opts.suite.suiteId,
    suiteName: opts.suite.name,
    engine: opts.engine,
    mode: opts.mode,
    verifyMode: opts.verifyMode,
    configSummary: opts.filter ? { filter: opts.filter } : undefined,
    createdAt: new Date().toISOString(),
    metrics,
    cases: results,
  };

  if (opts.outDir) {
    const absOut = resolve(opts.outDir);
    mkdirSync(absOut, { recursive: true });
    atomicWriteJson(join(absOut, 'run-result.json'), runResult);
    atomicWriteText(join(absOut, 'summary.md'), renderRunSummaryMarkdown(runResult));
  }

  return runResult;
}
