import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRunMetrics, runAuditPipeline } from '../packages/core/src';
import { RunControl } from '../packages/core/src/run-control';
import { loadConfig, ModelRouter } from '../packages/router/src';
import { replayEvents, RunStore } from '../packages/store/src';

const roots: string[] = [];
function tempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'shrike-telemetry-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('event cursor preserves split UTF-8 characters and counts invalid records', () => {
  const store = new RunStore(tempRoot(), 'r');
  const path = join(store.stateDir, 'events.jsonl');
  const data = 'a'.repeat(65535 - '{"detail":"'.length) + '中文';
  store.appendEvent({ detail: data, seq: 1 });
  store.appendEvent({ seq: 2 });
  appendFileSync(path, 'null\n{"truncated":');
  const bad: number[] = [];
  expect([...replayEvents(store.runDir, { onInvalid: n => bad.push(n) })][0]?.detail).toBe(data);
  expect(bad).toEqual([3, 4]);
  expect([...replayEvents(store.runDir, { afterSeq: 1 })]).toEqual([{ seq: 2 }]);
  store.close();
});

test('stats CLI reads a historical log without rendering raw content or mixing run IDs', () => {
  const dir = tempRoot();
  const store = new RunStore(dir, 'stats');
  const meta = { runId: 'stats', targets: ['private-target'], mode: 'quick' as const, scopeMode: 'auto' as const,
    verifyMode: 'static-only' as const, status: 'partial' as const, createdAt: '', updatedAt: '' };
  store.saveRunMetadata(meta);
  const emit = (seq: number, fields: Record<string, unknown>) =>
    store.appendEvent({ runId: 'stats', seq, timestamp: new Date(1000 * seq).toISOString(), ...fields });
  emit(1, { type: 'stage:changed', stage: 'static', detail: 'private-content' });
  emit(2, { type: 'stage:changed', stage: 'static', rssBytes: 800 });
  emit(3, { type: 'agent:status', agentId: 'w', status: 'completed' });
  emit(4, { type: 'stage:changed', stage: 'report' });
  emit(5, { type: 'usage:updated', inputTokens: 9, outputTokens: 2, estimatedUsd: 0.5 });
  emit(6, { type: 'usage:updated', runId: 'other', inputTokens: 900 });
  emit(7, { type: 'run:failed' });
  const metrics = readRunMetrics(store.runDir, meta);
  expect(metrics.stagesMs).toEqual({ static: 3000, report: 3000 });
  expect(metrics.sequenceGaps).toBe(1);
  expect(metrics.workers.completionRate).toBe(1);
  expect(metrics.peakSampledRssBytes).toBe(800);
  expect(metrics.inputTokens).toBe(9);
  expect(metrics.estimatedUsd).toBe(0.5);
  store.close();
  const result = Bun.spawnSync([process.execPath, 'apps/cli/src/index.ts', 'stats', 'stats', '--runs-dir', dir, '--json']);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).not.toContain('private-');
  expect(JSON.parse(result.stdout.toString())).toEqual(metrics);
});

test('budget accounting is scoped to a run and preserves the first stop reason', () => {
  const external = new AbortController();
  const control = new RunControl(1, external.signal);
  control.charge(0.75);
  expect(control.reason).toBeUndefined();
  control.charge(0.25);
  expect(control.signal.aborted).toBe(true);
  external.abort();
  expect(control.reason).toBe('budget_exceeded');
  expect(new RunControl(1).spentUsd).toBe(0);
});

test('pre-cancelled runs are recorded without launching workers', async () => {
  const { config } = loadConfig('config.example.yml');
  const router = new ModelRouter(config);
  const result = await runAuditPipeline({ config, router, runsDir: tempRoot(), targetPath: tempRoot(),
    verifyMode: 'static-only', signal: AbortSignal.abort() });
  expect(result.meta.status).toBe('cancelled');
  expect(result.exitCode).toBe(130);
  expect(result.meta.workers?.total).toBe(0);
  expect((await Bun.file(join(result.runDir, 'run.json')).json()).status).toBe('cancelled');
});

test('continuing an event log keeps sequence and isolates a torn final line', async () => {
  const { continueRunLog } = await import('../packages/core/src/run-log');
  const dir = tempRoot();
  const first = new RunStore(dir, 'history');
  first.appendEvent({ runId: 'history', seq: 8, type: 'run:completed' });
  appendFileSync(join(first.stateDir, 'events.jsonl'), '{"seq":9,');
  first.close();
  const store = RunStore.openExisting(dir, 'history');
  const bus = continueRunLog(store, 'history');
  bus.emit({ type: 'stage:changed', stage: 'report', detail: 'summary' });
  expect(store.listEvents().map(e => e.seq)).toEqual([8, 9]);
  store.close();
});

