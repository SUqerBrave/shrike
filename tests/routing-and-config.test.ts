import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runModelsInteractive } from '../apps/cli/src/commands/models';
import { ShrikeEventBus, classifyAuditUnitTier, runAgentLoop, runAuditPipeline } from '../packages/core/src';
import { PolicyToolDeniedError, ToolBus, assertToolAllowed } from '../packages/mcp-server/src';
import {
  CONFIG_PROFILES,
  ModelRouter,
  OpenAICompatRuntime,
  applyConfigProfile,
  loadConfig,
  loadConfigFromYamlString,
  saveConfig,
  serializeShrikeConfigYaml,
  type AgentInputMessage,
  type AgentRuntime,
  type AgentSession,
  type AgentTurnEvent,
  type ConfigProfileName,
  type SessionSpec,
} from '../packages/router/src';
import {
  ALL_MODEL_ROLES,
  PolicyZoneViolationError,
  resolveMaxTurnsForRole,
  validatePolicyZoneIsolation,
  type AuditUnit,
  type StaticSignal,
} from '../packages/schema/src';
import { RunStore } from '../packages/store/src';

const REPO_ROOT = resolve(import.meta.dir, '..');
const EXAMPLE_CONFIG = resolve(REPO_ROOT, 'config.example.yml');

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

function makeUnit(overrides?: Partial<AuditUnit>): AuditUnit {
  return {
    unitId: 'unit-001',
    title: 'GET /api/health/version',
    language: 'ts',
    entry: {
      file: 'routes/health.ts',
      startLine: 1,
      endLine: 4,
      symbol: 'GET /api/health/version',
      role: 'entry',
      snippet: "router.get('/api/health/version', authCheck, () => ({ ok: true }))",
    },
    middlewares: [
      {
        file: 'middleware/auth.ts',
        startLine: 1,
        endLine: 3,
        symbol: 'authCheck',
        role: 'middleware',
        snippet: 'function authCheck() {}',
      },
    ],
    callees: [],
    sinks: [],
    siblings: [],
    riskHints: [],
    ...overrides,
  };
}

