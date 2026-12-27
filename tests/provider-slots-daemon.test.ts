import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import {
  DaemonProviderSlots,
  ModelRouter,
  ProviderRequestLimiter,
  getProcessProviderSlotStatus,
  inspectProviderSlotsDaemon,
  loadConfig,
  resolveCoordinationRoot,
  shutdownProviderSlotsDaemon,
  type AgentRuntime,
  type AgentSession,
  type ProviderSlotBroker,
  type ProviderSlotsUnitSnapshot,
  type SessionSpec,
} from '../packages/router/src';

const REPO_ROOT = resolve(import.meta.dir, '..');
const EXAMPLE_CONFIG = resolve(REPO_ROOT, 'config.example.yml');
const clientModuleUrl = pathToFileURL(resolve(REPO_ROOT, 'packages/router/src/provider-slots-client.ts')).href;

const daemonDirs: string[] = [];
const liveWorkers = new Set<ChildProcessWithoutNullStreams>();

afterAll(async () => {
  for (const worker of liveWorkers) worker.kill('SIGKILL');
  for (const dir of daemonDirs) await shutdownProviderSlotsDaemon(dir);
  for (const dir of daemonDirs) rmSync(dir, { recursive: true, force: true });
});

function makeDaemonDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shrike-slots-'));
  daemonDirs.push(dir);
  return dir;
}

function workerSource(): string {
  return `
import { createInterface } from 'node:readline';
import { DaemonProviderSlots } from ${JSON.stringify(clientModuleUrl)};
const emit = (line) => process.stdout.write(line + '\\n');
const broker = new DaemonProviderSlots({
  key: process.env.SLOT_KEY,
  dir: process.env.SHRIKE_DAEMON_DIR,
  retryMs: 0,
});
const provider = process.env.SLOT_PROVIDER ?? 'mock_provider';
const controller = new AbortController();
let release;
let finished = false;
const finish = async () => {
  if (finished) return;
  finished = true;
  await broker.close();
  process.exit(0);
};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (line === 'abort') {
    controller.abort(new Error('worker aborted'));
    return;
  }
  if (line === 'release' && release) {
    release();
    release = undefined;
    emit('RELEASED');
    void finish();
  }
});
emit('READY');
emit('REQUESTED');
try {
  release = await broker.acquire(provider, 1, controller.signal);
  emit('ACQUIRED');
} catch (error) {
  emit('ABORTED ' + (error instanceof Error ? error.message : String(error)));
  await finish();
}
`;
}

interface SlotWorker {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly seen: string[];
  nextLine(): Promise<string>;
  send(line: string): void;
}

