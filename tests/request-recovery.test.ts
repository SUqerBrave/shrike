import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AuthStore,
  HarnessRuntime,
  ManagedAgentSession,
  ModelRouter,
  ProviderRequestLimiter,
  TurnRecovery,
  loadConfig,
  waitForRetry,
  type AgentHistoryEntry,
  type AgentInputMessage,
  type AgentRuntime,
  type AgentSession,
  type RecoveryModelTarget,
  type SessionSpec,
} from '../packages/router/src';

const EXAMPLE_CONFIG = resolve(import.meta.dir, '..', 'config.example.yml');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shrike-request-recovery-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function allRuntimes(runtime: AgentRuntime): Readonly<Record<string, AgentRuntime>> {
  return {
    openai_compat: runtime,
    'direct_api:openai': runtime,
    'direct_api:anthropic': runtime,
    harness_acp: runtime,
    harness_jsonrpc: runtime,
  };
}

function baseSpec(agentId = 'recovery-test'): Omit<SessionSpec, 'role' | 'policyZone' | 'effort' | 'modelId'> {
  return {
    runId: 'recovery-run',
    agentId,
    systemPrompt: 'system',
    allowedTools: [],
    workspacePath: process.cwd(),
    workspaceMode: 'readonly',
  };
}

function textSession(providerId: string, modelId: string, text = 'ok'): AgentSession {
  return {
    sessionId: `${providerId}-${modelId}-${Date.now()}`,
    providerId,
    modelId,
    policyZone: 'defensive_frontier',
    async *send() {
      yield { type: 'text_delta', payload: { text }, timestampMs: Date.now() };
      yield { type: 'done', payload: { finishReason: 'stop', text }, timestampMs: Date.now() };
    },
    async cancel() {},
    async close() {},
  };
}

