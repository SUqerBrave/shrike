import { execFileSync } from 'node:child_process';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveOpengrepRules } from '../packages/static-engine/src';
import { loadBenchmarkSuite } from '../packages/bench/src';
import {
  classifyAuditUnitTier,
  runAuditPipeline,
  synthesizeFallbackAuditUnits,
} from '../packages/core/src';
import { ToolBus, buildNormalizedRaceRequest } from '../packages/mcp-server/src';
import {
  ModelRouter,
  loadConfig,
  type AgentRuntime,
  type AgentSession,
  type SessionSpec,
} from '../packages/router/src';
import {
  detectProjectRuntime,
  detectTargetBootManifest,
  parseDockerPortLines,
  rewriteTargetUrlForSandbox,
} from '../packages/sandbox/src';

const GOLDEN_DIR = resolve(import.meta.dir, '../benchmarks/suites/golden-appsec/cases');

async function pickFreePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') });
  const port = s.port!;
  s.stop(true);
  return port;
}

describe('TargetContainerRunner helpers', () => {
  test('rewriteTargetUrlForSandbox maps loopback to host.docker.internal for Docker only', () => {
    expect(rewriteTargetUrlForSandbox('http://127.0.0.1:3000', 'docker')).toBe(
      'http://host.docker.internal:3000',
    );
    expect(rewriteTargetUrlForSandbox('http://localhost:8080/api/v1', 'docker')).toBe(
      'http://host.docker.internal:8080/api/v1',
    );
    expect(rewriteTargetUrlForSandbox('http://0.0.0.0:5000', 'docker')).toBe(
      'http://host.docker.internal:5000',
    );
    expect(rewriteTargetUrlForSandbox('http://127.0.0.1:3000', 'local_harness')).toBe(
      'http://127.0.0.1:3000',
    );
    expect(rewriteTargetUrlForSandbox('https://staging.example.com', 'docker')).toBe(
      'https://staging.example.com',
    );
  });

  test('detectTargetBootManifest detects compose, dockerfile, and null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shrike-boot-detect-'));
    try {
      expect(detectTargetBootManifest(dir)).toBeNull();
      writeFileSync(join(dir, 'Dockerfile'), 'FROM alpine:3.19\n');
      expect(detectTargetBootManifest(dir)).toBe('dockerfile');
      writeFileSync(join(dir, 'docker-compose.yml'), 'services: {}\n');
      expect(detectTargetBootManifest(dir)).toBe('compose');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parseDockerPortLines parses IPv4 and IPv6 docker port mappings', () => {
    const raw = [
      '3000/tcp -> 0.0.0.0:54321',
      '3000/tcp -> [::]:54321',
      '8080/tcp -> 127.0.0.1:54322',
    ].join('\n');
    expect(parseDockerPortLines(raw)).toEqual([
      { containerPort: 3000, hostPort: 54321 },
      { containerPort: 8080, hostPort: 54322 },
    ]);
  });
});

