import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContinueCommand } from '../apps/cli/src/commands/continue';
import { continueAgent, runAgentLoop, ShrikeEventBus } from '../packages/core/src';
import { ToolBus } from '../packages/mcp-server/src';
import { ModelRouter, serializeShrikeConfigYaml, type AgentHistoryEntry, type AgentInputMessage, type AgentSession, type AgentTurnEvent } from '../packages/router/src';
import { ShrikeConfigSchema, type AuditBrief, type AuditUnit } from '../packages/schema/src';
import { RunStore } from '../packages/store/src';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeConfig(runsDir: string) {
  return ShrikeConfigSchema.parse({
    version: 1,
    providers: {
      mock: {
        runtime: 'openai_compat',
        baseUrl: 'http://127.0.0.1:9999/v1',
        policyZone: 'defensive_frontier',
        billing: 'self_hosted',
      },
    },
    policyZones: {
      strictZoneIsolation: true,
      defensive_frontier: { allowCloudProviders: true, allowRawExploitPayloads: false },
      sandbox_verifier: { allowCloudProviders: true, onAllUnavailable: 'downgrade_static_only' },
      fast_utility: { allowCloudProviders: true, allowRawExploitPayloads: false },
    },
    modelRoles: {
      brief_architect: { primary: 'mock/test', effort: 'low', policyZone: 'defensive_frontier' },
      sast_triage: { primary: 'mock/test', effort: 'low', policyZone: 'defensive_frontier' },
      auditor_deep: { primary: 'mock/test', effort: 'high', policyZone: 'defensive_frontier' },
      poc_verifier: { primary: 'mock/test', effort: 'low', policyZone: 'defensive_frontier' },
      patch_author: { primary: 'mock/test', effort: 'low', policyZone: 'defensive_frontier' },
      patch_reviewer: { primary: 'mock/test', effort: 'low', policyZone: 'defensive_frontier' },
      smol: { primary: 'mock/test', effort: 'low', policyZone: 'defensive_frontier' },
    },
    retry: {},
    sandbox: { image: 'shrike-sandbox:dev' },
    staticEngine: {},
    budget: {},
    reporting: { runsDir },
  });
}

function makeMockSession(opts: {
  script: Array<{ text?: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> }>;
  onImport?: (history: readonly AgentHistoryEntry[]) => void;
  onSend?: (input: AgentInputMessage) => void;
}): AgentSession {
  let history: AgentHistoryEntry[] = [];
  let idx = 0;
  return {
    sessionId: 'sess-mock',
    providerId: 'mock',
    modelId: 'test',
    policyZone: 'defensive_frontier',
    exportHistory: () => history.map((h) => ({ ...h })),
    importHistory: (entries) => {
      history = entries.map((h) => ({ ...h }));
      opts.onImport?.(history);
    },
    async *send(input: AgentInputMessage): AsyncIterable<AgentTurnEvent> {
      opts.onSend?.(input);
      history.push({ role: 'user', content: JSON.stringify(input) } as unknown as AgentHistoryEntry);
      const step = opts.script[idx++] ?? { text: 'done' };
      if (step.text) {
        yield { type: 'text_delta', payload: { text: step.text }, timestampMs: Date.now() };
      }
      for (const tc of step.toolCalls ?? []) {
        yield {
          type: 'tool_call',
          payload: { id: tc.id, name: tc.name, argumentsRaw: JSON.stringify(tc.args) },
          timestampMs: Date.now(),
        };
      }
      history.push({ role: 'assistant', content: step.text ?? '' } as unknown as AgentHistoryEntry);
      yield { type: 'done', payload: { finishReason: 'stop', text: step.text ?? '' }, timestampMs: Date.now() };
    },
    async cancel() {},
    async close() {},
  };
}