describe('Provider request limits and layered recovery', () => {
  test('Router enforces per-provider slots and reads updated limits on later requests', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    config.modelRoles.auditor_deep!.primary = 'anthropic_api/claude-sonnet-4.5';
    config.retry.fallbackChains.auditor_deep = [];
    config.requestLimits.maxInFlightRequests = { anthropic_api: 1 };
    let liveConfig = config;
    let active = 0;
    let peak = 0;
    let sessionSeq = 0;
    const runtime: AgentRuntime = {
      kind: 'openai_compat',
      async healthCheck() { return { ok: true, latencyMs: 1 }; },
      async spawnSession(spec) {
        const id = ++sessionSeq;
        return {
          sessionId: `limited-${id}`,
          providerId: 'anthropic_api',
          modelId: spec.modelId,
          policyZone: spec.policyZone,
          async *send() {
            active += 1;
            peak = Math.max(peak, active);
            try {
              await Promise.resolve();
              yield { type: 'done', payload: { finishReason: 'stop', text: '' }, timestampMs: Date.now() };
            } finally {
              active -= 1;
            }
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    const requestLimiter = new ProviderRequestLimiter();
    const router = new ModelRouter(config, allRuntimes(runtime), { getConfig: () => liveConfig, requestLimiter });
    const runBatch = async () => {
      const sessions = await Promise.all([
        router.spawnForRole('auditor_deep', baseSpec('limit-1')),
        router.spawnForRole('auditor_deep', baseSpec('limit-2')),
        router.spawnForRole('auditor_deep', baseSpec('limit-3')),
      ]);
      await Promise.all(sessions.map(async (session) => {
        try {
          for await (const _event of session.send({ role: 'user', content: 'work' })) { /* consume */ }
        } finally {
          await session.close();
        }
      }));
    };

    await runBatch();
    expect(peak).toBe(1);
    liveConfig = structuredClone(liveConfig);
    liveConfig.requestLimits.maxInFlightRequests.anthropic_api = 2;
    await runBatch();
    expect(peak).toBe(2);

    liveConfig = structuredClone(liveConfig);
    liveConfig.requestLimits.maxInFlightRequests.anthropic_api = 1;
    const secondRouter = new ModelRouter(config, allRuntimes(runtime), { getConfig: () => liveConfig, requestLimiter });
    const crossRouterSessions = await Promise.all([
      router.spawnForRole('auditor_deep', baseSpec('shared-1')),
      secondRouter.spawnForRole('auditor_deep', baseSpec('shared-2')),
    ]);
    peak = 0;
    await Promise.all(crossRouterSessions.map(async (session) => {
      try {
        for await (const _event of session.send({ role: 'user', content: 'work' })) { /* consume */ }
      } finally {
        await session.close();
      }
    }));
    expect(peak).toBe(1);

    const limiter = new ProviderRequestLimiter();
    const release = await limiter.acquire('abortable', 1);
    const controller = new AbortController();
    const waiting = limiter.acquire('abortable', 1, controller.signal);
    controller.abort(new Error('stop waiting'));
    await expect(waiting).rejects.toThrow('stop waiting');
    release();
  });

  test('model fallback migrates prior assistant and tool history before replaying the failed input', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const primaryModel = 'claude-sonnet-4.5';
    const fallbackModel = 'gpt-5.4';
    config.modelRoles.auditor_deep!.primary = `anthropic_api/${primaryModel}`;
    config.retry.fallbackChains.auditor_deep = [`openai_api/${fallbackModel}`];
    const spawnedModels: string[] = [];
    const fallbackSessions: Array<{ history: AgentHistoryEntry[] }> = [];

    class HandoffSession implements AgentSession {
      readonly sessionId = `handoff-${spawnedModels.length}`;
      readonly providerId: string;
      readonly modelId: string;
      readonly policyZone = 'defensive_frontier' as const;
      history: AgentHistoryEntry[] = [];
      calls = 0;

      constructor(modelId: string) {
        this.modelId = modelId;
        this.providerId = modelId === primaryModel ? 'anthropic_api' : 'openai_api';
      }

      async *send(input: AgentInputMessage) {
        this.calls += 1;
        if (this.modelId === primaryModel && this.calls === 2) {
          yield { type: 'error' as const, payload: { message: 'HTTP 500: overloaded', retryable: true }, timestampMs: Date.now() };
          return;
        }
        this.history.push(input);
        if (this.modelId === primaryModel) {
          const call = { id: 'lookup-1', name: 'lookup', argumentsRaw: '{}', parsedArguments: {} };
          this.history.push({ role: 'assistant', content: '', toolCalls: [call] });
          yield { type: 'tool_call' as const, payload: call, timestampMs: Date.now() };
        } else {
          yield { type: 'text_delta' as const, payload: { text: 'recovered' }, timestampMs: Date.now() };
        }
        yield { type: 'done' as const, payload: { finishReason: 'stop', text: '' }, timestampMs: Date.now() };
      }

      exportHistory(): readonly AgentHistoryEntry[] { return this.history; }
      importHistory(history: readonly AgentHistoryEntry[]): void { this.history = [...history]; }
      async cancel() {}
      async close() {}
    }

    const runtime: AgentRuntime = {
      kind: 'openai_compat',
      async healthCheck() { return { ok: true, latencyMs: 1 }; },
      async spawnSession(spec) {
        spawnedModels.push(spec.modelId);
        const session = new HandoffSession(spec.modelId);
        if (spec.modelId === fallbackModel) fallbackSessions.push(session);
        return session;
      },
    };
    const router = new ModelRouter(config, allRuntimes(runtime));
    const session = await router.spawnForRole('auditor_deep', baseSpec());
    const notices: string[] = [];
    const recovery = new TurnRecovery({
      session,
      maxTransientTurnRetries: 0,
      retryBackoffBaseMs: 0,
      onNotice: (text) => notices.push(text),
    });
    try {
      const first = await recovery.run({ role: 'user', content: 'investigate' });
      expect(first.toolCalls).toHaveLength(1);
      const second = await recovery.run({ role: 'tool_result', toolCallId: 'lookup-1', name: 'lookup', content: 'result' });
      expect(second.error).toBeUndefined();
      expect(second.text).toBe('recovered');
      expect(spawnedModels).toEqual([primaryModel, fallbackModel]);
      expect(fallbackSessions[0]!.history.map((entry) => entry.role)).toEqual(['user', 'assistant', 'tool_result']);
      expect(notices.some((text) => text.includes('model fallback'))).toBe(true);
    } finally {
      await session.close();
    }
  });

  test('HTTP auth failure rotates to an unused stored credential on the same model', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    config.modelRoles.auditor_deep!.primary = 'anthropic_api/claude-sonnet-4.5';
    config.retry.fallbackChains.auditor_deep = [];
    const store = new AuthStore(join(makeTempDir(), 'auth.db'));
    const firstCred = store.saveCredential({ providerId: 'anthropic_api', type: 'api_key', accountLabel: 'one', accessToken: 'key-one' });
    const secondCred = store.saveCredential({ providerId: 'anthropic_api', type: 'api_key', accountLabel: 'two', accessToken: 'key-two', setAsDefault: false });
    const credentialChoices: Array<number | undefined> = [];
    const runtime: AgentRuntime = {
      kind: 'direct_api',
      async healthCheck() { return { ok: true, latencyMs: 1 }; },
      async spawnSession(spec) {
        credentialChoices.push(spec.credentialId);
        const credentialId = spec.credentialId ?? firstCred.id;
        return {
          sessionId: `cred-${credentialChoices.length}`,
          providerId: 'anthropic_api',
          modelId: spec.modelId,
          policyZone: spec.policyZone,
          credentialId,
          async *send() {
            if (credentialId === firstCred.id) {
              yield { type: 'error' as const, payload: { message: 'HTTP 401: expired', retryable: false }, timestampMs: Date.now() };
            } else {
              yield { type: 'text_delta' as const, payload: { text: 'rotated' }, timestampMs: Date.now() };
              yield { type: 'done' as const, payload: { finishReason: 'stop', text: 'rotated' }, timestampMs: Date.now() };
            }
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    try {
      const router = new ModelRouter(config, allRuntimes(runtime), { authStore: store });
      const session = await router.spawnForRole('auditor_deep', baseSpec());
      try {
        const result = await new TurnRecovery({ session, retryBackoffBaseMs: 0 }).run({ role: 'user', content: 'go' });
        expect(result.error).toBeUndefined();
        expect(result.text).toBe('rotated');
        expect(credentialChoices).toEqual([undefined, secondCred.id]);
      } finally {
        await session.close();
      }
    } finally {
      store.close();
    }
  });

  test('Retry-After wins over local backoff and an excessive provider wait fails fast', async () => {
    let attempts = 0;
    const notices: string[] = [];
    const session: AgentSession = {
      sessionId: 'retry-hint', providerId: 'mock', modelId: 'mock', policyZone: 'defensive_frontier',
      async *send(_input, onResponse) {
        attempts += 1;
        onResponse?.(429, new Headers({ 'retry-after-ms': '5' }));
        if (attempts === 1) {
          yield { type: 'error' as const, payload: { message: 'HTTP 429', retryable: true }, timestampMs: Date.now() };
        } else {
          yield { type: 'text_delta' as const, payload: { text: 'ok' }, timestampMs: Date.now() };
          yield { type: 'done' as const, payload: { finishReason: 'stop', text: 'ok' }, timestampMs: Date.now() };
        }
      },
      async cancel() {}, async close() {},
    };
    const recovered = await new TurnRecovery({
      session,
      maxTransientTurnRetries: 1,
      retryBackoffBaseMs: 1,
      retryBackoffMaxMs: 1,
      retryMaxWaitMs: 10,
      retryRandom: () => 1,
      retryWait: async () => {},
      onNotice: (text) => notices.push(text),
    }).run({ role: 'user', content: 'go' });
    expect(recovered.error).toBeUndefined();
    expect(attempts).toBe(2);
    expect(notices[0]).toContain('in 5ms');

    let slowAttempts = 0;
    const slowSession: AgentSession = {
      ...session,
      sessionId: 'retry-too-long',
      async *send(_input, onResponse) {
        slowAttempts += 1;
        onResponse?.(429, new Headers({ 'retry-after': '1' }));
        yield { type: 'error' as const, payload: { message: 'HTTP 429', retryable: true }, timestampMs: Date.now() };
      },
    };
    const failed = await new TurnRecovery({
      session: slowSession,
      maxTransientTurnRetries: 3,
      retryBackoffBaseMs: 0,
      retryMaxWaitMs: 50,
    }).run({ role: 'user', content: 'go' });
    expect(slowAttempts).toBe(1);
    expect(failed.error).toContain('exceeds retry.maxWaitMs (50ms)');
  });

  test('retry wait aborts promptly and server-side tool results veto replay', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const session: AgentSession = {
      sessionId: 'abort-retry', providerId: 'mock', modelId: 'mock', policyZone: 'defensive_frontier',
      signal: controller.signal,
      async *send() {
        attempts += 1;
        yield { type: 'error' as const, payload: { message: 'temporary', retryable: true }, timestampMs: Date.now() };
      },
      async cancel() {}, async close() {},
    };
    const result = await new TurnRecovery({
      session,
      signal: controller.signal,
      maxTransientTurnRetries: 3,
      retryBackoffBaseMs: 10_000,
      retryBackoffMaxMs: 10_000,
      retryWait: async (delayMs, signal) => {
        controller.abort(new Error('cancelled by user'));
        await waitForRetry(delayMs, signal);
      },
    }).run({ role: 'user', content: 'go' });
    expect(result.aborted).toBe(true);
    expect(attempts).toBe(1);

    const defaultWaitController = new AbortController();
    const defaultWait = waitForRetry(10_000, defaultWaitController.signal);
    defaultWaitController.abort(new Error('cancel default wait'));
    await expect(defaultWait).rejects.toMatchObject({ name: 'AbortError' });

    let serverToolAttempts = 0;
    const serverToolSession: AgentSession = {
      ...session,
      sessionId: 'server-tool',
      signal: undefined,
      async *send() {
        serverToolAttempts += 1;
        yield { type: 'tool_result' as const, payload: { callId: 'remote-1', content: 'already ran' }, timestampMs: Date.now() };
        yield { type: 'error' as const, payload: { message: 'stream failed', retryable: true }, timestampMs: Date.now() };
      },
    };
    const serverToolResult = await new TurnRecovery({
      session: serverToolSession,
      maxTransientTurnRetries: 3,
      retryBackoffBaseMs: 0,
    }).run({ role: 'user', content: 'go' });
    expect(serverToolAttempts).toBe(1);
    expect(serverToolResult.error).toBe('stream failed');
  });

  test('expired primary cooldown restores the primary model through the same handoff', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const primary: RecoveryModelTarget = {
      ref: 'anthropic_api/claude-sonnet-4.5',
      providerId: 'anthropic_api',
      modelId: 'claude-sonnet-4.5',
      provider: config.providers.anthropic_api!,
    };
    const fallback: RecoveryModelTarget = {
      ref: 'openai_api/gpt-5.4',
      providerId: 'openai_api',
      modelId: 'gpt-5.4',
      provider: config.providers.openai_api!,
    };
    const session = new ManagedAgentSession({
      session: textSession(fallback.providerId, fallback.modelId, 'fallback'),
      target: fallback,
      targetIndex: 1,
      candidates: [primary, fallback],
      spawnTarget: async (target) => textSession(target.providerId, target.modelId, 'primary'),
      listCredentialIds: () => [],
      getRequestLimit: () => undefined,
      getCooldown: () => 0,
      noteCooldown: () => {},
      limiter: new ProviderRequestLimiter(),
    });
    const recovered = await session.restorePrimary();
    expect(recovered).toMatchObject({ kind: 'model', fromRef: fallback.ref, toRef: primary.ref });
    expect(session.providerId).toBe(primary.providerId);
    await session.close();
  });
});

describe('recovery boundaries', () => {
  const input = { role: 'user' as const, content: 'go' };

  function failingSession(onSend: () => void): AgentSession {
    return {
      ...textSession('mock', 'model'),
      async *send() {
        onSend();
        yield { type: 'error', payload: { message: 'HTTP 503', retryable: true }, timestampMs: Date.now() };
      },
    };
  }

  test('each model gets its full attempt count after transient failures', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    config.retry.maxAttemptsPerModel = 2;
    config.modelRoles.auditor_deep!.primary = 'anthropic_api/claude-sonnet-4.5';
    config.retry.fallbackChains.auditor_deep = ['openai_api/gpt-5.4'];
    const attempts: string[] = [];
    const router = new ModelRouter(config, allRuntimes({
      kind: 'openai_compat',
      async healthCheck() { return { ok: true, latencyMs: 0 }; },
      async spawnSession(spec) { return failingSession(() => attempts.push(spec.modelId)); },
    }));
    const session = await router.spawnForRole('auditor_deep', baseSpec());
    try {
      await new TurnRecovery({ session, retryConfig: () => config.retry, retryBackoffBaseMs: 0 }).run(input);
      expect(attempts).toEqual(['claude-sonnet-4.5', 'claude-sonnet-4.5', 'gpt-5.4', 'gpt-5.4']);
    } finally {
      await session.close();
    }
  });

  test('wait cap is cumulative within each turn', async () => {
    const waits: number[] = [];
    const recovery = new TurnRecovery({
      session: failingSession(() => {}),
      retryBackoffBaseMs: 60, retryBackoffMaxMs: 60, retryMaxWaitMs: 100,
      retryRandom: () => 1, retryWait: async (ms) => { waits.push(ms); },
    });
    for (let i = 0; i < 2; i++) expect((await recovery.run(input)).error).toContain('120ms cumulative wait');
    expect(waits).toEqual([60, 60]);
  });

  test('deadline prevents both oversized waits and sends after a late wakeup', async () => {
    let attempts = 0;
    let waits = 0;
    const session = failingSession(() => { attempts++; });
    const tooLong = await new TurnRecovery({
      session, deadlineMs: Date.now() + 1000, retryBackoffBaseMs: 5000,
      retryWait: async () => { waits++; },
    }).run(input);
    expect(tooLong.wallClockExceeded).toBe(true);
    expect(waits).toBe(0);
    const late = await new TurnRecovery({
      session, wallRemaining: () => waits === 0, retryWait: async () => { waits++; },
    }).run(input);
    expect(late.wallClockExceeded).toBe(true);
    expect(waits).toBe(1);
    expect(attempts).toBe(2);
  });

  test('a queued request expires without entering the runtime or leaking a slot', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const limiter = new ProviderRequestLimiter();
    config.requestLimits.maxInFlightRequests = { claude_code: 1 };
    const release = await limiter.acquire('claude_code', 1);
    let sends = 0;
    const router = new ModelRouter(config, allRuntimes({
      kind: 'openai_compat',
      async healthCheck() { return { ok: true, latencyMs: 0 }; },
      async spawnSession() { return failingSession(() => { sends++; }); },
    }), { requestLimiter: limiter });
    const session = await router.spawnForRole('auditor_deep', baseSpec());
    try {
      const result = await new TurnRecovery({ session, deadlineMs: Date.now() + 25 }).run(input);
      expect(result.wallClockExceeded).toBe(true);
      expect(sends).toBe(0);
    } finally {
      release();
      await session.close();
    }
    const releaseNext = await limiter.acquire('claude_code', 1, AbortSignal.timeout(500));
    releaseNext();
  });

  test('skips cooling candidates and real Harness sessions that cannot import history', async () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    config.providers.claude_code!.command = process.execPath;
    const harness = new HarnessRuntime(config.providers, 'harness_acp');
    const candidates = ['anthropic_api', 'cooling', 'claude_code', 'openai_api'].map((providerId) => ({
      ref: providerId + '/model', providerId, modelId: 'model', provider: config.providers[providerId]!,
    }));
    const spawns: string[] = [];
    let imported: readonly AgentHistoryEntry[] = [];
    const session = new ManagedAgentSession({
      session: { ...textSession('anthropic_api', 'model'), exportHistory: () => [input] },
      target: candidates[0]!, targetIndex: 0, candidates,
      async spawnTarget(target) {
        spawns.push(target.providerId);
        if (target.providerId === 'claude_code') {
          return harness.spawnSession({
            ...baseSpec(), providerId: target.providerId, role: 'auditor_deep',
            policyZone: 'defensive_frontier', modelId: 'model', effort: 'high',
          });
        }
        return {
          ...textSession(target.providerId, 'model'),
          importHistory(history) { imported = history; },
        };
      },
      listCredentialIds: () => [], getRequestLimit: () => undefined,
      getCooldown: (ref) => ref === 'cooling/model' ? Date.now() + 60000 : undefined,
      noteCooldown: () => {}, limiter: new ProviderRequestLimiter(),
    });
    try {
      await session.recover({ message: 'HTTP 503', quotaExhausted: false, cooldownMs: 1000 });
      expect(spawns).toEqual(['claude_code', 'openai_api']);
      expect(imported).toEqual([input]);
      expect(session.providerId).toBe('openai_api');
    } finally {
      await session.close();
    }
  });
});

