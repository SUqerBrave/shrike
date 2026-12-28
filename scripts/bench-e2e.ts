import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AgentCoordinator,
  RunControl,
  ShrikeEventBus,
  TaskScheduler,
  readRunMetrics,
  verifyReportConsistency,
  writeReports,
} from '../packages/core/src';
import { attachRunLog } from '../packages/core/src/run-log';
import { findNativeBinary, runNativeIndexerWithStats } from '../packages/native/src';
import { loadConfig } from '../packages/router/src';
import type { StoredTaskSpec } from '../packages/store/src';
import { RunStore } from '../packages/store/src';

interface RunSample {
  readonly iteration: number;
  readonly indexerMs: number;
  readonly indexerUnits: number;
  readonly indexerStdoutBytes: number;
  readonly pipelineMs: number;
  readonly totalMs: number;
  readonly controllerRssBeforeBytes: number;
  readonly controllerRssAfterBytes: number;
  readonly controllerPeakRssBytes: number;
  readonly childPeakRssBytes: number | null;
  readonly reportConsistencyOk: boolean;
  readonly metricsComplete: boolean;
}

interface RangeSummary {
  readonly min: number;
  readonly median: number;
  readonly p95: number;
  readonly max: number;
}

export interface E2eBenchmarkSnapshot {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly platform: string;
  readonly arch: string;
  readonly bunVersion: string;
  readonly targetKind: 'synthetic' | 'custom';
  readonly fileCount: number;
  readonly runs: number;
  readonly summary: {
    readonly totalMs: RangeSummary;
    readonly indexerMs: RangeSummary;
    readonly pipelineMs: RangeSummary;
    readonly indexerUnits: number;
    readonly indexerStdoutBytes: number;
    readonly controllerPeakRssBytes: RangeSummary;
    readonly childPeakRssBytes: RangeSummary | null;
  };
  readonly samples: RunSample[];
  readonly comparison?: {
    readonly baselinePath: string;
    readonly maxRegressionPct: number;
    readonly medianDeltaPct: number;
    readonly p95DeltaPct: number;
    readonly memoryDeltaPct: number;
    readonly regressed: boolean;
    readonly reasons: string[];
  };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarizeRange(values: readonly number[]): RangeSummary {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 100) / 100;
  return {
    min: sorted[0]!,
    median,
    p95: percentile(sorted, 95),
    max: sorted[sorted.length - 1]!,
  };
}

function generateSyntheticRepo(root: string, fileCount: number): void {
  const modules = ['auth', 'billing', 'orders', 'users', 'webhooks', 'admin', 'reports', 'inventory'];
  for (const mod of modules) {
    mkdirSync(join(root, 'src', mod), { recursive: true });
  }
  for (let i = 0; i < fileCount; i++) {
    const mod = modules[i % modules.length]!;
    const filePath = join(root, 'src', mod, `handler_${i}.ts`);
    writeFileSync(
      filePath,
      [
        `import { Router } from 'express';`,
        `const router = Router();`,
        `export function requireAuth_${i}(req: any, res: any, next: any) { if (!req.user) return res.status(401).end(); next(); }`,
        `export function queryRecord_${i}(db: any, id: string) { return db.query("SELECT * FROM ${mod} WHERE id = '" + id + "'"); }`,
        `router.post('/api/${mod}/item-${i}', requireAuth_${i}, async (req: any, res: any) => {`,
        `  const row = await queryRecord_${i}(req.db, String(req.body?.id ?? ''));`,
        `  res.json({ ok: true, row });`,
        `});`,
        `export default router;`,
        '',
      ].join('\n'),
      'utf8',
    );
  }
}

function measureChildIndexerPeakRssBytes(targetRoot: string): number | null {
  const bin = findNativeBinary('shrike-indexer');
  if (!bin || !existsSync('/usr/bin/time')) return null;
  const flag = process.platform === 'darwin' ? '-l' : '-v';
  const proc = Bun.spawnSync(['/usr/bin/time', flag, bin, '--root', resolve(targetRoot)], {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) return null;
  const stderr = proc.stderr.toString();
  if (process.platform === 'darwin') {
    const m = stderr.match(/(\d+)\s+maximum resident set size/i);
    return m ? Number(m[1]) : null;
  }
  const m = stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/i);
  return m ? Number(m[1]) * 1024 : null;
}