describe('Containerized golden-appsec cases', () => {
  test('all 8 golden-appsec cases ship Dockerfile + server.ts + healthPath', () => {
    const suite = loadBenchmarkSuite('golden');
    expect(suite.cases).toHaveLength(8);
    for (const c of suite.cases) {
      expect(c.healthPath).toBe('/health');
      expect(detectTargetBootManifest(c.targetPath)).toBe('dockerfile');
      expect(existsSync(join(c.targetPath, 'server.ts'))).toBe(true);
    }
  });

  test('race-coupon-vuln double-redeems under concurrency while race-coupon-safe allows only 1 success', async () => {
    const runCaseRace = async (caseName: string): Promise<{ okCount: number; redeemCount: number }> => {
      const port = await pickFreePort();
      const proc = Bun.spawn(['bun', 'run', 'server.ts'], {
        cwd: join(GOLDEN_DIR, caseName),
        env: { ...process.env, PORT: String(port) },
        stdout: 'ignore',
        stderr: 'ignore',
      });
      try {
        // Wait for health endpoint
        const base = `http://127.0.0.1:${port}`;
        let ready = false;
        for (let i = 0; i < 40; i++) {
          try {
            const res = await fetch(`${base}/health`);
            if (res.ok) {
              ready = true;
              break;
            }
          } catch {
            // retry
          }
          await Bun.sleep(50);
        }
        expect(ready).toBe(true);

        const responses = await Promise.all(
          Array.from({ length: 6 }, () =>
            fetch(`${base}/api/orders/order-a/pay`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-user-id': 'user_a',
              },
              body: JSON.stringify({ couponId: 'coupon-100' }),
            }),
          ),
        );
        const okCount = responses.filter((r) => r.status === 200).length;
        const stateRes = await fetch(`${base}/api/debug/state`);
        const snap = (await stateRes.json()) as {
          coupons: Record<string, { redeemCount: number }>;
        };
        return { okCount, redeemCount: snap.coupons['coupon-100']?.redeemCount ?? 0 };
      } finally {
        proc.kill();
        await proc.exited;
      }
    };

    const vuln = await runCaseRace('race-coupon-vuln');
    expect(vuln.okCount).toBeGreaterThan(1);
    expect(vuln.redeemCount).toBeGreaterThan(1);

    const safe = await runCaseRace('race-coupon-safe');
    expect(safe.okCount).toBe(1);
    expect(safe.redeemCount).toBe(1);
  });
});

