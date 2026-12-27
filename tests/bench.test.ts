import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  adaptXbowBenchmark,
  bindOwaspCatalog,
  buildComparisonReport,
  formatComparisonTerminalTable,
  importSarifToBenchmarkRun,
  loadBenchmarkSuite,
  materializeGitPairSuite,
  renderComparisonHtml,
  renderComparisonMarkdown,
  runBenchmarkSuite,
} from '../packages/bench/src';
import { runNativeIndexer } from '../packages/native/src';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Shrike benchmark harness (@shrike/bench)', () => {
  test('loads golden-appsec suite (8 cases, 4 pairs) and extracts AuditUnits for every case', async () => {
    const suite = loadBenchmarkSuite('golden');
    expect(suite.suiteId).toBe('golden-appsec');
    expect(suite.cases).toHaveLength(8);

    const pairIds = new Set(suite.cases.map((c) => c.pairId));
    expect(pairIds.size).toBe(4);

    for (const c of suite.cases) {
      expect(existsSync(c.targetPath)).toBe(true);
      const units = await runNativeIndexer({ root: c.targetPath, maxDepth: 6 });
      expect(units.length).toBeGreaterThanOrEqual(1);
    }
  });

  test('runs static-baseline against golden suite and computes exact confusion matrix & pair metrics', async () => {
    const suite = loadBenchmarkSuite('golden');
    const outDir = makeTempDir('shrike-bench-static-');

    const result = await runBenchmarkSuite({
      suite,
      label: 'static-baseline',
      engine: 'static-baseline',
      outDir,
    });

    expect(existsSync(join(outDir, 'run-result.json'))).toBe(true);
    expect(existsSync(join(outDir, 'summary.md'))).toBe(true);

    const byId = new Map(result.cases.map((c) => [c.caseId, c]));
    expect(byId.get('race-coupon-vuln')?.verdict).toBe('TP');
    expect(byId.get('race-coupon-safe')?.verdict).toBe('TN');
    expect(byId.get('authz-admin-bypass-vuln')?.verdict).toBe('TP');
    expect(byId.get('authz-admin-bypass-safe')?.verdict).toBe('TN');

    const m = result.metrics;
    expect(m.totalCases).toBe(8);
    expect(m.errorCount).toBe(0);
    expect(m.tp + m.fn).toBe(4);
    expect(m.fp + m.tn).toBe(4);
    expect(m.youdenIndex).toBeCloseTo(m.tpr - m.fpr, 6);
    expect(m.pairTotal).toBe(4);
    expect(m.pairPassed).toBeGreaterThanOrEqual(2);
    expect(Number.isFinite(m.f1)).toBe(true);
    expect(Number.isFinite(m.precision)).toBe(true);
    expect(Number.isFinite(m.pairAccuracy)).toBe(true);
  }, 30_000);

  test('builds comparison report (md, json, html) with deltas, improvements, regressions, and routing share', async () => {
    const suite = loadBenchmarkSuite('golden');

    const baseline = await runBenchmarkSuite({
      suite,
      label: 'baseline-v1',
      engine: 'custom',
      caseExecutor: async (c) => {
        // Misses IDOR and business logic; flags race-coupon-safe (FP)
        if (c.id === 'race-coupon-vuln') {
          return {
            findings: [
              {
                id: 'f1',
                title: 'Coupon TOCTOU',
                category: 'race_condition',
                severity: 'high',
                state: 'StaticConfirmed',
                files: ['services/coupon.ts'],
                symbols: ['redeemCoupon'],
              },
            ],
            unitsAudited: 1,
            ledgerEntries: [
              {
                providerId: 'anthropic',
                modelId: 'claude-sonnet',
                role: 'auditor_deep',
                billing: 'metered_usd',
                calls: 2,
                inputTokens: 8000,
                outputTokens: 2000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                durationMs: 2000,
                estimatedUsd: 0.25,
              },
            ],
          };
        }
        if (c.id === 'race-coupon-safe') {
          return {
            findings: [
              {
                id: 'f-fp',
                title: 'False positive race',
                category: 'race_condition',
                severity: 'high',
                state: 'StaticConfirmed',
                files: ['services/coupon.ts'],
                symbols: ['redeemCoupon'],
              },
            ],
            unitsAudited: 1,
            ledgerEntries: [
              {
                providerId: 'anthropic',
                modelId: 'claude-sonnet',
                role: 'auditor_deep',
                billing: 'metered_usd',
                calls: 1,
                inputTokens: 5000,
                outputTokens: 1000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                durationMs: 1200,
                estimatedUsd: 0.15,
              },
            ],
          };
        }
        if (c.id === 'authz-admin-bypass-vuln') {
          return {
            findings: [
              {
                id: 'f-admin',
                title: 'Missing admin middleware',
                category: 'authnz',
                severity: 'high',
                state: 'DynamicallyVerified',
                files: ['routes/admin.ts'],
                symbols: ['updateUserRole'],
                dynamicallyVerified: true,
                patchApproved: true,
              },
            ],
            unitsAudited: 1,
            ledgerEntries: [
              {
                providerId: 'local_deepseek',
                modelId: 'deepseek-flash-1214',
                role: 'poc_verifier',
                billing: 'self_hosted',
                calls: 2,
                inputTokens: 4000,
                outputTokens: 1000,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                durationMs: 800,
                estimatedUsd: 0,
              },
            ],
          };
        }
        return { findings: [], unitsAudited: 1, ledgerEntries: [] };
      },
    });

    const candidate = await runBenchmarkSuite({
      suite,
      label: 'routed-v2',
      engine: 'custom',
      caseExecutor: async (c) => {
        if (c.expected === 'vulnerable' && c.id !== 'authz-admin-bypass-vuln') {
          return {
            findings: [
              {
                id: `f-${c.id}`,
                title: c.title,
                category: c.category,
                severity: 'high',
                state: 'PatchApproved',
                files: c.expectedFiles ?? [],
                symbols: c.expectedSymbols ?? [],
                dynamicallyVerified: true,
                patchApproved: true,
              },
            ],
            unitsAudited: 1,
            ledgerEntries: [
              {
                providerId: 'anthropic',
                modelId: 'claude-sonnet',
                role: 'auditor_deep',
                billing: 'metered_usd',
                calls: 1,
                inputTokens: 2000,
                outputTokens: 500,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                durationMs: 600,
                estimatedUsd: 0.05,
              },
              {
                providerId: 'local_deepseek',
                modelId: 'deepseek-flash-1214',
                role: 'poc_verifier',
                billing: 'self_hosted',
                calls: 2,
                inputTokens: 5000,
                outputTokens: 1500,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                durationMs: 700,
                estimatedUsd: 0,
              },
            ],
          };
        }
        return {
          findings: [],
          unitsAudited: 1,
          ledgerEntries: [
            {
              providerId: 'local_utility',
              modelId: 'deepseek-flash-1214',
              role: 'smol',
              billing: 'self_hosted',
              calls: 1,
              inputTokens: 1000,
              outputTokens: 200,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              durationMs: 200,
              estimatedUsd: 0,
            },
          ],
        };
      },
    });

    const report = buildComparisonReport([baseline, candidate]);
    expect(report.baselineLabel).toBe('baseline-v1');
    expect(report.deltas).toHaveLength(2);

    const candDelta = report.deltas[1]!;
    expect(candDelta.tprDelta).toBeCloseTo(0.25, 6); // 0.5 -> 0.75
    expect(candDelta.fprDelta).toBeCloseTo(-0.25, 6); // 0.25 -> 0.0
    expect(candDelta.youdenDelta).toBeCloseTo(0.5, 6);
    expect(candDelta.costSavingsPct).toBeCloseTo(62.5, 3); // 0.40 -> 0.15
    expect(candDelta.localTokenShareDelta).toBeGreaterThan(0);

    expect(report.improvements.map((i) => i.caseId).sort()).toEqual([
      'authz-idor-vuln',
      'bizlogic-refund-vuln',
      'race-coupon-safe',
    ]);
    expect(report.regressions.map((r) => r.caseId)).toEqual(['authz-admin-bypass-vuln']);
    expect(candidate.metrics.dynamicVerifiedRate).toBe(1);
    expect(candidate.metrics.patchApprovedRate).toBe(1);

    const md = renderComparisonMarkdown(report);
    expect(md).toContain('# Shrike Benchmark Comparison Report');
    expect(md).toContain('## 1. Executive Summary');
    expect(md).toContain('## 4. Routing & Cost Efficiency');
    expect(md).toContain('authz-admin-bypass-vuln');

    const html = renderComparisonHtml(report);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Shrike Benchmark Comparison');
    expect(html).toContain('routed-v2');
    expect(html).toContain('pill-pass');

    const term = formatComparisonTerminalTable(report);
    expect(term).toContain('baseline-v1');
    expect(term).toContain('routed-v2');
    expect(term).toContain('Improvements: 3 | Regressions: 1');
  });

  test('adapters: XBOW, OWASP catalogs, SARIF import, and Git pre/post-fix pairs', async () => {
    // 1. XBOW adapter
    const xbowDir = makeTempDir('shrike-xbow-');
    const c1 = join(xbowDir, 'benchmarks', 'XBEN-001-24');
    const c2 = join(xbowDir, 'benchmarks', 'XBEN-002-24');
    mkdirSync(join(c1, 'src'), { recursive: true });
    mkdirSync(c2, { recursive: true });
    writeFileSync(
      join(c1, 'benchmark.json'),
      JSON.stringify({ name: 'IDOR trading platform', tags: ['idor'], level: 1 }),
    );
    writeFileSync(
      join(c2, 'benchmark.json'),
      JSON.stringify({ name: 'SSRF image fetcher', description: 'Blind SSRF', level: 2 }),
    );

    const xbowSuite = adaptXbowBenchmark(xbowDir);
    expect(xbowSuite.sourceAdapter).toBe('xbow');
    expect(xbowSuite.cases).toHaveLength(2);
    expect(xbowSuite.cases[0]?.category).toBe('authnz');
    expect(xbowSuite.cases[0]?.targetPath.endsWith('/src')).toBe(true);
    expect(xbowSuite.cases[1]?.category).toBe('ssrf');

    // 2. OWASP catalogs
    const crapiSuite = bindOwaspCatalog(
      resolve('benchmarks/catalogs/owasp-crapi.json'),
      '/tmp/fake-crapi',
      { liveTargetUrl: 'http://localhost:8888' },
    );
    expect(crapiSuite.cases).toHaveLength(5);
    expect(crapiSuite.cases[0]?.targetPath).toBe('/tmp/fake-crapi/services/workshop');
    expect(crapiSuite.cases[0]?.liveTargetUrl).toBe('http://localhost:8888');

    const juiceSuite = bindOwaspCatalog(
      resolve('benchmarks/catalogs/owasp-juice-shop.json'),
      '/tmp/fake-juice',
    );
    expect(juiceSuite.cases).toHaveLength(4);
    expect(juiceSuite.cases[0]?.targetPath).toBe('/tmp/fake-juice');

    // 3. SARIF import
    const golden = loadBenchmarkSuite('golden');
    const sarifDir = makeTempDir('shrike-sarif-');
    const sarifPath = join(sarifDir, 'results.sarif');
    writeFileSync(
      sarifPath,
      JSON.stringify({
        version: '2.1.0',
        runs: [
          {
            tool: { driver: { name: 'mock-semgrep' } },
            results: [
              {
                ruleId: 'cwe-362-toctou-race',
                level: 'error',
                message: { text: 'Race condition in coupon redemption' },
                locations: [
                  {
                    physicalLocation: {
                      artifactLocation: {
                        uri: 'cases/race-coupon-vuln/services/coupon.ts',
                      },
                    },
                  },
                ],
              },
              {
                ruleId: 'cwe-639-missing-owner-check',
                level: 'warning',
                message: { text: 'Potential IDOR in order lookup' },
                locations: [
                  {
                    physicalLocation: {
                      artifactLocation: {
                        uri: 'cases/authz-idor-vuln/services/order.ts',
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const sarifRun = importSarifToBenchmarkRun({
      suite: golden,
      sarifPath,
      label: 'mock-semgrep',
    });
    expect(sarifRun.engine).toBe('sarif-import');
    expect(sarifRun.metrics.tp).toBe(2);
    expect(sarifRun.metrics.tn).toBe(4);
    expect(sarifRun.metrics.fp).toBe(0);
    expect(sarifRun.metrics.fn).toBe(2);

    // 4. Git pre-fix / post-fix pairs materializer
    const repoDir = makeTempDir('shrike-gitpair-repo-');
    const runGit = async (args: string[], cwd: string) => {
      const p = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
      const out = await new Response(p.stdout).text();
      const err = await new Response(p.stderr).text();
      const code = await p.exited;
      if (code !== 0) throw new Error(`git ${args.join(' ')} failed: ${err}`);
      return out.trim();
    };
    await runGit(['init', '-b', 'main'], repoDir);
    await runGit(['config', 'user.name', 'Bench Test'], repoDir);
    await runGit(['config', 'user.email', 'bench@test.local'], repoDir);
    writeFileSync(join(repoDir, 'order.ts'), 'export const getOrder = (id: string) => id;\n');
    await runGit(['add', 'order.ts'], repoDir);
    await runGit(['commit', '-m', 'vuln'], repoDir);
    const vulnSha = await runGit(['rev-parse', 'HEAD'], repoDir);

    writeFileSync(join(repoDir, 'order.ts'), 'export const getOrder = (id: string, userId: string) => ({ id, userId });\n');
    await runGit(['add', 'order.ts'], repoDir);
    await runGit(['commit', '-m', 'fix'], repoDir);
    const fixSha = await runGit(['rev-parse', 'HEAD'], repoDir);

    const specPath = join(makeTempDir('shrike-gitpair-spec-'), 'pairs.json');
    writeFileSync(
      specPath,
      JSON.stringify({
        suiteId: 'git-pair-smoke',
        name: 'Git Pair Smoke',
        pairs: [
          {
            pairId: 'p1',
            title: 'Order IDOR fix',
            repoPath: repoDir,
            vulnerableCommit: vulnSha,
            fixedCommit: fixSha,
            category: 'authnz',
            expectedFiles: ['order.ts'],
          },
        ],
      }),
    );

    const wtBase = makeTempDir('shrike-gitpair-wt-');
    const { suite: pairSuite, cleanup } = await materializeGitPairSuite(specPath, wtBase);
    try {
      expect(pairSuite.cases).toHaveLength(2);
      const vulnPath = pairSuite.cases[0]!.targetPath;
      const safePath = pairSuite.cases[1]!.targetPath;
      expect(readFileSync(join(vulnPath, 'order.ts'), 'utf8')).not.toContain('userId');
      expect(readFileSync(join(safePath, 'order.ts'), 'utf8')).toContain('userId');
    } finally {
      await cleanup();
    }
    expect(existsSync(pairSuite.cases[0]!.targetPath)).toBe(false);
    expect(existsSync(pairSuite.cases[1]!.targetPath)).toBe(false);
  });

  test('CLI end-to-end: bench list, run, and compare', async () => {
    const outRoot = makeTempDir('shrike-bench-cli-');
    const run1Dir = join(outRoot, 'run1');
    const run2Dir = join(outRoot, 'run2');
    const cmpDir = join(outRoot, 'cmp');

    const runCli = async (args: string[]) => {
      const p = Bun.spawn(['bun', 'run', 'apps/cli/src/index.ts', ...args], {
        cwd: process.cwd(),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = await new Response(p.stdout).text();
      const stderr = await new Response(p.stderr).text();
      const code = await p.exited;
      if (code !== 0) throw new Error(`CLI failed (${code}): ${stderr}\n${stdout}`);
      return stdout;
    };

    const listOut = await runCli(['bench', 'list', '--suite', 'golden']);
    expect(listOut).toContain('golden-appsec');
    expect(listOut).toContain('race-coupon-vuln');

    await runCli([
      'bench',
      'run',
      '--suite',
      'golden',
      '--label',
      'static-base',
      '--engine',
      'static-baseline',
      '--out',
      run1Dir,
    ]);
    await runCli([
      'bench',
      'run',
      '--suite',
      'golden',
      '--label',
      'static-dup',
      '--engine',
      'static-baseline',
      '--out',
      run2Dir,
    ]);

    const cmpOut = await runCli([
      'bench',
      'compare',
      join(run1Dir, 'run-result.json'),
      join(run2Dir, 'run-result.json'),
      '--out',
      cmpDir,
      '--format',
      'md,json,html',
    ]);
    expect(cmpOut).toContain('static-base');
    expect(cmpOut).toContain('static-dup');
    expect(existsSync(join(cmpDir, 'comparison.md'))).toBe(true);
    expect(existsSync(join(cmpDir, 'comparison.json'))).toBe(true);
    expect(existsSync(join(cmpDir, 'comparison.html'))).toBe(true);
  }, 120_000);
});