async function runSingleIteration(
  iteration: number,
  targetRoot: string,
  runsRoot: string,
): Promise<RunSample> {
  const { config } = loadConfig('config.example.yml');
  const totalStart = performance.now();
  const { units, stats } = await runNativeIndexerWithStats({ root: targetRoot });
  const childPeakRssBytes = measureChildIndexerPeakRssBytes(targetRoot);

  const pipelineStart = performance.now();
  const runId = `e2e-bench-${iteration}-${Date.now()}`;
  const store = new RunStore(runsRoot, runId);
  try {
    const eventBus = new ShrikeEventBus({ runId });
    const detachLog = attachRunLog(store, eventBus, runId);
    const coordinator = new AgentCoordinator(store, { eventBus, runId });
    const control = new RunControl(config.budget.maxUsd);

    eventBus.emit({
      type: 'run:started',
      targetPath: targetRoot,
      mode: 'quick',
      verifyMode: 'static-only',
    });
    eventBus.emit({ type: 'stage:changed', stage: 'static', detail: `Indexed ${units.length} unit(s)` });

    const sampledUnits = units.slice(0, Math.min(units.length, 60));
    const tasks: StoredTaskSpec[] = sampledUnits.map((u, idx) => ({
      taskId: `task-${idx}`,
      unitId: u.unitId,
      agentId: `worker-${idx}`,
      agentName: `bench_worker@${u.unitId}`,
      role: 'sast_triage',
      payload: { skills: ['source_aware_sast'], prompt: `bench:${u.entry.symbol}` },
    }));

    eventBus.emit({ type: 'stage:changed', stage: 'audit', detail: `${tasks.length} worker(s)` });
    const scheduler = new TaskScheduler({
      runStore: store,
      coordinator,
      control,
      maxConcurrent: 8,
    });
    scheduler.enqueue(tasks);
    await scheduler.drain(async () => ({ status: 'completed' }));

    eventBus.emit({ type: 'stage:changed', stage: 'report', detail: 'Writing reports' });
    const now = new Date().toISOString();
    const meta = {
      runId,
      targets: [targetRoot],
      mode: 'quick' as const,
      verifyMode: 'static-only' as const,
      scopeMode: 'auto' as const,
      status: 'completed' as const,
      createdAt: now,
      updatedAt: now,
      spentUsd: 0,
      workers: {
        total: tasks.length,
        completed: tasks.length,
        unfinished: [] as string[],
      },
      formats: ['json', 'md', 'sarif'] as Array<'json' | 'md' | 'sarif'>,
    };
    store.saveRunMetadata(meta);
    const reportResult = writeReports(
      store,
      meta,
      {},
      true,
    );
    eventBus.emit({
      type: 'run:completed',
      unitsAudited: sampledUnits.length,
      activeFindings: 0,
      exitCode: 0,
      reportPaths: reportResult.reportPaths,
    });
    detachLog();

    const consistency = verifyReportConsistency(store.runDir, store);
    const metrics = readRunMetrics(store.runDir, meta);
    const pipelineMs = Math.round(performance.now() - pipelineStart);
    const totalMs = Math.round(performance.now() - totalStart);
    const controllerPeakRssBytes = process.resourceUsage().maxRSS * 1024;

    return {
      iteration,
      indexerMs: stats.durationMs,
      indexerUnits: units.length,
      indexerStdoutBytes: stats.stdoutBytes,
      pipelineMs,
      totalMs,
      controllerRssBeforeBytes: stats.controllerRssBeforeBytes,
      controllerRssAfterBytes: stats.controllerRssAfterBytes,
      controllerPeakRssBytes,
      childPeakRssBytes,
      reportConsistencyOk: consistency.ok,
      metricsComplete: metrics.completeness.complete,
    };
  } finally {
    store.close();
  }
}

