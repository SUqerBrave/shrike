import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AgentCoordinator, readRunMetrics, ShrikeEventBus } from '../packages/core/src';
import { RunStore } from '../packages/store/src';

const { values } = parseArgs({ args: process.argv.slice(2), options: {
  workers: { type: 'string', default: '1000' },
  events: { type: 'string', default: '10000' },
} });
const workers = Number(values.workers);
const events = Number(values.events);
if (![workers, events].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1_000_000)) {
  throw new Error('Use integer counts between 1 and 1000000');
}

const root = mkdtempSync(join(tmpdir(), 'shrike-store-bench-'));
const runId = 'synthetic';
const store = new RunStore(root, runId);
try {
  const bus = new ShrikeEventBus({ runId, onPersist: e => store.appendEvent({ ...e }) });
  const coordinator = new AgentCoordinator(store, { eventBus: bus, runId });
  const start = performance.now();
  for (let i = 0; i < workers; i++) {
    coordinator.register({ agentId: String(i), name: 'fixture', role: 'auditor_deep', status: 'waiting' });
    coordinator.setStatus(String(i), 'running');
    coordinator.setStatus(String(i), 'completed');
  }
  store.flushAgents();
  const written = performance.now();
  for (let i = 0; i < events; i++) {
    bus.emit({ type: 'agent:turn', agentId: String(i % workers), turn: i + 1, maxTurns: events,
      providerId: 'fixture', modelId: 'fixture' });
  }
  const logged = performance.now();
  const metrics = readRunMetrics(store.runDir, { runId, targets: ['synthetic'], mode: 'quick',
    verifyMode: 'static-only', scopeMode: 'auto', status: 'completed', createdAt: '', updatedAt: '' });
  const replayed = performance.now();
  const { changes } = store.db.query('SELECT total_changes() AS changes').get() as { changes: number };
  if (metrics.workers.completed !== workers || changes !== 3 * workers
    || metrics.events !== events + 3 * workers || metrics.sequenceGaps || metrics.invalidLines) {
    throw new Error('Storage regression: lost events, incomplete workers or unexpected write amplification');
  }
  console.log(JSON.stringify({
    workers, changes, events: metrics.events, eventBytes: statSync(join(store.stateDir, 'events.jsonl')).size,
    agentWriteMs: Math.round(written - start), appendMs: Math.round(logged - written),
    replayMs: Math.round(replayed - logged), processPeakRssKiB: process.resourceUsage().maxRSS,
  }, null, 2));
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
