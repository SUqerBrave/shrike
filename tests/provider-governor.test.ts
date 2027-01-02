import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  ProviderGovernor, ProviderRequestLimiter, ModelRouter, TurnRecovery, rateFeedback, ratePolicy,
  loadConfig, serializeShrikeConfigYaml, loadConfigFromYamlString,
  type RatePolicy, type SlotRelease,
} from '../packages/router/src';
import { AdaptiveRateSchema, RequestLimitsConfigSchema } from '../packages/schema/src';

const example = resolve(import.meta.dir, '../config.example.yml');
const policy: RatePolicy = {
  group: 'shared', mode: 'fixed', requestsPerMinute: 60, burst: 1, adaptive: AdaptiveRateSchema.parse({}),
};

describe('provider admission', () => {
  test('validates policy, round-trips groups and defaults to off', () => {
    const { config } = loadConfig(example);
    expect(ratePolicy(config, 'local_utility')).toBeUndefined();
    config.providers.local_utility!.rateLimitGroup = 'shared';
    config.requestLimits = RequestLimitsConfigSchema.parse({
      rateLimits: { shared: { mode: 'adaptive', requestsPerMinute: 90, tokensPerMinute: 50000 } },
    });
    const cloned = loadConfigFromYamlString(serializeShrikeConfigYaml(config));
    expect(ratePolicy(cloned, 'local_utility')).toMatchObject({ group: 'shared', burst: 1, requestsPerMinute: 90 });
    expect(() => RequestLimitsConfigSchema.parse({ rateLimits: { api: { burst: 0 } } })).toThrow();
    expect(() => RequestLimitsConfigSchema.parse({ adaptive: { decreaseFactor: 1 } })).toThrow();
  });

  test('shared rate queue is FIFO, with no in-flight charge while waiting', () => {
    let now = 0;
    const g = new ProviderGovernor(undefined, () => now);
    const sent: string[] = [];
    const releases: SlotRelease[] = [];
    for (const lane of ['a', 'b', 'a']) {
      g.enqueue(lane, 2, { policy, tokens: 5 }, release => { sent.push(lane); releases.push(release); });
    }
    expect(sent).toEqual(['a']);
    expect(g.counts.has('b')).toBe(false);
    now = 1000;
    releases[0]!();
    expect(sent).toEqual(['a', 'b']);
    now = 2000;
    releases[1]!();
    releases[2]!();
    expect(sent).toEqual(['a', 'b', 'a']);
    expect(g.snapshots()[0]).toMatchObject({ active: 0, waiting: 0, p50: 1000, p95: 2000, rpm: 3 });
  });

  test('actual usage refunds estimates and carries overage debt', async () => {
    let now = 0;
    const g = new ProviderGovernor(undefined, () => now);
    const reservation = { policy: { ...policy, burst: 10, tokensPerMinute: 600 }, tokens: 500 };
    const release = await g.acquire('a', 2, undefined, reservation);
    const second = g.acquire('b', 2, undefined, reservation);
    expect(g.waiting).toBe(1);
    release(100);
    (await second)(600);
    expect(g.snapshots()[0]?.tpm).toBe(700);
    const third = g.acquire('a', 1, undefined, { ...reservation, tokens: 100 });
    now = 19000;
    g.configure('a', 1, reservation.policy);
    expect(g.waiting).toBe(1);
    now = 20000;
    g.configure('a', 1, reservation.policy);
    (await third)();
  });

  test('one multiplicative decrease per cooldown, additive recovery with demand, bounded concurrency', async () => {
    let now = 1000;
    const g = new ProviderGovernor(undefined, () => now);
    const adaptive = { ...policy, mode: 'adaptive' as const, burst: 10 };
    const acquire = () => g.acquire('a', 2, undefined, { policy: adaptive, tokens: 100 });
    const a = await acquire();
    const b = await acquire();
    a.feedback!({ status: 429, retryAt: now + 5000 });
    b.feedback!({ status: 429, retryAt: now + 5000 });
    const c = acquire();
    a(); b();
    expect(g.snapshots()[0]).toMatchObject({ waiting: 1, effectiveRpm: 15, limited: 2 });
    now += 5000;
    g.configure('a', 2, adaptive);
    const release = await c;
    const d = await acquire();
    const e = acquire();
    now += 30000;
    release.feedback!({ status: 200 });
    expect(g.snapshots()[0]?.effectiveRpm).toBe(20);
    release.feedback!({ status: 503 });
    d.feedback!({ status: 503 });
    release();
    expect(g.waiting).toBe(1);
    d();
    const last = await e;
    now += 60000;
    last.feedback!({ status: 200 });
    last();
    expect(g.snapshots()[0]?.concurrencyPenalty).toBe(0);
  });

  test('normalizes provider headers without exposing unrelated fields', () => {
    expect(rateFeedback(429, new Headers({
      'retry-after-ms': '100', 'x-ratelimit-reset-requests': '1m2.5s',
      'x-ratelimit-remaining-requests': '0', 'anthropic-ratelimit-tokens-remaining': '4',
      'anthropic-ratelimit-tokens-reset': '2026-01-01T00:00:00Z', 'x-secret': 'private',
    }), 1000)).toEqual({
      status: 429, requests: 0, requestReset: 63500, tokens: 4,
      tokenReset: Date.parse('2026-01-01T00:00:00Z'), retryAt: 1100,
    });
  });

  test('each real HTTP attempt acquires separately and queue timeout never triggers another retry', async () => {
    let calls = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
      calls++;
      if (calls === 1) return new Response('data: invalid-json\n');
      return Response.json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    } });
    const { config } = loadConfig(example);
    const provider = config.providers.local_utility!;
    provider.baseUrl = 'http://127.0.0.1:' + server.port;
    provider.capabilities = { disableStreamingFallback: true };
    config.requestLimits = RequestLimitsConfigSchema.parse({
      rateLimits: { local_utility: { requestsPerMinute: 1, burst: 2 } }, maxQueueWaitMs: 40,
    });
    const limiter = new ProviderRequestLimiter();
    const router = new ModelRouter(config, undefined, { requestLimiter: limiter, slotBroker: false });
    const session = await router.spawnForRole('sast_triage', {
      agentId: 'admission', runId: 'test', systemPrompt: 'test', workspacePath: process.cwd(),
      workspaceMode: 'readonly', allowedTools: [],
    });
    try {
      const recovery = new TurnRecovery({ session, retryBackoffBaseMs: 0 });
      const input = { role: 'user' as const, content: 'test' };
      expect((await recovery.run(input)).text).toBe('ok');
      expect(limiter.governor.snapshots()[0]).toMatchObject({ rpm: 2, retries: 1, active: 0 });
      expect((await recovery.run(input)).error).toContain('Provider queue timeout');
      expect(calls).toBe(2);
      expect(limiter.governor.waiting).toBe(0);
    } finally {
      await session.close();
      server.stop(true);
    }
  });
});

