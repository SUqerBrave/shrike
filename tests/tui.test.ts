import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ShrikeEventBus, runAgentLoop, runAuditPipeline, type ShrikeEvent } from '../packages/core/src';
import { ToolBus } from '../packages/mcp-server/src';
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
              type: 'usage',
              payload: {
                inputTokens: 120,
                outputTokens: 45,
                cacheReadTokens: 20,
                estimatedUsd: 0.001,
                durationMs: 12,
              },
              timestampMs: Date.now(),
            };
            yield {
              type: 'tool_call',
              payload: {
                id: 't1',
                name: 'agent_finish',
                argumentsRaw: '{"summary":"ok"}',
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
    const captured: ShrikeEvent[] = [];
    bus.subscribe((ev) => captured.push(ev));

    const res = await runAuditPipeline({
      targetPath: repoDir,
      config,
      router,
      runsDir,
      verifyMode: 'static-only',
      eventBus: bus,
    });

    const types = captured.map((e) => e.type);
    expect(types).toContain('run:started');
    expect(types).toContain('stage:changed');
    expect(types).toContain('routing:classified');
    expect(types).toContain('agent:registered');
    expect(types).toContain('agent:turn');
    expect(types).toContain('usage:updated');
    expect(types).toContain('tool:call');
    expect(types).toContain('tool:result');
    expect(types).toContain('run:completed');

    const turnEv = captured.find((e) => e.type === 'agent:turn');
    expect(turnEv?.type === 'agent:turn' ? turnEv.turn : 0).toBe(1);
    const toolEv = captured.find((e) => e.type === 'tool:call');
    expect(toolEv?.type === 'tool:call' ? toolEv.argsSummary : '').toContain('summary=ok');
    const usageEv = captured.find((e) => e.type === 'usage:updated');
    expect(usageEv?.type === 'usage:updated' ? usageEv.agentId : undefined).toBeTruthy();
    expect(existsSync(join(res.runDir, 'state', 'events.jsonl'))).toBe(true);
  });
});