describe('E2E optimization regressions', () => {
  test('buildNormalizedRaceRequest normalizes LF, escaped CRLF, Content-Length, and structured requests', () => {
    const fromEscaped = buildNormalizedRaceRequest({
      host: 'host.docker.internal',
      port: 3000,
      rawHttpRequest: 'POST /api/orders/1/pay HTTP/1.1\\r\\nContent-Type: application/json\\r\\nConnection: keep-alive\\r\\n\\r\\n{"couponId":"coupon-100"}',
    });
    expect(fromEscaped).toContain('POST /api/orders/1/pay HTTP/1.1\r\n');
    expect(fromEscaped).toContain('Host: host.docker.internal:3000\r\n');
    expect(fromEscaped).toContain('Connection: close\r\n');
    expect(fromEscaped).toContain('Content-Length: 25\r\n');
    expect(fromEscaped.endsWith('\r\n\r\n{"couponId":"coupon-100"}')).toBe(true);

    const fromLf = buildNormalizedRaceRequest({
      host: 'example.local',
      port: 80,
      rawHttpRequest: 'POST /redeem\nHost: example.local\n\n{"c":"你好"}',
    });
    expect(fromLf).toContain('POST /redeem HTTP/1.1\r\n');
    expect(fromLf).toContain(`Content-Length: ${Buffer.byteLength('{"c":"你好"}', 'utf8')}\r\n`);

    const fromStructured = buildNormalizedRaceRequest({
      host: 'host.docker.internal',
      port: 8080,
      method: 'post',
      path: 'api/pay',
      headers: { 'x-user-id': 'user_a' },
      body: '{"ok":true}',
    });
    expect(fromStructured).toStartWith('POST /api/pay HTTP/1.1\r\n');
    expect(fromStructured).toContain('x-user-id: user_a\r\n');
    expect(fromStructured).toContain('Connection: close\r\n');
    expect(fromStructured).toContain('Content-Length: 11\r\n');
  });

  test('classifyAuditUnitTier keeps trivial health/root GET routes in triage tier', () => {
    const base = {
      unitId: 'u-ping',
      title: 'GET /ping',
      language: 'python',
      entry: {
        file: 'main.py',
        startLine: 1,
        endLine: 3,
        symbol: 'GET /ping',
        role: 'entry' as const,
        snippet: 'def ping(): return {"ok": True}',
      },
      middlewares: [],
      callees: [],
      sinks: [],
      siblings: [],
      riskHints: ['missing_or_unlinked_middleware'],
    };
    expect(classifyAuditUnitTier(base, []).tier).toBe('triage');
    expect(classifyAuditUnitTier(base, [], { forceDeep: true }).tier).toBe('deep');
    expect(
      classifyAuditUnitTier({ ...base, entry: { ...base.entry, symbol: 'GET /company/{company_id}/jobs' } }, []).tier,
    ).toBe('deep');
  });

  test('proxy_list_requests returns compact summaries without rawRequest bloat', async () => {
    const bus = new ToolBus();
    const res = await bus.invoke(
      {
        repoRoot: process.cwd(),
        runStore: {} as any,
        units: [],
        agentId: 'verify-1',
        agentName: 'poc_verifier',
        role: 'poc_verifier',
        isRoot: false,
        proxyClient: {
          async listExchanges() {
            return [
              {
                exchangeId: '1',
                method: 'GET',
                url: 'http://host.docker.internal:8000/ping',
                host: 'host.docker.internal:8000',
                status: 200,
                durationMs: 1,
                requestHeaders: { Cookie: 'very-long-header'.repeat(20) },
                responseHeaders: { 'Set-Cookie': 'very-long-header'.repeat(20) },
                requestBodyPreview: 'x'.repeat(2000),
                responseBodyPreview: 'y'.repeat(1000),
                rawRequest: 'RAW '.repeat(500),
              },
            ] as any;
          },
        } as any,
      },
      'proxy_list_requests',
      {},
    );
    expect(res.success).toBe(true);
    const items = res.exchanges as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]?.rawRequest).toBeUndefined();
    expect(items[0]?.requestHeaders).toBeUndefined();
    expect(String(items[0]?.responsePreview ?? '').length).toBeLessThanOrEqual(180);

    // ast_query should be hidden on hosts without ast-grep
    const hasAstGrep = Boolean(Bun.which('ast-grep') ?? Bun.which('sg'));
    const defs = bus.getToolDefinitions('auditor_deep', false).map((d) => d.name);
    expect(defs.includes('ast_query')).toBe(hasAstGrep);
  });

  test('detectProjectRuntime recognizes bun_ts, node_js, python (fastapi/flask), php, and unknown', () => {
    const mk = () => mkdtempSync(join(tmpdir(), 'shrike-rt-detect-'));

    const bunDir = mk();
    const nodeDir = mk();
    const fastApiDir = mk();
    const flaskDir = mk();
    const phpDir = mk();
    const emptyDir = mk();

    try {
      writeFileSync(join(bunDir, 'server.ts'), 'Bun.serve({ port: 3000, fetch: () => new Response("ok") });\n');
      const bunHint = detectProjectRuntime(bunDir);
      expect(bunHint.stack).toBe('bun_ts');
      expect(bunHint.entrypoint).toBe('server.ts');
      expect(bunHint.suggestedCommands.some((c) => c.includes('setsid bun run server.ts'))).toBe(true);

      writeFileSync(join(nodeDir, 'package.json'), JSON.stringify({ scripts: { start: 'node index.js' }, dependencies: { express: '^4.0.0' } }));
      const nodeHint = detectProjectRuntime(nodeDir);
      expect(nodeHint.stack).toBe('node_js');
      expect(nodeHint.suggestedCommands.some((c) => c.includes('npm install'))).toBe(true);
      expect(nodeHint.suggestedCommands.some((c) => c.includes('setsid npm start'))).toBe(true);

      writeFileSync(join(fastApiDir, 'requirements.txt'), 'fastapi\nuvicorn\n');
      writeFileSync(join(fastApiDir, 'main.py'), 'from fastapi import FastAPI\napp = FastAPI()\n');
      const fastApiHint = detectProjectRuntime(fastApiDir);
      expect(fastApiHint.stack).toBe('python');
      expect(fastApiHint.suggestedCommands.some((c) => c.includes('uvicorn main:app'))).toBe(true);

      writeFileSync(join(flaskDir, 'requirements.txt'), 'flask\n');
      writeFileSync(join(flaskDir, 'app.py'), 'from flask import Flask\napp = Flask(__name__)\n');
      const flaskHint = detectProjectRuntime(flaskDir);
      expect(flaskHint.stack).toBe('python');
      expect(flaskHint.suggestedCommands.some((c) => c.includes('flask run'))).toBe(true);

      writeFileSync(join(phpDir, 'index.php'), '<?php echo "ok";\n');
      expect(detectProjectRuntime(phpDir).stack).toBe('php');

      expect(detectProjectRuntime(emptyDir).stack).toBe('unknown');
    } finally {
      for (const d of [bunDir, nodeDir, fastApiDir, flaskDir, phpDir, emptyDir]) {
        rmSync(d, { recursive: true, force: true });
      }
    }
  });
});