test('retry must reserve another attempt before sending', async () => {
  let sends = 0;
  let reservations = 0;
  const recovery = new TurnRecovery({
    session: {
      ...textSession('mock', 'model'),
      async *send() {
        sends++;
        yield { type: 'error', payload: { message: 'HTTP 500', retryable: true }, timestampMs: Date.now() };
      },
    },
    retryBackoffBaseMs: 0,
    maxTransientTurnRetries: 2,
    beforeAttempt: () => ++reservations <= 1,
  });
  const result = await recovery.run({ role: 'user', content: 'test' });
  expect(result.aborted).toBe(true);
  expect(reservations).toBe(2);
  expect(sends).toBe(1);
});

test('quota window pauses aliases, bypasses transient wait cap, and retries the same input', async () => {
  const { config } = loadConfig(EXAMPLE_CONFIG);
  config.modelRoles.auditor_deep!.primary = 'anthropic_api/test';
  config.modelRoles.brief_architect!.primary = 'openai_api/test';
  config.providers.openai_api!.apiKeyEnv = config.providers.anthropic_api!.apiKeyEnv;
  config.retry.maxWaitMs = 1;
  const sends: string[] = [];
  const runtime: AgentRuntime = {
    kind: 'openai_compat',
    async healthCheck() { return { ok: true, latencyMs: 1 }; },
    async spawnSession(spec) {
      return {
        ...textSession('mock', spec.modelId),
        async *send(input, response) {
          sends.push(JSON.stringify(input));
          if (sends.length === 1) {
            response?.(429, new Headers({ 'retry-after-ms': '100' }));
            yield { type: 'error', payload: { message: 'HTTP 429: GoUsageLimitError (resets in 1h 38m)' }, timestampMs: Date.now() };
          } else {
            yield { type: 'text_delta', payload: { text: 'ok' }, timestampMs: Date.now() };
          }
        },
      };
    },
  };
  const router = new ModelRouter(config, allRuntimes(runtime));
  const session = await router.spawnForRole('auditor_deep', baseSpec());
  const sibling = await router.spawnForRole('brief_architect', baseSpec('alias'));
  const input = { role: 'user', content: 'hello' } as const;
  const paused = Promise.withResolvers<number>();
  const first = new TurnRecovery({ session, onQuotaWait: p => paused.resolve(p.until) }).run(input);
  const until = await paused.promise;
  expect(router.getQuotaPause('brief_architect')?.until).toBe(until);
  expect(router.getQuotaPause('sast_triage')).toBeUndefined();
  const controller = new AbortController();
  const second = new TurnRecovery({ session: sibling, signal: controller.signal }).run(input);
  controller.abort();
  expect((await second).aborted).toBe(true);
  expect(sends).toHaveLength(1);
  expect((await first).text).toBe('ok');
  expect(Date.now()).toBeGreaterThanOrEqual(until);
  expect(sends).toEqual([JSON.stringify(input), JSON.stringify(input)]);
  expect(router.getQuotaPause('brief_architect')).toBeUndefined();
  await session.close();
  await sibling.close();
});

