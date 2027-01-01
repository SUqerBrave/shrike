import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAuditArgs } from '../apps/cli/src/commands/audit';
import {
  AgentCoordinator,
  REPORT_VERSION,
  RunControl,
  ShrikeEventBus,
  applyPreconditionDecisions,
  loadReportJson,
  resumeAuditRun,
  runAuditPipeline,
  sanitizeConfigSnapshot,
  verifyReportConsistency,
} from '../packages/core/src';
import { runExitCode, summarizeRun } from '../packages/core/src/run-result';
import { loadConfig, ModelRouter } from '../packages/router/src';
import { RunStore, atomicWriteText } from '../packages/store/src';

const roots: string[] = [];
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'shrike-integrity-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(root, 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

type MockSession = Awaited<ReturnType<ModelRouter['spawnForRole']>>;

function createCompletingSession(onTurn?: () => void, costUsd = 0): MockSession {
  return {
    sessionId: `mock-${Math.random().toString(36).slice(2, 6)}`,
    providerId: 'mock',
    modelId: 'mock-model',
    policyZone: 'defensive_frontier',
    async *send() {
      yield {
        type: 'usage' as const,
        payload: { inputTokens: 10, outputTokens: 5, durationMs: 1, estimatedUsd: costUsd },
        timestampMs: Date.now(),
      };
      yield {
        type: 'done' as const,
        payload: { finishReason: 'stop', text: 'Audit complete.' },
        timestampMs: Date.now(),
      };
      onTurn?.();
    },
    async cancel() {},
    async close() {},
  };
}

test('omitted CLI flags preserve config and invalid enum values are rejected', () => {
  const opts = parseAuditArgs(['--config', 'local.yml', 'repo', '-n']);
  expect(opts.targetPath).toBe('repo');
  expect(opts.verifyMode).toBeUndefined();
  expect(opts.failOn).toBeUndefined();
  expect(parseAuditArgs(['-t', 'repo', '--fail-on', 'medium']).failOn).toBe('medium');
  for (const flag of ['--mode', '--scope', '--verify', '--format', '--fail-on']) {
    expect(() => parseAuditArgs(['-t', 'repo', flag, 'invalid'])).toThrow();
  }
});

test('worker failure produces an incomplete report and resume retries until healthy', async () => {
  const runsDir = tempRoot();
  const targetPath = join(runsDir, 'repo');
  mkdirSync(join(targetPath, 'routes'), { recursive: true });
  writeFileSync(join(targetPath, 'routes/ping.ts'), 'router.get("/ping", async (req,res)=>{res.json({ok:true});});');
  const { config } = loadConfig('config.example.yml');
  const router = new ModelRouter(config);
  router.spawnForRole = async () => { throw new Error('mock offline'); };
  const eventBus = new ShrikeEventBus();
  const result = await runAuditPipeline({
    runsDir, targetPath, config, router, eventBus, mode: 'quick', verifyMode: 'static-only',
    nonInteractive: true, forceDeep: true, formats: ['json'],
  });
  expect(result.meta.status).toBe('failed');
  expect(result.exitCode).toBe(1);
  expect(result.unitsAudited).toBe(0);
  expect(result.meta.workers?.completed).toBe(0);
  expect(result.meta.workers?.total).toBe(1);
  expect(eventBus.history().at(-1)?.type).toBe('run:failed');
  const file = Bun.file(join(result.runDir, 'report.json'));
  expect((await file.json()).meta.status).toBe('failed');

  // Resuming while still offline retries the unfinished worker and preserves failure (never marks completed)
  const stillFailed = await resumeAuditRun({ runsDir, runId: result.runId, config, router });
  expect(stillFailed.meta.status).toBe('failed');
  expect(stillFailed.exitCode).toBe(1);
  expect(stillFailed.resumedWorkers).toBe(1);
  expect((await Bun.file(join(result.runDir, 'run.json')).json()).status).toBe('failed');

  // Once the router recovers, resume finishes the previously failed worker
  const healthyRouter = new ModelRouter(config);
  healthyRouter.spawnForRole = async () => createCompletingSession();
  const recovered = await resumeAuditRun({ runsDir, runId: result.runId, config, router: healthyRouter });
  expect(recovered.meta.status).toBe('completed');
  expect(recovered.exitCode).toBe(0);
  expect(recovered.resumedWorkers).toBe(1);
  expect((await Bun.file(join(result.runDir, 'run.json')).json()).status).toBe('completed');
});

