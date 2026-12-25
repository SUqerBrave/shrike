import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FindingCategory, FindingSeverity } from '@shrike/schema';
import { aggregateMetrics, scoreCase } from './scorer';
import type {
  BenchmarkRunResult,
  BenchmarkSuite,
  CaseRunResult,
  ObservedFinding,
} from './types';

interface SarifResult {
  ruleId?: string;
  level?: string;
  message?: { text?: string };
  locations?: Array<{
    physicalLocation?: {
      artifactLocation?: { uri?: string };
    };
  }>;
  properties?: {
    tags?: string[];
    cwe?: string | string[];
  };
}

interface SarifLog {
  version?: string;
  runs?: Array<{
    tool?: { driver?: { name?: string } };
    results?: SarifResult[];
  }>;
}

function normalizeUri(uri: string): string {
  return uri.replace(/^file:\/\//, '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function mapSarifCategory(result: SarifResult): FindingCategory {
  const parts = [
    result.ruleId ?? '',
    result.message?.text ?? '',
    ...(result.properties?.tags ?? []),
    ...(Array.isArray(result.properties?.cwe)
      ? result.properties.cwe
      : result.properties?.cwe
        ? [result.properties.cwe]
        : []),
  ];
  const text = parts.join(' ').toLowerCase();

  if (/(cwe-362|cwe-367|race|toctou|concurrent|unlocked|double.?spend)/.test(text)) {
    return 'race_condition';
  }
  if (/(cwe-639|cwe-862|cwe-863|cwe-287|idor|bola|bfla|auth|access.?control|privilege|ownership)/.test(text)) {
    return 'authnz';
  }
  if (/(cwe-918|ssrf|server.?side.?request)/.test(text)) {
    return 'ssrf';
  }
  if (/(cwe-22|path.?traversal|lfi|directory.?traversal)/.test(text)) {
    return 'path_traversal';
  }
  if (/(cwe-502|deserializ|pickle|unserialize)/.test(text)) {
    return 'deserialization';
  }
  if (/(cve-\d{4}-\d+|dependency|sca|trivy)/.test(text)) {
    return 'dependency_cve';
  }
  if (/(cwe-840|cwe-841|business|logic|workflow|state.?machine|refund|negative.?amount|coupon)/.test(text)) {
    return 'business_logic';
  }
  return 'injection';
}

function mapSarifSeverity(level?: string): FindingSeverity {
  if (level === 'error' || level === 'critical' || level === 'high') return 'high';
  return 'medium';
}

function extractObservedFindings(sarif: SarifLog, prefix: string): ObservedFinding[] {
  const out: ObservedFinding[] = [];
  let idx = 0;
  for (const run of sarif.runs ?? []) {
    for (const r of run.results ?? []) {
      idx += 1;
      const files = (r.locations ?? [])
        .map((l) => l.physicalLocation?.artifactLocation?.uri)
        .filter((u): u is string => Boolean(u))
        .map(normalizeUri);

      out.push({
        id: `${prefix}-${idx}`,
        title: r.message?.text ?? r.ruleId ?? `SARIF finding ${idx}`,
        category: mapSarifCategory(r),
        severity: mapSarifSeverity(r.level),
        state: 'StaticConfirmed',
        files,
        symbols: r.ruleId ? [r.ruleId] : [],
      });
    }
  }
  return out;
}

function findingMatchesCase(finding: ObservedFinding, targetPath: string, caseId: string): boolean {
  const normTarget = normalizeUri(targetPath);
  return finding.files.some((f) => {
    const nf = normalizeUri(f);
    return (
      nf.startsWith(`${normTarget}/`) ||
      nf === normTarget ||
      nf.includes(`/${caseId}/`) ||
      nf.startsWith(`${caseId}/`)
    );
  });
}

export function importSarifToBenchmarkRun(opts: {
  suite: BenchmarkSuite;
  sarifPath: string;
  label: string;
  engineName?: string;
}): BenchmarkRunResult {
  const absPath = resolve(opts.sarifPath);
  if (!existsSync(absPath)) {
    throw new Error(`SARIF path not found: ${absPath}`);
  }

  const isDir = statSync(absPath).isDirectory();
  const singleSarif = isDir
    ? null
    : (JSON.parse(readFileSync(absPath, 'utf8')) as SarifLog);
  const allSingleFindings = singleSarif ? extractObservedFindings(singleSarif, 'sarif') : [];

  const cases: CaseRunResult[] = opts.suite.cases.map((benchCase) => {
    let observed: ObservedFinding[] = [];
    if (isDir) {
      const perCasePath = join(absPath, `${benchCase.id}.sarif`);
      if (existsSync(perCasePath)) {
        const log = JSON.parse(readFileSync(perCasePath, 'utf8')) as SarifLog;
        observed = extractObservedFindings(log, benchCase.id);
      }
    } else {
      observed = allSingleFindings.filter((f) =>
        findingMatchesCase(f, benchCase.targetPath, benchCase.id),
      );
    }

    const scored = scoreCase(benchCase, observed);
    return {
      caseId: benchCase.id,
      pairId: benchCase.pairId,
      expected: benchCase.expected,
      category: benchCase.category,
      verdict: scored.verdict,
      status: 'ok',
      durationMs: 0,
      unitsAudited: 0,
      activeFindingCount: scored.activeFindingCount,
      ruledOutCount: scored.ruledOutCount,
      matchedFindingIds: scored.matchedFindingIds,
      locationMatched: scored.locationMatched,
      symbolMatched: scored.symbolMatched,
      dynamicallyVerified: false,
      patchApproved: false,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      observedFindings: observed,
    };
  });

  const metrics = aggregateMetrics(opts.suite, cases, []);
  return {
    schemaVersion: '1.0',
    runId: `bench-sarif-${Date.now()}`,
    label: opts.label,
    suiteId: opts.suite.suiteId,
    suiteName: opts.suite.name,
    engine: 'sarif-import',
    configSummary: {
      sarifPath: absPath,
      engineName: opts.engineName ?? singleSarif?.runs?.[0]?.tool?.driver?.name ?? 'external-sarif',
    },
    createdAt: new Date().toISOString(),
    metrics,
    cases,
  };
}
