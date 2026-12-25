import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runModelsInteractive } from '../apps/cli/src/commands/models';
import { classifyAuditUnitTier, runAuditPipeline } from '../packages/core/src';
import { PolicyToolDeniedError, assertToolAllowed } from '../packages/mcp-server/src';
import {
  CONFIG_PROFILES,
  ModelRouter,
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
  validatePolicyZoneIsolation,
  type AuditUnit,
  type StaticSignal,
} from '../packages/schema/src';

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
    const resB = await runAuditPipeline({
      targetPath: repoDir,
      config,
      router: new ModelRouter(config, makeAllMockRuntimes(rtB)),
      runsDir: makeTempDir('shrike-route-runs-b-'),
      verifyMode: 'static-only',
    });
    expect(resB.routingSummary).toEqual({ deepUnits: 0, triageUnits: 1, escalatedUnits: 1 });
    expect(logB.some((x) => x.role === 'sast_triage')).toBe(true);
    expect(logB.some((x) => x.role === 'auditor_deep')).toBe(true);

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
    const yaml = serializeShrikeConfigYaml(config);
    const reparsed = loadConfigFromYamlString(yaml);
    expect(reparsed.modelRoles.sast_triage?.primary).toBe(config.modelRoles.sast_triage?.primary);
    expect(reparsed.staticEngine.ignoreGlobs).toEqual(config.staticEngine.ignoreGlobs);
    expect(reparsed.budget.maxUsd).toBeNull();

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

  test('runModelsInteractive edits role, rejects cross-zone choice, applies preset, and saves YAML', async () => {
    const dir = makeTempDir('shrike-models-int-');
    const cfgPath = join(dir, 'config.yml');
    const answers = [
      // Try cross-zone on poc_verifier (role 4) -> should reject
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
    expect(outputs.some((l) => l.includes('PolicyZone violation rejected'))).toBe(true);

    const saved = loadConfigFromYamlString(readFileSync(cfgPath, 'utf8'));
    expect(saved.modelRoles.sast_triage?.primary).toBe('anthropic_utility/claude-haiku-4.5');
    expect(saved.modelRoles.sast_triage?.effort).toBe('medium');
    expect(saved.modelRoles.poc_verifier?.primary).toBe('local_deepseek/deepseek-flash-1214');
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
