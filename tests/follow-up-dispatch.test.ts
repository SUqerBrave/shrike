import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentCoordinator,
  continueAgent,
  DispatchGate,
  RunControl,
  runWorkerStage,
  ShrikeEventBus,
  TaskScheduler,
} from '../packages/core/src';
import { ToolBus } from '../packages/mcp-server/src';
import {
  ModelRouter,
  type AgentHistoryEntry,
  type AgentInputMessage,
  type AgentRuntime,
  type AgentSession,
  type AgentTurnEvent,
  type SessionSpec,
} from '../packages/router/src';
import type { SandboxSession } from '../packages/sandbox/src';
import {
  ShrikeConfigSchema,
  type AuditUnit,
  type ShrikeConfig,
} from '../packages/schema/src';
import { RunStore, type StoredTaskSpec } from '../packages/store/src';
import { AuditEventView, renderFrame, type TuiState } from '../packages/tui/src';

interface ScriptedTurn {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

function createScriptedRuntime(
  kind: 'direct_api' | 'openai_compat',
  scriptFor: (spec: SessionSpec) => Promise<ScriptedTurn[]> | ScriptedTurn[],
): AgentRuntime {
  return {
    kind,
    healthCheck: async () => ({ ok: true, latencyMs: 1 }),
    spawnSession: async (spec: SessionSpec): Promise<AgentSession> => {
      const turns = await scriptFor(spec);
      let turnIdx = 0;
      const history: AgentHistoryEntry[] = [];
      const providerId =
        (spec as SessionSpec & { providerId?: string }).providerId ?? 'mock_provider';

      return {
        sessionId: `sess-${spec.agentId}-${Math.random().toString(36).slice(2, 6)}`,
        providerId,
        modelId: spec.modelId,
        policyZone: spec.policyZone,
        signal: spec.signal,
        exportHistory: () => [...history],
        importHistory: (imported) => {
          history.length = 0;
          history.push(...imported);
        },
        async *send(input: AgentInputMessage): AsyncIterable<AgentTurnEvent> {
          history.push(input);
          const turn = turns[turnIdx] ?? { text: 'done' };
          turnIdx += 1;
          const now = Date.now();
          const toolCalls = (turn.toolCalls ?? []).map((tc) => ({
            id: tc.id,
            name: tc.name,
            argumentsRaw: JSON.stringify(tc.arguments),
            parsedArguments: tc.arguments,
          }));
          if (turn.text) {
            yield { type: 'text_delta', payload: { text: turn.text }, timestampMs: now };
          }
          for (const tc of toolCalls) {
            yield { type: 'tool_call', payload: tc, timestampMs: now };
          }
          history.push({ role: 'assistant', content: turn.text ?? '', toolCalls });
          yield {
            type: 'usage',
            payload: { inputTokens: 100, outputTokens: 50, durationMs: 5, estimatedUsd: 0.001 },
            timestampMs: now,
          };
          yield {
            type: 'done',
            payload: { finishReason: toolCalls.length ? 'tool_calls' : 'stop', text: turn.text ?? '' },
            timestampMs: now,
          };
        },
        cancel: async () => {},
        close: async () => {},
      };
    },
  };
}

function makeConfig(overrides?: Partial<ShrikeConfig['dispatch']>): ShrikeConfig {
  return ShrikeConfigSchema.parse({
    version: 1,
    providers: {
      mock_frontier: {
        runtime: 'direct_api',
        adapter: 'anthropic',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        policyZone: 'defensive_frontier',
        billing: 'metered_usd',
      },
      mock_verifier: {
        runtime: 'openai_compat',
        baseUrl: 'http://127.0.0.1:8000/v1',
        policyZone: 'sandbox_verifier',
        billing: 'self_hosted',
      },
      mock_utility: {
        runtime: 'openai_compat',
        baseUrl: 'http://127.0.0.1:8000/v1',
        policyZone: 'fast_utility',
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
      brief_architect: { primary: 'mock_frontier/m-brief', effort: 'medium', policyZone: 'defensive_frontier' },
      sast_triage: { primary: 'mock_utility/m-triage', effort: 'low', policyZone: 'fast_utility' },
      auditor_deep: { primary: 'mock_frontier/m-deep', effort: 'high', policyZone: 'defensive_frontier' },
      poc_verifier: { primary: 'mock_verifier/m-poc', effort: 'medium', policyZone: 'sandbox_verifier' },
      patch_author: { primary: 'mock_frontier/m-patch', effort: 'high', policyZone: 'defensive_frontier' },
      patch_reviewer: { primary: 'mock_frontier/m-review', effort: 'high', policyZone: 'defensive_frontier' },
      smol: { primary: 'mock_utility/m-smol', effort: 'low', policyZone: 'fast_utility' },
    },
    retry: {
      maxAttemptsPerModel: 1,
      backoffBaseMs: 1,
      backoffMaxMs: 5,
      fallbackChains: {},
    },
    sandbox: {
      image: 'shrike-sandbox:test',
      verifyMode: 'dynamic',
    },
    budget: {
      maxConcurrentAgents: 4,
      maxTurnsPerAgent: 12,
    },
    dispatch: {
      enabled: true,
      maxDelegationDepth: 3,
      maxDynamicTasksPerRun: 24,
      maxConcurrentVerifiers: 2,
      autoVerifyStaticConfirmed: true,
      ...overrides,
    },
  });
}

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'shrike-dispatch-'));
  const repoRoot = join(root, 'repo');
  const runsDir = join(root, 'runs');
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(
    join(repoRoot, 'src', 'auth.ts'),
    [
      'export function checkAdmin(req: any) {',
      '  if (req.headers["x-debug"] === "1") return true;',
      '  return req.user?.role === "admin";',
      '}',
      'export function bypassToken(token: string) {',
      '  return token.startsWith("dev_");',
      '}',
    ].join('\n'),
    'utf8',
  );
  return {
    root,
    repoRoot,
    runsDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeMockSandbox(): SandboxSession {
  return {
    id: 'sb-mock-1',
    kind: 'local_harness',
    exec: async () => ({ exitCode: 0, stdout: 'HTTP/1.1 200 OK', stderr: '', timedOut: false }),
    getProxyEndpoint: async () => null,
    teardown: async () => {},
  };
}

function makeAuthUnit(): AuditUnit {
  return {
    unitId: 'u-auth',
    title: 'POST /admin',
    entry: {
      file: 'src/auth.ts',
      startLine: 1,
      endLine: 4,
      symbol: 'POST /admin',
      role: 'entry',
      snippet: 'export function checkAdmin(req: any) {',
    },
    middlewares: [],
    callees: [],
    sinks: [],
    siblings: [],
    riskHints: ['authnz'],
    language: 'typescript',
  };
}

describe('Phase 1: TaskScheduler live enqueueing, priority, and parent-child lifecycle', () => {
  test('child task starts BEFORE parent finishes when concurrency slot is available', async () => {
    const env = makeTempEnv();
    const runStore = new RunStore(env.runsDir, 'run-p1-live');
    try {
      const coordinator = new AgentCoordinator(runStore);
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      const control = new RunControl();
      const scheduler = new TaskScheduler({
        runStore,
        coordinator,
        control,
        maxConcurrent: 2,
      });

      const timeline: string[] = [];
      let releaseParent!: () => void;
      const parentGate = new Promise<void>((r) => {
        releaseParent = r;
      });

      scheduler.enqueue([
        {
          taskId: 'parent-1',
          unitId: 'u1',
          agentId: 'parent-1',
          agentName: 'parent-1',
          role: 'auditor_deep',
          parentId: 'root',
          depth: 1,
          payload: { skills: ['authnz'], prompt: 'p1' },
        },
      ]);

      await scheduler.drain(async (task) => {
        timeline.push(`start:${task.taskId}`);
        if (task.taskId === 'parent-1') {
          const res = scheduler.enqueueLive({
            taskId: 'child-1',
            unitId: 'u1',
            agentId: 'child-1',
            agentName: 'child-1',
            role: 'auditor_deep',
            parentId: 'parent-1',
            depth: 2,
            priority: 'high',
            taskKind: 'investigation',
            payload: { skills: ['authnz'], prompt: 'c1' },
          });
          expect(res.status).toBe('dispatched');
          await parentGate;
        } else if (task.taskId === 'child-1') {
          releaseParent();
        }
        timeline.push(`end:${task.taskId}`);
        return { status: 'completed' };
      });

      expect(timeline.indexOf('start:child-1')).toBeGreaterThan(-1);
      expect(timeline.indexOf('start:child-1')).toBeLessThan(timeline.indexOf('end:parent-1'));
      expect(coordinator.get('child-1')?.parentId).toBe('parent-1');
      expect(coordinator.get('child-1')?.depth).toBe(2);
      expect(coordinator.get('parent-1')?.status).toBe('completed');
      expect(coordinator.get('child-1')?.status).toBe('completed');
    } finally {
      runStore.close();
      env.cleanup();
    }
  });

  test('under maxConcurrent=1 child runs after parent finishes and parent transitions through waiting_children', async () => {
    const env = makeTempEnv();
    const runStore = new RunStore(env.runsDir, 'run-p1-single');
    try {
      const eventBus = new ShrikeEventBus({ runId: 'run-p1-single' });
      const coordinator = new AgentCoordinator(runStore, { eventBus, runId: 'run-p1-single' });
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      const control = new RunControl();
      const scheduler = new TaskScheduler({
        runStore,
        coordinator,
        control,
        maxConcurrent: 1,
      });

      const parentStatuses: string[] = [];
      eventBus.subscribe((ev) => {
        if (ev.type === 'agent:status' && ev.agentId === 'parent-1') {
          parentStatuses.push(ev.status);
        }
      });

      const order: string[] = [];
      scheduler.enqueue([
        {
          taskId: 'parent-1',
          unitId: 'u1',
          agentId: 'parent-1',
          agentName: 'parent-1',
          role: 'auditor_deep',
          parentId: 'root',
          depth: 1,
          payload: { skills: ['authnz'], prompt: 'p1' },
        },
      ]);

      await scheduler.drain(async (task) => {
        order.push(`start:${task.taskId}`);
        if (task.taskId === 'parent-1') {
          const res = scheduler.enqueueLive({
            taskId: 'child-low',
            unitId: 'u1',
            agentId: 'child-low',
            agentName: 'child-low',
            role: 'auditor_deep',
            parentId: 'parent-1',
            depth: 2,
            priority: 'low',
            payload: { skills: ['authnz'], prompt: 'low' },
          });
          expect(res.status).toBe('queued');
          scheduler.enqueueLive({
            taskId: 'child-high',
            unitId: 'u1',
            agentId: 'child-high',
            agentName: 'child-high',
            role: 'auditor_deep',
            parentId: 'parent-1',
            depth: 2,
            priority: 'high',
            payload: { skills: ['authnz'], prompt: 'high' },
          });
        }
        order.push(`end:${task.taskId}`);
        return { status: 'completed' };
      });

      expect(order).toEqual([
        'start:parent-1',
        'end:parent-1',
        'start:child-high',
        'end:child-high',
        'start:child-low',
        'end:child-low',
      ]);
      expect(parentStatuses).toContain('waiting_children');
      expect(parentStatuses[parentStatuses.length - 1]).toBe('completed');
    } finally {
      runStore.close();
      env.cleanup();
    }
  });

  test('paused tasks stay pending until reset and leave other roles runnable', async () => {
    const env = makeTempEnv();
    const runStore = new RunStore(env.runsDir, 'quota-queue');
    try {
      const coordinator = new AgentCoordinator(runStore);
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      let until = Infinity;
      const scheduler = new TaskScheduler({
        runStore, coordinator, control: new RunControl(), maxConcurrent: 1,
        blockedUntil: role => role === 'sast_triage' ? until : undefined,
      });
      const roles = ['sast_triage', 'auditor_deep'] as const;
      scheduler.enqueue(roles.map(role => ({
        taskId: role, agentId: role, agentName: role, unitId: 'u', role,
        payload: { skills: [], prompt: 'test' },
      })));
      const started: string[] = [];
      await scheduler.drain(async task => {
        if (task.role === 'auditor_deep') until = Date.now() + 30;
        started.push(task.role);
        return { status: 'completed' };
      });
      expect(started).toEqual(['auditor_deep', 'sast_triage']);
      expect(Date.now()).toBeGreaterThanOrEqual(until);
    } finally {
      runStore.close();
      env.cleanup();
    }
  });

  test('cancellation prevents queued tasks from starting', async () => {
    const env = makeTempEnv();
    const runStore = new RunStore(env.runsDir, 'run-p1-cancel');
    try {
      const coordinator = new AgentCoordinator(runStore);
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      const control = new RunControl();
      const scheduler = new TaskScheduler({
        runStore,
        coordinator,
        control,
        maxConcurrent: 1,
      });

      const executed: string[] = [];
      scheduler.enqueue([
        {
          taskId: 't1',
          unitId: 'u1',
          agentId: 't1',
          agentName: 't1',
          role: 'auditor_deep',
          parentId: 'root',
          depth: 1,
          payload: { skills: [], prompt: 't1' },
        },
        {
          taskId: 't2',
          unitId: 'u2',
          agentId: 't2',
          agentName: 't2',
          role: 'auditor_deep',
          parentId: 'root',
          depth: 1,
          payload: { skills: [], prompt: 't2' },
        },
      ]);

      await scheduler.drain(async (task) => {
        executed.push(task.taskId);
        control.cancel();
        return { status: 'stopped', summary: 'cancelled' };
      });

      expect(executed).toEqual(['t1']);
      expect(coordinator.get('t2')?.status).toBe('stopped');
    } finally {
      runStore.close();
      env.cleanup();
    }
  });
});

describe('Phase 2: DispatchGate dedupe, source merging, limits, and already_covered', () => {
  test('merges duplicate active investigation requests and respects depth_limit & budget_limit', () => {
    const env = makeTempEnv();
    const runStore = new RunStore(env.runsDir, 'run-p2-gate');
    try {
      const coordinator = new AgentCoordinator(runStore);
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      coordinator.register({ agentId: 'aud-1', parentId: 'root', depth: 1, name: 'aud-1', role: 'auditor_deep', status: 'running' });
      coordinator.register({ agentId: 'aud-2', parentId: 'root', depth: 1, name: 'aud-2', role: 'auditor_deep', status: 'running' });
      coordinator.register({ agentId: 'deep-2', parentId: 'aud-1', depth: 2, name: 'deep-2', role: 'auditor_deep', status: 'running' });

      const control = new RunControl();
      const scheduler = new TaskScheduler({ runStore, coordinator, control, maxConcurrent: 4 });
      const gate = new DispatchGate({
        config: {
          enabled: true,
          maxDelegationDepth: 2,
          maxDynamicTasksPerRun: 2,
          maxAuditUnits: 24,
          maxConcurrentVerifiers: 2,
          autoVerifyStaticConfirmed: true,
          autoVerifyHighValueNeedsConfirmation: true,
        },
        runStore,
        coordinator,
        control,
        scheduler,
      });

      const r1 = gate.requestInvestigation('aud-1', {
        targetRef: 'src/auth.ts:2',
        riskArea: 'authnz',
        hypothesis: 'x-debug header bypasses admin check',
        evidenceRefs: ['src/auth.ts:2'],
        priority: 'high',
      });
      expect(r1.status).toBe('queued');
      expect(r1.taskId).toBeTruthy();

      const r2 = gate.requestInvestigation('aud-2', {
        targetRef: '  SRC/AUTH.TS:2 ',
        riskArea: 'authnz',
        hypothesis: 'X-Debug header bypasses admin check!',
        evidenceRefs: ['src/auth.ts:1-3'],
        priority: 'medium',
      });
      expect(r2.status).toBe('merged');
      expect(r2.taskId).toBe(r1.taskId);
      expect(r2.mergedSourcesCount).toBe(2);
      expect(coordinator.get(r1.agentId!)?.dispatchMeta?.sources?.length).toBe(2);

      const r3 = gate.requestInvestigation('aud-1', {
        targetRef: 'src/auth.ts:2',
        riskArea: 'race_condition',
        hypothesis: 'concurrent debug header check race',
        evidenceRefs: ['src/auth.ts:2'],
        priority: 'low',
      });
      expect(r3.status).toBe('queued');
      expect(r3.taskId).not.toBe(r1.taskId);

      const rDepth = gate.requestInvestigation('deep-2', {
        targetRef: 'src/auth.ts:5',
        riskArea: 'authnz',
        hypothesis: 'dev_ token prefix bypasses auth',
        evidenceRefs: ['src/auth.ts:5'],
        priority: 'high',
      });
      expect(rDepth.status).toBe('deferred');
      expect(rDepth.reason).toBe('depth_limit');

      const rBudget = gate.requestInvestigation('aud-2', {
        targetRef: 'src/auth.ts:6',
        riskArea: 'business_logic',
        hypothesis: 'another lead beyond budget',
        evidenceRefs: ['src/auth.ts:6'],
        priority: 'high',
      });
      expect(rBudget.status).toBe('deferred');
      expect(rBudget.reason).toBe('budget_limit');

      const followUps = runStore.listNeedsFollowUp();
      expect(followUps.length).toBe(2);
      expect(followUps.map((f) => f.reason).sort()).toEqual(['budget_limit', 'depth_limit']);
    } finally {
      runStore.close();
      env.cleanup();
    }
  });

  test('already_covered skips dispatch when surface+riskArea is already ruled_out', () => {
    const env = makeTempEnv();
    const runStore = new RunStore(env.runsDir, 'run-p2-covered');
    try {
      runStore.recordCoverage({
        surface: 'src/auth.ts:checkAdmin',
        riskArea: 'authnz',
        outcome: 'ruled_out',
        evidence: 'Verified strict middleware enforces role check',
      });
      const coordinator = new AgentCoordinator(runStore);
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      coordinator.register({ agentId: 'aud-1', parentId: 'root', depth: 1, name: 'aud-1', role: 'auditor_deep', status: 'running' });
      const control = new RunControl();
      const scheduler = new TaskScheduler({ runStore, coordinator, control, maxConcurrent: 2 });
      const gate = new DispatchGate({
        config: {
          enabled: true,
          maxDelegationDepth: 2,
          maxDynamicTasksPerRun: 10,
          maxAuditUnits: 24,
          maxConcurrentVerifiers: 2,
          autoVerifyStaticConfirmed: true,
          autoVerifyHighValueNeedsConfirmation: true,
        },
        runStore,
        coordinator,
        control,
        scheduler,
      });

      const res = gate.requestInvestigation('aud-1', {
        targetRef: 'src/auth.ts:checkAdmin',
        riskArea: 'authnz',
        hypothesis: 'possible admin bypass',
        evidenceRefs: ['src/auth.ts:1'],
        priority: 'high',
      });
      expect(res.status).toBe('already_covered');
      expect(res.existingRef).toBeTruthy();
    } finally {
      runStore.close();
      env.cleanup();
    }
  });
});

describe('Phase 3: Full E2E loop (Investigation A -> Verify A -> Reverse Investigation B -> Verify B), /continue, and TUI', () => {
  test('full closed loop with streaming verification and reverse investigation dispatch from poc_verifier', async () => {
    const env = makeTempEnv();
    const config = makeConfig({ maxDelegationDepth: 4, maxConcurrentVerifiers: 2 });
    const runStore = new RunStore(env.runsDir, 'run-e2e-loop');
    try {
      const eventBus = new ShrikeEventBus({ runId: 'run-e2e-loop' });
      const coordinator = new AgentCoordinator(runStore, { eventBus, runId: 'run-e2e-loop' });
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      const control = new RunControl();
      const toolBus = new ToolBus();
      const unit = makeAuthUnit();

      let deepCallIdx = 0;
      let verCallIdx = 0;

      const frontierRuntime = createScriptedRuntime('direct_api', () => {
        const idx = deepCallIdx++;
        if (idx === 0) {
          return [
            {
              text: 'Found x-debug header bypass in checkAdmin',
              toolCalls: [
                {
                  id: 'tc-find-a',
                  name: 'submit_finding',
                  arguments: {
                    title: 'Header x-debug bypasses admin check',
                    severity: 'high',
                    category: 'authnz',
                    callChain: [
                      {
                        file: 'src/auth.ts',
                        startLine: 1,
                        endLine: 4,
                        symbol: 'POST /admin',
                        role: 'entry',
                        snippet:
                          'export function checkAdmin(req: any) {\n  if (req.headers["x-debug"] === "1") return true;\n  return req.user?.role === "admin";\n}',
                      },
                    ],
                    rootCause: 'x-debug header grants unconditional admin access',
                    counterevidenceChecked: 'Checked caller middleware; no stripping found',
                    preconditionsToVerify: [],
                    businessImpact: 'Full admin takeover',
                    remediationAdvice: 'Remove x-debug backdoor header',
                  },
                },
              ],
            },
            {
              text: 'Done auditing unit',
              toolCalls: [{ id: 'tc-fin-a', name: 'agent_finish', arguments: { summary: 'Filed Finding A' } }],
            },
          ];
        }
        return [
          {
            text: 'Confirmed dev_ token bypass in bypassToken',
            toolCalls: [
              {
                id: 'tc-find-b',
                name: 'submit_finding',
                arguments: {
                  title: 'Hardcoded dev_ token prefix bypasses authentication',
                  severity: 'high',
                  category: 'authnz',
                  callChain: [
                    {
                      file: 'src/auth.ts',
                      startLine: 5,
                      endLine: 7,
                      symbol: 'bypassToken',
                      role: 'control',
                      snippet:
                        'export function bypassToken(token: string) {\n  return token.startsWith("dev_");\n}',
                    },
                  ],
                  rootCause: 'Any token prefixed with dev_ passes auth check',
                  counterevidenceChecked: 'Verified in production code path',
                  preconditionsToVerify: [],
                  businessImpact: 'Authentication bypass',
                  remediationAdvice: 'Remove dev_ prefix bypass',
                },
              },
            ],
          },
          {
            text: 'Done follow-up investigation B',
            toolCalls: [{ id: 'tc-fin-b', name: 'agent_finish', arguments: { summary: 'Filed Finding B' } }],
          },
        ];
      });

      const verifierRuntime = createScriptedRuntime('openai_compat', () => {
        const idx = verCallIdx++;
        if (idx === 0) {
          return [
            {
              text: 'Verified Finding A and spotted secondary bypassToken flaw',
              toolCalls: [
                {
                  id: 'tc-rev-inv',
                  name: 'request_investigation',
                  arguments: {
                    targetRef: 'src/auth.ts:5',
                    riskArea: 'authnz',
                    hypothesis: 'bypassToken accepts any dev_ prefixed token without signature verification',
                    evidenceRefs: ['src/auth.ts:5-7'],
                    priority: 'high',
                  },
                },
                {
                  id: 'tc-ver-a',
                  name: 'submit_verification_result',
                  arguments: {
                    ticketId: 'vt-vuln-0001',
                    findingId: 'vuln-0001',
                    outcome: 'verified_reproducible',
                    modeUsed: 'harness_test',
                    exchangeIds: [],
                    summaryForFrontier: 'Reproduced admin bypass via x-debug: 1',
                  },
                },
              ],
            },
            {
              text: 'Verifier A complete',
              toolCalls: [{ id: 'tc-ver-fin-a', name: 'agent_finish', arguments: { summary: 'Verified A & dispatched B' } }],
            },
          ];
        }
        return [
          {
            text: 'Verified Finding B',
            toolCalls: [
              {
                id: 'tc-ver-b',
                name: 'submit_verification_result',
                arguments: {
                  ticketId: 'vt-vuln-0002',
                  findingId: 'vuln-0002',
                  outcome: 'verified_reproducible',
                  modeUsed: 'harness_test',
                  exchangeIds: [],
                  summaryForFrontier: 'Reproduced dev_ token prefix bypass',
                },
              },
            ],
          },
          {
            text: 'Verifier B complete',
            toolCalls: [{ id: 'tc-ver-fin-b', name: 'agent_finish', arguments: { summary: 'Verified B' } }],
          },
        ];
      });

      const customRouter = new ModelRouter(
        config,
        {
          'direct_api:anthropic': frontierRuntime,
          openai_compat: verifierRuntime,
        },
        { slotBroker: false },
      );

      const initialTask: StoredTaskSpec = {
        taskId: 'u-auth-authnz',
        unitId: 'u-auth',
        agentId: 'u-auth-authnz',
        agentName: 'authnz_auditor@u-auth',
        role: 'auditor_deep',
        parentId: 'root',
        depth: 1,
        payload: { skills: ['authnz'], prompt: 'Audit src/auth.ts' },
      };

      const stageRes = await runWorkerStage({
        runId: 'run-e2e-loop',
        repoRoot: env.repoRoot,
        mode: 'quick',
        verifyMode: 'dynamic',
        config,
        router: customRouter,
        runStore,
        coordinator,
        toolBus,
        control,
        eventBus,
        selectedUnits: [unit],
        effectiveUnits: [unit],
        signals: [],
        dependencies: [],
        initialTasks: [initialTask],
        sandboxFactory: async () => makeMockSandbox(),
      });

      expect(stageRes.executedTasks).toBe(4);
      expect(stageRes.dispatchStats.totalRequests).toBe(3);

      const findings = runStore.listFindings();
      expect(findings.length).toBe(2);
      expect(findings[0]!.state).toBe('DynamicallyVerified');
      expect(findings[1]!.state).toBe('DynamicallyVerified');

      const verA = coordinator.get('ver-vuln-0001');
      expect(verA?.parentId).toBe('u-auth-authnz');
      expect(verA?.depth).toBe(2);

      const invB = coordinator.list().find((a) => a.agentId.startsWith('inv-'));
      expect(invB?.parentId).toBe('ver-vuln-0001');
      expect(invB?.depth).toBe(3);

      const verB = coordinator.get('ver-vuln-0002');
      expect(verB?.parentId).toBe(invB?.agentId);
      expect(verB?.depth).toBe(4);
    } finally {
      runStore.close();
      env.cleanup();
    }
  });

  test('dynamically dispatched sub-agent hitting maxTurns can be resumed via continueAgent', async () => {
    const env = makeTempEnv();
    const config = makeConfig({ maxDelegationDepth: 2 });
    config.budget.maxTurnsPerAgent = 1;
    const runStore = new RunStore(env.runsDir, 'run-e2e-continue');
    const unit = makeAuthUnit();

    try {
      const now = new Date().toISOString();
      runStore.saveRunMetadata({
        runId: 'run-e2e-continue',
        targets: [env.repoRoot],
        mode: 'quick',
        verifyMode: 'static-only',
        scopeMode: 'full',
        status: 'running',
        formats: ['json'],
        maxBudgetUsd: null,
        nonInteractive: true,
        failOn: 'high',
        reportVersion: 1,
        spentUsd: 0,
        createdAt: now,
        updatedAt: now,
      });
      runStore.saveAuditPlan({
        selectedUnits: [unit],
        effectiveUnits: [unit],
        repoFiles: ['src/auth.ts'],
        signals: [],
        dependencies: [],
      });

      const eventBus = new ShrikeEventBus({ runId: 'run-e2e-continue' });
      const coordinator = new AgentCoordinator(runStore, { eventBus, runId: 'run-e2e-continue' });
      coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
      const control = new RunControl();
      const toolBus = new ToolBus();

      let spawnCount = 0;
      const rt1 = createScriptedRuntime('direct_api', () => {
        spawnCount += 1;
        if (spawnCount === 1) {
          return [
            {
              text: 'Dispatching follow-up investigation',
              toolCalls: [
                {
                  id: 'tc-d1',
                  name: 'request_investigation',
                  arguments: {
                    targetRef: 'src/auth.ts:5',
                    riskArea: 'authnz',
                    hypothesis: 'dev_ token bypass',
                    evidenceRefs: ['src/auth.ts:5'],
                    priority: 'high',
                  },
                },
                {
                  id: 'tc-f1',
                  name: 'agent_finish',
                  arguments: { summary: 'Dispatched follow-up' },
                },
              ],
            },
          ];
        }
        return [
          {
            text: 'Reading auth file...',
            toolCalls: [{ id: 'tc-r1', name: 'read_file', arguments: { path: 'src/auth.ts', startLine: 1, endLine: 7 } }],
          },
        ];
      });

      const router1 = new ModelRouter(config, { 'direct_api:anthropic': rt1 }, { slotBroker: false });

      await runWorkerStage({
        runId: 'run-e2e-continue',
        repoRoot: env.repoRoot,
        mode: 'quick',
        verifyMode: 'static-only',
        config,
        router: router1,
        runStore,
        coordinator,
        toolBus,
        control,
        eventBus,
        selectedUnits: [unit],
        effectiveUnits: [unit],
        signals: [],
        dependencies: [],
        initialTasks: [
          {
            taskId: 'aud-1',
            unitId: 'u-auth',
            agentId: 'aud-1',
            agentName: 'aud-1',
            role: 'auditor_deep',
            parentId: 'root',
            depth: 1,
            payload: { skills: ['authnz'], prompt: 'Audit src/auth.ts' },
          },
        ],
      });
      runStore.flushAgents();

      const dynamicTask = runStore.listTasks().find((t) => t.taskKind === 'investigation');
      expect(dynamicTask).toBeTruthy();
      expect(dynamicTask!.status).toBe('failed');
      const cp = runStore.loadAgentCheckpoint(dynamicTask!.agentId);
      expect(cp).toBeTruthy();
      expect(cp!.history.length).toBeGreaterThan(0);
      runStore.close();

      const rt2 = createScriptedRuntime('direct_api', () => [
        {
          text: 'Finishing continued dynamic investigation',
          toolCalls: [{ id: 'tc-cf', name: 'agent_finish', arguments: { summary: 'Completed after /continue' } }],
        },
      ]);
      const router2 = new ModelRouter(config, { 'direct_api:anthropic': rt2 }, { slotBroker: false });

      const contRes = await continueAgent({
        runId: 'run-e2e-continue',
        agentId: dynamicTask!.agentId,
        runsDir: env.runsDir,
        config,
        router: router2,
        extraTurns: 5,
        prompt: 'Finish checking bypassToken',
      });

      expect(contRes.completed).toBe(true);
      expect(contRes.agentId).toBe(dynamicTask!.agentId);
      expect(contRes.finalTurn).toBeGreaterThan(contRes.previousTurn);
    } finally {
      env.cleanup();
    }
  });

  test('TUI renders parentId indentation, waiting_children status, and right-pane dispatch provenance', () => {
    const config = makeConfig();
    const state: TuiState = {
      composerText: '',
      autocompleteIdx: 0,
      transcript: [],
      scrollOffset: 0,
      dagScrollOffset: 0,
      statusNotice: '',
      overlay: null,
      sessions: [],
      sessionSearch: '',
      sessionIndex: 0,
      sessionOffset: 0,
      sessionDir: '/tmp',
      configPath: '/tmp/config.yml',
      config,
      configDirty: false,
      modelHubTab: 'roles',
      requestStats: new Map(),
      quotaWindows: new Map(),
      requestOffset: 0,
      selectedRequestSettingIdx: 0,
      selectedRoleIdx: 0,
      modelPickerOpen: false,
      modelSearchQuery: '',
      modelPickerIdx: 0,
      selectedProviderIdx: 0,
      providerEditor: null,
      presetPickerIdx: 0,
      discoveredCatalog: {},
      discoveringModels: false,
      loginWizard: {
        step: 'select_provider',
        selectedProviderIdx: 0,
        selectedEndpointIdx: 0,
        baseUrl: '',
        protocol: 'openai',
        input: '',
      },
      logoutAccounts: [],
      logoutIndex: 0,
      authStatusMap: {},
      auditRunning: true,
      currentRunId: 'run-tui-1',
      currentStage: 'audit',
      targetPath: '/tmp/repo',
      auditMode: 'deep',
      forceDeep: false,
      splitAgentView: true,
      focusedPane: 'detail',
      selectedAgentId: 'inv-1',
      agentListScroll: 0,
      detailScrollOffset: 0,
      viewportCols: 120,
      viewportRows: 30,
      agents: [],
      findings: [],
      selectedFindingIdx: 0,
      findingScroll: 0,
      preconditions: [],
      selectedPreconditionIdx: 0,
      patchDiffPreview: '',
      stats: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimatedUsd: 0 },
      benchRunning: false,
      benchCases: [],
      benchRuns: [],
      doctorLines: [],
      tick: 0,
      shouldQuit: false,
    };

    const view = new AuditEventView(state, () => {}, () => {}, () => {});
    view.applyEvent({
      seq: 1,
      timestamp: new Date().toISOString(),
      runId: 'run-tui-1',
      type: 'agent:registered',
      agentId: 'root',
      parentId: null,
      depth: 0,
      name: 'Root Audit Coordinator',
      role: 'auditor_deep',
      status: 'running',
    });
    view.applyEvent({
      seq: 2,
      timestamp: new Date().toISOString(),
      runId: 'run-tui-1',
      type: 'agent:registered',
      agentId: 'aud-1',
      parentId: 'root',
      depth: 1,
      name: 'authnz_auditor@u1',
      role: 'auditor_deep',
      status: 'waiting_children',
    });
    view.applyEvent({
      seq: 3,
      timestamp: new Date().toISOString(),
      runId: 'run-tui-1',
      type: 'agent:registered',
      agentId: 'inv-1',
      parentId: 'aud-1',
      depth: 2,
      name: 'inv:AxScriptRun::bypass',
      role: 'auditor_deep',
      status: 'running',
      dispatchMeta: {
        dispatchedBy: 'aud-1',
        taskKind: 'investigation',
        hypothesis: 'Script sandbox allows arbitrary command bypass',
        priority: 'high',
        sources: [
          { callerAgentId: 'aud-1', evidenceRefs: ['src/script.rs:42'], recordedAt: new Date().toISOString() },
          { callerAgentId: 'ver-1', evidenceRefs: ['src/script.rs:50'], recordedAt: new Date().toISOString() },
        ],
      },
    });

    const frame = renderFrame(state, 120, 30);
    const plain = frame.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain).toContain('◷ authnz_auditor@u1');
    expect(plain).toContain('inv:AxScriptRun::bypa');
    expect(plain).toContain('×2');
    expect(plain).toContain('from: aud-1');
    expect(plain).toContain('sources: 2');
    expect(plain).toContain('hypothesis: Script sandbox allows arbitrary command bypass');
  });
});
