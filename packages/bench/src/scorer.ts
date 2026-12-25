import type { CostLedgerEntry } from '@shrike/router';
import type {
  Finding,
  FindingCategory,
  PatchReview,
  VerificationResult,
} from '@shrike/schema';
import type {
  BenchmarkCase,
  BenchmarkMetrics,
  BenchmarkSuite,
  CaseRunResult,
  CaseVerdict,
  CategoryMetrics,
  ObservedFinding,
  RoleCostBreakdown,
} from './types';

const FRONTIER_ROLES = new Set([
  'brief_architect',
  'auditor_deep',
  'patch_author',
  'patch_reviewer',
]);

const LOCAL_ROLES = new Set(['poc_verifier', 'smol']);

function safeDiv(num: number, den: number): number {
  if (den <= 0 || !Number.isFinite(num) || !Number.isFinite(den)) return 0;
  return num / den;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function fileMatchesExpected(observedFile: string, expectedFile: string): boolean {
  const obs = normalizePath(observedFile);
  const exp = normalizePath(expectedFile);
  return obs === exp || obs.endsWith(`/${exp}`) || exp.endsWith(`/${obs}`);
}

export function toObservedFindings(
  findings: readonly Finding[],
  verifications: readonly VerificationResult[] = [],
  patchReviews: readonly PatchReview[] = [],
): ObservedFinding[] {
  const verifiedSet = new Set(
    verifications
      .filter((v) => v.outcome === 'verified_reproducible')
      .map((v) => v.findingId),
  );
  const approvedSet = new Set(
    patchReviews
      .filter((r) => r.decision === 'approve')
      .map((r) => r.findingId),
  );

  return findings.map((f) => {
    const files = [...new Set(f.callChain.map((c) => normalizePath(c.file)))];
    const symbols = [...new Set(f.callChain.map((c) => c.symbol))];
    return {
      id: f.id,
      title: f.title,
      category: f.category,
      severity: f.severity,
      state: f.state,
      files,
      symbols,
      dynamicallyVerified:
        f.state === 'DynamicallyVerified' || verifiedSet.has(f.id),
      patchApproved: f.state === 'PatchApproved' || approvedSet.has(f.id),
    };
  });
}

export interface CaseScoreOutput {
  readonly verdict: CaseVerdict;
  readonly matchedFindingIds: string[];
  readonly locationMatched: boolean;
  readonly symbolMatched: boolean;
  readonly dynamicallyVerified: boolean;
  readonly patchApproved: boolean;
  readonly activeFindingCount: number;
  readonly ruledOutCount: number;
}

export function scoreCase(
  benchCase: BenchmarkCase,
  findings: readonly ObservedFinding[],
): CaseScoreOutput {
  const active = findings.filter((f) => f.state !== 'RuledOut');
  const ruledOutCount = findings.length - active.length;
  const accepted = new Set<FindingCategory>([
    benchCase.category,
    ...(benchCase.acceptedCategories ?? []),
  ]);
  const expectedFiles = benchCase.expectedFiles ?? [];
  const expectedSymbols = benchCase.expectedSymbols ?? [];

  if (benchCase.expected === 'vulnerable') {
    const matched = active.filter((f) => {
      if (!accepted.has(f.category)) return false;
      if (expectedFiles.length === 0) return true;
      return f.files.some((ff) =>
        expectedFiles.some((ef) => fileMatchesExpected(ff, ef)),
      );
    });

    if (matched.length === 0) {
      return {
        verdict: 'FN',
        matchedFindingIds: [],
        locationMatched: false,
        symbolMatched: false,
        dynamicallyVerified: false,
        patchApproved: false,
        activeFindingCount: active.length,
        ruledOutCount,
      };
    }

    const locationMatched =
      expectedFiles.length === 0 ||
      matched.some((f) =>
        f.files.some((ff) => expectedFiles.some((ef) => fileMatchesExpected(ff, ef))),
      );

    const symbolMatched =
      expectedSymbols.length === 0 ||
      matched.some((f) => {
        const hay = [...f.symbols, f.title].join(' ').toLowerCase();
        return expectedSymbols.some((sym) => hay.includes(sym.toLowerCase()));
      });

    return {
      verdict: 'TP',
      matchedFindingIds: matched.map((f) => f.id),
      locationMatched,
      symbolMatched,
      dynamicallyVerified: matched.some((f) => Boolean(f.dynamicallyVerified)),
      patchApproved: matched.some((f) => Boolean(f.patchApproved)),
      activeFindingCount: active.length,
      ruledOutCount,
    };
  }

  // Negative case ('safe'): FP if any active finding flags the target vulnerability category
  // (and overlaps expectedFiles when specified), keeping precision symmetric with TP matching.
  const falsePositives = active.filter((f) => {
    if (!accepted.has(f.category)) return false;
    if (expectedFiles.length === 0) return true;
    return f.files.some((ff) =>
      expectedFiles.some((ef) => fileMatchesExpected(ff, ef)),
    );
  });

  if (falsePositives.length > 0) {
    return {
      verdict: 'FP',
      matchedFindingIds: falsePositives.map((f) => f.id),
      locationMatched: false,
      symbolMatched: false,
      dynamicallyVerified: false,
      patchApproved: false,
      activeFindingCount: active.length,
      ruledOutCount,
    };
  }

  return {
    verdict: 'TN',
    matchedFindingIds: [],
    locationMatched: true,
    symbolMatched: true,
    dynamicallyVerified: false,
    patchApproved: false,
    activeFindingCount: active.length,
    ruledOutCount,
  };
}

function computeRates(counts: {
  tp: number;
  fp: number;
  tn: number;
  fn: number;
}): { tpr: number; fpr: number; precision: number; f1: number; youdenIndex: number } {
  const tpr = safeDiv(counts.tp, counts.tp + counts.fn);
  const fpr = safeDiv(counts.fp, counts.fp + counts.tn);
  const precision = safeDiv(counts.tp, counts.tp + counts.fp);
  const f1 = safeDiv(2 * precision * tpr, precision + tpr);
  const youdenIndex = tpr - fpr;
  return { tpr, fpr, precision, f1, youdenIndex };
}

export function aggregateMetrics(
  suite: BenchmarkSuite,
  caseResults: readonly CaseRunResult[],
  costLedgerEntries: readonly CostLedgerEntry[] = [],
): BenchmarkMetrics {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let errorCount = 0;
  let totalDurationMs = 0;
  let caseCostUsd = 0;
  let caseInputTokens = 0;
  let caseOutputTokens = 0;
  let tpLocationMatched = 0;
  let dynamicVerifiedCount = 0;
  let patchApprovedCount = 0;

  const byCatMap = new Map<
    FindingCategory,
    { totalCases: number; tp: number; fp: number; tn: number; fn: number; errorCount: number }
  >();

  for (const r of caseResults) {
    totalDurationMs += r.durationMs;
    caseCostUsd += r.costUsd;
    caseInputTokens += r.inputTokens;
    caseOutputTokens += r.outputTokens;

    let cat = byCatMap.get(r.category);
    if (!cat) {
      cat = { totalCases: 0, tp: 0, fp: 0, tn: 0, fn: 0, errorCount: 0 };
      byCatMap.set(r.category, cat);
    }
    cat.totalCases += 1;

    switch (r.verdict) {
      case 'TP':
        tp += 1;
        cat.tp += 1;
        if (r.locationMatched) tpLocationMatched += 1;
        if (r.dynamicallyVerified) dynamicVerifiedCount += 1;
        if (r.patchApproved) patchApprovedCount += 1;
        break;
      case 'FP':
        fp += 1;
        cat.fp += 1;
        break;
      case 'TN':
        tn += 1;
        cat.tn += 1;
        break;
      case 'FN':
        fn += 1;
        cat.fn += 1;
        break;
      case 'ERROR':
        errorCount += 1;
        cat.errorCount += 1;
        break;
    }
  }

  const rates = computeRates({ tp, fp, tn, fn });

  const byCategory: CategoryMetrics[] = [...byCatMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, c]) => ({
      category,
      totalCases: c.totalCases,
      tp: c.tp,
      fp: c.fp,
      tn: c.tn,
      fn: c.fn,
      errorCount: c.errorCount,
      ...computeRates(c),
    }));

  // Pairwise accuracy across pairId groups containing both vulnerable and safe cases
  const caseById = new Map(caseResults.map((c) => [c.caseId, c]));
  const pairGroups = new Map<string, { vuln: BenchmarkCase[]; safe: BenchmarkCase[] }>();
  for (const bc of suite.cases) {
    if (!bc.pairId || !caseById.has(bc.id)) continue;
    let group = pairGroups.get(bc.pairId);
    if (!group) {
      group = { vuln: [], safe: [] };
      pairGroups.set(bc.pairId, group);
    }
    if (bc.expected === 'vulnerable') group.vuln.push(bc);
    else group.safe.push(bc);
  }

  let pairTotal = 0;
  let pairPassed = 0;
  for (const g of pairGroups.values()) {
    if (g.vuln.length === 0 || g.safe.length === 0) continue;
    pairTotal += 1;
    const allVulnOk = g.vuln.every((c) => caseById.get(c.id)?.verdict === 'TP');
    const allSafeOk = g.safe.every((c) => caseById.get(c.id)?.verdict === 'TN');
    if (allVulnOk && allSafeOk) pairPassed += 1;
  }

  // Cost & routing role breakdown
  const roleMap = new Map<
    string,
    {
      role: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      durationMs: number;
      estimatedUsd: number;
      billingSet: Set<string>;
    }
  >();

  let frontierTokens = 0;
  let localTokens = 0;
  let ledgerUsd = 0;
  let ledgerInputTokens = 0;
  let ledgerOutputTokens = 0;

  for (const entry of costLedgerEntries) {
    const tokens = entry.inputTokens + entry.outputTokens;
    ledgerInputTokens += entry.inputTokens;
    ledgerOutputTokens += entry.outputTokens;
    if (entry.billing === 'metered_usd') ledgerUsd += entry.estimatedUsd;

    const isLocal = entry.billing === 'self_hosted' || LOCAL_ROLES.has(entry.role);
    if (isLocal) {
      localTokens += tokens;
    } else if (FRONTIER_ROLES.has(entry.role) || !isLocal) {
      frontierTokens += tokens;
    }

    let agg = roleMap.get(entry.role);
    if (!agg) {
      agg = {
        role: entry.role,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        durationMs: 0,
        estimatedUsd: 0,
        billingSet: new Set(),
      };
      roleMap.set(entry.role, agg);
    }
    agg.calls += entry.calls;
    agg.inputTokens += entry.inputTokens;
    agg.outputTokens += entry.outputTokens;
    agg.durationMs += entry.durationMs;
    agg.estimatedUsd += entry.estimatedUsd;
    agg.billingSet.add(entry.billing);
  }

  const byRole: RoleCostBreakdown[] = [...roleMap.values()]
    .sort((a, b) => a.role.localeCompare(b.role))
    .map((r) => ({
      role: r.role,
      calls: r.calls,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      totalTokens: r.inputTokens + r.outputTokens,
      durationMs: r.durationMs,
      estimatedUsd: r.estimatedUsd,
      billing: [...r.billingSet].join(','),
    }));

  const totalInputTokens =
    costLedgerEntries.length > 0 ? ledgerInputTokens : caseInputTokens;
  const totalOutputTokens =
    costLedgerEntries.length > 0 ? ledgerOutputTokens : caseOutputTokens;
  const totalUsd = costLedgerEntries.length > 0 ? ledgerUsd : caseCostUsd;
  const totalRoutedTokens = frontierTokens + localTokens;
  const totalCases = caseResults.length;

  return {
    totalCases,
    errorCount,
    tp,
    fp,
    tn,
    fn,
    ...rates,
    pairTotal,
    pairPassed,
    pairAccuracy: safeDiv(pairPassed, pairTotal),
    locationAccuracy: safeDiv(tpLocationMatched, tp),
    dynamicVerifiedCount,
    dynamicVerifiedRate: safeDiv(dynamicVerifiedCount, tp),
    patchApprovedCount,
    patchApprovedRate: safeDiv(patchApprovedCount, tp),
    byCategory,
    costAndLatency: {
      totalDurationMs,
      avgDurationMs: safeDiv(totalDurationMs, totalCases),
      totalUsd,
      avgUsdPerCase: safeDiv(totalUsd, totalCases),
      totalInputTokens,
      totalOutputTokens,
      frontierTokens,
      localTokens,
      frontierTokenShare: safeDiv(frontierTokens, totalRoutedTokens),
      localTokenShare: safeDiv(localTokens, totalRoutedTokens),
      byRole,
    },
  };
}
