import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { renderMarkdownReport, renderSarifReport } from '../packages/core/src';
import { ToolBus } from '../packages/mcp-server/src';
import {
  BUILTIN_SKILLS,
  renderAuditUnitInput,
  renderAuditorSystemPrompt,
} from '../packages/prompts/src';
import {
  parseAstGrepJsonStream,
  parseGitleaksJson,
  parseOpengrepJson,
  parseTrivyFsJson,
} from '../packages/static-engine/src';
import { RunStore } from '../packages/store/src';

const REPO_ROOT = resolve(import.meta.dir, '..');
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

describe('Static scanner JSON normalizers (opengrep / ast-grep / trivy / gitleaks)', () => {
  test('parseOpengrepJson normalizes signals and extracts scannedPaths for ast-grep chaining', () => {
    const raw = JSON.stringify({
      paths: { scanned: [join(VULN_SHOP, 'routes/order.ts'), join(VULN_SHOP, 'services/coupon.ts')] },
      results: [
        {
          check_id: 'ts.express.sqli-string-concat',
          path: join(VULN_SHOP, 'dao/order.ts'),
          start: { line: 6 },
          end: { line: 6 },
          extra: {
            message: 'Potential SQL string concatenation',
            severity: 'ERROR',
            lines: 'db.query(sql)',
          },
        },
      ],
    });
    const parsed = parseOpengrepJson(raw, VULN_SHOP);
    expect(parsed.scannedPaths).toEqual(['routes/order.ts', 'services/coupon.ts']);
    expect(parsed.signals.length).toBe(1);
    expect(parsed.signals[0]?.scanner).toBe('opengrep');
    expect(parsed.signals[0]?.severity).toBe('high');
    expect(parsed.signals[0]?.file).toBe('dao/order.ts');
  });

  test('parseAstGrepJsonStream parses JSONL stream and converts 0-indexed lines to 1-indexed', () => {
    const stream = [
      JSON.stringify({
        file: join(VULN_SHOP, 'services/coupon.ts'),
        text: 'eval(userInput)',
        range: { start: { line: 4 }, end: { line: 4 } },
      }),
      'non-json log line ignored',
      JSON.stringify({
        file: join(VULN_SHOP, 'routes/order.ts'),
        text: 'new Function(body)',
        range: { start: { line: 7 }, end: { line: 8 } },
      }),
    ].join('\n');

    const signals = parseAstGrepJsonStream(stream, VULN_SHOP);
    expect(signals.length).toBe(2);
    expect(signals[0]?.startLine).toBe(5);
    expect(signals[1]?.startLine).toBe(8);
    expect(signals[1]?.endLine).toBe(9);
  });

  test('parseTrivyFsJson extracts both dependency CVEs and misconfigurations', () => {
    const raw = JSON.stringify({
      Results: [
        {
          Target: 'package-lock.json',
          Type: 'npm',
          Vulnerabilities: [
            {
              VulnerabilityID: 'CVE-2024-99999',
              PkgName: 'lodash',
              InstalledVersion: '4.17.15',
              FixedVersion: '4.17.21',
              Severity: 'HIGH',
              Title: 'Prototype Pollution',
              CVSS: { nvd: { V3Score: 7.4 } },
            },
          ],
          Misconfigurations: [
            {
              ID: 'DS002',
              Title: 'Image user should not be root',
              Severity: 'MEDIUM',
              CauseMetadata: { StartLine: 12, EndLine: 12 },
            },
          ],
        },
      ],
    });

    const parsed = parseTrivyFsJson(raw, VULN_SHOP);
    expect(parsed.dependencies.length).toBe(1);
    expect(parsed.dependencies[0]?.cve).toBe('CVE-2024-99999');
    expect(parsed.dependencies[0]?.advisoryCvss).toBe(7.4);
    expect(parsed.signals.length).toBe(2);
    expect(parsed.signals[1]?.ruleId).toBe('DS002');
  });

  test('parseGitleaksJson normalizes leaked secret hits', () => {
    const raw = JSON.stringify([
      {
        RuleID: 'generic-api-key',
        Description: 'Detected generic API key',
        File: join(VULN_SHOP, 'routes/order.ts'),
        StartLine: 3,
        EndLine: 3,
      },
    ]);
    const signals = parseGitleaksJson(raw, VULN_SHOP);
    expect(signals.length).toBe(1);
    expect(signals[0]?.scanner).toBe('gitleaks');
    expect(signals[0]?.severity).toBe('high');
  });
});