describe('OMP-style @shrike/tui helpers, composer, overlays, and Model Hub', () => {
  test('CJK-aware displayWidth/truncateWidth, slash matching, and parseKeypress decoding', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('你好世界测试')).toBe(12);
    expect(displayWidth('⚡')).toBe(2);
    expect(displayWidth('\x1b[32m你好\x1b[0m')).toBe(4);
    expect(stripAnsi(truncateWidth('你好世界测试', 6))).toBe('你好…');
    expect(matchSlashCommands('/mod').map((c) => c.name)).toContain('/models');
    expect(matchSlashCommands('/q')[0]?.name).toBe('/quit');
    expect(matchSlashCommands('/m')[0]?.name).toBe('/models');
    expect(matchSlashCommands('/d')[0]?.name).toBe('/discover');
    expect(matchSlashCommands('/s')[0]?.name).toBe('/sessions');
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

  test('Findings loads project runs, receives ID-only submissions and scrolls beyond six rows', async () => {
    const dir = makeTempDir('shrike-findings-');
    const store = new RunStore(join(dir, 'runs'), 'run-example');
    const record = (id: string) => store.saveFinding({
      id, title: 'Example ' + id, severity: 'medium', category: 'authnz',
      state: 'NeedsConfirmation', confidence: 'low',
      callChain: [{ file: 'example.ts', startLine: 1, endLine: 2, symbol: 'example', role: 'entry', snippet: 'example' }],
      rootCause: 'Example cause. '.repeat(80), businessImpact: 'Example impact',
      counterevidenceChecked: 'Example', preconditionsToVerify: [],
      remediationAdvice: 'Example fix', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    for (let i = 1; i <= 7; i++) record(String(i));
    const ctrl = new TuiController({ configPath: join(dir, '.shrike', 'config.yml') });
    try {
      ctrl.setViewport(80, 20);
      expect(ctrl.state.findings).toHaveLength(7);
      const eventBus = (ctrl as unknown as { eventBus: ShrikeEventBus }).eventBus;
      const toolBus = new ToolBus();
      toolBus.invoke = async () => {
        record('8');
        return { success: true, duplicate: false, findingId: '8' };
      };
      await runAgentLoop({
        eventBus, toolBus, runId: 'run-example', maxTurns: 1, initialInput: 'test',
        router: new ModelRouter(ctrl.state.config),
        toolContext: { repoRoot: dir, runStore: store, units: [], agentId: 'test', agentName: 'test', role: 'auditor_deep', isRoot: false },
        session: {
          sessionId: 'test', providerId: 'mock', modelId: 'mock', policyZone: 'defensive_frontier',
          async *send() {
            yield { type: 'tool_call', timestampMs: Date.now(),
              payload: { id: 'example', name: 'submit_finding', argumentsRaw: '{}', parsedArguments: {} } };
          },
          async cancel() {},
          async close() {},
        },
      });
      expect(eventBus.history().filter(e => e.type === 'finding:saved')).toHaveLength(1);
      expect(stripAnsi(renderFrame(ctrl.state, 80, 20))).toContain('8 MED');
      await ctrl.executeCommand('/findings');
      await ctrl.handleKey({ name: 'up', raw: '' });
      const narrow = stripAnsi(renderFrame(ctrl.state, 80, 20));
      expect(narrow).toContain('› MED    Example 8');
      expect(narrow).toContain('详情  8/8');
      expect(narrow).toContain('调用链');
      expect(narrow).toContain('根因');
      for (let i = 0; i < 6; i++) await ctrl.handleKey({ name: 'pagedown', raw: '' });
      expect(stripAnsi(renderFrame(ctrl.state, 80, 20))).toContain('Example fix');

      ctrl.setViewport(120, 24);
      await ctrl.handleKey({ name: 'down', raw: '' });
      const wide = stripAnsi(renderFrame(ctrl.state, 120, 24)).split('\n');
      expect(wide.some(line => /列表  1\/8.*│  详情/.test(line))).toBe(true);
      expect(wide.some(line => /› MED    Example 1.*│  Example 1/.test(line))).toBe(true);
      expect(wide.every(line => displayWidth(line) <= 120)).toBe(true);
      for (let i = 0; i < 4; i++) await ctrl.handleKey({ name: 'pagedown', raw: '' });
      expect(stripAnsi(renderFrame(ctrl.state, 120, 24))).toContain('Example fix');
    } finally {
      ctrl.dispose();
      store.close();
    }
  });

  test('pause and resume keep the draft and transcript across TUI instances', async () => {
    const dir = makeTempDir('shrike-pause-');
    const options = { configPath: join(dir, 'config.yml'), sessionDir: join(dir, 'views') };
    const first = new TuiController(options);
    let id: string;
    try {
      await first.executeCommand('/help');
      first.state.composerText = '未发送的草稿';
      first.state.loginWizard.input = 'secret-from-login';
      first.state.scrollOffset = 3;
      await first.handleKey(parseKeypress('\x1a')[0]!);
      id = first.state.pausedView!.id;
      expect(renderFrame(first.state, 100, 28)).toContain('会话视图已暂停');
      expect(readFileSync(join(options.sessionDir, id + '.json'), 'utf8')).not.toContain('secret-from-login');
      await first.handleKey({ name: 'enter', raw: '\r' });
      expect(first.state.composerText).toBe('未发送的草稿');
      expect(first.state.pausedView).toBeUndefined();
    } finally {
      first.dispose();
    }
    const second = new TuiController(options);
    try {
      await second.executeCommand('/sessions');
      expect(renderFrame(second.state, 100, 30)).toContain(id.slice(0, 8));
      await second.handleKey({ name: 'escape', raw: '\x1b' });
      await second.executeCommand('/resume ' + id.slice(0, 8));
      expect(second.state.overlay).toBeNull();
      expect(second.state.composerText).toBe('未发送的草稿');
      expect(second.state.scrollOffset).toBe(3);
      expect(second.state.transcript.some(block => block.title === 'Commands & Shortcuts')).toBe(true);
    } finally {
      second.dispose();
    }
  });

  test('pause and searchable session history preserve the active run', async () => {
    const dir = makeTempDir('shrike-sessions-');
    const runId = 'saved-session-unique';
    const runDir = join(dir, 'runs', runId);
    mkdirSync(join(runDir, 'state'), { recursive: true });
    const timestamp = new Date().toISOString();
    writeFileSync(join(runDir, 'run.json'), JSON.stringify({
      runId, targets: ['/example'], mode: 'standard', verifyMode: 'static-only',
      scopeMode: 'auto', status: 'running', createdAt: timestamp, updatedAt: timestamp,
    }));
    const event = { type: 'agent:status', status: 'failed', agentId: 'worker', summary: 'HTTP 429: hidden-response-body', timestamp };
    writeFileSync(join(runDir, 'state', 'events.jsonl'), JSON.stringify(event) + '\n{"partial":');
    const ctrl = new TuiController({
      configPath: join(dir, '.shrike', 'config.yml'),
      sessionDir: join(dir, 'views'),
    });
    try {
      ctrl.state.currentRunId = 'live';
      ctrl.state.auditRunning = true;
      await ctrl.executeCommand('/pause');
      expect(renderFrame(ctrl.state, 100, 24)).toContain('后台任务继续运行');
      await ctrl.executeCommand('/resume');
      expect(ctrl.state.pausedView).toBeUndefined();
      await ctrl.executeCommand('/sessions saved-session');
      expect(renderFrame(ctrl.state, 100, 24)).toContain(runId);
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      const frame = renderFrame(ctrl.state, 100, 24);
      expect(frame).toContain('HTTP 429');
      expect(frame).not.toContain('hidden-response-body');
      expect(ctrl.state.currentRunId).toBe('live');
      expect(existsSync(join(runDir, 'state', 'sessions.db'))).toBe(false);
      await ctrl.handleKey({ name: 'escape', raw: '\x1b' });
      expect(ctrl.state.overlay).toBe('sessions');
      await ctrl.handleKey({ name: 'escape', raw: '\x1b' });
      expect(ctrl.state.overlay).toBeNull();
    } finally {
      ctrl.dispose();
    }
  });

  test('/requests separates HTTP responses, retries and failed agents across runs', async () => {
    const ctrl = new TuiController({ configPath: join(makeTempDir('shrike-requests-'), 'config.yml') });
    try {
      const bus = (ctrl as unknown as { eventBus: ShrikeEventBus }).eventBus;
      const start = { type: 'run:started', targetPath: REPO_ROOT, mode: 'standard', verifyMode: 'static-only' } as const;
      bus.emit(start);
      const model = { providerId: 'mock', modelId: 'example' };
      bus.emit({ type: 'agent:registered', agentId: 'a', parentId: 'root', role: 'smol', name: 'a', status: 'running' });
      bus.emit({ type: 'agent:turn', agentId: 'a', turn: 1, maxTurns: 2, ...model });
      bus.emit({ type: 'provider:quota', group: 'shared', until: Date.now() + 5900000, agentId: 'a' });
      expect(stripAnsi(renderFrame(ctrl.state, 100, 24))).toMatch(/额度等待 · 01:38:\d{2} shared/);
      bus.emit({ type: 'provider:response', status: 429, ...model });
      bus.emit({ type: 'agent:text', agentId: 'a', text: 'retry', retryAttempt: 1 });
      bus.emit({ type: 'provider:response', status: 429, remainingRequests: 0, requestLimit: 20, ...model });
      bus.emit({ type: 'agent:status', agentId: 'a', status: 'failed', summary: 'HTTP 429: limited' });
      await ctrl.executeCommand('/requests');
      const frame = stripAnsi(renderFrame(ctrl.state, 100, 24));
      expect(frame).toContain('失败 1 (429: 1, 403: 0)');
      expect(frame).toMatch(/2\s+2\s+0\s+1\s+0\/20\s+mock\/example/);
      bus.emit({ type: 'provider:response', status: 200, providerId: 'dtmaas_fast', modelId: 'deepseek-v4.1-flash-1214' });
      expect(stripAnsi(renderFrame(ctrl.state, 80, 28))).toContain('dtmaas_fast/deepseek-v4.1-flash-1214');
      const concurrency = ctrl.state.config.budget.maxConcurrentAgents;
      await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.budget.maxConcurrentAgents).toBe(concurrency - 1);
      expect(ctrl.state.modelHubTab).toBe('requests');
      for (let i = 0; i < 4; i++) await ctrl.handleKey({ name: 'tab', raw: '\t' });
      expect(ctrl.state.modelHubTab).toBe('requests');
      bus.emit(start);
      expect(ctrl.state.requestStats.size).toBe(0);
      expect(ctrl.state.quotaWindows.size).toBe(0);
    } finally {
      ctrl.dispose();
    }
  });

  test('/requests edits provider limits and recovery policy, enforces minima, and saves them', async () => {
    const dir = makeTempDir('shrike-request-settings-');
    const cfgPath = join(dir, 'config.yml');
    const ctrl = new TuiController({ configPath: cfgPath, targetPath: REPO_ROOT });
    try {
      await ctrl.executeCommand('/requests');
      const activeConfig = ctrl.state.config;
      for (let i = 0; i < 10; i++) await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.budget.maxConcurrentAgents).toBe(1);
      expect(activeConfig.budget.maxConcurrentAgents).toBe(5);
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.budget.maxConcurrentAgents).toBe(2);

      await ctrl.handleKey({ name: 'down', raw: '' });
      for (let i = 0; i < 5; i++) await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.retry.maxAttemptsPerModel).toBe(1);
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.retry.maxAttemptsPerModel).toBe(2);

      await ctrl.handleKey({ name: 'down', raw: '' });
      for (let i = 0; i < 11; i++) await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.retry.backoffBaseMs).toBe(0);
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.retry.backoffBaseMs).toBe(100);

      await ctrl.handleKey({ name: 'down', raw: '' });
      await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.retry.backoffMaxMs).toBe(59500);
      await ctrl.handleKey({ name: 'down', raw: '' });
      await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.retry.pauseOnQuotaExhausted).toBe(false);
      await ctrl.handleKey({ name: 'down', raw: '' });
      await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.retry.maxWaitMs).toBe(295000);
      await ctrl.handleKey({ name: 'down', raw: '' });
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.sandbox.raceBurst.maxConcurrency).toBe(31);
      await ctrl.handleKey({ name: 'down', raw: '' });
      const providerId = [...new Set([
        ...Object.keys(ctrl.state.config.providers),
        ...Object.keys(ctrl.state.config.requestLimits.maxInFlightRequests),
      ])].sort()[0]!;
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.requestLimits.maxInFlightRequests[providerId]).toBe(1);
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.requestLimits.maxInFlightRequests[providerId]).toBe(2);
      await ctrl.handleKey({ name: 'left', raw: '' });
      await ctrl.handleKey({ name: 'left', raw: '' });
      expect(ctrl.state.config.requestLimits.maxInFlightRequests[providerId]).toBeUndefined();
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.requestLimits.maxInFlightRequests[providerId]).toBe(1);

      const groups = Object.keys(ctrl.state.config.providers).sort();
      ctrl.state.selectedRequestSettingIdx = 7 + groups.length + 1;
      await ctrl.handleKey({ name: 'right', raw: '' });
      await ctrl.handleKey({ name: 'right', raw: '' });
      await ctrl.handleKey({ name: 'down', raw: '' });
      await ctrl.handleKey({ name: 'right', raw: '' });
      expect(ctrl.state.config.requestLimits.rateLimits[groups[0]!]).toMatchObject({
        mode: 'adaptive', requestsPerMinute: 65,
      });
      const frame = stripAnsi(renderFrame(ctrl.state, 110, 32));
      expect(frame).toContain('Provider 限流和 retry 由后续请求/恢复决策读取');
      expect(frame).toContain('跨进程协调');
      expect(frame).toContain('仅本进程');
      expect(frame).toContain('*unsaved');
      expect(ctrl.state.statusNotice).toContain('按 s 保存');
      await ctrl.handleKey({ name: 'char', char: 's', raw: 's' });
      const saved = loadConfigFromYamlString(readFileSync(cfgPath, 'utf8'));
      expect(saved.budget.maxConcurrentAgents).toBe(2);
      expect(saved.retry).toMatchObject({
        maxAttemptsPerModel: 2,
        backoffBaseMs: 100,
        backoffMaxMs: 59500,
        pauseOnQuotaExhausted: false,
        maxWaitMs: 295000,
      });
      expect(saved.sandbox.raceBurst.maxConcurrency).toBe(31);
      expect(saved.requestLimits.maxInFlightRequests[providerId]).toBe(1);
      expect(saved.requestLimits.rateLimits[groups[0]!]?.requestsPerMinute).toBe(65);
      expect(ctrl.state.configDirty).toBe(false);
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
        // Local CLI installations must not introduce another authenticated candidate.
        ctrl.state.authStatusMap = { qwen_token_plan: ctrl.state.authStatusMap.qwen_token_plan! };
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

  test('SGR mouse decoding, Strix-style split subagent tree, click-to-inspect, and keyboard pane nav', async () => {
    // 1. SGR 1006 mouse parsing
    const parsedMouse = parseKeypress(
      '\x1b[<0;12;5M\x1b[<0;12;5m\x1b[<64;20;10M\x1b[<65;20;10M',
    );
    expect(parsedMouse.map((k) => k.name)).toEqual(['mouse', 'mouse', 'mouse', 'mouse']);
    expect(parsedMouse[0]?.mouse).toEqual({ button: 'left', col: 12, row: 5, release: false });
    expect(parsedMouse[1]?.mouse).toEqual({ button: 'left', col: 12, row: 5, release: true });
    expect(parsedMouse[2]?.mouse).toEqual({ button: 'wheel_up', col: 20, row: 10, release: false });
    expect(parsedMouse[3]?.mouse).toEqual({ button: 'wheel_down', col: 20, row: 10, release: false });

    // 2. Drive TuiController with real-time lifecycle events into split view
    const dir = makeTempDir('shrike-tui-split-');
    const ctrl = new TuiController({ configPath: join(dir, 'config.yml'), targetPath: REPO_ROOT });
    try {
      ctrl.setViewport(120, 30);
      const bus = (ctrl as unknown as { eventBus: ShrikeEventBus }).eventBus;
      bus.emit({
        type: 'run:started',
        targetPath: REPO_ROOT,
        mode: 'deep',
        verifyMode: 'auto',
      });
      bus.emit({
        type: 'agent:registered',
        agentId: 'root',
        parentId: null,
        name: 'Root Audit Coordinator',
        role: 'auditor_deep',
        status: 'running',
      });
      bus.emit({
        type: 'agent:registered',
        agentId: 'u1-authnz',
        parentId: 'root',
        name: 'authnz_auditor@u1',
        role: 'auditor_deep',
        status: 'running',
      });
      bus.emit({
        type: 'agent:turn',
        agentId: 'u1-authnz',
        turn: 2,
        maxTurns: 15,
        providerId: 'mock',
        modelId: 'opus-test',
      });
      bus.emit({
        type: 'usage:updated',
        agentId: 'u1-authnz',
        role: 'auditor_deep',
        providerId: 'mock',
        modelId: 'opus-test',
        inputTokens: 1500,
        outputTokens: 320,
        cacheReadTokens: 600,
        estimatedUsd: 0.02,
        totalUsd: 0.02,
      });
      bus.emit({
        type: 'agent:text',
        agentId: 'u1-authnz',
        text: 'Checking missing ownership guard in updateOrder',
      });
      bus.emit({
        type: 'tool:call',
        agentId: 'u1-authnz',
        toolName: 'read_file',
        callId: 'c1',
        argsSummary: 'path=routes/order.ts',
      });
      bus.emit({
        type: 'finding:saved',
        agentId: 'u1-authnz',
        findingId: 'vuln-0001',
        title: 'Missing IDOR check',
        severity: 'high',
        category: 'authnz',
        state: 'StaticConfirmed',
      });

      expect(ctrl.state.splitAgentView).toBe(true);
      expect(ctrl.state.selectedAgentId).toBeNull();

      // Default view shows All Activity timeline + agent tree on the left
      const timelineFrame = renderFrame(ctrl.state, 120, 30);
      const timelineLines = stripAnsi(timelineFrame).split('\n');
      expect(timelineLines).toHaveLength(30);
      for (const line of timelineLines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(120);
      }
      expect(timelineFrame).toContain('Audit Timeline');
      expect(timelineFrame).toContain('运行 1 · 任务 1');
      expect(timelineFrame).toContain('All Activity');
      expect(timelineFrame).toContain('authnz_auditor@u1');

      // Click row 4 (1-indexed: row 2=All Activity, row 3=root, row 4=u1-authnz)
      await ctrl.handleKey({
        name: 'mouse',
        mouse: { button: 'left', col: 10, row: 4, release: false },
        raw: '\x1b[<0;10;4M',
      });
      expect(ctrl.state.selectedAgentId).toBe('u1-authnz');
      const detailFrame = renderFrame(ctrl.state, 120, 30);
      const detailLines = stripAnsi(detailFrame).split('\n');
      expect(detailLines).toHaveLength(30);
      for (const line of detailLines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(120);
      }
      expect(detailFrame).toContain('mock/opus-test');
      expect(detailFrame).toContain('2/15');
      expect(detailFrame).toContain('in=1.5K out=320 cache=600');
      expect(detailFrame).toContain('Checking missing ownership guard in updateOrder');
      expect(detailFrame).toContain('read_file(path=routes/order.ts)');
      expect(detailFrame).toContain('Missing IDOR check');

      // Click row 2 -> switches back to All Activity
      await ctrl.handleKey({
        name: 'mouse',
        mouse: { button: 'left', col: 10, row: 2, release: false },
        raw: '\x1b[<0;10;2M',
      });
      expect(ctrl.state.selectedAgentId).toBeNull();

      // Keyboard navigation: down selects root, down selects u1-authnz, Tab moves to detail, PgUp scrolls
      await ctrl.handleKey({ name: 'down', raw: '\x1b[B' });
      expect(ctrl.state.selectedAgentId).toBe('root');
      await ctrl.handleKey({ name: 'down', raw: '\x1b[B' });
      expect(ctrl.state.selectedAgentId).toBe('u1-authnz');
      await ctrl.handleKey({ name: 'tab', raw: '\t' });
      expect(ctrl.state.focusedPane).toBe('detail');
      await ctrl.handleKey({ name: 'pageup', raw: '\x1b[5~' });
      expect(ctrl.state.detailScrollOffset).toBe(6);
      await ctrl.handleKey({ name: 'pagedown', raw: '\x1b[6~' });
      expect(ctrl.state.detailScrollOffset).toBe(0);
    } finally {
      ctrl.dispose();
    }
  });

  test('All Activity right pane renders live Execution DAG with unit grouping, merge edges, scrolling, and v toggle', async () => {
    const dir = makeTempDir('shrike-tui-dag-');
    const configPath = join(dir, 'config.yml');
    const ctrl = new TuiController({ configPath, targetPath: REPO_ROOT });
    const bus = (ctrl as unknown as { eventBus: ShrikeEventBus }).eventBus;
    try {
      ctrl.setViewport(140, 32);
      ctrl.state.splitAgentView = true;
      ctrl.state.selectedAgentId = null;

      bus.emit({
        type: 'run:started',
        runId: 'run-dag',
        targetPath: '/repo',
        mode: 'standard',
        verifyMode: 'auto',
      });
      bus.emit({ type: 'stage:changed', stage: 'audit', detail: 'Auditing 2 modules' });
      bus.emit({
        type: 'agent:registered',
        agentId: 'root',
        parentId: null,
        name: 'Root Audit Coordinator',
        role: 'auditor_deep',
        status: 'running',
      });
      bus.emit({
        type: 'agent:registered',
        agentId: 'u-infra-authnz',
        parentId: 'root',
        name: 'authnz_auditor@group-apps-server-src-api-routes-infra-ts-2700b9a9ac',
        role: 'auditor_deep',
        status: 'running',
      });
      bus.emit({
        type: 'agent:registered',
        agentId: 'u-infra-logic',
        parentId: 'root',
        name: 'business_logic_auditor@group-apps-server-src-api-routes-infra-ts-2700b9a9ac',
        role: 'auditor_deep',
        status: 'running',
      });
      bus.emit({
        type: 'agent:status',
        agentId: 'u-infra-authnz',
        status: 'running',
        summary: 'checking auth',
      });
      bus.emit({
        type: 'agent:turn',
        agentId: 'u-infra-authnz',
        turn: 12,
        maxTurns: 90,
        providerId: 'mock',
        modelId: 'model-x',
      });
      bus.emit({
        type: 'tool:call',
        agentId: 'u-infra-authnz',
        toolName: 'read_file',
        callId: 'tc1',
        argsSummary: 'routes/infra.ts',
      });
      bus.emit({
        type: 'agent:status',
        agentId: 'u-infra-logic',
        status: 'completed',
        summary: 'done',
      });
      bus.emit({
        type: 'agent:registered',
        agentId: 'ver-vuln-0001',
        parentId: 'u-infra-authnz',
        name: 'ver:vuln-0001',
        role: 'poc_verifier',
        status: 'running',
        dispatchMeta: {
          dispatchedBy: 'u-infra-authnz',
          taskKind: 'verification',
          hypothesis: 'bypass check',
          targetRef: 'infra.ts:10',
          priority: 'high',
          dedupeKey: 'ver:vuln-0001',
          sources: [
            {
              callerAgentId: 'u-infra-authnz',
              evidenceRefs: ['vuln-0001'],
              hypothesis: 'h1',
              recordedAt: new Date().toISOString(),
            },
            {
              callerAgentId: 'u-infra-logic',
              evidenceRefs: ['vuln-0001'],
              hypothesis: 'h2',
              recordedAt: new Date().toISOString(),
            },
          ],
        },
      });
      bus.emit({
        type: 'agent:status',
        agentId: 'ver-vuln-0001',
        status: 'running',
        summary: 'running poc',
      });
      bus.emit({
        type: 'finding:saved',
        agentId: 'u-infra-authnz',
        findingId: 'vuln-0001',
        title: 'Missing auth on infra endpoint',
        severity: 'high',
        category: 'authnz',
        state: 'StaticConfirmed',
      });

      // Default All Activity view stays clean single-column timeline with compact progress strip
      const baseFrame = renderFrame(ctrl.state, 160, 34);
      const basePlain = stripAnsi(baseFrame);
      expect(basePlain).toContain('Audit Timeline (audit)');
      expect(basePlain).not.toContain('MODULE FLOW DAG');
      expect(basePlain).toContain('/dashboard DAG');
      expect(basePlain).toContain('routes/infra.ts');

      // Open full-screen /dashboard overlay
      await ctrl.executeCommand('/dashboard');
      expect(ctrl.state.overlay).toBe('dashboard');

      const wideFrame = renderFrame(ctrl.state, 160, 34);
      const widePlain = stripAnsi(wideFrame);
      const wideRows = widePlain.split('\n');
      expect(wideRows).toHaveLength(34);
      for (const row of wideRows) {
        expect(displayWidth(row)).toBeLessThanOrEqual(160);
      }

      expect(widePlain).toContain('Shrike Dashboard · Execution DAG (audit)');
      expect(widePlain).toContain('1. Static');
      expect(widePlain).toContain('3. Audit');
      expect(widePlain).toContain('4. Verify');
      expect(widePlain).toContain('──▶');
      expect(widePlain).toContain('MODULE FLOW DAG');
      expect(widePlain).toContain('routes/infra.ts');
      expect(widePlain).toContain('⇐ ×2');
      expect(widePlain).toContain('ACTIVE WORKERS');
      expect(widePlain).not.toContain('⚡');
      expect(widePlain).toContain('⚙ read_file');
      expect(widePlain).toContain('LIVE FEED');

      // Verify narrow mode renders cleanly with no overflow
      const narrowFrame = renderFrame(ctrl.state, 90, 26);
      const narrowRows = stripAnsi(narrowFrame).split('\n');
      expect(narrowRows).toHaveLength(26);
      for (const row of narrowRows) {
        expect(displayWidth(row)).toBeLessThanOrEqual(90);
      }
      expect(stripAnsi(narrowFrame)).toContain('MODULE FLOW DAG');

      // Scroll via wheel and keyboard inside dashboard overlay
      await ctrl.handleKey({
        name: 'mouse',
        mouse: { button: 'wheel_down', col: 80, row: 10, release: false },
        raw: '\x1b[<65;80;10M',
      });
      expect(ctrl.state.dagScrollOffset).toBe(3);
      await ctrl.handleKey({
        name: 'mouse',
        mouse: { button: 'wheel_up', col: 80, row: 10, release: false },
        raw: '\x1b[<64;80;10M',
      });
      expect(ctrl.state.dagScrollOffset).toBe(0);
      await ctrl.handleKey({ name: 'char', char: 'j', raw: 'j' });
      expect(ctrl.state.dagScrollOffset).toBe(1);
      await ctrl.handleKey({ name: 'char', char: 'k', raw: 'k' });
      expect(ctrl.state.dagScrollOffset).toBe(0);
      await ctrl.handleKey({ name: 'pagedown', raw: '\x1b[6~' });
      expect(ctrl.state.dagScrollOffset).toBe(6);
      await ctrl.handleKey({ name: 'pageup', raw: '\x1b[5~' });
      expect(ctrl.state.dagScrollOffset).toBe(0);
      await ctrl.handleKey({ name: 'char', char: 'g', raw: 'g' });
      expect(ctrl.state.dagScrollOffset).toBe(0);

      // Esc closes overlay and /dag alias reopens it
      await ctrl.handleKey({ name: 'escape', raw: '\x1b' });
      expect(ctrl.state.overlay).toBeNull();
      await ctrl.executeCommand('/dag');
      expect(ctrl.state.overlay).toBe('dashboard');
      await ctrl.handleKey({ name: 'char', char: 'q', raw: 'q' });
      expect(ctrl.state.overlay).toBeNull();

      // Running /cancel with no active audit while viewing a sub-agent surfaces notice in bottom status bar
      ctrl.state.selectedAgentId = 'u-infra-authnz';
      await ctrl.executeCommand('/cancel');
      expect(ctrl.state.statusNotice).toBe('No active audit.');
      const cancelPlain = stripAnsi(renderFrame(ctrl.state, 160, 34));
      expect(cancelPlain).toContain('▸ No active audit.');

      // Multi-line tool failures (e.g. Zod JSON error) must never inject raw newlines/CR into frame rows
      bus.emit({
        type: 'tool:result',
        agentId: 'ver-vuln-0001',
        toolName: 'submit_verification_result',
        success: false,
        summary: '[\r\n  {\n    "code": "invalid_type",\n    "expected": "object"\n  }\n]',
      });
      ctrl.state.selectedAgentId = null;
      const activityFrame = renderFrame(ctrl.state, 160, 34);
      const activityRows = stripAnsi(activityFrame).split('\n');
      expect(activityRows).toHaveLength(34);
      for (const row of activityRows) {
        expect(row).not.toContain('\r');
        expect(displayWidth(row)).toBeLessThanOrEqual(160);
      }
      await ctrl.executeCommand('/dashboard');
      const dashFrame = renderFrame(ctrl.state, 160, 34);
      const dashRows = stripAnsi(dashFrame).split('\n');
      expect(dashRows).toHaveLength(34);
      expect(dashRows[1]).toContain('Shrike Dashboard · Execution DAG');
      for (const row of dashRows) {
        expect(row).not.toContain('\r');
        expect(displayWidth(row)).toBeLessThanOrEqual(160);
      }

      // run:started without runId must not clobber currentRunId; same runId preserves agents/findings/stats
      const prevRunId = ctrl.state.currentRunId;
      const prevAgentCount = ctrl.state.agents.length;
      const prevFindingCount = ctrl.state.findings.length;
      bus.emit({ type: 'run:started', targetPath: '/repo', mode: 'standard', verifyMode: 'auto' });
      expect(ctrl.state.currentRunId).toBe(prevRunId);
      bus.emit({ type: 'run:started', runId: prevRunId, targetPath: '/repo', mode: 'standard', verifyMode: 'auto' });
      expect(ctrl.state.agents.length).toBe(prevAgentCount);
      expect(ctrl.state.findings.length).toBe(prevFindingCount);

      // Every overlay row must be padded to exact viewport cols (no trailing ghost borders)
      const ghostCheckRows = stripAnsi(renderFrame(ctrl.state, 160, 34)).split('\n');
      for (let i = 1; i < ghostCheckRows.length - 1; i += 1) {
        expect(displayWidth(ghostCheckRows[i]!)).toBe(160);
        expect(ghostCheckRows[i]!.endsWith('╯╯')).toBe(false);
        expect(ghostCheckRows[i]!.endsWith('││')).toBe(false);
      }

      // Singleton poc_verifier must not render a self-arrow (──▶ [◌] 0/1)
      bus.emit({
        type: 'agent:registered',
        agentId: 'orphan-ver-81',
        parentId: 'root',
        name: 'ver:vuln-0081',
        role: 'poc_verifier',
        status: 'waiting',
      });
      const singletonDash = stripAnsi(renderFrame(ctrl.state, 160, 34));
      expect(singletonDash).toContain('ver:vuln-0081');
      expect(singletonDash).not.toContain('ver:vuln-0081 ──▶ [◌] 0/1');
    } finally {
      ctrl.dispose();
    }
  });
});