function makeMockRuntime(
  spawnLog: Array<{ role: string; agentId: string }>,
  script: (spec: SessionSpec, input: AgentInputMessage, turn: number) => AgentTurnEvent[],
): AgentRuntime {
  return {
    kind: 'openai_compat',
    async healthCheck() {
      return { ok: true, latencyMs: 1, detail: 'mock' };
    },
    async spawnSession(spec: SessionSpec): Promise<AgentSession> {
      spawnLog.push({ role: spec.role, agentId: spec.agentId });
      let turn = 0;
      return {
        sessionId: `mock-${spec.agentId}`,
        providerId: 'mock',
        modelId: spec.modelId,
        policyZone: spec.policyZone,
        async *send(input: AgentInputMessage) {
          turn += 1;
          for (const ev of script(spec, input, turn)) yield ev;
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe('7-role static model routing optimization', () => {
  test('validates all 7 roles, brief_architect medium tier, and blocks sast_triage cross-zone fallback', () => {
    expect(ALL_MODEL_ROLES).toHaveLength(7);
    expect(ALL_MODEL_ROLES).toContain('sast_triage');

    const { config } = loadConfig(EXAMPLE_CONFIG);
    expect(config.modelRoles.brief_architect?.effort).toBe('medium');
    expect(config.modelRoles.brief_architect?.primary).toBe('claude_code/claude-sonnet-4.5');
    expect(config.modelRoles.sast_triage?.policyZone).toBe('fast_utility');
    expect(config.modelRoles.sast_triage?.effort).toBe('low');

    const bad = structuredClone(config);
    bad.retry.fallbackChains.sast_triage = ['claude_code/claude-sonnet-4.5'];
    expect(() => validatePolicyZoneIsolation(bad)).toThrow(PolicyZoneViolationError);
  });

  test('sast_triage MCP policy allows escalate_to_deep and denies sandbox/worktree tools', () => {
    expect(() => assertToolAllowed('sast_triage', 'escalate_to_deep')).not.toThrow();
    expect(() => assertToolAllowed('sast_triage', 'submit_finding')).not.toThrow();
    expect(() => assertToolAllowed('sast_triage', 'sandbox_exec')).toThrow(PolicyToolDeniedError);
    expect(() => assertToolAllowed('sast_triage', 'run_race_burst')).toThrow(PolicyToolDeniedError);
    expect(() => assertToolAllowed('sast_triage', 'worktree_apply_patch')).toThrow(PolicyToolDeniedError);
  });

  test('classifyAuditUnitTier routes routine surfaces to triage and high-risk/forced surfaces to deep', () => {
    const routine = makeUnit();
    expect(classifyAuditUnitTier(routine, []).tier).toBe('triage');
    expect(classifyAuditUnitTier(routine, [], { forceDeep: true }).tier).toBe('deep');

    const unlocked = makeUnit({ riskHints: ['potential_unlocked_write'] });
    expect(classifyAuditUnitTier(unlocked, []).tier).toBe('deep');

    const missingMw = makeUnit({ riskHints: ['missing_or_unlinked_middleware'] });
    expect(classifyAuditUnitTier(missingMw, []).tier).toBe('deep');

    const sensitive = makeUnit({
      entry: {
        ...routine.entry,
        symbol: 'POST /api/orders/:id/refund',
      },
    });
    expect(classifyAuditUnitTier(sensitive, []).tier).toBe('deep');

    const highSig: StaticSignal = {
      id: 's1',
      scanner: 'opengrep',
      ruleId: 'sql-injection',
      severity: 'high',
      message: 'Possible SQLi',
      file: 'routes/health.ts',
      startLine: 1,
      endLine: 2,
    };
    expect(classifyAuditUnitTier(routine, [highSig]).tier).toBe('deep');
  });

  test('runAuditPipeline routes routine unit to sast_triage, escalates on tool call, and supports forceDeep', async () => {
    const repoDir = makeTempDir('shrike-route-repo-');
    mkdirSync(join(repoDir, 'routes'), { recursive: true });
    mkdirSync(join(repoDir, 'middleware'), { recursive: true });
    writeFileSync(
      join(repoDir, 'middleware', 'auth.ts'),
      'export function passThru(_req: any, _res: any, next: () => void) { return next(); }\n',
    );
    writeFileSync(
      join(repoDir, 'routes', 'health.ts'),
      [
        "import { passThru } from '../middleware/auth';",
        'declare const router: { get(p: string, ...h: any[]): void };',
        "router.get('/api/ping', passThru, async (_req: any, res: any) => {",
        '  res.json({ ok: true });',
        '});',
      ].join('\n'),
    );

    const { config } = loadConfig(EXAMPLE_CONFIG);
    const makeAllMockRuntimes = (rt: AgentRuntime) => ({
      openai_compat: rt,
      'direct_api:openai': rt,
      'direct_api:anthropic': rt,
      harness_acp: rt,
      harness_jsonrpc: rt,
    });

    // Case A: Routine unit stays in sast_triage (no auditor_deep spawned)
    const logA: Array<{ role: string; agentId: string }> = [];
    const rtA = makeMockRuntime(logA, () => [
      {
        type: 'tool_call',
        payload: {
          id: 'c1',
          name: 'agent_finish',
          argumentsRaw: '{}',
          parsedArguments: { summary: 'routine health check ok' },
        },
        timestampMs: Date.now(),
      },
      { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() },
    ]);
    const resA = await runAuditPipeline({
      targetPath: repoDir,
      config,
      router: new ModelRouter(config, makeAllMockRuntimes(rtA)),
      runsDir: makeTempDir('shrike-route-runs-a-'),
      verifyMode: 'static-only',
    });
    expect(resA.routingSummary).toEqual({ deepUnits: 0, triageUnits: 1, escalatedUnits: 0 });
    expect(logA.every((x) => x.role === 'sast_triage')).toBe(true);

    // Case B: sast_triage calls escalate_to_deep -> spawns auditor_deep follow-up
    const logB: Array<{ role: string; agentId: string }> = [];
    const rtB = makeMockRuntime(logB, (spec) => {
      if (spec.role === 'sast_triage') {
        return [
          {
            type: 'tool_call',
            payload: {
              id: 'esc1',
              name: 'escalate_to_deep',
              argumentsRaw: '{}',
              parsedArguments: {
                reason: 'Suspected subtle bypass inside middleware wrapper',
                suspectedCategories: ['authnz'],
                focusFiles: ['middleware/auth.ts'],
              },
            },
            timestampMs: Date.now(),
          },
          { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() },
        ];
      }
      return [
        {
          type: 'tool_call',
          payload: {
            id: 'fin1',
            name: 'agent_finish',
            argumentsRaw: '{}',
            parsedArguments: { summary: 'deep review done' },
          },
          timestampMs: Date.now(),
        },
        { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() },
      ];
    });
    config.dispatch.maxDynamicTasksPerRun = 1;
    const resB = await runAuditPipeline({
      targetPath: repoDir,
      config,
      router: new ModelRouter(config, makeAllMockRuntimes(rtB)),
      runsDir: makeTempDir('shrike-route-runs-b-'),
      verifyMode: 'static-only',
    });
    expect(resB.routingSummary).toEqual({ deepUnits: 0, triageUnits: 1, escalatedUnits: 1 });
    expect(logB.some((x) => x.role === 'sast_triage')).toBe(true);
    expect(logB.filter((x) => x.role === 'auditor_deep')).toHaveLength(1);
    const deferred = JSON.parse(readFileSync(join(resB.runDir, 'state', 'needs_follow_up.json'), 'utf8'));
    expect(deferred).toHaveLength(2);
    expect(deferred[0].reason).toBe('budget_limit');

    // Case C: forceDeep skips triage entirely
    const logC: Array<{ role: string; agentId: string }> = [];
    const rtC = makeMockRuntime(logC, () => [
      {
        type: 'tool_call',
        payload: {
          id: 'fin1',
          name: 'agent_finish',
          argumentsRaw: '{}',
          parsedArguments: { summary: 'forced deep ok' },
        },
        timestampMs: Date.now(),
      },
      { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() },
    ]);
    const resC = await runAuditPipeline({
      targetPath: repoDir,
      config,
      router: new ModelRouter(config, makeAllMockRuntimes(rtC)),
      runsDir: makeTempDir('shrike-route-runs-c-'),
      verifyMode: 'static-only',
      forceDeep: true,
    });
    expect(resC.routingSummary).toEqual({ deepUnits: 1, triageUnits: 0, escalatedUnits: 0 });
    expect(logC.every((x) => x.role === 'auditor_deep')).toBe(true);
  });
});

describe('Config writer, presets, and OMP-style interactive shrike models CLI', () => {
  test('serializeShrikeConfigYaml round-trips cleanly and all 4 presets pass PolicyZone isolation', () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    expect(config.budget.maxConcurrentAgents).toBe(5);
    expect(config.budget.maxLlmAttemptsPerRun).toBeNull();
    expect(config.dispatch.maxDynamicTasksPerRun).toBeNull();
    expect(config.dispatch.maxAuditUnits).toBeNull();
    config.dispatch.maxDynamicTasksPerRun = 0;
    config.dispatch.maxAuditUnits = 3;
    config.budget.maxLlmAttemptsPerRun = 7;
    const yaml = serializeShrikeConfigYaml(config);
    const reparsed = loadConfigFromYamlString(yaml);
    expect(reparsed.modelRoles.sast_triage?.primary).toBe(config.modelRoles.sast_triage?.primary);
    expect(reparsed.staticEngine.ignoreGlobs).toEqual(config.staticEngine.ignoreGlobs);
    expect(reparsed.budget.maxUsd).toBeNull();
    expect(reparsed.dispatch).toEqual(config.dispatch);
    expect(reparsed.budget.maxLlmAttemptsPerRun).toBe(7);

    const dir = makeTempDir('shrike-cfg-save-');
    const savedPath = join(dir, 'config.yml');
    for (const profileName of Object.keys(CONFIG_PROFILES) as ConfigProfileName[]) {
      const updated = applyConfigProfile(config, profileName);
      expect(() => validatePolicyZoneIsolation(updated)).not.toThrow();
      saveConfig(updated, savedPath);
      const loadedBack = loadConfigFromYamlString(readFileSync(savedPath, 'utf8'));
      expect(loadedBack.modelRoles.auditor_deep?.primary).toBe(
        CONFIG_PROFILES[profileName].roles.auditor_deep.primary,
      );
    }
  });

  test('runModelsInteractive allows cross-zone poc_verifier with advisory, edits role, and saves YAML', async () => {
    const dir = makeTempDir('shrike-models-int-');
    const cfgPath = join(dir, 'config.yml');
    const answers = [
      // Cross-zone pick on poc_verifier (role 4) -> auto-aliases to _sandbox and prints advisory
      '4',
      'anthropic_api/claude-sonnet-4.5',
      'medium',
      '',
      // Edit sast_triage (role 2) -> switch to anthropic_utility/claude-haiku-4.5
      '2',
      'anthropic_utility/claude-haiku-4.5',
      'medium',
      'anthropic_utility/claude-haiku-4.5,local_utility/deepseek-flash-1214',
      // Save & exit
      's',
    ];
    const outputs: string[] = [];
    let cursor = 0;

    const code = await runModelsInteractive({
      configPath: cfgPath,
      ask: async () => answers[cursor++] ?? 'x',
      print: (line) => outputs.push(line),
    });
    expect(code).toBe(0);
    expect(existsSync(cfgPath)).toBe(true);
    expect(outputs.some((l) => l.includes('建议使用自部署或无审查模型'))).toBe(true);

    const saved = loadConfigFromYamlString(readFileSync(cfgPath, 'utf8'));
    expect(saved.modelRoles.sast_triage?.primary).toBe('anthropic_utility/claude-haiku-4.5');
    expect(saved.modelRoles.sast_triage?.effort).toBe('medium');
    expect(saved.modelRoles.poc_verifier?.primary).toBe('anthropic_api_sandbox/claude-sonnet-4.5');
  });

  test('CLI non-interactive shrike models list/set/preset/provider set and cross-zone rejection', async () => {
    const dir = makeTempDir('shrike-models-cli-');
    const cfgPath = join(dir, 'config.yml');

    const runCli = async (args: string[]) => {
      const p = Bun.spawn(['bun', 'run', 'apps/cli/src/index.ts', ...args], {
        cwd: REPO_ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = await new Response(p.stdout).text();
      const stderr = await new Response(p.stderr).text();
      const code = await p.exited;
      return { code, stdout, stderr };
    };

    const listRes = await runCli(['models', 'list', '--config', cfgPath]);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain('sast_triage');

    const presetRes = await runCli(['models', 'preset', 'budget-saver', '--config', cfgPath]);
    expect(presetRes.code).toBe(0);

    const badSet = await runCli([
      'models',
      'set',
      'poc_verifier',
      'anthropic_api/claude-sonnet-4.5',
      '--config',
      cfgPath,
    ]);
    expect(badSet.code).toBe(1);
    expect(badSet.stderr).toContain('Cross-zone');

    const goodSet = await runCli([
      'models',
      'set',
      'sast_triage',
      'anthropic_utility/claude-haiku-4.5',
      '--effort',
      'low',
      '--config',
      cfgPath,
    ]);
    expect(goodSet.code).toBe(0);

    const provSet = await runCli([
      'models',
      'provider',
      'set',
      'local_deepseek',
      '--base-url',
      'http://10.0.0.9:8000/v1',
      '--config',
      cfgPath,
    ]);
    expect(provSet.code).toBe(0);

    const finalCfg = loadConfigFromYamlString(readFileSync(cfgPath, 'utf8'));
    expect(finalCfg.modelRoles.auditor_deep?.primary).toBe('claude_code/claude-sonnet-4.5');
    expect(finalCfg.modelRoles.sast_triage?.primary).toBe('anthropic_utility/claude-haiku-4.5');
    expect(finalCfg.providers.local_deepseek?.baseUrl).toBe('http://10.0.0.9:8000/v1');
  });
});

describe('Turn budgeting, list_files, explicit schema, inline countdown, and grace turns', () => {
  test('resolveMaxTurnsForRole returns per-role overrides from config.example.yml and falls back cleanly', () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    expect(resolveMaxTurnsForRole(config.budget, 'auditor_deep')).toBe(90);
    expect(resolveMaxTurnsForRole(config.budget, 'poc_verifier')).toBe(120);
    expect(resolveMaxTurnsForRole(config.budget, 'patch_author')).toBe(25);
    expect(resolveMaxTurnsForRole(config.budget, 'patch_reviewer')).toBe(15);
    expect(resolveMaxTurnsForRole(config.budget, 'sast_triage')).toBe(60);
    expect(resolveMaxTurnsForRole(config.budget, 'brief_architect')).toBe(20);

    const stripped = {
      ...config.budget,
      maxTurnsByRole: {},
      maxTurnsPerAgent: 33,
    };
    expect(resolveMaxTurnsForRole(stripped, 'auditor_deep')).toBe(33);
    expect(resolveMaxTurnsForRole(stripped, 'poc_verifier')).toBe(33);
  });

  test('list_files returns sorted relative files and rejects path traversal; submit_finding exposes full callChain schema', async () => {
    const repo = makeTempDir('shrike-list-files-');
    mkdirSync(join(repo, 'routes'), { recursive: true });
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(repo, 'routes', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'index.ts'), 'export const main = 1;\n');
    writeFileSync(join(repo, 'node_modules', 'pkg', 'ignored.js'), 'module.exports = {};\n');

    const store = new RunStore(makeTempDir('shrike-lf-runs-'), 'lf-test');
    const bus = new ToolBus();
    const ctx = {
      repoRoot: repo,
      runStore: store,
      units: [],
      agentId: 'a1',
      agentName: 'auditor',
      role: 'auditor_deep' as const,
      isRoot: false,
    };

    const ok = await bus.invoke(ctx, 'list_files', {});
    expect(ok.success).toBe(true);
    expect(ok.files).toEqual(['index.ts', 'routes/a.ts']);

    const bad = await bus.invoke(ctx, 'list_files', { dir: '../etc' });
    expect(bad.success).toBe(false);

    const defs = bus.getToolDefinitions('auditor_deep', false);
    const submitDef = defs.find((d) => d.name === 'submit_finding');
    expect(submitDef).toBeDefined();
    const callChainSchema = (submitDef!.parameters.properties as Record<string, any>).callChain;
    expect(callChainSchema.items.required).toEqual([
      'file',
      'startLine',
      'endLine',
      'symbol',
      'role',
      'snippet',
    ]);
    expect(callChainSchema.items.properties.role.enum).toEqual([
      'entry',
      'middleware',
      'control',
      'sink',
      'schema',
    ]);
    expect(() => assertToolAllowed('poc_verifier', 'list_files')).not.toThrow();
    expect(() => assertToolAllowed('patch_reviewer', 'list_files')).not.toThrow();
    store.close();
  });

  test('runAgentLoop attaches countdown inline, grants grace turn on failed final submit_finding, and enforces wall-clock fuse', async () => {
    const repo = makeTempDir('shrike-grace-repo-');
    writeFileSync(join(repo, 'app.ts'), 'export function run() { return 1; }\n');
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const bus = new ToolBus();
    const seenInputs: AgentInputMessage[] = [];

    // 1. Inline countdown + grace turn recovery
    const store1 = new RunStore(makeTempDir('shrike-grace-runs1-'), 'grace-1');
    const router1 = new ModelRouter(config);
    const session1: AgentSession = {
      sessionId: 's1',
      providerId: 'mock',
      modelId: 'mock',
      policyZone: 'defensive_frontier',
      async *send(input: AgentInputMessage) {
        seenInputs.push(input);
        const turnNum = seenInputs.length;
        if (turnNum === 1) {
          yield {
            type: 'tool_call',
            payload: { id: 'c1', name: 'list_files', argumentsRaw: '{}', parsedArguments: {} },
            timestampMs: Date.now(),
          };
        } else if (turnNum === 2) {
          // Final planned turn: submit invalid finding (missing required callChain fields)
          yield {
            type: 'tool_call',
            payload: {
              id: 'c2',
              name: 'submit_finding',
              argumentsRaw: '{}',
              parsedArguments: { title: 'Bad finding' },
            },
            timestampMs: Date.now(),
          };
        } else {
          // Grace turn: finish cleanly
          yield {
            type: 'tool_call',
            payload: {
              id: 'c3',
              name: 'agent_finish',
              argumentsRaw: '{}',
              parsedArguments: { summary: 'recovered during grace turn' },
            },
            timestampMs: Date.now(),
          };
        }
        yield { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() };
      },
      async cancel() {},
      async close() {},
    };

    const res1 = await runAgentLoop({
      session: session1,
      initialInput: 'audit app.ts',
      toolBus: bus,
      toolContext: {
        repoRoot: repo,
        runStore: store1,
        units: [],
        agentId: 'a1',
        agentName: 'auditor',
        role: 'auditor_deep',
        isRoot: false,
      },
      router: router1,
      maxTurns: 2,
      submitGraceTurns: 2,
    });
    expect(res1.completed).toBe(true);
    expect(res1.stopReason).toBe('completed_by_tool');
    expect(res1.turns).toBe(3); // 2 planned + 1 grace turn
    expect(seenInputs[2]?.role).toBe('tool_result');
    if (seenInputs[2]?.role === 'tool_result') {
      expect(seenInputs[2].content).toContain('Grace turn granted');
    }
    store1.close();

    // 2. Wall-clock fuse triggers wall_clock_exceeded
    const store2 = new RunStore(makeTempDir('shrike-grace-runs2-'), 'wc-1');
    const router2 = new ModelRouter(config);
    const session2: AgentSession = {
      sessionId: 's2',
      providerId: 'mock',
      modelId: 'mock',
      policyZone: 'defensive_frontier',
      async *send() {
        await Bun.sleep(40);
        yield {
          type: 'tool_call',
          payload: { id: 'w1', name: 'list_files', argumentsRaw: '{}', parsedArguments: {} },
          timestampMs: Date.now(),
        };
        yield { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() };
      },
      async cancel() {},
      async close() {},
    };

    const res2 = await runAgentLoop({
      session: session2,
      initialInput: 'slow loop',
      toolBus: bus,
      toolContext: {
        repoRoot: repo,
        runStore: store2,
        units: [],
        agentId: 'a2',
        agentName: 'auditor',
        role: 'auditor_deep',
        isRoot: false,
      },
      router: router2,
      maxTurns: 20,
      maxWallClockSec: 0.02,
    });
    expect(res2.completed).toBe(false);
    expect(res2.stopReason).toBe('wall_clock_exceeded');
    expect(res2.turns).toBe(2);
    store2.close();
  });

  test('transient turn retry, non-retryable stop, wall-clock 70%/88% warnings, concurrency limiter, and session rollback', async () => {
    const repo = makeTempDir('shrike-resilience-repo-');
    writeFileSync(join(repo, 'app.ts'), 'export function pay() { return true; }\n');
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const bus = new ToolBus();

    // 1. Transient retryable error recovers on attempt 2 without burning extra turns
    const store1 = new RunStore(makeTempDir('shrike-retry-r1-'), 'retry-1');
    let attempts1 = 0;
    const events = new ShrikeEventBus();
    const session1: AgentSession = {
      sessionId: 'sr1',
      providerId: 'mock',
      modelId: 'mock',
      policyZone: 'defensive_frontier',
      async *send(_input, onResponse) {
        attempts1 += 1;
        onResponse?.(attempts1 === 1 ? 504 : 200, new Headers({
          'x-ratelimit-limit-requests': '20',
          'x-ratelimit-remaining-requests': '0',
          'set-cookie': 'private-test-value',
        }));
        if (attempts1 === 1) {
          yield {
            type: 'error',
            payload: { message: 'total_timeout', retryable: true },
            timestampMs: Date.now(),
          };
          return;
        }
        yield {
          type: 'tool_call',
          payload: {
            id: 'ok1',
            name: 'agent_finish',
            argumentsRaw: '{}',
            parsedArguments: { summary: 'recovered after timeout' },
          },
          timestampMs: Date.now(),
        };
        yield { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() };
      },
      async cancel() {},
      async close() {},
    };
    const r1 = await runAgentLoop({
      session: session1,
      eventBus: events,
      initialInput: 'audit app.ts',
      toolBus: bus,
      toolContext: {
        repoRoot: repo,
        runStore: store1,
        units: [],
        agentId: 'a-retry-ok',
        agentName: 'auditor',
        role: 'auditor_deep',
        isRoot: false,
      },
      router: new ModelRouter(config),
      maxTurns: 5,
      maxTransientTurnRetries: 2,
      retryBackoffBaseMs: 2,
      retryBackoffMaxMs: 1,
    });
    expect(attempts1).toBe(2);
    const responses = events.history().filter((ev) => ev.type === 'provider:response');
    expect(responses).toHaveLength(2);
    expect(responses[0]).toMatchObject({ status: 504, requestLimit: 20, remainingRequests: 0 });
    expect(JSON.stringify(responses)).not.toContain('private-test-value');
    expect(events.history().some((ev) => ev.type === 'agent:text' && ev.retryAttempt === 1)).toBe(true);
    expect(events.history().find((ev) => ev.type === 'agent:text' && ev.retryAttempt === 1)).toMatchObject({
      text: '[retry 1/2] transient turn error (total_timeout); retrying in 1ms',
    });
    expect(r1.completed).toBe(true);
    expect(r1.stopReason).toBe('completed_by_tool');
    expect(r1.turns).toBe(1);
    store1.close();

    // 2. Non-retryable & quota-exhausted errors do NOT retry
    for (const payload of [
      { message: 'HTTP 401 unauthorized', retryable: false },
      { message: 'HTTP 402 quota exceeded', retryable: true, quotaExhausted: true },
    ]) {
      const st = new RunStore(makeTempDir('shrike-noretry-'), 'nr');
      let count = 0;
      const s: AgentSession = {
        sessionId: 'snr',
        providerId: 'mock',
        modelId: 'mock',
        policyZone: 'defensive_frontier',
        async *send() {
          count += 1;
          yield { type: 'error', payload, timestampMs: Date.now() };
        },
        async cancel() {},
        async close() {},
      };
      const rr = await runAgentLoop({
        session: s,
        initialInput: 'audit',
        toolBus: bus,
        toolContext: {
          repoRoot: repo,
          runStore: st,
          units: [],
          agentId: 'a-nr',
          agentName: 'auditor',
          role: 'auditor_deep',
          isRoot: false,
        },
        router: new ModelRouter(config),
        maxTurns: 5,
        maxTransientTurnRetries: 2,
        retryBackoffBaseMs: 0,
      });
      expect(count).toBe(1);
      expect(rr.completed).toBe(false);
      expect(rr.stopReason).toBe('error');
      st.close();
    }

    // 3. Wall-clock 70%/88% warning gets injected before hitting hard wall-clock fuse
    const store3 = new RunStore(makeTempDir('shrike-wcwarn-'), 'wcw');
    const seenWcInputs: AgentInputMessage[] = [];
    let wcTurn = 0;
    // Advance the test clock explicitly so OS scheduling cannot turn the warning into a timeout.
    let wallTime = Date.now();
    const session3: AgentSession = {
      sessionId: 'swcw',
      providerId: 'mock',
      modelId: 'mock',
      policyZone: 'defensive_frontier',
      async *send(input) {
        seenWcInputs.push(input);
        wcTurn += 1;
        if (wcTurn === 1) {
          wallTime += 50;
          yield {
            type: 'tool_call',
            payload: { id: 'l1', name: 'list_files', argumentsRaw: '{}', parsedArguments: {} },
            timestampMs: Date.now(),
          };
        } else {
          yield {
            type: 'tool_call',
            payload: { id: 'f1', name: 'agent_finish', argumentsRaw: '{}', parsedArguments: { summary: 'wrapped' } },
            timestampMs: Date.now(),
          };
        }
        yield { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() };
      },
      async cancel() {},
      async close() {},
    };
    const clock = spyOn(Date, 'now').mockImplementation(() => wallTime);
    const r3 = await runAgentLoop({
      session: session3,
      initialInput: 'audit',
      toolBus: bus,
      toolContext: {
        repoRoot: repo,
        runStore: store3,
        units: [],
        agentId: 'a-wcw',
        agentName: 'auditor',
        role: 'auditor_deep',
        isRoot: false,
      },
      router: new ModelRouter(config),
      maxTurns: 20,
      maxWallClockSec: 0.06,
    }).finally(() => clock.mockRestore());
    expect(r3.completed).toBe(true);
    expect(seenWcInputs[1]?.role).toBe('tool_result');
    if (seenWcInputs[1]?.role === 'tool_result') {
      expect(seenWcInputs[1].content).toContain('Wall-clock budget reached');
    }
    store3.close();

    // 4. Concurrency limiter caps simultaneous specialist workers at budget.maxConcurrentAgents
    const concRepo = makeTempDir('shrike-conc-repo-');
    mkdirSync(join(concRepo, 'routes'), { recursive: true });
    writeFileSync(
      join(concRepo, 'routes/a.ts'),
      'export function handlePayA() { return 1; }\n',
    );
    writeFileSync(
      join(concRepo, 'routes/b.ts'),
      'export function handleOrderB() { return 2; }\n',
    );
    const concCfg = structuredClone(config);
    concCfg.budget.maxConcurrentAgents = 2;
    let activeWorkers = 0;
    let peakWorkers = 0;
    const concRt: AgentRuntime = {
      kind: 'openai_compat',
      async healthCheck() {
        return { ok: true, latencyMs: 1 };
      },
      async spawnSession(spec: SessionSpec): Promise<AgentSession> {
        activeWorkers += 1;
        peakWorkers = Math.max(peakWorkers, activeWorkers);
        return {
          sessionId: `c-${spec.agentId}`,
          providerId: 'mock',
          modelId: spec.modelId,
          policyZone: spec.policyZone,
          async *send() {
            await Bun.sleep(25);
            yield {
              type: 'tool_call',
              payload: { id: 'fin', name: 'agent_finish', argumentsRaw: '{}', parsedArguments: { summary: 'ok' } },
              timestampMs: Date.now(),
            };
            yield { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() };
          },
          async cancel() {},
          async close() {
            activeWorkers -= 1;
          },
        };
      },
    };
    const concRouter = new ModelRouter(concCfg, {
      openai_compat: concRt,
      'direct_api:openai': concRt,
      'direct_api:anthropic': concRt,
      harness_acp: concRt,
      harness_jsonrpc: concRt,
    });
    const concRes = await runAuditPipeline({
      targetPath: concRepo,
      config: concCfg,
      router: concRouter,
      runsDir: makeTempDir('shrike-conc-runs-'),
      verifyMode: 'static-only',
      mode: 'deep',
      forceDeep: true,
    });
    expect(concRes.meta.status).toBe('completed');
    expect(peakWorkers).toBeGreaterThanOrEqual(1);
    expect(peakWorkers).toBeLessThanOrEqual(2);

    // 5. OpenAICompatSession rolls back pushed input on error so retry never duplicates user message
    const seenBodies: Array<Array<{ role: string; content: string }>> = [];
    let reqCount = 0;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        reqCount += 1;
        const body = (await req.json()) as { messages: Array<{ role: string; content: string }> };
        seenBodies.push(body.messages);
        if (reqCount === 1) {
          return new Response('server error', { status: 500 });
        }
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        });
      },
    });
    try {
      const rt = new OpenAICompatRuntime(
        {
          test_oai: {
            runtime: 'openai_compat',
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            policyZone: 'defensive_frontier',
            billing: 'self_hosted',
            capabilities: { disableStreamingFallback: false },
          },
        },
        'openai_compat',
      );
      const sess = await rt.spawnSession({
        providerId: 'test_oai',
        runId: 'rb',
        agentId: 'rb-1',
        role: 'auditor_deep',
        modelId: 'mock',
        policyZone: 'defensive_frontier',
        effort: 'low',
        systemPrompt: 'sys',
        allowedTools: [],
        workspacePath: repo,
        workspaceMode: 'readonly',
      });
      const evs1: AgentTurnEvent[] = [];
      const statuses: number[] = [];
      const observe = (status: number) => { statuses.push(status); };
      for await (const e of sess.send({ role: 'user', content: 'hello once' }, observe)) evs1.push(e);
      expect(evs1.some((e) => e.type === 'error')).toBe(true);

      const evs2: AgentTurnEvent[] = [];
      for await (const e of sess.send({ role: 'user', content: 'hello once' }, observe)) evs2.push(e);
      expect(statuses).toEqual([500, 200]);
      expect(evs2.some((e) => e.type === 'done')).toBe(true);
      const retryUsers = (seenBodies[1] ?? []).filter((m) => m.role === 'user');
      expect(retryUsers).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  }, 20_000);
});