test('quota reset text and ordinary throttling are distinct', async () => {
  const { resetDelay, isQuotaResponse, QuotaWindows } = await import('../packages/router/src/quota');
  expect(resetDelay('OpenCode Go usage limit reached (5-hour, resets in 1h 38m)')).toBe(5880000);
  expect(resetDelay('resets in 30s')).toBe(30000);
  expect(resetDelay('no reset')).toBeUndefined();
  expect(isQuotaResponse(429, 'GoUsageLimitError')).toBe(true);
  expect(isQuotaResponse(429, 'Too many requests')).toBe(false);
  const windows = new QuotaWindows();
  windows.pause('one', 30000);
  const end = windows.current('one')!.until;
  windows.pause('one', 1000);
  expect(windows.current('one')?.until).toBe(end);
});

test('skips unconfigured native API fallback before trying next target', async () => {
  const { config } = loadConfig(EXAMPLE_CONFIG);
  config.providers.offline = { runtime: 'openai_compat', policyZone: 'defensive_frontier', billing: 'self_hosted' };
  config.modelRoles.auditor_deep!.primary = 'offline/test';
  config.providers.missing_key = { ...config.providers.openai_api!, apiKeyEnv: 'SHRIKE_TEST_MISSING_KEY' };
  config.retry.fallbackChains.auditor_deep = ['missing_key/test', 'codex_local/test'];
  config.retry.maxAttemptsPerModel = 1;
  const store = new AuthStore(join(makeTempDir(), 'auth.db'));
  const runtime: AgentRuntime = {
    kind: 'openai_compat',
    async healthCheck() { return { ok: true, latencyMs: 1 }; },
    async spawnSession(spec) { return textSession('mock', spec.modelId); },
  };
  try {
    const router = new ModelRouter(config, {
      openai_compat: { ...runtime, async spawnSession() { throw new Error('unavailable'); } },
      harness_jsonrpc: runtime, harness_acp: runtime,
    }, { authStore: store });
    const session = await router.spawnForRole('auditor_deep', baseSpec());
    expect(session.providerId).toBe('codex_local');
    await session.close();
  } finally { store.close(); }
});