function pctDelta(current: number, baseline: number): number {
  if (baseline <= 0) return 0;
  return Math.round(((current - baseline) / baseline) * 10000) / 100;
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      target: { type: 'string' },
      files: { type: 'string', default: '400' },
      runs: { type: 'string', default: '3' },
      out: { type: 'string' },
      'history-dir': { type: 'string' },
      baseline: { type: 'string' },
      'max-regression-pct': { type: 'string', default: '30' },
    },
  });

  const runs = Number(values.runs);
  const fileCount = Number(values.files);
  const maxRegressionPct = Number(values['max-regression-pct']);
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 50) {
    throw new Error('--runs must be an integer between 1 and 50');
  }
  if (!Number.isSafeInteger(fileCount) || fileCount < 1 || fileCount > 20_000) {
    throw new Error('--files must be an integer between 1 and 20000');
  }
  if (!Number.isFinite(maxRegressionPct) || maxRegressionPct <= 0) {
    throw new Error('--max-regression-pct must be a positive number');
  }

  const tempWork = mkdtempSync(join(tmpdir(), 'shrike-e2e-bench-'));
  const runsRoot = join(tempWork, 'runs');
  mkdirSync(runsRoot, { recursive: true });
  let targetRoot: string;
  let targetKind: 'synthetic' | 'custom';

  try {
    if (values.target) {
      targetRoot = resolve(values.target);
      if (!existsSync(targetRoot)) throw new Error(`Target directory not found: ${targetRoot}`);
      targetKind = 'custom';
    } else {
      targetRoot = join(tempWork, 'synthetic-repo');
      mkdirSync(targetRoot, { recursive: true });
      generateSyntheticRepo(targetRoot, fileCount);
      targetKind = 'synthetic';
    }

    const samples: RunSample[] = [];
    for (let i = 1; i <= runs; i++) {
      const sample = await runSingleIteration(i, targetRoot, runsRoot);
      if (!sample.reportConsistencyOk) {
        throw new Error(`Report consistency check failed on iteration ${i}`);
      }
      if (!sample.metricsComplete) {
        throw new Error(`Metrics completeness check failed on iteration ${i}`);
      }
      samples.push(sample);
    }

    const childRssValues = samples
      .map((s) => s.childPeakRssBytes)
      .filter((v): v is number => typeof v === 'number' && v > 0);

    let comparison: E2eBenchmarkSnapshot['comparison'];
    const summary: E2eBenchmarkSnapshot['summary'] = {
      totalMs: summarizeRange(samples.map((s) => s.totalMs)),
      indexerMs: summarizeRange(samples.map((s) => s.indexerMs)),
      pipelineMs: summarizeRange(samples.map((s) => s.pipelineMs)),
      indexerUnits: samples[0]!.indexerUnits,
      indexerStdoutBytes: samples[0]!.indexerStdoutBytes,
      controllerPeakRssBytes: summarizeRange(samples.map((s) => s.controllerPeakRssBytes)),
      childPeakRssBytes: childRssValues.length > 0 ? summarizeRange(childRssValues) : null,
    };

    if (values.baseline) {
      const baselinePath = resolve(values.baseline);
      const base = JSON.parse(readFileSync(baselinePath, 'utf8')) as E2eBenchmarkSnapshot;
      const medianDeltaPct = pctDelta(summary.totalMs.median, base.summary.totalMs.median);
      const p95DeltaPct = pctDelta(summary.totalMs.p95, base.summary.totalMs.p95);
      const memoryDeltaPct = pctDelta(
        summary.controllerPeakRssBytes.max,
        base.summary.controllerPeakRssBytes.max,
      );
      const reasons: string[] = [];
      if (medianDeltaPct > maxRegressionPct) {
        reasons.push(`median totalMs regressed by +${medianDeltaPct}% (> ${maxRegressionPct}%)`);
      }
      if (p95DeltaPct > maxRegressionPct) {
        reasons.push(`p95 totalMs regressed by +${p95DeltaPct}% (> ${maxRegressionPct}%)`);
      }
      if (memoryDeltaPct > maxRegressionPct) {
        reasons.push(`controller peak RSS regressed by +${memoryDeltaPct}% (> ${maxRegressionPct}%)`);
      }
      comparison = {
        baselinePath,
        maxRegressionPct,
        medianDeltaPct,
        p95DeltaPct,
        memoryDeltaPct,
        regressed: reasons.length > 0,
        reasons,
      };
    }

    const snapshot: E2eBenchmarkSnapshot = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      bunVersion: Bun.version,
      targetKind,
      fileCount: targetKind === 'synthetic' ? fileCount : samples[0]!.indexerUnits,
      runs,
      summary,
      samples,
      ...(comparison ? { comparison } : {}),
    };

    const json = JSON.stringify(snapshot, null, 2);
    if (values.out) {
      const outPath = resolve(values.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${json}\n`, 'utf8');
    }
    if (values['history-dir']) {
      const histDir = resolve(values['history-dir']);
      mkdirSync(histDir, { recursive: true });
      const stamp = snapshot.generatedAt.replace(/[:.]/g, '-');
      writeFileSync(join(histDir, `e2e-${stamp}.json`), `${json}\n`, 'utf8');
    }

    console.log(json);
    if (comparison?.regressed) {
      console.error(`Benchmark regression detected: ${comparison.reasons.join('; ')}`);
      process.exit(1);
    }
  } finally {
    rmSync(tempWork, { recursive: true, force: true });
  }
}

await main();
