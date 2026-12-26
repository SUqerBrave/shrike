import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ShrikeEventBus, runAuditPipeline, type ShrikeEvent } from '../packages/core/src';
import {
  AuthStore,
  ModelRouter,
  discoverAllProviderModels,
  discoverProviderModels,
  loadConfig,
  loadConfigFromYamlString,
  resolveProviderAuth,
  type AgentRuntime,
  type AgentSession,
  type SessionSpec,
} from '../packages/router/src';
import { validatePolicyZoneIsolation } from '../packages/schema/src';
import { RunStore } from '../packages/store/src';
import {
  TuiController,
  displayWidth,
  getFilteredModelCandidates,
  matchSlashCommands,
  parseKeypress,
  renderFrame,
  stripAnsi,
  truncateWidth,
} from '../packages/tui/src';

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

describe('ShrikeEventBus & events.jsonl persistence', () => {
  test('assigns monotonic seq, buffers history, and persists NDJSON via RunStore', () => {
    const store = new RunStore(makeTempDir('shrike-ev-'), 'ev-run-1');
    const seen: ShrikeEvent[] = [];
    const bus = new ShrikeEventBus({
      runId: 'ev-run-1',
      maxBuffer: 2,
      onPersist: (ev) => store.appendEvent(ev as unknown as Record<string, unknown>),
    });
    const unsub = bus.subscribe((ev) => seen.push(ev));

    bus.emit({ type: 'stage:changed', stage: 'static', detail: 's0' });
    bus.emit({ type: 'stage:changed', stage: 'brief', detail: 's1' });
    bus.emit({ type: 'stage:changed', stage: 'audit', detail: 's2' });
    unsub();
    bus.emit({ type: 'stage:changed', stage: 'report', detail: 's3' });

    expect(seen).toHaveLength(3);
    expect(seen.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(bus.history()).toHaveLength(2);
    expect(bus.history().map((e) => e.seq)).toEqual([3, 4]);

    const persisted = store.listEvents();
    expect(persisted).toHaveLength(4);
    expect(persisted[0]?.seq).toBe(1);
    expect(persisted[3]?.stage).toBe('report');
    store.close();
  });

  test('runAuditPipeline emits full lifecycle events onto ShrikeEventBus and persists events.jsonl', async () => {
    const repoDir = makeTempDir('shrike-ev-repo-');
    const runsDir = makeTempDir('shrike-ev-runs-');
    mkdirSync(join(repoDir, 'routes'), { recursive: true });
    mkdirSync(join(repoDir, 'middleware'), { recursive: true });
    writeFileSync(
      join(repoDir, 'middleware', 'auth.ts'),
      'export function pass(_req: any, _res: any, next: () => void) { return next(); }\n',
    );
    writeFileSync(
      join(repoDir, 'routes', 'ping.ts'),
      [
        "import { pass } from '../middleware/auth';",
        'declare const router: { get(p: string, ...h: any[]): void };',
        "router.get('/api/ping', pass, async (_req: any, res: any) => { res.json({ ok: true }); });",
      ].join('\n'),
    );

    const { config } = loadConfig(EXAMPLE_CONFIG);
    const mockRt: AgentRuntime = {
      kind: 'openai_compat',
      async healthCheck() {
        return { ok: true, latencyMs: 1 };
      },
      async spawnSession(spec: SessionSpec): Promise<AgentSession> {
        return {
          sessionId: `m-${spec.agentId}`,
          providerId: 'mock',
          modelId: spec.modelId,
          policyZone: spec.policyZone,
          async *send() {
            yield {
              type: 'tool_call',
              payload: {
                id: 't1',
                name: 'agent_finish',
                argumentsRaw: '{}',
                parsedArguments: { summary: 'ok' },
              },
              timestampMs: Date.now(),
            };
            yield { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: Date.now() };
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    const router = new ModelRouter(config, {
      openai_compat: mockRt,
      'direct_api:openai': mockRt,
      'direct_api:anthropic': mockRt,
      harness_acp: mockRt,
      harness_jsonrpc: mockRt,
    });

    const bus = new ShrikeEventBus({ runId: 'pipeline-ev' });
    const types: string[] = [];
    bus.subscribe((ev) => types.push(ev.type));

    const res = await runAuditPipeline({
      targetPath: repoDir,
      config,
      router,
      runsDir,
      verifyMode: 'static-only',
      eventBus: bus,
    });

    expect(types).toContain('run:started');
    expect(types).toContain('stage:changed');
    expect(types).toContain('routing:classified');
    expect(types).toContain('agent:registered');
    expect(types).toContain('tool:call');
    expect(types).toContain('tool:result');
    expect(types).toContain('run:completed');
    expect(existsSync(join(res.runDir, 'state', 'events.jsonl'))).toBe(true);
  });
});

describe('OMP-style @shrike/tui helpers, composer, overlays, and Model Hub', () => {
  test('CJK-aware displayWidth/truncateWidth, slash matching, and parseKeypress decoding', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('中文')).toBe(4);
    expect(displayWidth('\x1b[32m你好\x1b[0m')).toBe(4);
    expect(stripAnsi(truncateWidth('你好世界测试', 6))).toBe('你好…');
    expect(matchSlashCommands('/mod').map((c) => c.name)).toContain('/models');
    expect(matchSlashCommands('/audit foo')).toEqual([]);

    const keys = parseKeypress('\x1b[A\x1b[B\x1b[5~\x1b[6~\x10\x0f\x02\x07\x04\x03/');
    expect(keys.map((k) => k.name)).toEqual([
      'up',
      'down',
      'pageup',
      'pagedown',
      'ctrl-p',
      'ctrl-o',
      'ctrl-b',
      'ctrl-g',
      'ctrl-d',
      'ctrl-c',
      'char',
    ]);
    expect(keys[10]?.char).toBe('/');
  });

  test('always-focused composer autocomplete, Ctrl+C clear-then-quit, and transcript scrolling', async () => {
    const dir = makeTempDir('shrike-tui-comp-');
    const ctrl = new TuiController({ configPath: join(dir, 'config.yml'), targetPath: REPO_ROOT });
    try {
      // Typing /mod shows autocomplete popup above composer
      for (const ch of '/mod') {
        await ctrl.handleKey({ name: 'char', char: ch, raw: ch });
      }
      const frame = renderFrame(ctrl.state, 110, 30);
      expect(frame).toContain('Commands');
      expect(frame).toContain('/models');

      // Tab completes /models, Enter executes and opens Model Hub overlay
      await ctrl.handleKey({ name: 'tab', raw: '\t' });
      expect(ctrl.state.composerText).toBe('/models');
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.overlay).toBe('models');

      // Esc closes overlay back to composer
      await ctrl.handleKey({ name: 'escape', raw: '\x1b' });
      expect(ctrl.state.overlay).toBeNull();

      // Ctrl+C clears non-empty composer first, does not quit
      await ctrl.handleKey({ name: 'char', char: 'x', raw: 'x' });
      await ctrl.handleKey({ name: 'ctrl-c', raw: '\x03' });
      expect(ctrl.state.composerText).toBe('');
      expect(ctrl.state.shouldQuit).toBe(false);

      // Ctrl+C on empty composer quits
      await ctrl.handleKey({ name: 'ctrl-c', raw: '\x03' });
      expect(ctrl.state.shouldQuit).toBe(true);
    } finally {
      ctrl.dispose();
    }
  });

  test('Model Hub overlay (Roles/Providers/Presets), other overlays, and slash commands', async () => {
    const dir = makeTempDir('shrike-tui-hub-');
    const cfgPath = join(dir, 'config.yml');
    const ctrl = new TuiController({ configPath: cfgPath, targetPath: REPO_ROOT });
    try {
      // Open Model Hub with Ctrl+P and render
      await ctrl.handleKey({ name: 'ctrl-p', raw: '\x10' });
      expect(ctrl.state.overlay).toBe('models');
      const hubFrame = renderFrame(ctrl.state, 110, 30);
      expect(hubFrame).toContain('Model Hub');
      expect(stripAnsi(hubFrame).split('\n').length).toBe(30);

      // Roles: select sast_triage, cycle effort, open fuzzy picker, enter filter, apply
      await ctrl.handleKey({ name: 'down', raw: '\x1b[B' });
      expect(ctrl.state.selectedRoleIdx).toBe(1);
      const prevEffort = ctrl.state.config.modelRoles.sast_triage!.effort;
      await ctrl.handleKey({ name: 'char', char: 'e', raw: 'e' });
      expect(ctrl.state.config.modelRoles.sast_triage!.effort).not.toBe(prevEffort);

      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.modelPickerOpen).toBe(true);
      for (const ch of 'haiku') {
        await ctrl.handleKey({ name: 'char', char: ch, raw: ch });
      }
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.modelPickerOpen).toBe(false);
      expect(ctrl.state.config.modelRoles.sast_triage?.primary).toBe(
        'anthropic_utility/claude-haiku-4.5',
      );

      // Tab to Providers and edit baseUrl inline
      await ctrl.handleKey({ name: 'tab', raw: '\t' });
      expect(ctrl.state.modelHubTab).toBe('providers');
      expect(renderFrame(ctrl.state, 110, 30)).toContain('Providers');

      // Tab to Presets and apply budget-saver (index 3)
      await ctrl.handleKey({ name: 'tab', raw: '\t' });
      expect(ctrl.state.modelHubTab).toBe('presets');
      await ctrl.handleKey({ name: 'down', raw: '\x1b[B' });
      await ctrl.handleKey({ name: 'down', raw: '\x1b[B' });
      await ctrl.handleKey({ name: 'down', raw: '\x1b[B' });
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.config.modelRoles.auditor_deep?.primary).toBe('claude_code/claude-sonnet-4.5');

      // Save via 's'
      await ctrl.handleKey({ name: 'char', char: 's', raw: 's' });
      expect(existsSync(cfgPath)).toBe(true);
      const saved = loadConfigFromYamlString(readFileSync(cfgPath, 'utf8'));
      expect(saved.modelRoles.auditor_deep?.primary).toBe('claude_code/claude-sonnet-4.5');

      // Cross-zone rejection via /set
      await ctrl.executeCommand('/set poc_verifier anthropic_api/claude-sonnet-4.5');
      expect(ctrl.state.statusNotice).toContain('PolicyZone violation');

      // Toggle Findings (Ctrl+O), Bench (Ctrl+B), Agents (Ctrl+G) overlays
      await ctrl.handleKey({ name: 'ctrl-o', raw: '\x0f' });
      expect(ctrl.state.overlay).toBe('findings');
      expect(renderFrame(ctrl.state, 110, 30)).toContain('Findings');

      await ctrl.handleKey({ name: 'ctrl-b', raw: '\x02' });
      expect(ctrl.state.overlay).toBe('bench');
      expect(renderFrame(ctrl.state, 110, 30)).toContain('Benchmarks');

      await ctrl.handleKey({ name: 'ctrl-g', raw: '\x07' });
      expect(ctrl.state.overlay).toBe('agents');
      expect(renderFrame(ctrl.state, 110, 30)).toContain('Agent Graph');

      // Scrolling & /doctor
      await ctrl.handleKey({ name: 'escape', raw: '\x1b' });
      await ctrl.executeCommand('/doctor');
      await ctrl.handleKey({ name: 'pageup', raw: '\x1b[5~' });
      expect(ctrl.state.scrollOffset).toBe(6);
      await ctrl.handleKey({ name: 'pagedown', raw: '\x1b[6~' });
      expect(ctrl.state.scrollOffset).toBe(0);
    } finally {
      ctrl.dispose();
    }
  });

  test('does not invoke onChange before constructor finishes (no TDZ ReferenceError)', () => {
    let callsDuringInit = 0;
    let ctrl: TuiController;
    ctrl = new TuiController({
      configPath: join(makeTempDir('shrike-tui-tdz-'), 'config.yml'),
      onChange: () => {
        callsDuringInit += 1;
        void ctrl.state;
      },
    });
    expect(callsDuringInit).toBe(0);
    ctrl.advanceTick();
    expect(callsDuringInit).toBe(1);
    ctrl.dispose();
  });

  test('discoverProviderModels parses OpenAI/Anthropic /models, handles unauth, and falls back to disk cache', async () => {
    const cacheDir = makeTempDir('shrike-mcache-');
    const cachePath = join(cacheDir, 'model-cache.json');

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/compatible-mode/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'qwen4-max', owned_by: 'qwen' },
              { id: 'deepseek-v4.1-flash-1214', owned_by: 'deepseek' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const openaiRes = await discoverProviderModels(
      'local_deepseek',
      {
        runtime: 'openai_compat',
        baseUrl: 'https://example.local/compatible-mode/v1',
        policyZone: 'sandbox_verifier',
        billing: 'self_hosted',
      },
      { fetchImpl: mockFetch },
    );
    expect(openaiRes.status).toBe('ok');
    expect(openaiRes.models.map((m) => m.id)).toEqual(['deepseek-v4.1-flash-1214', 'qwen4-max']);
    expect(openaiRes.models[0]?.source).toBe('live');

    const unauthRes = await discoverProviderModels(
      'anthropic_missing',
      {
        runtime: 'direct_api',
        adapter: 'anthropic',
        apiKeyEnv: 'DEFINITELY_MISSING_TEST_KEY_999',
        policyZone: 'defensive_frontier',
        billing: 'metered_usd',
      },
      { fetchImpl: mockFetch },
    );
    expect(unauthRes.status).toBe('unauthenticated');

    // Populate cache via discoverAllProviderModels, then verify offline cache fallback
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const cloned = structuredClone(config);
    cloned.providers.local_deepseek!.baseUrl = 'https://example.local/compatible-mode/v1';

    const first = await discoverAllProviderModels(cloned, {
      providerId: 'local_deepseek',
      fetchImpl: mockFetch,
      cachePath,
    });
    expect(first.local_deepseek?.status).toBe('ok');
    expect(first.local_deepseek?.models.some((m) => m.id === 'qwen4-max' && m.source === 'live')).toBe(true);

    const offlineFetch = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    const second = await discoverAllProviderModels(cloned, {
      providerId: 'local_deepseek',
      fetchImpl: offlineFetch,
      cachePath,
    });
    expect(second.local_deepseek?.status).toBe('unavailable');
    expect(second.local_deepseek?.models.some((m) => m.id === 'qwen4-max' && m.source === 'cache')).toBe(true);

    // TUI Model Hub picks real live-discovered model instead of hardcoded presets
    const ctrl = new TuiController({
      configPath: join(cacheDir, 'config.yml'),
      cachePath,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ data: [{ id: 'custom-live-model-99' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as unknown as typeof fetch,
    });
    try {
      await ctrl.executeCommand('/discover local_deepseek');
      // Select poc_verifier (index 3) and inspect live candidates
      ctrl.state.selectedRoleIdx = 3;
      const cands = getFilteredModelCandidates(ctrl.state);
      expect(cands.some((c) => c.ref === 'local_deepseek/custom-live-model-99' && c.source === 'live')).toBe(true);
      expect(renderFrame(ctrl.state, 110, 30)).toContain('live');
    } finally {
      ctrl.dispose();
    }
  });

  test('live-first ranking, scrolling window (>6 models), recommendations, cross-zone alias, auto-hydration, and custom bare model names', async () => {
    const dir = makeTempDir('shrike-picker-free-');
    const dbPath = join(dir, 'auth.db');
    const cachePath = join(dir, 'model-cache.json');
    const configPath = join(dir, 'config.yml');
    const store = new AuthStore(dbPath);

    try {
      // Pre-seed AuthStore credential -> TuiController should auto-hydrate qwen_token_plan on startup
      store.saveCredential({
        providerId: 'qwen_token_plan',
        type: 'api_key',
        accessToken: 'sk-hydration-test',
        baseUrl: 'https://token-plan.example/compatible-mode/v1',
        metadata: { protocol: 'openai' },
      });

      const liveIds = [
        'qwen3.8-flash',
        'qwen4-max',
        'qwen3.7-plus',
        'glm-5.4',
        'glm-5.3',
        'glm-5.2',
        'deepseek-v4.1-flash-1214',
        'deepseek-v4-pro',
        'model-alpha-09',
        'model-beta-10',
        'model-gamma-11',
        'model-delta-12',
      ];
      const mockFetch = (async (input: string | URL | Request) => {
        if (String(input).includes('token-plan.example')) {
          return Response.json({ data: liveIds.map((id) => ({ id })) });
        }
        return new Response('offline', { status: 503 });
      }) as unknown as typeof fetch;

      const ctrl = new TuiController({
        configPath,
        authStore: store,
        cachePath,
        fetchImpl: mockFetch,
      });

      try {
        // 1. Startup auto-hydration registered qwen_token_plan from AuthStore
        expect(ctrl.state.config.providers.qwen_token_plan).toBeDefined();
        expect(ctrl.state.authStatusMap.qwen_token_plan?.source).toBe('api_key');

        await ctrl.executeCommand('/discover qwen_token_plan');
        // Open Roles picker on auditor_deep (index 2)
        ctrl.state.overlay = 'models';
        ctrl.state.modelHubTab = 'roles';
        ctrl.state.selectedRoleIdx = 2; // auditor_deep
        ctrl.state.modelPickerOpen = true;
        ctrl.state.modelSearchQuery = '';
        ctrl.state.modelPickerIdx = 0;

        // 2. Live models rank BEFORE hardcoded [cfg] template models & show ★推荐
        const cands = getFilteredModelCandidates(ctrl.state);
        expect(cands.length).toBeGreaterThan(12);
        expect(cands[0]?.source).toBe('live');
        expect(cands[0]?.providerId).toBe('qwen_token_plan');
        const topFrame = renderFrame(ctrl.state, 120, 32);
        expect(topFrame).toContain('★推荐');
        expect(topFrame).toContain('推荐: 最强闭源推理模型');

        // 3. Scrolling viewport moves past item 6 so index 8+ becomes visible
        for (let i = 0; i < 9; i++) {
          await ctrl.handleKey({ name: 'down', raw: '\x1b[B' });
        }
        expect(ctrl.state.modelPickerIdx).toBe(9);
        const scrolledFrame = renderFrame(ctrl.state, 120, 32);
        expect(scrolledFrame).toContain(`10/${cands.length}`);
        expect(scrolledFrame).toContain(cands[9]!.ref);

        // 4. Free cross-zone selection: assign qwen_token_plan/qwen3.8-flash to sast_triage (fast_utility)
        ctrl.state.selectedRoleIdx = 1; // sast_triage
        ctrl.state.modelSearchQuery = 'qwen3.8-flash';
        ctrl.state.modelPickerIdx = 0;
        await ctrl.handleKey({ name: 'enter', raw: '\r' });
        expect(ctrl.state.modelPickerOpen).toBe(false);
        expect(ctrl.state.config.modelRoles.sast_triage?.primary).toBe(
          'qwen_token_plan_fast/qwen3.8-flash',
        );
        expect(() => validatePolicyZoneIsolation(ctrl.state.config)).not.toThrow();
        const resolvedSibling = resolveProviderAuth(
          'qwen_token_plan_fast',
          ctrl.state.config.providers.qwen_token_plan_fast!,
          store,
        );
        expect(resolvedSibling.apiKey).toBe('sk-hydration-test');

        // 5. Custom bare model name input offers [custom] entry and selects freely
        ctrl.state.selectedRoleIdx = 2; // auditor_deep
        ctrl.state.modelPickerOpen = true;
        ctrl.state.modelSearchQuery = '';
        ctrl.state.modelPickerIdx = 0;
        for (const ch of 'my-finetuned-70b') {
          await ctrl.handleKey({ name: 'char', char: ch, raw: ch });
        }
        const customCands = getFilteredModelCandidates(ctrl.state);
        expect(customCands[0]?.source).toBe('custom');
        expect(customCands[0]?.id).toBe('my-finetuned-70b');
        expect(renderFrame(ctrl.state, 120, 32)).toContain('[custom]');
        await ctrl.handleKey({ name: 'enter', raw: '\r' });
        expect(ctrl.state.config.modelRoles.auditor_deep?.primary).toBe(
          'qwen_token_plan/my-finetuned-70b',
        );

        // 6. poc_verifier allows selecting a cloud model freely with self-hosted/uncensored advisory (no local-only block)
        ctrl.state.selectedRoleIdx = 3; // poc_verifier
        ctrl.state.modelPickerOpen = true;
        ctrl.state.modelSearchQuery = 'qwen4-max';
        ctrl.state.modelPickerIdx = 0;
        const verifierFrame = renderFrame(ctrl.state, 120, 32);
        expect(verifierFrame).toContain('建议自部署/无审查');
        expect(verifierFrame).not.toContain('仅本地沙箱');
        await ctrl.handleKey({ name: 'enter', raw: '\r' });
        expect(ctrl.state.config.modelRoles.poc_verifier?.primary).toBe(
          'qwen_token_plan_sandbox/qwen4-max',
        );
        expect(ctrl.state.statusNotice).toContain('建议使用自部署或无审查模型');
        expect(() => validatePolicyZoneIsolation(ctrl.state.config)).not.toThrow();
        const resolvedSandbox = resolveProviderAuth(
          'qwen_token_plan_sandbox',
          ctrl.state.config.providers.qwen_token_plan_sandbox!,
          store,
        );
        expect(resolvedSandbox.apiKey).toBe('sk-hydration-test');
      } finally {
        ctrl.dispose();
      }
    } finally {
      store.close();
    }
  });
});
