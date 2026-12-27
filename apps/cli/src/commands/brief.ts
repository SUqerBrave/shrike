import { resolve } from 'node:path';
import { renderBriefArchitectPrompt } from '@shrike/prompts';
import { ModelRouter, TurnRecovery, loadConfig, resolveCoordinationRoot } from '@shrike/router';
import { runStaticBaseline } from '@shrike/static-engine';
import { atomicWriteText } from '@shrike/store';
import type { AuditBrief, AuditUnit, StaticSignal } from '@shrike/schema';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function buildOfflineBrief(units: readonly AuditUnit[], signals: readonly StaticSignal[], targetPath: string): {
  brief: AuditBrief;
  markdown: string;
} {
  const routes = units.map((u) => `\`${u.entry.symbol}\` (${u.entry.file}:${u.entry.startLine})`);
  const sharedResources = new Set<string>();
  const mwNames = new Set<string>();
  for (const u of units) {
    for (const s of u.siblings) sharedResources.add(s.resource);
    for (const m of u.middlewares) mwNames.add(`${m.symbol} (${m.file}:${m.startLine})`);
  }

  const brief: AuditBrief = {
    moduleOverview: `自动测绘目标 \`${targetPath}\`：共识别 ${units.length} 个入口调用链单元、${signals.length} 条静态线索，涉及共享状态资源 [${[...sharedResources].join(', ') || '暂未识别'}]。`,
    rolesAndPermissions: [
      {
        role: 'authenticated_user',
        allowedActions: units.map((u) => u.entry.symbol),
        scopeConstraint: '需人工确认资源归属权校验策略（例如 owner_id === req.user.id）',
        certainty: 'inferred',
      },
    ],
    trustBoundaries: [
      {
        source: 'HTTP params / body / query',
        trustLevel: 'untrusted',
        enforcement: '未确认（需在后续深审中核实输入校验与归属权控制）',
        certainty: 'inferred',
      },
      {
        source: [...mwNames].join(', ') || '上游鉴权中间件',
        trustLevel: 'conditional',
        enforcement: mwNames.size > 0 ? [...mwNames].join('; ') : '未在入口处识别到明确鉴权中间件',
        certainty: 'inferred',
      },
    ],
    knownProtections: [
      {
        category: 'db_isolation',
        description: '数据库默认事务隔离级别与唯一约束尚未确认，请人工补充。',
        certainty: 'inferred',
      },
    ],
    updatedAt: new Date().toISOString(),
  };

  const unitRows = units.map((u) => {
    const siblings = u.siblings.length > 0
      ? u.siblings.map((s) => `${s.file}:${s.line} (${s.operation} ${s.resource})`).join(', ')
      : '无';
    const sinks = u.sinks.length > 0
      ? u.sinks.map((s) => `${s.file}:${s.startLine} (${s.symbol})`).join(', ')
      : '无';
    return `| ${u.unitId} | \`${u.entry.symbol}\` | \`${u.entry.file}:${u.entry.startLine}\` | ${sinks} | ${siblings} | ${u.riskHints.join(', ') || '-'} |`;
  });

  const markdown = [
    '# AuditBrief（自动测绘草案）',
    '',
    '> 所有标有 `[inferred]` 的条目为静态推断结果，请工程师审阅确认后改为 `[verified]`。',
    '',
    '## 1. 业务背景与安全假设',
    `- **模块功能** [inferred]：${brief.moduleOverview}`,
    `- **入口清单** [inferred]：${routes.join('、') || '未检测到'}`,
    '- **角色与权限** [inferred]：',
    ...brief.rolesAndPermissions.map(
      (r) => `  - \`${r.role}\` [${r.certainty}]：${r.allowedActions.join(', ')}（约束：${r.scopeConstraint}）`,
    ),
    '- **信任边界** [inferred]：',
    ...brief.trustBoundaries.map(
      (b) => `  - \`${b.source}\` -> \`${b.trustLevel}\` [${b.certainty}]（防护：${b.enforcement}）`,
    ),
    '- **已知前置防护** [inferred]：',
    ...brief.knownProtections.map(
      (p) => `  - \`${p.category}\` [${p.certainty}]：${p.description}`,
    ),
    '',
    '## 2. 重点审计调用链（由 `shrike-indexer` 生成）',
    '',
    '| Unit | Entry | Location | Sinks | Sibling Writers | Risk Hints |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    ...unitRows,
    '',
    `## 3. 静态线索汇总（共 ${signals.length} 条）`,
    ...signals.slice(0, 20).map((s) => `- [${s.scanner}/${s.severity}] \`${s.file}:${s.startLine}\` \`${s.ruleId}\`: ${s.message}`),
    '',
  ].join('\n');

  return { brief, markdown };
}

export async function runBriefCommand(args: string[]): Promise<number> {
  const targetArg = args.find((a) => !a.startsWith('--'));
  if (!targetArg) {
    console.error('Usage: shrike brief <target-path> [--out <file>] [--config <path>] [--offline]');
    return 1;
  }

  const outPath = resolve(getFlagValue(args, '--out') ?? '.shrike/audit-brief.md');
  const configPath = getFlagValue(args, '--config');
  const offline = args.includes('--offline');

  try {
    let staticCfg = undefined;
    if (!offline) {
      staticCfg = loadConfig(configPath).config.staticEngine;
    } else if (configPath) {
      staticCfg = loadConfig(configPath).config.staticEngine;
    }

    const baseline = await runStaticBaseline({
      targetPath: targetArg,
      config: staticCfg,
    });

    const { markdown } = buildOfflineBrief(baseline.units, baseline.signals, baseline.targetPath);

    if (offline) {
      atomicWriteText(outPath, markdown);
      console.log(`Generated offline AuditBrief at ${outPath} (${baseline.units.length} unit(s), ${baseline.signals.length} signal(s))`);
      return 0;
    }

    const { config, path: resolvedConfigPath } = loadConfig(configPath);
    const router = new ModelRouter(config, undefined, {
      coordinationKey: resolveCoordinationRoot(resolvedConfigPath),
    });
    const prompt = renderBriefArchitectPrompt(baseline.units, baseline.signals);
    const session = await router.spawnForRole('brief_architect', {
      runId: `brief-${Date.now()}`,
      agentId: 'brief-architect',
      systemPrompt: '你是资深应用安全架构师，请严格基于事实输出 Markdown 格式的 AuditBrief，并在所有自动推断条目上标记 [inferred]。',
      allowedTools: [],
      workspacePath: baseline.targetPath,
      workspaceMode: 'readonly',
    });

    let llmText = '';
    try {
      const recovered = await new TurnRecovery({
        session,
        retryConfig: () => router.config.retry,
      }).run({ role: 'user', content: prompt });
      if (recovered.error) {
        console.warn(`brief_architect call failed (${recovered.error}); writing deterministic offline draft instead.`);
        atomicWriteText(outPath, markdown);
        console.log(`Fallback AuditBrief written to ${outPath}`);
        return 0;
      }
      llmText = recovered.text;
    } finally {
      await session.close();
    }
    atomicWriteText(outPath, llmText.trim() || markdown);
    console.log(`Generated AuditBrief at ${outPath}`);
    return 0;
  } catch (err) {
    console.error(`shrike brief failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
