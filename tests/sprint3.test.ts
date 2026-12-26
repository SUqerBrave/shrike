import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runAuditPipeline } from '../packages/core/src';
import {
  ModelRouter,
  loadConfig,
  type AgentInputMessage,
  type AgentRuntime,
  type AgentSession,
  type AgentTurnEvent,
  type SessionSpec,
} from '../packages/router/src';
import {
  DeferredSandboxSession,
  LocalHarnessSession,
  buildDockerCreateArgs,
  selectVerificationMode,
  wrapExecWithTimeout,
} from '../packages/sandbox/src';

const REPO_ROOT = resolve(import.meta.dir, '..');
const EXAMPLE_CONFIG = resolve(REPO_ROOT, 'config.example.yml');
const VULN_SHOP = resolve(REPO_ROOT, 'tests/fixtures/vuln-shop');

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

function createMockRuntime(
  kind: AgentRuntime['kind'],
  script: (input: AgentInputMessage, turn: number, spec: SessionSpec) => AgentTurnEvent[],
): AgentRuntime {
  return {
    kind,
    async healthCheck() {
      return { ok: true, latencyMs: 1, detail: 'mock' };
    },
    async spawnSession(spec: SessionSpec): Promise<AgentSession> {
      let turn = 0;
      return {
        sessionId: `mock-${spec.agentId}`,
        providerId: 'mock',
        modelId: spec.modelId,
        policyZone: spec.policyZone,
        async *send(input: AgentInputMessage) {
          turn += 1;
          for (const ev of script(input, turn, spec)) {
            yield ev;
          }
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe('Docker sandbox hardening & DeferredSandboxSession', () => {
  test('buildDockerCreateArgs applies read-only repo, init, host-gateway, log rotation, and cgroup limits', () => {
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const args = buildDockerCreateArgs({
      runId: 'run-123',
      repoRoot: VULN_SHOP,
      workDir: '/tmp/shrike-work',
      config: config.sandbox,
    });

    expect(args).toContain('--init');
    expect(args).toContain('host.docker.internal:host-gateway');
    expect(args).toContain('max-size=50m');
    expect(args).toContain('max-file=3');
    expect(args).toContain('--memory');
    expect(args).toContain('4g');
    expect(args).toContain('--cpus');
    expect(args).toContain('2');
    expect(args).toContain('--pids-limit');
    expect(args).toContain('512');
    expect(args.some((a) => a.endsWith(':/workspace/repo:ro'))).toBe(true);
    expect(args.some((a) => a.endsWith(':/workspace/work:rw'))).toBe(true);
    expect(args[args.length - 1]).toBe('/dev/null');

    const wrapped = wrapExecWithTimeout('echo hi', 10.2);
    expect(wrapped.slice(0, 4)).toEqual(['timeout', '-k', '5', '12']);
  });

  test('DeferredSandboxSession awaits background bring-up and tears down cleanly', async () => {
    let tornDown = false;
    const deferred = new DeferredSandboxSession('def-1', async () => {
      await Bun.sleep(20);
      return {
        id: 'real-1',
        kind: 'local_harness',
        async exec(cmd) {
          return { exitCode: 0, stdout: `ran:${cmd}`, stderr: '', timedOut: false };
        },
        async getProxyEndpoint() {
          return null;
        },
        async teardown() {
          tornDown = true;
        },
      };
    });

    expect(deferred.isStarted).toBe(true);
    expect(deferred.isResolved).toBe(false);
    const res = await deferred.exec('pwd');
    expect(res.stdout).toBe('ran:pwd');
    expect(deferred.isResolved).toBe(true);
    await deferred.teardown();
    expect(tornDown).toBe(true);
  });

  test('selectVerificationMode chooses live_target -> container_boot -> harness_test', () => {
    const dirWithDocker = makeTempDir('shrike-mode-d-');
    writeFileSync(join(dirWithDocker, 'Dockerfile'), 'FROM node:22\n');
    const dirPlain = makeTempDir('shrike-mode-p-');

    expect(
      selectVerificationMode({
        targetUrl: 'https://staging.example.com',
        repoRoot: dirPlain,
        dockerAvailable: true,
      }),
    ).toBe('live_target');

    expect(
      selectVerificationMode({
        repoRoot: dirWithDocker,
        dockerAvailable: true,
      }),
    ).toBe('container_boot');

    expect(
      selectVerificationMode({
        repoRoot: dirPlain,
        dockerAvailable: true,
      }),
    ).toBe('harness_test');
  });
});

describe('Stage 3.5: Closed-loop dynamic verification with Rust shrike-proxy', () => {
  test('frontier discovers 2 candidates -> poc_verifier runs real Last-Byte Sync -> confirms race & rules out false positive', async () => {
    // Local vulnerable target server:
    // - /redeem: deliberately racy async read-delay-write (multiple concurrent requests succeed)
    // - /safe-redeem: atomic check-and-set (only 1 succeeds)
    let vulnUsedCount = 0;
    let safeUsedCount = 0;
    const targetServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/redeem') {
          const snapshot = vulnUsedCount;
          await Bun.sleep(25);
          vulnUsedCount = snapshot + 1;
          return Response.json({ ok: true, usedCount: vulnUsedCount });
        }
        if (url.pathname === '/safe-redeem') {
          if (safeUsedCount >= 1) {
            return Response.json({ ok: false, error: 'already_used' }, { status: 409 });
          }
          safeUsedCount = 1;
          return Response.json({ ok: true, usedCount: safeUsedCount });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const runsDir = makeTempDir('shrike-s3-runs-');
    const workDir = makeTempDir('shrike-s3-work-');
    const { config } = loadConfig(EXAMPLE_CONFIG);

    try {
      const mockFrontier = createMockRuntime('harness_acp', (_input, turn, spec) => {
        const now = Date.now();
        if (spec.agentId.includes('race_condition_auditor') && turn === 1) {
          return [
            {
              type: 'tool_call',
              payload: {
                id: 'f-1',
                name: 'submit_finding',
                argumentsRaw: '{}',
                parsedArguments: {
                  title: 'Racy coupon redemption endpoint',
                  severity: 'high',
                  category: 'race_condition',
                  callChain: [
                    {
                      file: 'services/coupon.ts',
                      startLine: 4,
                      endLine: 6,
                      symbol: 'redeemCoupon',
                      role: 'control',
                      snippet: 'export async function redeemCoupon(db: any, couponId: string) {',
                    },
                    {
                      file: 'dao/order.ts',
                      startLine: 5,
                      endLine: 7,
                      symbol: 'markCouponUsed',
                      role: 'sink',
                      snippet: "return db.query('UPDATE coupons SET used = true WHERE id = $1', [couponId]);",
                    },
                  ],
                  rootCause: 'Non-atomic check-then-update on coupons table.',
                  counterevidenceChecked: 'No FOR UPDATE found in dao/order.ts.',
                  businessImpact: 'Double discount under concurrent requests.',
                  remediationAdvice: 'Use atomic conditional UPDATE ... WHERE used = false.',
                  verificationHint: {
                    hypothesisAssertion: 'Concurrent POST /redeem yields > 1 HTTP 200',
                    expectedInvariant: 'At most 1 HTTP 200',
                    entryHint: { method: 'POST', path: '/redeem' },
                  },
                },
              },
              timestampMs: now,
            },
            {
              type: 'tool_call',
              payload: {
                id: 'f-2',
                name: 'submit_finding',
                argumentsRaw: '{}',
                parsedArguments: {
                  title: 'Suspected safe refund toggle race',
                  severity: 'medium',
                  category: 'race_condition',
                  callChain: [
                    {
                      file: 'services/refund.ts',
                      startLine: 2,
                      endLine: 4,
                      symbol: 'restoreCoupon',
                      role: 'sink',
                      snippet: "return db.query('UPDATE coupons SET used = false WHERE id = $1', [couponId]);",
                    },
                  ],
                  rootCause: 'Static guess: refund toggle might lack lock.',
                  counterevidenceChecked: 'Needs runtime verification.',
                  businessImpact: 'Potential double restore.',
                  remediationAdvice: 'Verify atomic guard.',
                  verificationHint: {
                    hypothesisAssertion: 'Concurrent POST /safe-redeem yields > 1 HTTP 200',
                    expectedInvariant: 'At most 1 HTTP 200',
                    entryHint: { method: 'POST', path: '/safe-redeem' },
                  },
                },
              },
              timestampMs: now,
            },
            {
              type: 'tool_call',
              payload: {
                id: 'f-fin',
                name: 'agent_finish',
                argumentsRaw: '{}',
                parsedArguments: { summary: 'Submitted 2 race candidates for dynamic verification.' },
              },
              timestampMs: now,
            },
            { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: now },
          ];
        }

        return [
          {
            type: 'tool_call',
            payload: {
              id: 'f-noop',
              name: 'agent_finish',
              argumentsRaw: '{}',
              parsedArguments: { summary: 'Clean.' },
            },
            timestampMs: now,
          },
          { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: now },
        ];
      });

      const mockVerifier = createMockRuntime('openai_compat', (input, turn, spec) => {
        const now = Date.now();
        const isVuln1 = spec.agentId.endsWith('vuln-0001');
        if (turn === 1) {
          const path = isVuln1 ? '/redeem' : '/safe-redeem';
          return [
            {
              type: 'tool_call',
              payload: {
                id: `burst-${spec.agentId}`,
                name: 'run_race_burst',
                argumentsRaw: '{}',
                parsedArguments: {
                  host: '127.0.0.1',
                  port: targetServer.port,
                  concurrency: 8,
                  rawHttpRequest: `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${targetServer.port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
                },
              },
              timestampMs: now,
            },
            { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: now },
          ];
        }

        // Turn 2: inspect real burst result from Rust shrike-proxy!
        expect(input.role).toBe('tool_result');
        if (input.role !== 'tool_result') throw new Error('expected tool_result');
        const payload = JSON.parse(input.content) as {
          success: boolean;
          burst: { statusCounts: Record<string, number>; exchangeIds: string[] };
        };
        expect(payload.success).toBe(true);
        const okCount = payload.burst.statusCounts['200'] ?? 0;

        if (isVuln1) {
          expect(okCount).toBeGreaterThan(1);
          return [
            {
              type: 'tool_call',
              payload: {
                id: 'sub-1',
                name: 'submit_verification_result',
                argumentsRaw: '{}',
                parsedArguments: {
                  ticketId: 'vt-vuln-0001',
                  findingId: 'vuln-0001',
                  outcome: 'verified_reproducible',
                  modeUsed: 'live_target',
                  exchangeIds: payload.burst.exchangeIds.slice(0, 4),
                  summaryForFrontier: `Last-Byte Sync (8 concurrent) observed ${okCount} HTTP 200 responses on POST /redeem`,
                  regressionAssertion: 'Concurrent 8 calls to /redeem MUST yield at most 1 HTTP 200',
                  artifactPaths: ['verifications/vuln-0001/probe.py'],
                },
              },
              timestampMs: now,
            },
            { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: now },
          ];
        }

        expect(okCount).toBe(1);
        return [
          {
            type: 'tool_call',
            payload: {
              id: 'sub-2',
              name: 'submit_verification_result',
              argumentsRaw: '{}',
              parsedArguments: {
                ticketId: 'vt-vuln-0002',
                findingId: 'vuln-0002',
                outcome: 'blocked_by_control',
                modeUsed: 'live_target',
                exchangeIds: payload.burst.exchangeIds.slice(0, 4),
                summaryForFrontier: 'Only 1 of 8 concurrent requests succeeded; remaining 7 returned HTTP 409.',
                controlObserved: 'Atomic guard rejected 7/8 concurrent requests with HTTP 409',
              },
            },
            timestampMs: now,
          },
          { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: now },
        ];
      });

      const router = new ModelRouter(config, {
        harness_acp: mockFrontier,
        harness_jsonrpc: mockFrontier,
        'direct_api:anthropic': mockFrontier,
        'direct_api:openai': mockFrontier,
        openai_compat: mockVerifier,
      });

      const res = await runAuditPipeline({
        targetPath: VULN_SHOP,
        liveTargetUrl: `http://127.0.0.1:${targetServer.port}`,
        config,
        router,
        runId: 's3-race-run',
        runsDir,
        mode: 'deep',
        verifyMode: 'dynamic',
        nonInteractive: true,
        failOn: 'high',
        formats: ['md', 'json', 'sarif'],
        sandboxFactory: () =>
          LocalHarnessSession.start({
            id: 's3-harness',
            workDir,
            startProxy: true,
          }),
      });

      expect(res.exitCode).toBe(2);
      const v1 = res.findings.find((f) => f.id === 'vuln-0001');
      const v2 = res.findings.find((f) => f.id === 'vuln-0002');
      expect(v1?.state).toBe('DynamicallyVerified');
      expect(v1?.confidence).toBe('high');
      expect(v1?.verificationSummary).toContain('Last-Byte Sync');
      // Raw exploit script path must NOT leak into frontier-facing summary
      expect(v1?.verificationSummary).not.toContain('probe.py');

      expect(v2?.state).toBe('RuledOut');
      expect(v2?.counterevidenceChecked).toContain('HTTP 409');

      expect(existsSync(join(res.runDir, 'verifications', 'vuln-0001', 'ticket.json'))).toBe(true);
      expect(existsSync(join(res.runDir, 'verifications', 'vuln-0001', 'result.json'))).toBe(true);

      const md = readFileSync(res.reportPaths.md!, 'utf8');
      expect(md).toContain('DynamicallyVerified');
      expect(md).toContain('已排除候选 `vuln-0002`');
    } finally {
      targetServer.stop(true);
    }
  });

  test('downgrades gracefully to StaticOnlyConfirmed when sandbox_verifier is unavailable (no cloud fallback)', async () => {
    const runsDir = makeTempDir('shrike-s3-unavail-');
    const workDir = makeTempDir('shrike-s3-unavail-w-');
    const { config } = loadConfig(EXAMPLE_CONFIG);
    config.retry.maxAttemptsPerModel = 1;
    config.retry.backoffBaseMs = 0;

    let cloudVerifierCalls = 0;
    const mockFrontier = createMockRuntime('harness_acp', (_input, turn, spec) => {
      const now = Date.now();
      if (spec.role === 'poc_verifier') {
        cloudVerifierCalls += 1;
      }
      if (spec.agentId.includes('race_condition_auditor') && turn === 1) {
        return [
          {
            type: 'tool_call',
            payload: {
              id: 'u-1',
              name: 'submit_finding',
              argumentsRaw: '{}',
              parsedArguments: {
                title: 'Static race candidate',
                severity: 'high',
                category: 'race_condition',
                callChain: [
                  {
                    file: 'services/coupon.ts',
                    startLine: 4,
                    endLine: 6,
                    symbol: 'redeemCoupon',
                    role: 'control',
                    snippet: 'export async function redeemCoupon(db: any, couponId: string) {',
                  },
                ],
                rootCause: 'No lock.',
                counterevidenceChecked: 'None found.',
                businessImpact: 'Double spend.',
                remediationAdvice: 'Add atomic UPDATE.',
              },
            },
            timestampMs: now,
          },
          {
            type: 'tool_call',
            payload: {
              id: 'u-fin',
              name: 'agent_finish',
              argumentsRaw: '{}',
              parsedArguments: { summary: 'Done.' },
            },
            timestampMs: now,
          },
          { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: now },
        ];
      }
      return [
        {
          type: 'tool_call',
          payload: {
            id: 'u-noop',
            name: 'agent_finish',
            argumentsRaw: '{}',
            parsedArguments: { summary: 'Clean.' },
          },
          timestampMs: now,
        },
        { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: now },
      ];
    });

    const deadVerifier: AgentRuntime = {
      kind: 'openai_compat',
      async healthCheck() {
        return { ok: false, latencyMs: 1, detail: 'offline' };
      },
      async spawnSession() {
        throw new Error('local vllm offline');
      },
    };

    const router = new ModelRouter(config, {
      harness_acp: mockFrontier,
      harness_jsonrpc: mockFrontier,
      'direct_api:anthropic': mockFrontier,
      'direct_api:openai': mockFrontier,
      openai_compat: deadVerifier,
    });

    const res = await runAuditPipeline({
      targetPath: VULN_SHOP,
      config,
      router,
      runId: 's3-unavail-run',
      runsDir,
      mode: 'deep',
      verifyMode: 'dynamic',
      sandboxFactory: () => LocalHarnessSession.start({ id: 'h-dead', workDir, startProxy: false }),
    });

    expect(cloudVerifierCalls).toBe(0);
    expect(res.findings[0]?.state).toBe('StaticOnlyConfirmed');
    expect(res.findings[0]?.verificationSummary).toContain('verifier_unavailable');
  });
});
