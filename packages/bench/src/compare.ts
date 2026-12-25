import type { FindingCategory } from '@shrike/schema';
import type {
  BenchmarkRunResult,
  CaseMatrixRow,
  CaseTransition,
  CaseVerdict,
  CategoryMatrixRow,
  CategoryMetrics,
  ComparisonReport,
  RoutingComparisonRow,
  RunDelta,
} from './types';

function isPassingVerdict(v: CaseVerdict): boolean {
  return v === 'TP' || v === 'TN';
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function signedPct(v: number): string {
  const s = v > 0 ? '+' : '';
  return `${s}${(v * 100).toFixed(1)} pp`;
}

function signedUsd(v: number): string {
  const s = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${s}$${Math.abs(v).toFixed(4)}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildComparisonReport(
  runs: readonly BenchmarkRunResult[],
): ComparisonReport {
  if (runs.length < 2) {
    throw new Error('Comparison report requires at least 2 benchmark run results');
  }

  const baseline = runs[0]!;
  const bm = baseline.metrics;
  const bCost = bm.costAndLatency;

  const deltas: RunDelta[] = runs.map((run) => {
    const m = run.metrics;
    const c = m.costAndLatency;
    const costSavingsPct =
      bCost.totalUsd > 0 ? ((bCost.totalUsd - c.totalUsd) / bCost.totalUsd) * 100 : 0;

    return {
      label: run.label,
      tprDelta: m.tpr - bm.tpr,
      fprDelta: m.fpr - bm.fpr,
      precisionDelta: m.precision - bm.precision,
      f1Delta: m.f1 - bm.f1,
      youdenDelta: m.youdenIndex - bm.youdenIndex,
      pairAccuracyDelta: m.pairAccuracy - bm.pairAccuracy,
      avgDurationMsDelta: c.avgDurationMs - bCost.avgDurationMs,
      totalUsdDelta: c.totalUsd - bCost.totalUsd,
      costSavingsPct,
      frontierTokenShareDelta: c.frontierTokenShare - bCost.frontierTokenShare,
      localTokenShareDelta: c.localTokenShare - bCost.localTokenShare,
    };
  });

  // Category matrix
  const allCategories = [
    ...new Set(runs.flatMap((r) => r.metrics.byCategory.map((c) => c.category))),
  ].sort() as FindingCategory[];

  const categoryMatrix: CategoryMatrixRow[] = allCategories.map((category) => {
    const perRun: Record<string, CategoryMetrics> = {};
    let totalCases = 0;
    for (const run of runs) {
      const found = run.metrics.byCategory.find((c) => c.category === category);
      if (found) {
        perRun[run.label] = found;
        totalCases = Math.max(totalCases, found.totalCases);
      }
    }
    return { category, totalCases, perRun };
  });

  // Case matrix grouped by pairId then standalone
  const caseOrderMap = new Map<
    string,
    {
      caseId: string;
      pairId?: string;
      expected: 'vulnerable' | 'safe';
      category: FindingCategory;
      verdicts: Record<string, CaseVerdict>;
      durationsMs: Record<string, number>;
      costsUsd: Record<string, number>;
    }
  >();

  for (const run of runs) {
    for (const c of run.cases) {
      let row = caseOrderMap.get(c.caseId);
      if (!row) {
        row = {
          caseId: c.caseId,
          pairId: c.pairId,
          expected: c.expected,
          category: c.category,
          verdicts: {},
          durationsMs: {},
          costsUsd: {},
        };
        caseOrderMap.set(c.caseId, row);
      }
      row.verdicts[run.label] = c.verdict;
      row.durationsMs[run.label] = c.durationMs;
      row.costsUsd[run.label] = c.costUsd;
    }
  }

  const caseMatrix: CaseMatrixRow[] = [...caseOrderMap.values()].sort((a, b) => {
    if (a.pairId && b.pairId && a.pairId !== b.pairId) {
      return a.pairId.localeCompare(b.pairId);
    }
    if (a.pairId && !b.pairId) return -1;
    if (!a.pairId && b.pairId) return 1;
    return a.caseId.localeCompare(b.caseId);
  });

  // Improvements & Regressions vs baseline
  const improvements: CaseTransition[] = [];
  const regressions: CaseTransition[] = [];

  for (const candidate of runs.slice(1)) {
    for (const row of caseMatrix) {
      const bVerdict = row.verdicts[baseline.label];
      const cVerdict = row.verdicts[candidate.label];
      if (!bVerdict || !cVerdict || bVerdict === cVerdict) continue;
      const bPass = isPassingVerdict(bVerdict);
      const cPass = isPassingVerdict(cVerdict);
      if (!bPass && cPass) {
        improvements.push({
          candidateLabel: candidate.label,
          caseId: row.caseId,
          pairId: row.pairId,
          category: row.category,
          expected: row.expected,
          baselineVerdict: bVerdict,
          candidateVerdict: cVerdict,
        });
      } else if (bPass && !cPass) {
        regressions.push({
          candidateLabel: candidate.label,
          caseId: row.caseId,
          pairId: row.pairId,
          category: row.category,
          expected: row.expected,
          baselineVerdict: bVerdict,
          candidateVerdict: cVerdict,
        });
      }
    }
  }

  const routingComparison: RoutingComparisonRow[] = runs.map((r) => ({
    label: r.label,
    frontierTokens: r.metrics.costAndLatency.frontierTokens,
    localTokens: r.metrics.costAndLatency.localTokens,
    frontierTokenShare: r.metrics.costAndLatency.frontierTokenShare,
    localTokenShare: r.metrics.costAndLatency.localTokenShare,
    totalUsd: r.metrics.costAndLatency.totalUsd,
    avgUsdPerCase: r.metrics.costAndLatency.avgUsdPerCase,
    byRole: r.metrics.costAndLatency.byRole,
  }));

  return {
    generatedAt: new Date().toISOString(),
    suiteId: baseline.suiteId,
    baselineLabel: baseline.label,
    runs: [...runs],
    deltas,
    categoryMatrix,
    caseMatrix,
    improvements,
    regressions,
    routingComparison,
  };
}

export function renderComparisonMarkdown(report: ComparisonReport): string {
  const deltaByLabel = new Map(report.deltas.map((d) => [d.label, d]));
  const lines: string[] = [
    `# Shrike Benchmark Comparison Report`,
    '',
    `- **Suite**: \`${report.suiteId}\``,
    `- **Baseline**: \`${report.baselineLabel}\``,
    `- **Generated**: ${report.generatedAt}`,
    '',
    '## 1. Executive Summary',
    '',
    '| Run | Engine | Recall (TPR) | FPR | Precision | F1 | Youden | Pair Acc | Dyn Verified | Patch Approved | Cost (USD) | Avg ms |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];

  for (const r of report.runs) {
    const m = r.metrics;
    const d = deltaByLabel.get(r.label)!;
    const isBase = r.label === report.baselineLabel;
    lines.push(
      `| **${r.label}**${isBase ? ' (base)' : ''} | \`${r.engine}\` | ${pct(m.tpr)}${isBase ? '' : ` (${signedPct(d.tprDelta)})`} | ${pct(m.fpr)}${isBase ? '' : ` (${signedPct(d.fprDelta)})`} | ${pct(m.precision)}${isBase ? '' : ` (${signedPct(d.precisionDelta)})`} | ${pct(m.f1)}${isBase ? '' : ` (${signedPct(d.f1Delta)})`} | ${pct(m.youdenIndex)}${isBase ? '' : ` (${signedPct(d.youdenDelta)})`} | ${m.pairPassed}/${m.pairTotal} (${pct(m.pairAccuracy)}) | ${m.dynamicVerifiedCount}/${m.tp} (${pct(m.dynamicVerifiedRate)}) | ${m.patchApprovedCount}/${m.tp} (${pct(m.patchApprovedRate)}) | $${m.costAndLatency.totalUsd.toFixed(4)}${isBase ? '' : ` (${signedUsd(d.totalUsdDelta)}, ${d.costSavingsPct >= 0 ? `save ${d.costSavingsPct.toFixed(1)}%` : `+${Math.abs(d.costSavingsPct).toFixed(1)}%`})`} | ${m.costAndLatency.avgDurationMs.toFixed(1)} |`,
    );
  }

  lines.push('', '## 2. Improvements & Regressions vs Baseline', '');
  lines.push('### Improvements');
  if (report.improvements.length === 0) {
    lines.push('- None');
  } else {
    for (const item of report.improvements) {
      lines.push(
        `- **${item.candidateLabel}** fixed \`${item.caseId}\` (${item.category}, expected ${item.expected}): \`${item.baselineVerdict}\` → \`${item.candidateVerdict}\``,
      );
    }
  }
  lines.push('', '### Regressions');
  if (report.regressions.length === 0) {
    lines.push('- None');
  } else {
    for (const item of report.regressions) {
      lines.push(
        `- **${item.candidateLabel}** regressed \`${item.caseId}\` (${item.category}, expected ${item.expected}): \`${item.baselineVerdict}\` → \`${item.candidateVerdict}\``,
      );
    }
  }

  lines.push('', '## 3. Per-Category Breakdown', '');
  const catHeaders = ['Category', 'Cases', ...report.runs.map((r) => `${r.label} (TPR / FPR / F1)`)];
  lines.push(`| ${catHeaders.join(' | ')} |`);
  lines.push(`| ${catHeaders.map(() => '---').join(' | ')} |`);
  for (const row of report.categoryMatrix) {
    const cells = report.runs.map((r) => {
      const cm = row.perRun[r.label];
      if (!cm) return '-';
      return `${pct(cm.tpr)} / ${pct(cm.fpr)} / ${pct(cm.f1)}`;
    });
    lines.push(`| \`${row.category}\` | ${row.totalCases} | ${cells.join(' | ')} |`);
  }

  lines.push('', '## 4. Routing & Cost Efficiency', '');
  lines.push('| Run | Frontier Tokens | Local Tokens | Frontier Share | Local Share | Total USD | Avg USD/Case |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const rc of report.routingComparison) {
    lines.push(
      `| **${rc.label}** | ${rc.frontierTokens.toLocaleString('en-US')} | ${rc.localTokens.toLocaleString('en-US')} | ${pct(rc.frontierTokenShare)} | ${pct(rc.localTokenShare)} | $${rc.totalUsd.toFixed(4)} | $${rc.avgUsdPerCase.toFixed(4)} |`,
    );
  }

  const anyRoles = report.routingComparison.some((r) => r.byRole.length > 0);
  if (anyRoles) {
    lines.push('', '### Role Token Breakdown', '');
    lines.push('| Run | Role | Calls | Input Tokens | Output Tokens | Billing | Est. USD |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const rc of report.routingComparison) {
      for (const role of rc.byRole) {
        lines.push(
          `| ${rc.label} | \`${role.role}\` | ${role.calls} | ${role.inputTokens.toLocaleString('en-US')} | ${role.outputTokens.toLocaleString('en-US')} | \`${role.billing}\` | $${role.estimatedUsd.toFixed(4)} |`,
        );
      }
    }
  }

  lines.push('', '## 5. Per-Case Matrix', '');
  const caseHeaders = ['Case', 'Pair', 'Expected', 'Category', ...report.runs.map((r) => r.label)];
  lines.push(`| ${caseHeaders.join(' | ')} |`);
  lines.push(`| ${caseHeaders.map(() => '---').join(' | ')} |`);
  for (const row of report.caseMatrix) {
    const cells = report.runs.map((r) => {
      const v = row.verdicts[r.label] ?? '-';
      return `**${v}**`;
    });
    lines.push(
      `| \`${row.caseId}\` | ${row.pairId ?? '-'} | ${row.expected} | \`${row.category}\` | ${cells.join(' | ')} |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}

export function renderComparisonHtml(report: ComparisonReport): string {
  const deltaByLabel = new Map(report.deltas.map((d) => [d.label, d]));
  const badgeClass = (v: string) =>
    v === 'TP' || v === 'TN'
      ? 'pill-pass'
      : v === 'FP' || v === 'FN'
        ? 'pill-fail'
        : 'pill-err';

  const summaryRows = report.runs
    .map((r) => {
      const m = r.metrics;
      const d = deltaByLabel.get(r.label)!;
      const isBase = r.label === report.baselineLabel;
      const fmtDelta = (val: number, invertGood = false) => {
        if (isBase) return '';
        const good = invertGood ? val < 0 : val > 0;
        const bad = invertGood ? val > 0 : val < 0;
        const cls = good ? 'delta-good' : bad ? 'delta-bad' : 'delta-flat';
        return `<span class="delta ${cls}">${escapeHtml(signedPct(val))}</span>`;
      };
      const costDelta = isBase
        ? ''
        : `<span class="delta ${d.totalUsdDelta <= 0 ? 'delta-good' : 'delta-bad'}">${escapeHtml(signedUsd(d.totalUsdDelta))}</span>`;

      return `<tr>
        <td><strong>${escapeHtml(r.label)}</strong>${isBase ? ' <span class="tag-base">baseline</span>' : ''}</td>
        <td><code>${escapeHtml(r.engine)}</code></td>
        <td>${pct(m.tpr)} ${fmtDelta(d.tprDelta)}</td>
        <td>${pct(m.fpr)} ${fmtDelta(d.fprDelta, true)}</td>
        <td>${pct(m.precision)} ${fmtDelta(d.precisionDelta)}</td>
        <td>${pct(m.f1)} ${fmtDelta(d.f1Delta)}</td>
        <td>${pct(m.youdenIndex)} ${fmtDelta(d.youdenDelta)}</td>
        <td>${m.pairPassed}/${m.pairTotal} (${pct(m.pairAccuracy)})</td>
        <td>$${m.costAndLatency.totalUsd.toFixed(4)} ${costDelta}</td>
        <td>${m.costAndLatency.avgDurationMs.toFixed(1)} ms</td>
      </tr>`;
    })
    .join('\n');

  const caseRows = report.caseMatrix
    .map((row) => {
      const cells = report.runs
        .map((r) => {
          const v = row.verdicts[r.label] ?? '-';
          return `<td><span class="pill ${badgeClass(v)}">${escapeHtml(v)}</span></td>`;
        })
        .join('');
      return `<tr>
        <td><code>${escapeHtml(row.caseId)}</code></td>
        <td>${escapeHtml(row.pairId ?? '-')}</td>
        <td>${escapeHtml(row.expected)}</td>
        <td><code>${escapeHtml(row.category)}</code></td>
        ${cells}
      </tr>`;
    })
    .join('\n');

  const routingRows = report.routingComparison
    .map(
      (rc) => `<tr>
        <td><strong>${escapeHtml(rc.label)}</strong></td>
        <td>${rc.frontierTokens.toLocaleString('en-US')} (${pct(rc.frontierTokenShare)})</td>
        <td>${rc.localTokens.toLocaleString('en-US')} (${pct(rc.localTokenShare)})</td>
        <td>$${rc.totalUsd.toFixed(4)}</td>
        <td>$${rc.avgUsdPerCase.toFixed(4)}</td>
      </tr>`,
    )
    .join('\n');

  const improvementsHtml =
    report.improvements.length === 0
      ? '<p class="muted">None</p>'
      : `<ul>${report.improvements
          .map(
            (i) =>
              `<li><strong>${escapeHtml(i.candidateLabel)}</strong> fixed <code>${escapeHtml(i.caseId)}</code>: <span class="pill ${badgeClass(i.baselineVerdict)}">${escapeHtml(i.baselineVerdict)}</span> → <span class="pill ${badgeClass(i.candidateVerdict)}">${escapeHtml(i.candidateVerdict)}</span></li>`,
          )
          .join('')}</ul>`;

  const regressionsHtml =
    report.regressions.length === 0
      ? '<p class="muted">None</p>'
      : `<ul>${report.regressions
          .map(
            (i) =>
              `<li><strong>${escapeHtml(i.candidateLabel)}</strong> regressed <code>${escapeHtml(i.caseId)}</code>: <span class="pill ${badgeClass(i.baselineVerdict)}">${escapeHtml(i.baselineVerdict)}</span> → <span class="pill ${badgeClass(i.candidateVerdict)}">${escapeHtml(i.candidateVerdict)}</span></li>`,
          )
          .join('')}</ul>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Shrike Benchmark Comparison — ${escapeHtml(report.suiteId)}</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { max-width: 1200px; margin: 24px auto; padding: 0 20px; line-height: 1.5; color: #18181b; background: #fafafa; }
  h1 { margin-bottom: 4px; }
  h2 { margin-top: 28px; border-bottom: 1px solid #e4e4e7; padding-bottom: 6px; }
  .meta { color: #52525b; font-size: 14px; margin-bottom: 20px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e4e4e7; border-radius: 6px; overflow: hidden; font-size: 14px; }
  th, td { padding: 10px 12px; border-bottom: 1px solid #f4f4f5; text-align: left; }
  th { background: #f4f4f5; font-weight: 600; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .card { background: #fff; border: 1px solid #e4e4e7; border-radius: 8px; padding: 14px 16px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-weight: 600; font-size: 12px; }
  .pill-pass { background: #dcfce7; color: #166534; }
  .pill-fail { background: #fee2e2; color: #991b1b; }
  .pill-err { background: #fef3c7; color: #92400e; }
  .delta { font-size: 12px; margin-left: 4px; font-weight: 600; }
  .delta-good { color: #15803d; }
  .delta-bad { color: #b91c1c; }
  .delta-flat { color: #71717a; }
  .tag-base { background: #e0e7ff; color: #3730a3; padding: 1px 6px; border-radius: 4px; font-size: 11px; margin-left: 4px; }
  .muted { color: #71717a; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; background: #f4f4f5; padding: 1px 4px; border-radius: 3px; }
  @media (prefers-color-scheme: dark) {
    body { color: #f4f4f5; background: #09090b; }
    table, .card { background: #18181b; border-color: #27272a; }
    th { background: #27272a; }
    th, td { border-color: #27272a; }
    code { background: #27272a; }
  }
</style>
</head>
<body>
  <h1>Shrike Benchmark Comparison</h1>
  <div class="meta">Suite: <code>${escapeHtml(report.suiteId)}</code> · Baseline: <code>${escapeHtml(report.baselineLabel)}</code> · Generated: ${escapeHtml(report.generatedAt)}</div>

  <h2>Executive Summary</h2>
  <table>
    <thead>
      <tr>
        <th>Run</th><th>Engine</th><th>Recall (TPR)</th><th>FPR</th><th>Precision</th><th>F1</th><th>Youden</th><th>Pair Acc</th><th>Total Cost</th><th>Avg Latency</th>
      </tr>
    </thead>
    <tbody>${summaryRows}</tbody>
  </table>

  <h2>Improvements &amp; Regressions</h2>
  <div class="grid">
    <div class="card"><h3>Improvements (${report.improvements.length})</h3>${improvementsHtml}</div>
    <div class="card"><h3>Regressions (${report.regressions.length})</h3>${regressionsHtml}</div>
  </div>

  <h2>Routing &amp; Cost Efficiency</h2>
  <table>
    <thead>
      <tr><th>Run</th><th>Frontier Tokens</th><th>Local Tokens</th><th>Total USD</th><th>Avg USD / Case</th></tr>
    </thead>
    <tbody>${routingRows}</tbody>
  </table>

  <h2>Per-Case Matrix</h2>
  <table>
    <thead>
      <tr>
        <th>Case</th><th>Pair</th><th>Expected</th><th>Category</th>
        ${report.runs.map((r) => `<th>${escapeHtml(r.label)}</th>`).join('')}
      </tr>
    </thead>
    <tbody>${caseRows}</tbody>
  </table>
</body>
</html>
`;
}

export function formatComparisonTerminalTable(report: ComparisonReport): string {
  const deltaByLabel = new Map(report.deltas.map((d) => [d.label, d]));
  const lines = [
    `Suite: ${report.suiteId} | Baseline: ${report.baselineLabel}`,
    'Run                  Engine           TPR     FPR     F1      Youden  Pair    Cost($)   Avg(ms)',
    '------------------------------------------------------------------------------------------------',
  ];
  for (const r of report.runs) {
    const m = r.metrics;
    const d = deltaByLabel.get(r.label)!;
    const row = [
      r.label.slice(0, 20).padEnd(20),
      r.engine.slice(0, 16).padEnd(16),
      pct(m.tpr).padEnd(7),
      pct(m.fpr).padEnd(7),
      pct(m.f1).padEnd(7),
      pct(m.youdenIndex).padEnd(7),
      `${m.pairPassed}/${m.pairTotal}`.padEnd(7),
      m.costAndLatency.totalUsd.toFixed(4).padEnd(9),
      m.costAndLatency.avgDurationMs.toFixed(1),
    ].join(' ');
    lines.push(row);
    if (r.label !== report.baselineLabel) {
      lines.push(
        `  └─ Δ vs base: TPR ${signedPct(d.tprDelta)}, FPR ${signedPct(d.fprDelta)}, Youden ${signedPct(d.youdenDelta)}, Cost ${signedUsd(d.totalUsdDelta)} (${d.costSavingsPct.toFixed(1)}% saved)`,
      );
    }
  }
  lines.push(
    `Improvements: ${report.improvements.length} | Regressions: ${report.regressions.length}`,
  );
  return lines.join('\n');
}
