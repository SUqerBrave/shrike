import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadBenchmarkSuite } from '../packages/bench/src';
import { classifyAuditUnitTier } from '../packages/core/src';
import { ToolBus, buildNormalizedRaceRequest } from '../packages/mcp-server/src';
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