describe('SCA dependency reporting & manifest-aware dedupe', () => {
  test('deduplicates same CVE/package/manifest, keeps distinct manifests separate, and renders MD + SARIF', async () => {
    const dir = makeTempDir('shrike-s5-sca-');
    const store = new RunStore(dir, 'sca-run');
    const bus = new ToolBus();
    const ctx = {
      repoRoot: VULN_SHOP,
      runStore: store,
      units: [],
      signals: [
        {
          id: 'sig-1',
          scanner: 'opengrep' as const,
          ruleId: 'test.rule',
          severity: 'high' as const,
          message: 'Test hit',
          file: 'routes/order.ts',
          startLine: 8,
          endLine: 8,
        },
      ],
      dependencies: [
        {
          cve: 'CVE-2024-12345',
          packageName: 'axios',
          ecosystem: 'npm',
          manifestPath: 'package-lock.json',
          installedVersion: '0.21.1',
          fixedVersion: '1.6.0',
          severity: 'high' as const,
        },
      ],
      agentId: 'sast-1',
      agentName: 'sast_sca_auditor',
      role: 'auditor_deep' as const,
      isRoot: false,
    };

    const listed = await bus.invoke(ctx, 'list_static_signals', { scanner: 'opengrep' });
    expect(listed.success).toBe(true);
    expect(listed.count).toBe(1);
    expect((listed.dependencies as unknown[]).length).toBe(1);

    // Reject invalid CVE format
    const badCve = await bus.invoke(ctx, 'submit_dependency_finding', {
      title: 'Bad CVE',
      severity: 'high',
      dependencyMetadata: {
        cve: 'NOT-A-CVE',
        packageName: 'axios',
        ecosystem: 'npm',
        manifestPath: 'package-lock.json',
        installedVersion: '0.21.1',
        reachable: true,
        reachabilityEvidence: 'Imported in client.ts',
      },
      rootCause: 'Outdated dependency',
      businessImpact: 'SSRF',
      remediationAdvice: 'Upgrade axios',
    });
    expect(badCve.success).toBe(false);

    // First valid submission succeeds
    const first = await bus.invoke(ctx, 'submit_dependency_finding', {
      title: 'Axios SSRF in root manifest',
      severity: 'high',
      dependencyMetadata: {
        cve: 'CVE-2024-12345',
        packageName: 'axios',
        ecosystem: 'npm',
        manifestPath: 'package-lock.json',
        installedVersion: '0.21.1',
        fixedVersion: '1.6.0',
        advisoryCvss: 8.1,
        reachable: true,
        reachabilityEvidence: 'Imported at services/http.ts:2 and called with user URL',
      },
      rootCause: 'Vulnerable axios version pinned in root manifest.',
      businessImpact: 'Outbound request bypass risk.',
      remediationAdvice: 'Upgrade axios to >= 1.6.0.',
    });
    expect(first.success).toBe(true);
    expect(first.duplicate).toBe(false);

    // Same CVE + package + SAME manifest => duplicate
    const dup = await bus.invoke(ctx, 'submit_dependency_finding', {
      title: 'Duplicate axios report',
      severity: 'high',
      dependencyMetadata: {
        cve: 'CVE-2024-12345',
        packageName: 'axios',
        ecosystem: 'npm',
        manifestPath: 'package-lock.json',
        installedVersion: '0.21.1',
        reachable: true,
        reachabilityEvidence: 'Same manifest',
      },
      rootCause: 'Same pin.',
      businessImpact: 'Same.',
      remediationAdvice: 'Upgrade.',
    });
    expect(dup.success).toBe(true);
    expect(dup.duplicate).toBe(true);

    // Same CVE + package + DIFFERENT manifest => distinct finding
    const secondManifest = await bus.invoke(ctx, 'submit_dependency_finding', {
      title: 'Axios SSRF in worker manifest',
      severity: 'medium',
      dependencyMetadata: {
        cve: 'CVE-2024-12345',
        packageName: 'axios',
        ecosystem: 'npm',
        manifestPath: 'apps/worker/package-lock.json',
        installedVersion: '0.21.1',
        reachable: false,
        reachabilityEvidence: 'Pinned in worker lockfile; no runtime caller found yet',
      },
      rootCause: 'Vulnerable axios pinned in worker app.',
      businessImpact: 'Latent risk.',
      remediationAdvice: 'Upgrade worker lockfile.',
    });
    expect(secondManifest.success).toBe(true);
    expect(secondManifest.duplicate).toBe(false);

    const meta = {
      runId: 'sca-run',
      targets: [VULN_SHOP],
      mode: 'deep' as const,
      verifyMode: 'static-only' as const,
      scopeMode: 'full' as const,
      status: 'completed' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const findings = store.listFindings();
    const md = renderMarkdownReport({
      meta,
      brief: null,
      findings,
      coverage: store.listCoverage(),
      preconditions: [],
    });
    expect(md).toContain('依赖漏洞详情（SCA）');
    expect(md).toContain('CVE-2024-12345');
    expect(md).toContain('services/http.ts:2');

    const sarif = renderSarifReport({ meta, findings }) as {
      runs: Array<{ results: Array<{ ruleId: string }> }>;
    };
    expect(sarif.runs[0]?.results[0]?.ruleId).toBe('shrike/dependency_cve/CVE-2024-12345');
    store.close();
  });
});

describe('10 OWASP/SAST/SCA Skills, prompt injection & Dockerfile parity', () => {
  test('ships all 10 built-in skills and injects related SAST signals into AuditUnit prompt', () => {
    expect(Object.keys(BUILTIN_SKILLS).length).toBe(10);
    const sys = renderAuditorSystemPrompt({
      skills: ['source_aware_sast', 'injection', 'ssrf', 'path_traversal', 'deserialization', 'dependency_cve'],
    });
    expect(sys).toContain('SQLi');
    expect(sys).toContain('SSRF');
    expect(sys).toContain('canonicalize/realpath');
    expect(sys).toContain('submit_dependency_finding');

    const user = renderAuditUnitInput(
      {
        moduleOverview: 'shop',
        rolesAndPermissions: [],
        trustBoundaries: [],
        knownProtections: [],
      },
      {
        unitId: 'unit-001',
        title: 'POST /pay',
        language: 'ts',
        entry: { file: 'routes/order.ts', startLine: 1, endLine: 3, symbol: 'POST /pay', role: 'entry', snippet: 'router.post("/pay")' },
        middlewares: [],
        callees: [],
        sinks: [],
        siblings: [],
        riskHints: [],
      },
      [
        {
          id: 's1',
          scanner: 'opengrep',
          ruleId: 'ts.sqli',
          severity: 'high',
          message: 'Dynamic SQL string',
          file: 'routes/order.ts',
          startLine: 2,
          endLine: 2,
        },
      ],
    );
    expect(user).toContain('关联静态扫描线索');
    expect(user).toContain('ts.sqli');
  });

  test('Dockerfile packages opengrep, trivy, gitleaks, ast-grep with sha256 verification and protocol label', () => {
    const df = readFileSync(join(REPO_ROOT, 'containers/Dockerfile'), 'utf8');
    expect(df).toContain('LABEL shrike.sandbox-protocol="v1"');
    expect(df).toContain('sha256sum -c -');
    expect(df).toContain('opengrep');
    expect(df).toContain('/opt/opengrep-rules');
    expect(df).toContain('trivy');
    expect(df).toContain('gitleaks');
    expect(df).toContain('@ast-grep/cli');
  });
});