function spawnWorker(dir: string, key: string, id: string, provider = 'mock_provider'): SlotWorker {
  const proc = spawn(process.execPath, ['-e', workerSource()], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      SHRIKE_DAEMON_DIR: dir,
      SLOT_KEY: key,
      SLOT_PROVIDER: provider,
      WORKER_ID: id,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  liveWorkers.add(proc);
  proc.once('exit', () => liveWorkers.delete(proc));
  const seen: string[] = [];
  const queued: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  const output = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  output.on('line', (line) => {
    seen.push(line);
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else queued.push(line);
  });
  proc.stderr.resume();
  return {
    proc,
    seen,
    nextLine() {
      const line = queued.shift();
      if (line !== undefined) return Promise.resolve(line);
      return new Promise<string>((resolveLine) => waiters.push(resolveLine));
    },
    send(line) {
      proc.stdin.write(`${line}\n`);
    },
  };
}

async function waitForUnit(
  dir: string,
  predicate: (unit: ProviderSlotsUnitSnapshot) => boolean,
  pidNot?: number,
) {
  for (;;) {
    const inspection = await inspectProviderSlotsDaemon(dir);
    if (inspection && (pidNot === undefined || inspection.pid !== pidNot)) {
      const unit = inspection.units[0];
      if (unit && predicate(unit)) return inspection;
    }
    await new Promise<void>((resolveYield) => setImmediate(resolveYield));
  }
}

function allRuntime(runtime: AgentRuntime): Readonly<Record<string, AgentRuntime>> {
  return {
    openai_compat: runtime,
    'direct_api:openai': runtime,
    'direct_api:anthropic': runtime,
    harness_acp: runtime,
    harness_jsonrpc: runtime,
  };
}

describe('cross-process provider slots daemon', () => {
  test('serializes workers by config-root unit, handles abort, and releases slots on SIGKILL', async () => {
    const dir = makeDaemonDir();
    const key = join(dir, 'config-root');
    const first = spawnWorker(dir, key, 'first');
    expect(await first.nextLine()).toBe('READY');
    expect(await first.nextLine()).toBe('REQUESTED');
    expect(await first.nextLine()).toBe('ACQUIRED');

    const otherProvider = spawnWorker(dir, key, 'other-provider', 'other_provider');
    expect(await otherProvider.nextLine()).toBe('READY');
    expect(await otherProvider.nextLine()).toBe('REQUESTED');
    expect(await otherProvider.nextLine()).toBe('ACQUIRED');
    otherProvider.send('release');
    expect(await otherProvider.nextLine()).toBe('RELEASED');

    const otherRoot = spawnWorker(dir, join(dir, 'other-config-root'), 'other-root');
    expect(await otherRoot.nextLine()).toBe('READY');
    expect(await otherRoot.nextLine()).toBe('REQUESTED');
    expect(await otherRoot.nextLine()).toBe('ACQUIRED');
    otherRoot.send('release');
    expect(await otherRoot.nextLine()).toBe('RELEASED');

    const second = spawnWorker(dir, key, 'second');
    expect(await second.nextLine()).toBe('READY');
    expect(await second.nextLine()).toBe('REQUESTED');
    await waitForUnit(dir, (unit) => unit.running === 1 && unit.pending === 1);
    expect(second.seen).not.toContain('ACQUIRED');

    second.send('abort');
    expect(await second.nextLine()).toBe('ABORTED worker aborted');
    await waitForUnit(dir, (unit) => unit.running === 1 && unit.pending === 0);

    const third = spawnWorker(dir, key, 'third');
    expect(await third.nextLine()).toBe('READY');
    expect(await third.nextLine()).toBe('REQUESTED');
    await waitForUnit(dir, (unit) => unit.running === 1 && unit.pending === 1);
    expect(third.seen).not.toContain('ACQUIRED');

    first.send('release');
    expect(await first.nextLine()).toBe('RELEASED');
    expect(await third.nextLine()).toBe('ACQUIRED');

    const crashPending = spawnWorker(dir, key, 'crash-pending');
    expect(await crashPending.nextLine()).toBe('READY');
    expect(await crashPending.nextLine()).toBe('REQUESTED');
    await waitForUnit(dir, (unit) => unit.running === 1 && unit.pending === 1);
    expect(crashPending.seen).not.toContain('ACQUIRED');

    third.proc.kill('SIGKILL');
    await once(third.proc, 'exit');
    expect(await crashPending.nextLine()).toBe('ACQUIRED');

    crashPending.send('release');
    expect(await crashPending.nextLine()).toBe('RELEASED');
    await once(crashPending.proc, 'exit');
  }, 30_000);

  test('reattaches after daemon death and adopts still-running requests in the new unit', async () => {
    const dir = makeDaemonDir();
    const key = join(dir, 'config-root');
    const holder = spawnWorker(dir, key, 'holder');
    expect(await holder.nextLine()).toBe('READY');
    expect(await holder.nextLine()).toBe('REQUESTED');
    expect(await holder.nextLine()).toBe('ACQUIRED');

    const before = await inspectProviderSlotsDaemon(dir);
    expect(before).toBeDefined();
    expect(before!.units[0]?.running).toBe(1);
    process.kill(before!.pid, 'SIGKILL');

    const restarted = await waitForUnit(dir, (unit) => unit.running === 1, before!.pid);
    expect(restarted.pid).not.toBe(before!.pid);
    expect(restarted.units[0]?.pending).toBe(0);

    const waiter = spawnWorker(dir, key, 'waiter');
    expect(await waiter.nextLine()).toBe('READY');
    expect(await waiter.nextLine()).toBe('REQUESTED');
    await waitForUnit(dir, (unit) => unit.running === 1 && unit.pending === 1, before!.pid);
    expect(waiter.seen).not.toContain('ACQUIRED');

    holder.send('release');
    expect(await holder.nextLine()).toBe('RELEASED');
    expect(await waiter.nextLine()).toBe('ACQUIRED');
    waiter.send('release');
    expect(await waiter.nextLine()).toBe('RELEASED');
  }, 30_000);

  test('Router routes configured provider limits through the shared broker and TUI reads status', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    config.modelRoles.auditor_deep!.primary = 'anthropic_api/claude-sonnet-4.5';
    config.retry.fallbackChains.auditor_deep = [];
    config.requestLimits.maxInFlightRequests = { anthropic_api: 1 };
    const events: string[] = [];
    let releases = 0;
    const broker: ProviderSlotBroker = {
      async acquire(provider, limit) {
        events.push(`acquire:${provider}:${limit}`);
        return () => {
          releases += 1;
          events.push('release');
        };
      },
      status() {
        return { state: 'attached', daemonPid: 4242, active: 1, waiting: 0 };
      },
    };
    const runtime: AgentRuntime = {
      kind: 'openai_compat',
      async healthCheck() {
        return { ok: true, latencyMs: 0 };
      },
      async spawnSession(spec): Promise<AgentSession> {
        return {
          sessionId: 'broker-integration',
          providerId: 'anthropic_api',
          modelId: spec.modelId,
          policyZone: spec.policyZone,
          async *send() {
            events.push('send');
            yield { type: 'done' as const, payload: { finishReason: 'stop', text: '' }, timestampMs: Date.now() };
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    const spec: Omit<SessionSpec, 'role' | 'policyZone' | 'effort' | 'modelId'> = {
      runId: 'broker-run',
      agentId: 'broker-agent',
      systemPrompt: 'system',
      allowedTools: [],
      workspacePath: process.cwd(),
      workspaceMode: 'readonly',
    };
    const router = new ModelRouter(config, allRuntime(runtime), {
      slotBroker: broker,
      requestLimiter: new ProviderRequestLimiter(),
    });
    expect(router.getProviderSlotStatus()).toMatchObject({ state: 'attached', daemonPid: 4242 });
    const session = await router.spawnForRole('auditor_deep', spec);
    try {
      for await (const _event of session.send({ role: 'user', content: 'hello' })) {
        // Consume the turn.
      }
    } finally {
      await session.close();
    }
    expect(events).toEqual(['acquire:anthropic_api:1', 'send', 'release']);
    expect(releases).toBe(1);
    expect(getProcessProviderSlotStatus(resolveCoordinationRoot(EXAMPLE_CONFIG))).toMatchObject({ state: 'disabled' });
  });

  test('a direct client falls back immediately when the daemon cannot start', async () => {
    const dir = makeDaemonDir();
    const blockedDir = join(dir, 'blocked');
    writeFileSync(blockedDir, 'not a directory');
    const broker = new DaemonProviderSlots({
      key: join(dir, 'config-root'),
      dir: blockedDir,
      retryMs: 60_000,
    });
    const release = await broker.acquire('mock_provider', 1);
    expect(broker.status().state).toBe('unavailable');
    release();
    await broker.close();
  }, 30_000);
});