describe('Multi-language fallback AuditUnits & resilient Stage 3.5 verification', () => {
  function makeRustWorkspace(): string {
    const dir = mkdtempSync(join(tmpdir(), 'shrike-rust-fallback-'));
    mkdirSync(join(dir, 'crates/server/src'), { recursive: true });
    mkdirSync(join(dir, 'crates/server/tests'), { recursive: true });
    mkdirSync(join(dir, 'crates/webui-server/src'), { recursive: true });
    mkdirSync(join(dir, 'crates/common/src'), { recursive: true });

    writeFileSync(
      join(dir, 'Dockerfile'),
      'FROM nonexistent-shrike-test-image:0.0.0\nRUN exit 1\n',
    );
    writeFileSync(
      join(dir, 'crates/server/src/main.rs'),
      'fn main() {\n    println!("server");\n}\n',
    );
    writeFileSync(
      join(dir, 'crates/server/src/auth.rs'),
      'pub fn check_token(tok: &str) -> bool { !tok.is_empty() }\n',
    );
    writeFileSync(
      join(dir, 'crates/server/tests/ignored.rs'),
      '#[test]\nfn ignored() {}\n',
    );
    writeFileSync(
      join(dir, 'crates/webui-server/src/routes.rs'),
      'pub fn handle_admin() {}\n',
    );
    writeFileSync(
      join(dir, 'crates/common/src/lib.rs'),
      'pub fn helper() -> i32 { 42 }\n',
    );
    return dir;
  }

  test('synthesizeFallbackAuditUnits builds Rust module units, excludes tests, and routes server modules to deep', () => {
    const repo = makeRustWorkspace();
    try {
      const files = [
        'crates/server/src/main.rs',
        'crates/server/src/auth.rs',
        'crates/server/tests/ignored.rs',
        'crates/webui-server/src/routes.rs',
        'crates/common/src/lib.rs',
        'README.md',
      ];
      const units = synthesizeFallbackAuditUnits(repo, files, []);
      expect(units.map((u) => u.unitId)).toEqual([
        expect.stringMatching(/^module-crates-server-[a-f0-9]{12}$/),
        expect.stringMatching(/^module-crates-webui-server-[a-f0-9]{12}$/),
        expect.stringMatching(/^module-crates-common-[a-f0-9]{12}$/),
      ]);

      const server = units[0]!;
      expect(server.language).toBe('rust');
      expect(server.entry.file).toBe('crates/server/src/main.rs');
      expect(server.entry.snippet).toContain('println!("server")');
      expect(server.callees.map((c) => c.file)).toEqual(['crates/server/src/auth.rs']);
      expect(server.callees.some((c) => c.file.includes('/tests/'))).toBe(false);

      expect(classifyAuditUnitTier(units[0]!, []).tier).toBe('deep');
      expect(classifyAuditUnitTier(units[1]!, []).tier).toBe('deep');
      expect(classifyAuditUnitTier(units[2]!, []).tier).toBe('triage');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('module IDs are stable across scopes and distinguish normalized names', () => {
    const files = ['crates/foo.bar/main.rs', 'crates/foo_bar/main.rs', 'crates/foo-bar/main.rs'];
    const units = synthesizeFallbackAuditUnits(import.meta.dir, files, []);
    expect(new Set(units.map((unit) => unit.unitId)).size).toBe(3);
    for (const unit of units) {
      expect(synthesizeFallbackAuditUnits(import.meta.dir, [unit.entry.file], [])[0]?.unitId).toBe(unit.unitId);
    }
  });

  async function runFallbackCase(withFinding: boolean, diff = false) {
    const repo = makeRustWorkspace();
    const runsDir = mkdtempSync(join(tmpdir(), 'shrike-rust-runs-'));
    const cfgPath = resolve(import.meta.dir, '../config.example.yml');
    const { config } = loadConfig(cfgPath);

    try {
      config.staticEngine.scanners = { opengrep: false, astGrep: false, gitleaks: false, trivyFs: false };
      let diffBase: string | undefined;
      let lookup = '';
      if (diff) {
        const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
        writeFileSync(join(repo, 'routes.ts'), "router.get('/ping', (_req, res) => { res.json({ok:true}); });");
        git('init', '-q');
        git('add', '.');
        diffBase = git('write-tree');
        writeFileSync(join(repo, 'crates/server/src/main.rs'), 'fn main() {}');
      }
      let bootAttempts = 0;
      let verifierMode: string | undefined;
      let submitted = false;
      const findingRt: AgentRuntime = {
        kind: 'openai_compat',
        async healthCheck() {
          return { ok: true, latencyMs: 1 };
        },
        async spawnSession(spec: SessionSpec): Promise<AgentSession> {
          let turn = 0;
          return {
            sessionId: `m2-${spec.agentId}`,
            providerId: 'mock',
            modelId: spec.modelId,
            policyZone: spec.policyZone,
            async *send(input) {
              turn += 1;
              if (diff && input.role === 'tool_result') lookup = input.content;
              if (diff && turn === 1) {
                yield {
                  type: 'tool_call',
                  payload: {
                    id: 'lookup', name: 'get_call_chain', argumentsRaw: '{}',
                    parsedArguments: { entrySpec: '' },
                  },
                  timestampMs: Date.now(),
                };
              } else if (
                withFinding && spec.role === 'auditor_deep' &&
                spec.agentId.startsWith('module-crates-server') && !submitted && turn === 1
              ) {
                submitted = true;
                yield {
                  type: 'tool_call',
                  payload: {
                    id: 'f1',
                    name: 'submit_finding',
                    argumentsRaw: '{}',
                    parsedArguments: {
                      title: 'Empty token check bypass',
                      severity: 'high',
                      category: 'authnz',
                      callChain: [
                        {
                          file: 'crates/server/src/auth.rs',
                          startLine: 1,
                          endLine: 1,
                          symbol: 'check_token',
                          role: 'entry',
                          snippet: 'pub fn check_token(tok: &str) -> bool { !tok.is_empty() }',
                        },
                      ],
                      rootCause: 'check_token accepts any non-empty string without signature validation.',
                      counterevidenceChecked: 'No upstream middleware found in crates/server/src/main.rs.',
                      preconditionsToVerify: [],
                      businessImpact: 'Unauthenticated callers can bypass server auth checks.',
                      remediationAdvice: 'Validate signed token and expiration.',
                      confidence: 'high',
                    },
                  },
                  timestampMs: Date.now(),
                };
              } else if (spec.role === 'poc_verifier' && input.role === 'user') {
                const ticket = JSON.parse(input.content.slice(input.content.indexOf('{')));
                verifierMode = ticket.verificationMode;
                yield {
                  type: 'tool_call',
                  payload: {
                    id: 'v1',
                    name: 'submit_verification_result',
                    argumentsRaw: '{}',
                    parsedArguments: {
                      ticketId: ticket.ticketId,
                      findingId: ticket.findingId,
                      outcome: 'env_blocked',
                      modeUsed: 'harness_test',
                      exchangeIds: [],
                      summaryForFrontier: 'Container build failed; deferred to static confirmation.',
                    },
                  },
                  timestampMs: Date.now(),
                };
              } else {
                yield {
                  type: 'tool_call',
                  payload: {
                    id: `done-${turn}`,
                    name: 'agent_finish',
                    argumentsRaw: '{}',
                    parsedArguments: { summary: 'done' },
                  },
                  timestampMs: Date.now(),
                };
              }
              yield {
                type: 'done',
                payload: { finishReason: 'tool_calls', text: '' },
                timestampMs: Date.now(),
              };
            },
            async cancel() {},
            async close() {},
          };
        },
      };
      const router = new ModelRouter(config, {
        openai_compat: findingRt,
        'direct_api:openai': findingRt,
        'direct_api:anthropic': findingRt,
        harness_acp: findingRt,
        harness_jsonrpc: findingRt,
      });
      const runId = withFinding ? 'fallback-boot-err' : 'fallback-zero';

      const result = await runAuditPipeline({
        targetPath: repo,
        config,
        router,
        runsDir,
        runId,
        mode: 'quick',
        scopeMode: diff ? 'diff' : 'full',
        diffBase,
        verifyMode: 'auto',
        targetBootRunner: async () => {
          bootAttempts += 1;
          throw new Error('docker compose up failed (exit 1)\nfailed to solve: exit code: 101');
        },
        sandboxFactory: async () => ({
          id: 'mock-sb',
          kind: 'local_harness',
          async exec() {
            return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
          },
          async getProxyEndpoint() {
            return null;
          },
          async teardown() {},
        }),
      });

      expect(result.meta.status).toBe('completed');
      expect(result.unitsAudited).toBe(diff ? 1 : 3);
      expect(existsSync(result.reportPaths.md!)).toBe(true);
      expect(existsSync(result.reportPaths.json!)).toBe(true);
      return { result, bootAttempts, verifierMode, lookup };
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(runsDir, { recursive: true, force: true });
    }
  }

  test('diff workers can look up synthetic modules alongside indexed routes', async () => {
    const { lookup } = await runFallbackCase(false, true);
    expect(lookup).toContain('routes.ts');
    expect(lookup).toContain('module-crates-server-');
  });

  test('zero findings skip target boot', async () => {
    const { result, bootAttempts, verifierMode } = await runFallbackCase(false);
    expect(result.findings).toHaveLength(0);
    expect(bootAttempts).toBe(0);
    expect(verifierMode).toBeUndefined();
  });

  test('failed injected boot falls back to a harness_test ticket', async () => {
    const { result, bootAttempts, verifierMode } = await runFallbackCase(true);
    expect(bootAttempts).toBe(1);
    expect(verifierMode).toBe('harness_test');
    expect(result.findings[0]?.verificationSummary).toContain('env_blocked');
  });
});

test('Opengrep prefers explicit rules, then usable user and system directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'shrike-rules-'));
  const user = join(root, 'user');
  const system = join(root, 'system');
  const rules = 'rules:\n  - id: example\n    pattern: foo()\n    languages: [python]\n    message: example\n    severity: INFO\n';
  try {
    mkdirSync(user);
    mkdirSync(system);
    expect(resolveOpengrepRules('', user, system)).toBe('auto');
    writeFileSync(join(system, 'rules.yml'), rules);
    writeFileSync(join(user, 'broken.yaml'), 'rules: [');
    writeFileSync(join(user, 'empty.yml'), 'rules: []');
    expect(resolveOpengrepRules('', user, system)).toBe(system);
    mkdirSync(join(user, 'python'));
    writeFileSync(join(user, 'python', 'rules.yaml'), rules);
    expect(resolveOpengrepRules('', user, system)).toBe(user);
    expect(resolveOpengrepRules('custom', user, system)).toBe('custom');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