test('multi-account quota exhaustion rotates immediately without waiting', async () => {
  const { config } = loadConfig(EXAMPLE_CONFIG);
  config.providers.opencode_go = {
    runtime: 'direct_api',
    adapter: 'openai',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    apiKeyEnv: 'SHRIKE_TEST_MISSING_OPENCODE_KEY',
    policyZone: 'defensive_frontier',
    billing: 'subscription',
  };
  config.modelRoles.auditor_deep!.primary = 'opencode_go/deepseek-v4.1-flash';
  config.retry.fallbackChains.auditor_deep = [];
  config.retry.maxWaitMs = 1;

  const store = new AuthStore(join(makeTempDir(), 'auth.db'));
  const cred1 = store.saveCredential({
    providerId: 'opencode_go',
    type: 'api_key',
    accountLabel: 'default',
    accessToken: 'sk-acct-1',
    setAsDefault: true,
  });
  const cred2 = store.saveCredential({
    providerId: 'opencode_go',
    type: 'api_key',
    accountLabel: 'acct2',
    accessToken: 'sk-acct-2',
    setAsDefault: false,
  });

  const usedCreds: Array<number | undefined> = [];
  let quotaWaits = 0;
  const runtime: AgentRuntime = {
    kind: 'direct_api',
    async healthCheck() { return { ok: true, latencyMs: 1 }; },
    async spawnSession(spec) {
      const credId = spec.credentialId ?? cred1.id;
      return {
        ...textSession(`sess-${credId}`, spec.modelId),
        credentialId: credId,
        async *send(_input, response) {
          usedCreds.push(credId);
          if (credId === cred1.id) {
            response?.(429, new Headers());
            yield {
              type: 'error',
              payload: {
                message: 'HTTP 429: GoUsageLimitError (resets in 43h)',
                retryable: false,
                quotaExhausted: true,
              },
              timestampMs: Date.now(),
            };
          } else {
            yield { type: 'text_delta', payload: { text: 'rotated-ok' }, timestampMs: Date.now() };
          }
        },
      };
    },
  };

  try {
    const router = new ModelRouter(config, allRuntimes(runtime), { authStore: store });
    const session = await router.spawnForRole('auditor_deep', baseSpec());
    const result = await new TurnRecovery({
      session,
      onQuotaWait: () => { quotaWaits += 1; },
    }).run({ role: 'user', content: 'hello' });

    expect(result.text).toBe('rotated-ok');
    expect(quotaWaits).toBe(0);
    expect(usedCreds).toEqual([cred1.id, cred2.id]);
    expect(router.getQuotaPause('auditor_deep')).toBeUndefined();

    // Subsequent sessions should immediately pick healthy cred2.
    const nextSession = await router.spawnForRole('auditor_deep', baseSpec('second'));
    expect(nextSession.credentialId).toBe(cred2.id);
    await session.close();
    await nextSession.close();
  } finally {
    store.close();
  }
});