test('interrupted partial or paused runs skip completed workers on resume and enforce cumulative budget', async () => {
  const runsDir = tempRoot();
  const targetPath = join(runsDir, 'repo');
  mkdirSync(join(targetPath, 'routes'), { recursive: true });
  writeFileSync(
    join(targetPath, 'routes/a.ts'),
    'router.get("/a", async (req,res)=>{res.json({a:1});});\nrouter.get("/b", async (req,res)=>{res.json({b:2});});',
  );
  const { config } = loadConfig('config.example.yml');
  config.budget.maxConcurrentAgents = 1;

  const executedAgents: string[] = [];
  const control = new RunControl(5);
  const router = new ModelRouter(config);
  let calls = 0;
  router.spawnForRole = async (_role, opts) => {
    executedAgents.push(opts.agentId);
    calls += 1;
    if (calls === 2) {
      control.pause();
      throw new Error('operator_pause');
    }
    return createCompletingSession(undefined, 1.5);
  };

  const first = await runAuditPipeline({
    runsDir,
    targetPath,
    config,
    router,
    control,
    mode: 'quick',
    verifyMode: 'static-only',
    forceDeep: true,
    formats: ['json', 'md', 'sarif'],
  });
  expect(first.meta.status).toBe('paused');
  expect(first.meta.pauseReason).toBe('operator_pause');
  expect(first.meta.workers?.completed).toBe(1);
  expect(first.meta.workers?.total).toBeGreaterThanOrEqual(2);
  expect(first.meta.spentUsd).toBeGreaterThanOrEqual(1.5);

  // Resume with budget already exceeded by prior cumulative spend -> pauses immediately without running workers
  const budgetBlocked = await resumeAuditRun({
    runsDir,
    runId: first.runId,
    config,
    router: new ModelRouter(config),
    maxBudgetUsd: 1.0,
  });
  expect(budgetBlocked.meta.status).toBe('paused');
  expect(budgetBlocked.meta.pauseReason).toBe('budget_exceeded');
  expect(budgetBlocked.resumedWorkers).toBe(0);

  // Resume with sufficient budget -> skips the already-completed worker and runs only remaining worker(s)
  const resumedAgents: string[] = [];
  const resumeRouter = new ModelRouter(config);
  resumeRouter.spawnForRole = async (_role, opts) => {
    resumedAgents.push(opts.agentId);
    return createCompletingSession(undefined, 0.5);
  };
  const resumed = await resumeAuditRun({
    runsDir,
    runId: first.runId,
    config,
    router: resumeRouter,
    maxBudgetUsd: 5.0,
  });
  expect(resumed.meta.status).toBe('completed');
  expect(resumed.exitCode).toBe(0);
  expect(resumedAgents).not.toContain(executedAgents[0]);
  expect(resumedAgents.length).toBe(first.meta.workers!.unfinished.length);
  const store = new RunStore(runsDir, first.runId, { readonly: true });
  expect(verifyReportConsistency(first.runDir, store).ok).toBe(true);
  store.close();
});

test('partial and budget stops take priority over the severity threshold', () => {
  const node = { name: 'worker', role: 'auditor_deep' as const, parentId: 'root', updatedAt: '' };
  const ok = { ...node, agentId: 'a', status: 'completed' as const };
  const partial = summarizeRun([ok, { ...node, agentId: 'b', status: 'failed' }]);
  expect(partial.status).toBe('partial');
  expect(runExitCode(partial.status, true)).toBe(3);
  const paused = summarizeRun([ok, { ...node, agentId: 'b', status: 'stopped', summary: 'budget_exceeded' }]);
  expect(paused.status).toBe('paused');
  expect(runExitCode(paused.status, false)).toBe(1);
});

test('agent updates are incremental and SQLite takes precedence over a stale snapshot', () => {
  const runsDir = tempRoot();
  const store = new RunStore(runsDir, 'r');
  const coordinator = new AgentCoordinator(store);
  for (let i = 0; i < 100; i++) {
    coordinator.register({ agentId: String(i), name: 'worker', role: 'auditor_deep' });
  }
  store.flushAgents();
  coordinator.setStatus('0', 'failed', 'offline');
  expect(store.db.query('SELECT total_changes() AS n').get()).toEqual({ n: 101 });
  const reader = new RunStore(runsDir, 'r', { readonly: true });
  expect(reader.loadAgentGraphSnapshot()?.agents?.[0]?.summary).toBe('offline');
  reader.close();
  store.close();
});

