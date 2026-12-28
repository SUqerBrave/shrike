import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyPreconditionDecisions, resumeAuditRun, RunControl, sanitizeConfigSnapshot, ShrikeEventBus,
  verifyReportConsistency, finalizeReports, writeReports,
} from '../packages/core/src';
import { attachRunLog } from '../packages/core/src/run-log';
import { reportExitCode } from '../packages/core/src/run-result';
import { loadConfig, ModelRouter } from '../packages/router/src';
import type { Finding, RunMetadata } from '../packages/schema/src';
import { RunStore } from '../packages/store/src';

const stores = new Map<RunStore, string>();
const meta: RunMetadata = {
  runId: 'example', mode: 'quick', scopeMode: 'auto', targets: ['test'], verifyMode: 'static-only',
  formats: ['json'], status: 'completed', createdAt: '', updatedAt: '',
};
const finding = { id: 'f1', state: 'StaticOnlyConfirmed', severity: 'high', updatedAt: '' } as Finding;

function fixture(extra: Partial<RunMetadata> = {}) {
  const runsDir = mkdtempSync(join(tmpdir(), 'shrike-report-'));
  const store = new RunStore(runsDir, meta.runId);
  stores.set(store, runsDir);
  store.saveRunMetadata({ ...meta, ...extra });
  store.saveAgent({ agentId: 'root', role: 'auditor_deep', name: 'root', status: 'completed', updatedAt: '' });
  const { config } = loadConfig('config.example.yml');
  return { store, path: join(store.runDir, 'report.json'), opts: {
    config, router: new ModelRouter(config), runId: meta.runId, runsDir,
  } };
}

afterEach(() => {
  for (const [store, root] of stores) {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
  stores.clear();
});

test('new and historical snapshots retain only the HTTP origin', () => {
  const endpoint = 'https://operator:FAKE_PASS@example.invalid:8443/FAKE_PATH?key=FAKE_QUERY#FAKE_FRAGMENT';
  const { store, path, opts } = fixture({ configSnapshot: {
    providers: { demo: { baseUrl: endpoint, apiKey: 'FAKE_KEY' } }, arbitrary: 'FAKE_EXTRA',
  } });
  const provider = Object.values(opts.config.providers)[0]!;
  provider.baseUrl = endpoint;
  const snapshot = JSON.stringify(sanitizeConfigSnapshot(opts.config));
  expect(snapshot).toContain('https://example.invalid:8443');
  expect(snapshot).not.toContain('FAKE_');
  applyPreconditionDecisions(store, meta.runId, []);
  for (const file of [path, join(store.runDir, 'run.json')]) {
    expect(readFileSync(file, 'utf8')).not.toContain('FAKE_');
  }
  expect(JSON.stringify(store.getRunMetadata(meta.runId))).not.toContain('FAKE_');
});

test('resume inherits threshold from legacy snapshot and preserves explicit interactive mode', async () => {
  const { store, opts } = fixture({ configSnapshot: { effective: { failOn: 'medium' } } });
  store.saveFinding({ ...finding, severity: 'medium' });
  const result = await resumeAuditRun(opts);
  expect(result.exitCode).toBe(2);
  expect(reportExitCode(meta, [finding], 'high')).toBe(2);
  expect(reportExitCode({ ...meta, nonInteractive: false }, [finding], 'high')).toBe(0);
  expect(reportExitCode(meta, [{ ...finding, state: 'RuledOut' }], 'high')).toBe(0);
  expect(reportExitCode({ ...meta, status: 'partial' }, [finding], 'high')).toBe(3);
});

test('resume honors the original cumulative limit even with an injected control', async () => {
  const { opts } = fixture({ spentUsd: 2, configSnapshot: { effective: { maxBudgetUsd: 2 } } });
  const result = await resumeAuditRun({ ...opts, control: new RunControl() });
  expect(result.meta.status).toBe('paused');
  expect(result.meta.spentUsd).toBe(2);
  expect(result.meta.maxBudgetUsd).toBe(2);
});

test('malformed reports are preserved before confirm and resume mutate state', async () => {
  const { store, path, opts } = fixture();
  for (const raw of ['{"costLedger":[', 'null', '{}', '{"costLedger":"bad"}', '{"meta":{"runId":"wrong"}}']) {
    writeFileSync(path, raw);
    expect(() => applyPreconditionDecisions(store, meta.runId, [])).toThrow('Original file preserved');
    await expect(resumeAuditRun(opts)).rejects.toThrow('Original file preserved');
    expect(readFileSync(path, 'utf8')).toBe(raw);
    expect(store.getRunMetadata(meta.runId)).toEqual(meta);
  }
});

test('a severity change with unchanged finding count fails finalization', () => {
  const { store, path } = fixture();
  store.saveFinding(finding);
  const report = writeReports(store, meta);
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  doc.findings[0].severity = 'medium';
  writeFileSync(path, JSON.stringify(doc));
  expect(() => finalizeReports(store, report.meta)).toThrow('findings differ');
  expect(store.getRunMetadata(meta.runId)?.status).toBe('failed');
  expect(verifyReportConsistency(store.runDir, store).ok).toBe(false);
});

test('same-status Markdown and SARIF edits cannot pass as consistent', () => {
  const { store } = fixture();
  const report = writeReports(store, { ...meta, formats: ['md', 'sarif'] });
  finalizeReports(store, report.meta);
  const md = report.reportPaths.md!;
  writeFileSync(md, readFileSync(md, 'utf8') + 'changed');
  const sarif = report.reportPaths.sarif!;
  const data = JSON.parse(readFileSync(sarif, 'utf8'));
  data.runs[0].tool.driver.name = 'changed';
  writeFileSync(sarif, JSON.stringify(data));
  const check = verifyReportConsistency(store.runDir, store);
  expect(check.errors).toContain('report.md content differs from SQLite');
  expect(check.errors).toContain('report.sarif content differs from SQLite');
});

test('a burst of stage events does not start concurrent child samplers', async () => {
  const { store } = fixture();
  const bus = new ShrikeEventBus({ runId: meta.runId });
  let calls = 0;
  const detach = attachRunLog(store, bus, meta.runId, async () => { calls++; return 1234; });
  for (let i = 0; i < 50; i++) bus.emit({ type: 'stage:changed', stage: 'report', detail: '' });
  await Bun.sleep(0);
  bus.emit({ type: 'run:completed', unitsAudited: 0, activeFindings: 0, exitCode: 0, reportPaths: {} });
  detach();
  expect(calls).toBe(1);
  expect(store.listEvents().at(-1)?.childRssBytes).toBe(1234);
});