test('multi-account quota pause waits only until earliest account reset', async () => {
  const { config } = loadConfig(EXAMPLE_CONFIG);
  config.providers.opencode_go = {
    runtime: 'direct_api',
    adapter: 'openai',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    apiKeyEnv: 'SHRIKE_TEST_MISSING_OPENCODE_KEY',
    policyZone: 'defensive_frontier',
    billing: 'subscription',
  };
  config.modelRoles.auditor_deep!.primary = 'opencode_go/deepseek-v4.1-flash';
  config.retry.fallbackChains.auditor_deep = [];
  config.retry.maxWaitMs = 1;

  const store = new AuthStore(join(makeTempDir(), 'auth.db'));
  const cred1 = store.saveCredential({
    providerId: 'opencode_go',
    type: 'api_key',
    accountLabel: 'default',
    accessToken: 'sk-acct-1',
    setAsDefault: true,
  });
  const cred2 = store.saveCredential({
    providerId: 'opencode_go',
    type: 'api_key',
    accountLabel: 'acct2',
    accessToken: 'sk-acct-2',
    setAsDefault: false,
  });

  const hits = new Map<number, number>();
  const waitedUntil: number[] = [];
  const runtime: AgentRuntime = {
    kind: 'direct_api',
    async healthCheck() { return { ok: true, latencyMs: 1 }; },
    async spawnSession(spec) {
      const credId = spec.credentialId ?? cred1.id;
      return {
        ...textSession(`sess-${credId}`, spec.modelId),
        credentialId: credId,
        async *send(_input, response) {
          const count = (hits.get(credId) ?? 0) + 1;
          hits.set(credId, count);
          if (credId === cred1.id) {
            response?.(429, new Headers({ 'retry-after-ms': '500' }));
            yield {
              type: 'error',
              payload: { message: 'HTTP 429: GoUsageLimitError', quotaExhausted: true },
              timestampMs: Date.now(),
            };
          } else if (count === 1) {
            response?.(429, new Headers({ 'retry-after-ms': '80' }));
            yield {
              type: 'error',
              payload: { message: 'HTTP 429: GoUsageLimitError', quotaExhausted: true },
              timestampMs: Date.now(),
            };
          } else {
            yield { type: 'text_delta', payload: { text: 'woke-on-acct2' }, timestampMs: Date.now() };
          }
        },
      };
    },
  };

  try {
    const router = new ModelRouter(config, allRuntimes(runtime), { authStore: store });
    const session = await router.spawnForRole('auditor_deep', baseSpec());
    const start = Date.now();
    const result = await new TurnRecovery({
      session,
      onQuotaWait: (p) => {
        waitedUntil.push(p.until);
        expect(p.until - start).toBeLessThanOrEqual(250);
      },
    }).run({ role: 'user', content: 'hello' });

    expect(result.text).toBe('woke-on-acct2');
    expect(waitedUntil.length).toBeGreaterThanOrEqual(1);
    expect(router.getQuotaPause('auditor_deep')?.until ?? 0).toBeLessThanOrEqual(start + 250);
    await session.close();
  } finally {
    store.close();
  }
});