test('header pacing blocks a shared group but does not stall a different quota', async () => {
  let now = 1000;
  const g = new ProviderGovernor(undefined, () => now);
  const rule = { ...policy, burst: 5 };
  const reservation = { policy: rule, tokens: 1 };
  const first = await g.acquire('one', 1, undefined, reservation);
  first.feedback!({ status: 200, requests: 5, requestReset: now + 10000 });
  first();
  const pending = g.acquire('two', 1, undefined, reservation);
  (await g.acquire('other', 1, undefined, { ...reservation, policy: { ...rule, group: 'other' } }))();
  expect(g.waiting).toBe(1);
  now += 1999;
  g.configure('two', 1, rule);
  expect(g.waiting).toBe(1);
  now++;
  g.configure('two', 1, rule);
  (await pending)();
  expect(g.waiting).toBe(0);
});

test('rate feedback on an HTTP 429 suppresses immediate stream fallback and cools other sessions', async () => {
  let calls = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    calls++;
    return new Response('rate limited', { status: 429, headers: { 'Retry-After': '30' } });
  } });
  const { config } = loadConfig(example);
  const provider = config.providers.local_utility!;
  provider.baseUrl = 'http://127.0.0.1:' + server.port;
  provider.capabilities = { disableStreamingFallback: true };
  config.requestLimits = RequestLimitsConfigSchema.parse({
    rateLimits: { local_utility: { mode: 'adaptive', burst: 4 } }, maxQueueWaitMs: 40,
  });
  const limiter = new ProviderRequestLimiter();
  const router = new ModelRouter(config, undefined, {
    requestLimiter: limiter, slotBroker: false, countInputTokens: () => 123,
  });
  const spawn = (agentId: string) => router.spawnForRole('sast_triage', {
    agentId, runId: 'test', systemPrompt: 'test', workspacePath: process.cwd(),
    workspaceMode: 'readonly', allowedTools: [], maxOutputTokens: 77,
  });
  const a = await spawn('a');
  const b = await spawn('b');
  try {
    const input = { role: 'user' as const, content: 'test' };
    const events = [];
    for await (const event of a.send(input)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: 'error', payload: { retryable: true } });
    expect((await new TurnRecovery({ session: b }).run(input)).error).toContain('Provider queue timeout');
    expect(calls).toBe(1);
    expect(router.getProviderSlotStatus().rates?.[0]).toMatchObject({
      effectiveRpm: 15, limited: 1, rpm: 1, tpm: 200, active: 0, waiting: 0,
    });
  } finally {
    await a.close();
    await b.close();
    server.stop(true);
  }
});

test('Go quota HTTP response releases the request slot and retries once after reset', async () => {
  const received: unknown[] = [];
  const times: number[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      times.push(Date.now());
      received.push((await req.json() as { messages: unknown[] }).messages);
      if (received.length === 1) {
        return Response.json({
          error: { type: 'GoUsageLimitError', message: 'OpenCode Go usage limit reached (5-hour, resets in 1h 38m)' },
        }, { status: 429, headers: { 'retry-after-ms': '80' } });
      }
      const chunk = { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const { config } = loadConfig(example);
  const provider = config.providers.local_utility!;
  provider.baseUrl = 'http://127.0.0.1:' + server.port;
  provider.capabilities = { disableStreamingFallback: true };
  provider.rateLimitGroup = 'test-go';
  config.requestLimits = RequestLimitsConfigSchema.parse({
    rateLimits: { 'test-go': { burst: 4, requestsPerMinute: 60 } },
  });
  const limiter = new ProviderRequestLimiter();
  const router = new ModelRouter(config, undefined, { requestLimiter: limiter, slotBroker: false });
  const session = await router.spawnForRole('sast_triage', {
    agentId: 'quota', runId: 'test', systemPrompt: 'test', workspacePath: process.cwd(),
    workspaceMode: 'readonly', allowedTools: [],
  });
  try {
    const waits: number[] = [];
    const result = await new TurnRecovery({
      session, retryMaxWaitMs: 5,
      onQuotaWait: pause => {
        expect(pause.group).toBe('test-go');
        expect(limiter.governor.snapshots()[0]?.active).toBe(0);
        waits.push(pause.until);
      },
    }).run({ role: 'user', content: 'hello' });
    expect(result.text).toBe('ok');
    expect(waits).toHaveLength(1);
    expect(times).toHaveLength(2);
    expect(times[1]!).toBeGreaterThanOrEqual(waits[0]!);
    expect(received[0]).toEqual(received[1]);
  } finally {
    await session.close();
    server.stop(true);
  }
});