test('cancellation reaches an active session and prevents queued starts', async () => {
  const { config } = loadConfig('config.example.yml');
  config.budget.maxConcurrentAgents = 1;
  const router = new ModelRouter(config);
  const controller = new AbortController();
  let starts = 0;
  let aborted = false;
  router.spawnForRole = async (_, spec) => {
    starts++;
    controller.abort();
    aborted = spec.signal?.aborted ?? false;
    throw new Error('cancelled');
  };
  const targetPath = tempRoot();
  await Bun.write(join(targetPath, 'routes/ping.ts'), 'router.get("/ping", (req, res) => res.end());');
  const result = await runAuditPipeline({ targetPath, runsDir: tempRoot(), config, router,
    signal: controller.signal, verifyMode: 'static-only', mode: 'deep', forceDeep: true });
  expect(aborted).toBe(true);
  expect(starts).toBe(1);
  expect(result.meta.workers?.total).toBeGreaterThan(1);
  expect(result.meta.status).toBe('cancelled');
  expect(result.exitCode).toBe(130);
  expect(result.unitsAudited).toBe(0);
});

test('readRunMetrics flags missing terminal events, cost undercounting, and tracks controller/child RSS peaks', () => {
  const dir = tempRoot();
  const store = new RunStore(dir, 'incomplete-metrics');
  const meta = {
    runId: 'incomplete-metrics',
    targets: ['repo'],
    mode: 'quick' as const,
    scopeMode: 'auto' as const,
    verifyMode: 'static-only' as const,
    status: 'completed' as const,
    spentUsd: 1.25,
    createdAt: '',
    updatedAt: '',
  };
  store.saveRunMetadata(meta);
  store.appendEvent({
    runId: 'incomplete-metrics',
    seq: 1,
    type: 'run:started',
    timestamp: new Date(1000).toISOString(),
    rssBytes: 40_000,
    peakRssBytes: 90_000,
    childRssBytes: 25_000,
  });
  store.appendEvent({
    runId: 'incomplete-metrics',
    seq: 2,
    type: 'usage:updated',
    timestamp: new Date(2000).toISOString(),
    inputTokens: 100,
    outputTokens: 50,
    estimatedUsd: 0.25,
  });
  const metrics = readRunMetrics(store.runDir, meta);
  expect(metrics.peakSampledRssBytes).toBe(40_000);
  expect(metrics.peakControllerRssBytes).toBe(90_000);
  expect(metrics.peakChildRssBytes).toBe(25_000);
  expect(metrics.recordedSpentUsd).toBe(1.25);
  expect(metrics.completeness.complete).toBe(false);
  expect(metrics.completeness.hasStartEvent).toBe(true);
  expect(metrics.completeness.hasTerminalEvent).toBe(false);
  expect(metrics.completeness.hasChildRssSamples).toBe(true);
  expect(metrics.completeness.warnings.some((w) => w.includes('Missing terminal run event'))).toBe(true);
  expect(metrics.completeness.warnings.some((w) => w.includes('lower than recorded run spentUsd'))).toBe(true);
  store.close();
});

test('native indexer bridge streams large JSON output and reports transfer stats', async () => {
  const { findNativeBinary, runNativeIndexerWithStats } = await import('../packages/native/src');
  if (!findNativeBinary('shrike-indexer')) return;
  const repoDir = tempRoot();
  for (let i = 0; i < 60; i++) {
    await Bun.write(
      join(repoDir, `routes/r_${i}.ts`),
      `import { Router } from 'express';\nconst router = Router();\nrouter.get('/item/${i}', (req, res) => res.json({ id: req.query.id }));\nexport default router;\n`,
    );
  }
  const { units, stats } = await runNativeIndexerWithStats({ root: repoDir });
  expect(units.length).toBeGreaterThanOrEqual(60);
  expect(stats.stdoutBytes).toBeGreaterThan(10_000);
  expect(stats.durationMs).toBeGreaterThanOrEqual(0);
  expect(stats.controllerRssBeforeBytes).toBeGreaterThan(0);
  expect(stats.controllerRssAfterBytes).toBeGreaterThan(0);
});