describe('agent checkpoint and continueAgent', () => {
  test('RunStore persists, loads, and deletes agent checkpoints', () => {
    const runsDir = makeTempDir('shrike-cp-');
    const store = new RunStore(runsDir, 'run-cp');
    expect(store.loadAgentCheckpoint('a1')).toBeNull();

    store.saveAgentCheckpoint({
      agentId: 'a1',
      turn: 30,
      stopReason: 'max_turns',
      history: [{ role: 'user', content: 'hi' }],
      pendingInput: { role: 'tool_result', toolCallId: 't1', name: 'read_file', content: 'ok' },
    });

    const loaded = store.loadAgentCheckpoint('a1');
    expect(loaded).not.toBeNull();
    expect(loaded!.turn).toBe(30);
    expect(loaded!.stopReason).toBe('max_turns');
    expect(loaded!.history.length).toBe(1);
    expect((loaded!.pendingInput as { toolCallId: string }).toolCallId).toBe('t1');

    store.deleteAgentCheckpoint('a1');
    expect(store.loadAgentCheckpoint('a1')).toBeNull();
    store.close();
  });

  async function createPausedRun() {
    const runsDir = makeTempDir('shrike-cont-runs-');
    const repoDir = makeTempDir('shrike-cont-repo-');
    const runId = 'run-continue-1';
    const agentId = 'unit-1-sast_sca_auditor';
    const config = makeConfig(runsDir);
    const store = new RunStore(runsDir, runId);

    const unit: AuditUnit = {
      unitId: 'unit-1',
      title: 'main',
      language: 'typescript',
      entry: { file: 'src/app.ts', startLine: 1, endLine: 10, symbol: 'main', role: 'entry', snippet: 'function main() {}' },
      middlewares: [],
      callees: [],
      sinks: [],
      siblings: [],
      riskHints: [],
    };
    const brief: AuditBrief = {
      moduleOverview: 'test module',
      rolesAndPermissions: [],
      trustBoundaries: [],
      knownProtections: [],
    };

    store.saveRunMetadata({
      runId,
      targets: [repoDir],
      mode: 'deep',
      scopeMode: 'full',
      verifyMode: 'static-only',
      status: 'failed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reportVersion: 1,
      configSnapshot: { effective: {} },
    });
    store.saveAuditBrief(brief, '# Audit Brief\n');
    store.saveAuditPlan({
      selectedUnits: [unit],
      effectiveUnits: [unit],
      signals: [],
      dependencies: [],
      repoFiles: ['src/app.ts'],
    });
    store.enqueueTasks([
      {
        taskId: agentId,
        unitId: 'unit-1',
        agentId,
        agentName: 'sast_sca_auditor@unit-1',
        role: 'sast_triage',
        payload: { skills: ['source_aware_sast'], prompt: 'audit unit-1' },
      },
    ]);
    store.saveAgent({
      agentId: 'root',
      parentId: null,
      name: 'Root Audit Coordinator',
      role: 'auditor_deep',
      status: 'failed',
      updatedAt: new Date().toISOString(),
    });
    store.saveAgent({
      agentId,
      parentId: 'root',
      name: 'sast_sca_auditor@unit-1',
      role: 'sast_triage',
      status: 'failed',
      summary: 'max_turns',
      updatedAt: new Date().toISOString(),
    });

    // Step 1: Run initial agent loop that hits max_turns after calling list_files
    const toolBus = new ToolBus();
    const firstSession = makeMockSession({
      script: [
        { toolCalls: [{ id: 'tc-1', name: 'list_files', args: {} }] },
      ],
    });
    const firstRouter = new ModelRouter(config);
    const firstRes = await runAgentLoop({
      session: firstSession,
      initialInput: 'audit unit-1',
      toolBus,
      toolContext: {
        repoRoot: repoDir,
        runStore: store,
        units: [unit],
        signals: [],
        dependencies: [],
        agentId,
        agentName: 'sast_sca_auditor@unit-1',
        role: 'sast_triage',
        isRoot: false,
        router: firstRouter,
      },
      router: firstRouter,
      maxTurns: 1,
    });

    expect(firstRes.completed).toBe(false);
    expect(firstRes.stopReason).toBe('max_turns');
    expect(firstRes.turns).toBe(1);
    const cp = store.loadAgentCheckpoint(agentId);
    expect(cp).not.toBeNull();
    expect(cp!.turn).toBe(1);
    expect(cp!.stopReason).toBe('max_turns');
    expect((cp!.pendingInput as { role: string }).role).toBe('tool_result');
    store.close();

    return { runId, agentId, runsDir, config, toolBus };
  }

  test('a failed send preserves the exact pending result and a text completion clears it', async () => {
    const opts = await createPausedRun();
    const router = new ModelRouter(opts.config);
    const session = makeMockSession({ script: [] });
    let attempted: AgentInputMessage | undefined;
    session.send = async function* (input) {
      attempted = input;
      yield { type: 'error', payload: { message: 'queue timeout', queueTimeout: true }, timestampMs: Date.now() };
    };
    router.spawnForRole = async () => session;
    const failed = await continueAgent({ ...opts, router });
    expect(failed.stopReason).toBe('error');
    const store = RunStore.openExisting(opts.runsDir, opts.runId);
    try {
      expect(attempted?.role).toBe('tool_result');
      expect(store.loadAgentCheckpoint(opts.agentId)?.pendingInput).toEqual(attempted);
      router.spawnForRole = async () => makeMockSession({ script: [{ text: 'done' }] });
      const result = await continueAgent({ ...opts, router });
      expect(result.stopReason).toBe('done_no_tools');
      expect(store.loadAgentCheckpoint(opts.agentId)).toBeNull();
    } finally {
      store.close();
    }
  });

  test('quota wait checkpoints the pending input before retry and clears it after success', async () => {
    const opts = await createPausedRun();
    const store = RunStore.openExisting(opts.runsDir, opts.runId);
    const eventBus = new ShrikeEventBus();
    const session = makeMockSession({ script: [{ text: 'done' }] });
    const send = session.send.bind(session);
    const inputs: AgentInputMessage[] = [];
    session.send = async function* (input, onResponse) {
      inputs.push(input);
      if (inputs.length === 1) {
        onResponse?.(429, new Headers({ 'retry-after-ms': '60' }));
        yield { type: 'error', payload: { message: 'HTTP 429: GoUsageLimitError' }, timestampMs: Date.now() };
        return;
      }
      yield* send(input);
    };
    const router = new ModelRouter(opts.config, { openai_compat: {
      kind: 'openai_compat',
      async healthCheck() { return { ok: true, latencyMs: 0 }; },
      async spawnSession() { return session; },
    } });
    let saved: ReturnType<RunStore['loadAgentCheckpoint']> | undefined;
    eventBus.subscribe(ev => {
      if (ev.type === 'provider:quota') saved = store.loadAgentCheckpoint(opts.agentId);
    });
    try {
      const result = await continueAgent({ ...opts, router, eventBus });
      expect(saved?.stopReason).toBe('quota_wait');
      expect(saved?.pendingInput).toEqual(inputs[0]);
      expect(inputs).toHaveLength(2);
      expect(inputs[1]).toEqual(inputs[0]);
      expect(result.completed).toBe(true);
      expect(store.loadAgentCheckpoint(opts.agentId)).toBeNull();
    } finally {
      store.close();
    }
  });

  test('a managed runtime without history import rejects continuation before sending', async () => {
    const opts = await createPausedRun();
    const session = makeMockSession({ script: [] });
    delete session.importHistory;
    const send = spyOn(session, 'send');
    const close = spyOn(session, 'close');
    const router = new ModelRouter(opts.config, {
      openai_compat: {
        kind: 'openai_compat',
        async healthCheck() { return { ok: true, latencyMs: 1 }; },
        async spawnSession() { return session; },
      },
    });
    await expect(continueAgent({ ...opts, router })).rejects.toThrow('does not support history import');
    expect(send).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('continue CLI returns partial status when another agent remains unfinished', async () => {
    const { runsDir, runId, agentId, config } = await createPausedRun();
    const path = join(runsDir, 'config.yml');
    writeFileSync(path, serializeShrikeConfigYaml(config));
    const store = RunStore.openExisting(runsDir, runId);
    store.saveAgent({
      agentId: 'other', parentId: 'root', name: 'other', role: 'sast_triage',
      status: 'failed', updatedAt: new Date().toISOString(),
    });
    store.close();
    const spawn = spyOn(ModelRouter.prototype, 'spawnForRole').mockResolvedValue(makeMockSession({ script: [] }));
    try {
      expect(await runContinueCommand([runId, agentId, '--config', path, '--runs-dir', runsDir])).toBe(3);
    } finally {
      spawn.mockRestore();
    }
  });

  test('continueAgent resumes from saved checkpoint with imported history and completes', async () => {
    const { runId, agentId, runsDir, config, toolBus } = await createPausedRun();
    let importedCount = 0;
    let firstResumedInput: AgentInputMessage | undefined;
    const resumeRouter = new ModelRouter(config);
    resumeRouter.spawnForRole = async () =>
      makeMockSession({
        script: [
          { toolCalls: [{ id: 'tc-2', name: 'agent_finish', args: { summary: 'finished after resume' } }] },
        ],
        onImport: (h) => {
          importedCount = h.length;
        },
        onSend: (input) => {
          if (!firstResumedInput) firstResumedInput = input;
        },
      });

    const resumed = await continueAgent({
      runId,
      agentId,
      runsDir,
      config,
      router: resumeRouter,
      extraTurns: 5,
      prompt: '重点收尾未验证点',
      toolBus,
    });

    expect(importedCount).toBe(2);
    expect(firstResumedInput?.role).toBe('tool_result');
    expect((firstResumedInput as { content: string }).content).toContain('Continuing from turn 1');
    expect((firstResumedInput as { content: string }).content).toContain('重点收尾未验证点');
    expect(resumed.completed).toBe(true);
    expect(resumed.previousTurn).toBe(1);
    expect(resumed.finalTurn).toBe(2);
    expect(resumed.stopReason).toBe('completed_by_tool');
    expect(resumed.meta.status).toBe('completed');

    const afterStore = RunStore.openExisting(runsDir, runId);
    expect(afterStore.loadAgentCheckpoint(agentId)).toBeNull();
    afterStore.close();
  });
});