test('report traceability metadata is captured, redacted, preserved after confirm, and backward compatible', async () => {
  const runsDir = tempRoot();
  const targetPath = join(runsDir, 'repo');
  mkdirSync(join(targetPath, 'routes'), { recursive: true });
  writeFileSync(join(targetPath, 'routes/ping.ts'), 'router.get("/ping", async (req,res)=>{res.json({ok:true});});');
  // Initialize a real git repo to test gitRevision capture
  Bun.spawnSync(['git', 'init'], { cwd: targetPath });
  Bun.spawnSync(['git', 'config', 'user.email', 'test@example.com'], { cwd: targetPath });
  Bun.spawnSync(['git', 'config', 'user.name', 'Test'], { cwd: targetPath });
  Bun.spawnSync(['git', 'add', '.'], { cwd: targetPath });
  Bun.spawnSync(['git', 'commit', '-m', 'init'], { cwd: targetPath });

  const { config } = loadConfig('config.example.yml');
  const snap = sanitizeConfigSnapshot(config, { mode: 'quick' });
  expect(JSON.stringify(snap)).not.toContain('apiKeyEnv');

  const router = new ModelRouter(config);
  router.spawnForRole = async () => createCompletingSession();
  const res = await runAuditPipeline({
    runsDir,
    targetPath,
    config,
    router,
    mode: 'quick',
    verifyMode: 'static-only',
    forceDeep: true,
    formats: ['json', 'md', 'sarif'],
  });
  const doc = loadReportJson(res.runDir)!;
  expect(doc.reportVersion).toBe(REPORT_VERSION);
  expect(doc.gitRevision?.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(doc.gitRevision?.dirty).toBe(false);
  expect(doc.configSnapshot).toBeDefined();

  // Confirm preserves reportVersion, gitRevision, configSnapshot, costLedger, patchSummary
  const store = RunStore.openExisting(runsDir, res.runId);
  applyPreconditionDecisions(store, res.runId, []);
  const afterConfirm = loadReportJson(res.runDir)!;
  expect(afterConfirm.reportVersion).toBe(REPORT_VERSION);
  expect(afterConfirm.gitRevision?.commit).toBe(doc.gitRevision?.commit);
  expect(afterConfirm.configSnapshot).toEqual(doc.configSnapshot);
  expect(verifyReportConsistency(res.runDir, store).ok).toBe(true);
  store.close();

  // Legacy report.json without reportVersion remains readable and produces only a warning
  const legacyStore = new RunStore(runsDir, 'legacy-rep');
  legacyStore.saveRunMetadata({
    runId: 'legacy-rep', targets: ['repo'], mode: 'quick', scopeMode: 'auto',
    verifyMode: 'static-only', formats: ['json'], status: 'completed', createdAt: '', updatedAt: '',
  });
  writeFileSync(join(legacyStore.runDir, 'report.json'), JSON.stringify({
    meta: legacyStore.getRunMetadata('legacy-rep'),
    findings: [],
    coverage: [],
    preconditions: [],
  }));
  const loadedLegacy = loadReportJson(legacyStore.runDir)!;
  expect(loadedLegacy.reportVersion).toBe(0);
  const consistency = verifyReportConsistency(legacyStore.runDir, legacyStore);
  expect(consistency.ok).toBe(true);
  expect(consistency.warnings.some((w) => w.includes('Legacy report.json'))).toBe(true);
  legacyStore.close();
});

test('confirmation preserves report formats, prior costs and patch decisions', async () => {
  const store = new RunStore(tempRoot(), 'r');
  store.saveRunMetadata({ runId: 'r', targets: ['repo'], mode: 'quick', scopeMode: 'auto',
    verifyMode: 'static-only', formats: ['json'], status: 'completed', createdAt: '', updatedAt: '' });
  const file = join(store.runDir, 'report.json');
  const extras = { costLedger: [{ calls: 7 }], patchSummary: { approved: ['a'], withheld: [] } };
  writeFileSync(file, JSON.stringify(extras));
  applyPreconditionDecisions(store, 'r', []);
  expect(await Bun.file(file).json()).toMatchObject(extras);
  expect(existsSync(join(store.runDir, 'report.md'))).toBe(false);
  store.close();
});

test('resume leaves a legacy paused run without task queue intact', async () => {
  const runsDir = tempRoot();
  const store = new RunStore(runsDir, 'paused');
  const { config } = loadConfig('config.example.yml');
  store.saveRunMetadata({ runId: 'paused', targets: ['repo'], mode: 'quick', scopeMode: 'auto',
    verifyMode: 'static-only', status: 'paused', createdAt: '', updatedAt: '' });
  const coordinator = new AgentCoordinator(store);
  coordinator.register({ agentId: 'root', name: 'root', role: 'auditor_deep' });
  coordinator.register({ agentId: 'w', name: 'worker', role: 'auditor_deep' });
  store.close();
  await expect(resumeAuditRun({ runsDir, runId: 'paused', config, router: new ModelRouter(config) }))
    .rejects.toThrow('Incomplete audit checkpoint');
  const reader = new RunStore(runsDir, 'paused', { readonly: true });
  expect(reader.getRunMetadata('paused')?.status).toBe('paused');
  expect(reader.loadAgentGraphSnapshot()?.agents?.[1]?.status).toBe('running');
  reader.close();
});

test('reopening an old SQLite schema retains summaries from its JSON snapshot', () => {
  const runsDir = tempRoot();
  const store = new RunStore(runsDir, 'legacy');
  store.saveAgentGraphSnapshot({ agents: [{
    agentId: 'a', name: 'worker', role: 'auditor_deep', status: 'failed', summary: 'offline', updatedAt: 't',
  }] });
  store.db.run('ALTER TABLE agents DROP COLUMN summary');
  store.close();
  const reopened = RunStore.openExisting(runsDir, 'legacy');
  expect(reopened.loadAgentGraphSnapshot()?.agents?.[0]?.summary).toBe('offline');
  reopened.close();
});

test('SIGKILL mid-run never marks run completed and allows full recovery via resume', async () => {
  const runsDir = tempRoot();
  const targetPath = join(runsDir, 'repo');
  mkdirSync(join(targetPath, 'routes'), { recursive: true });
  writeFileSync(join(targetPath, 'routes/ping.ts'), 'router.get("/ping", async (req,res)=>{res.json({ok:true});});');
  const scriptPath = join(runsDir, 'kill-child.ts');
  writeFileSync(
    scriptPath,
    `
import { runAuditPipeline } from ${JSON.stringify(join(process.cwd(), 'packages/core/src/index.ts'))};
import { loadConfig, ModelRouter } from ${JSON.stringify(join(process.cwd(), 'packages/router/src/index.ts'))};
const { config } = loadConfig('config.example.yml');
const router = new ModelRouter(config);
router.spawnForRole = async () => ({
  sessionId: 'child-mock',
  providerId: 'mock',
  modelId: 'mock',
  policyZone: 'defensive_frontier',
  async *send() {
    yield { type: 'usage', payload: { inputTokens: 1, outputTokens: 1, durationMs: 1, estimatedUsd: 0.75 } };
    console.log('WORKER_STARTED');
    await new Promise((r) => setTimeout(r, 60000));
    yield { type: 'done' as const, payload: { finishReason: 'stop', text: '' }, timestampMs: Date.now() };
  },
  async cancel() {},
  async close() {},
});
await runAuditPipeline({
  runsDir: ${JSON.stringify(runsDir)},
  runId: 'killed-run',
  maxBudgetUsd: 3,
  targetPath: ${JSON.stringify(targetPath)},
  config,
  router,
  mode: 'quick',
  verifyMode: 'static-only',
  forceDeep: true,
  formats: ['json'],
});
`,
  );

  const proc = Bun.spawn(['bun', 'run', scriptPath], {
    cwd: process.cwd(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const reader = proc.stdout.getReader();
  let buf = '';
  while (!buf.includes('WORKER_STARTED')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += new TextDecoder().decode(chunk.value);
  }
  proc.kill('SIGKILL');
  await proc.exited;

  // Verify interrupted state is never marked completed
  const killedMeta = await Bun.file(join(runsDir, 'killed-run', 'run.json')).json();
  expect(killedMeta.status).toBe('running');
  expect(killedMeta.spentUsd).toBe(0.75);
  const persisted = new RunStore(runsDir, 'killed-run', { readonly: true });
  expect(persisted.getRunMetadata('killed-run')?.spentUsd).toBe(0.75);
  persisted.close();
  expect(verifyReportConsistency(join(runsDir, 'killed-run')).ok).toBe(false);

  // Recover via resumeAuditRun
  const { config } = loadConfig('config.example.yml');
  const router = new ModelRouter(config);
  router.spawnForRole = async () => createCompletingSession();
  const recovered = await resumeAuditRun({ runsDir, runId: 'killed-run', config, router });
  expect(recovered.meta.status).toBe('completed');
  expect(recovered.exitCode).toBe(0);
  expect(recovered.resumedWorkers).toBe(1);
  expect(recovered.meta.maxBudgetUsd).toBe(3);
  expect(recovered.meta.spentUsd).toBe(0.75);
});

test('write failure leaves existing file intact without orphan tmp files and consistency catches torn multi-file writes', () => {
  const dir = tempRoot();
  const protectedDir = join(dir, 'ro');
  mkdirSync(protectedDir, { recursive: true });
  const target = join(protectedDir, 'report.json');
  writeFileSync(target, '{"ok":true}\n');
  chmodSync(protectedDir, 0o555);
  try {
    expect(() => atomicWriteText(target, '{"corrupted":true}\n')).toThrow();
  } finally {
    chmodSync(protectedDir, 0o755);
  }
  expect(readdirSync(protectedDir)).toEqual(['report.json']);
  expect(Bun.file(target).text()).resolves.toBe('{"ok":true}\n');

  // Torn multi-file report detection (report.json ok, report.sarif truncated, report.md missing)
  const runDir = join(dir, 'torn-run');
  mkdirSync(runDir, { recursive: true });
  const meta = {
    runId: 'torn-run',
    targets: ['repo'],
    mode: 'quick',
    scopeMode: 'auto',
    verifyMode: 'static-only',
    formats: ['json', 'md', 'sarif'],
    status: 'completed',
    createdAt: '',
    updatedAt: '',
  };
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(meta));
  writeFileSync(join(runDir, 'report.json'), JSON.stringify({ reportVersion: 1, meta, findings: [], coverage: [], preconditions: [] }));
  writeFileSync(join(runDir, 'report.sarif'), '{"version":"2.1.0"'); // truncated mid-write
  const check = verifyReportConsistency(runDir);
  expect(check.ok).toBe(false);
  expect(check.errors.some((e) => e.includes('Invalid report.sarif'))).toBe(true);
  expect(check.errors.some((e) => e.includes('Missing expected report.md'))).toBe(true);
});

test('unpriced sessions share a persisted attempt cap across workers and resume', async () => {
  const runsDir = tempRoot();
  const targetPath = join(runsDir, 'repo');
  mkdirSync(join(targetPath, 'routes'), { recursive: true });
  writeFileSync(join(targetPath, 'routes/a.ts'),
    'router.get("/a", async (req,res)=>{res.json({a:1});});\nrouter.get("/b", async (req,res)=>{res.json({b:2});});');
  const { config } = loadConfig('config.example.yml');
  config.budget.maxLlmAttemptsPerRun = 1;
  config.budget.maxConcurrentAgents = 2;
  const router = new ModelRouter(config);
  let calls = 0;
  router.spawnForRole = async () => ({
    ...createCompletingSession(),
    async *send(...args) {
      calls++;
      yield* createCompletingSession().send(...args);
    },
  });
  const first = await runAuditPipeline({
    runsDir, targetPath, config, router, mode: 'quick', verifyMode: 'static-only', forceDeep: true,
  });
  expect(first.meta.pauseReason).toBe('budget_exceeded');
  expect(first.meta.llmAttempts).toBe(1);
  expect(calls).toBe(1);
  const resume = () => resumeAuditRun({ runsDir, runId: first.runId, config, router });
  expect((await resume()).meta.status).toBe('paused');
  expect(calls).toBe(1);
  config.budget.maxLlmAttemptsPerRun = 4;
  const finished = await resume();
  expect(finished.meta.status).toBe('completed');
  expect(finished.meta.llmAttempts).toBe(calls);
  expect(calls).toBeGreaterThan(1);
});
