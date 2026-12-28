import type {
  AuditBrief,
  CoverageEntry,
  Finding,
  Precondition,
  RunMetadata,
} from '@shrike/schema';

export function renderMarkdownReport(opts: {
  meta: RunMetadata;
  brief: AuditBrief | null;
  findings: readonly Finding[];
  coverage: readonly CoverageEntry[];
  preconditions: readonly Precondition[];
}): string {
  const active = opts.findings.filter((f) => f.state !== 'RuledOut');
  const ruledOutFindings = opts.findings.filter((f) => f.state === 'RuledOut');
  const highCount = active.filter((f) => f.severity === 'high').length;
  const medCount = active.filter((f) => f.severity === 'medium').length;
  const pendingPre = opts.preconditions.filter((p) => p.status === 'pending');
  const safePoints = opts.coverage.filter(
    (c) => c.outcome === 'ruled_out' || c.outcome === 'no_issue_found',
  );
  const followUps = opts.coverage.filter((c) => c.outcome === 'needs_follow_up');

  const lines: string[] = [
    `# Shrike 防御性白盒安全审计报告`,
    '',
    `- **Run ID**：\`${opts.meta.runId}\``,
    ...(opts.meta.reportVersion ? [`- **报告版本**：\`v${opts.meta.reportVersion}\``] : []),
    `- **审计目标**：${opts.meta.targets.map((t) => `\`${t}\``).join(', ')}`,
    ...(opts.meta.gitRevision
      ? [
          `- **目标 Git 修订**：\`${opts.meta.gitRevision.commit.slice(0, 12)}\`${opts.meta.gitRevision.branch ? `（分支 \`${opts.meta.gitRevision.branch}\`）` : ''}${opts.meta.gitRevision.dirty ? ' [dirty]' : ''}`,
        ]
      : []),
    `- **模式 / 验证策略**：\`${opts.meta.mode}\` / \`${opts.meta.verifyMode}\` / \`${opts.meta.scopeMode}\``,
    `- **状态**：\`${opts.meta.status}\``,
    ...(opts.meta.workers ? [`- **已完成任务**：${opts.meta.workers.completed}/${opts.meta.workers.total}`] : []),
    ...(opts.meta.status !== 'completed' ? ['> 本次运行未完整结束，结果仅供参考。'] : []),
    '',
    '## 摘要统计',
    '',
    '| 指标 | 数量 |',
    '| :--- | :---: |',
    `| 高危缺陷（High） | ${highCount} |`,
    `| 中危缺陷（Medium） | ${medCount} |`,
    `| 已排除误报（RuledOut） | ${ruledOutFindings.length} |`,
    `| 已确认安全点（Coverage） | ${safePoints.length} |`,
    `| 待人工确认前置条件 | ${pendingPre.length} |`,
    `| 未闭合项（needs_follow_up） | ${followUps.length} |`,
    '',
  ];

  if (opts.brief) {
    lines.push('## 业务背景与安全假设（AuditBrief 摘要）', '', `- **模块功能**：${opts.brief.moduleOverview}`, '');
  }

  lines.push('## 审计缺陷详情', '');
  if (active.length === 0) {
    lines.push('> 本次审计未发现已确认的高/中危设计缺陷。以下列出已确认的安全点与待确认事项。', '');
  } else {
    for (const f of active) {
      const sevLabel = f.severity === 'high' ? '高' : '中';
      const chain = f.callChain
        .map((loc) => `\`${loc.file}:${loc.startLine}-${loc.endLine}\` (${loc.symbol})`)
        .join(' -> ');
      lines.push(
        `### [${f.title}]（严重程度：${sevLabel}）`,
        `- **ID / 状态 / 置信度**：\`${f.id}\` / \`${f.state}\` / \`${f.confidence}\`（类别：\`${f.category}\`）`,
        `- **涉及位置**：${chain}`,
        `- **根因分析**：${f.rootCause}`,
        `- **反证自证排查**：${f.counterevidenceChecked}`,
        `- **需确认的前置条件**：${f.preconditionsToVerify.length > 0 ? f.preconditionsToVerify.join('；') : '无'}`,
        `- **业务影响**：${f.businessImpact}`,
        `- **修复建议与代码 Patch**：${f.remediationAdvice}`,
      );
      if (f.suggestedPatchSnippet) {
        lines.push('', '```ts', f.suggestedPatchSnippet, '```');
      }
      if (f.dependencyMetadata) {
        const d = f.dependencyMetadata;
        lines.push(
          `- **依赖漏洞详情（SCA）**：\`${d.cve}\` / \`${d.ecosystem}:${d.packageName}@${d.installedVersion}\`（清单：\`${d.manifestPath}\`${d.fixedVersion ? `，修复版本：\`${d.fixedVersion}\`` : ''}，运行时可达：\`${d.reachable}\`）`,
          `- **可达性证据**：${d.reachabilityEvidence}`,
        );
      }
      if (f.verificationSummary) {
        lines.push(`- **动态验证摘要**：${f.verificationSummary}`);
      }
      lines.push('');
    }
  }

  lines.push('## 已确认的安全点', '');
  if (safePoints.length === 0 && ruledOutFindings.length === 0) {
    lines.push('- （暂无记录为 `ruled_out` / `no_issue_found` 的安全点）', '');
  } else {
    for (const s of safePoints) {
      lines.push(`- \`${s.surface}\`（${s.riskArea} / \`${s.outcome}\`）：${s.evidence || '经排查未发现异常'}`);
    }
    for (const rf of ruledOutFindings) {
      lines.push(`- [已排除候选 \`${rf.id}\`] **${rf.title}**：${rf.counterevidenceChecked}`);
    }
    lines.push('');
  }

  if (opts.preconditions.length > 0) {
    lines.push('## 需人工确认的前置条件', '');
    lines.push(`> 执行 \`shrike confirm ${opts.meta.runId}\` 可逐条确认并触发关联缺陷增量重判。`, '');
    lines.push('| ID | 状态 | 关联缺陷 | 假设陈述 | 证据 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const p of opts.preconditions) {
      lines.push(
        `| \`${p.id}\` | \`${p.status}\` | ${p.relatedFindingIds.join(', ') || '-'} | ${p.statement} | ${p.evidence ?? '-'} |`,
      );
    }
    lines.push('');
  }

  if (followUps.length > 0) {
    lines.push('## 未闭合项（Coverage Gaps）', '');
    for (const g of followUps) {
      lines.push(`- \`${g.surface}\`（${g.riskArea}）：${g.evidence}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

export function renderSarifReport(opts: {
  meta: RunMetadata;
  findings: readonly Finding[];
}): Record<string, unknown> {
  const active = opts.findings.filter((f) => f.state !== 'RuledOut');

  const rulesMap = new Map<string, { id: string; name: string; shortDescription: { text: string } }>();
  for (const f of active) {
    const ruleId = `shrike/${f.category}`;
    if (!rulesMap.has(ruleId)) {
      rulesMap.set(ruleId, {
        id: ruleId,
        name: f.category,
        shortDescription: { text: `Shrike defensive white-box check: ${f.category}` },
      });
    }
  }

  const results = active.map((f) => {
    const primary = f.callChain[0]!;
    const ruleId = f.dependencyMetadata
      ? `shrike/dependency_cve/${f.dependencyMetadata.cve}`
      : `shrike/${f.category}`;
    if (!rulesMap.has(ruleId)) {
      rulesMap.set(ruleId, {
        id: ruleId,
        name: f.dependencyMetadata ? f.dependencyMetadata.cve : f.category,
        shortDescription: {
          text: f.dependencyMetadata
            ? `Dependency CVE ${f.dependencyMetadata.cve} in ${f.dependencyMetadata.packageName}`
            : `Shrike defensive white-box check: ${f.category}`,
        },
      });
    }
    return {
      ruleId,
      level: f.severity === 'high' ? 'error' : 'warning',
      message: {
        text: `[${f.state}] ${f.title}: ${f.rootCause}`,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: primary.file },
            region: {
              startLine: primary.startLine,
              endLine: primary.endLine,
              snippet: { text: primary.snippet },
            },
          },
        },
      ],
      codeFlows: [
        {
          threadFlows: [
            {
              locations: f.callChain.map((loc, idx) => ({
                nestingLevel: 0,
                executionOrder: idx + 1,
                location: {
                  message: { text: `${loc.role}: ${loc.symbol}` },
                  physicalLocation: {
                    artifactLocation: { uri: loc.file },
                    region: { startLine: loc.startLine, endLine: loc.endLine },
                  },
                },
              })),
            },
          ],
        },
      ],
      properties: {
        findingId: f.id,
        state: f.state,
        confidence: f.confidence,
        preconditionsToVerify: f.preconditionsToVerify,
        remediationAdvice: f.remediationAdvice,
      },
    };
  });

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Shrike',
            version: '0.1.0',
            rules: [...rulesMap.values()],
          },
        },
        results,
        properties: {
          runId: opts.meta.runId,
          targets: opts.meta.targets,
          status: opts.meta.status,
          ...(opts.meta.reportVersion !== undefined ? { reportVersion: opts.meta.reportVersion } : {}),
          ...(opts.meta.gitRevision ? { gitRevision: opts.meta.gitRevision } : {}),
        },
      },
    ],
  };
}
