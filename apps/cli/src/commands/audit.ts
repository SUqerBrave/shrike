import { ShrikeEventBus, runAuditPipeline, type ShrikeEvent } from '@shrike/core';
import { ModelRouter, loadConfig, resolveCoordinationRoot } from '@shrike/router';
import { FindingSeveritySchema, RunMetadataSchema } from '@shrike/schema';
import { launchTui } from '@shrike/tui';

import { parseArgs } from 'node:util';

export function parseAuditArgs(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      target: { type: 'string', short: 't', multiple: true },
      config: { type: 'string' }, brief: { type: 'string' }, entry: { type: 'string' },
      scope: { type: 'string' }, 'diff-base': { type: 'string' }, mode: { type: 'string' },
      verify: { type: 'string' }, 'max-budget': { type: 'string' },
      'non-interactive': { type: 'boolean', short: 'n' }, 'no-tui': { type: 'boolean' },
      patch: { type: 'boolean' }, 'force-deep': { type: 'boolean' },
      'fail-on': { type: 'string' }, format: { type: 'string' },
      'runs-dir': { type: 'string' }, 'run-id': { type: 'string' },
    },
  });
  const targets = [...(values.target ?? []), ...positionals];
  const targetPath = targets.find(t => !/^https?:\/\//i.test(t));
  if (!targetPath) throw new Error('Usage: shrike audit -t <target-path> [options]');
  const maxBudgetUsd = values['max-budget'] === undefined ? undefined : Number(values['max-budget']);
  if (maxBudgetUsd !== undefined && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0)) {
    throw new Error('--max-budget must be a positive finite number');
  }
  const shape = RunMetadataSchema.shape;
  return {
    targetPath, liveTargetUrl: targets.find(t => /^https?:\/\//i.test(t)),
    configPath: values.config, briefPath: values.brief, entryFilter: values.entry,
    scopeMode: shape.scopeMode.parse(values.scope ?? 'auto'), diffBase: values['diff-base'],
    mode: shape.mode.parse(values.mode ?? 'deep'),
    verifyMode: shape.verifyMode.optional().parse(values.verify),
    failOn: FindingSeveritySchema.optional().parse(values['fail-on']),
    formats: shape.formats.parse(values.format?.split(',').map(f => f.trim())),
    maxBudgetUsd, nonInteractive: values['non-interactive'], noTui: values['no-tui'],
    enablePatch: values.patch, forceDeep: values['force-deep'],
    runsDir: values['runs-dir'], runId: values['run-id'],
  };
}

export async function runAuditCommand(args: string[]): Promise<number> {
  try {
    const { targetPath, liveTargetUrl, configPath, briefPath, entryFilter, scopeMode, diffBase,
      mode, verifyMode, failOn, formats, maxBudgetUsd, nonInteractive, noTui, enablePatch,
      forceDeep, runsDir, runId } = parseAuditArgs(args);
    if (!nonInteractive && !noTui && process.stdin.isTTY && process.stdout.isTTY) {
      if (configPath) {
        loadConfig(configPath);
      }
      return await launchTui({
        configPath,
        targetPath,
        autoAudit: {
          targetPath,
          liveTargetUrl,
          runsDir,
          runId,
          briefPath,
          entryFilter,
          scopeMode,
          diffBase,
          mode,
          verifyMode,
          maxBudgetUsd,
          failOn,
          formats,
          enablePatch,
          forceDeep,
        },
      });
    }

    const { config, path: resolvedConfigPath } = loadConfig(configPath);
    const router = new ModelRouter(config, undefined, {
      coordinationKey: resolveCoordinationRoot(resolvedConfigPath),
    });
    const eventBus = new ShrikeEventBus({ runId: runId ?? 'cli' });
    eventBus.subscribe((ev: ShrikeEvent) => {
      const ts = ev.timestamp.slice(11, 19);
      switch (ev.type) {
        case 'run:started':
          console.error(`[${ts}] start ${ev.runId} target=${ev.targetPath} mode=${ev.mode}/${ev.verifyMode}`);
          break;
        case 'stage:changed':
          console.error(`[${ts}] [${ev.stage}] ${ev.detail}`);
          break;
        case 'routing:classified':
          console.error(`[${ts}] route ${ev.unitId} (${ev.entry}) -> ${ev.tier}`);
          break;
        case 'routing:escalated':
          console.error(`[${ts}] escalate ${ev.unitId} -> auditor_deep: ${ev.reason}`);
          break;
        case 'provider:quota':
          console.error(`[${ts}] quota ${ev.group} paused until ${new Date(ev.until).toISOString()} (${ev.agentId})`);
          break;
        case 'agent:registered':
          console.error(`[${ts}] agent+ ${ev.agentId} [${ev.role}]`);
          break;
        case 'agent:turn':
          console.error(`[${ts}] turn ${ev.agentId} ${ev.turn}/${ev.maxTurns} (${ev.providerId}/${ev.modelId})`);
          break;
        case 'tool:call':
          console.error(`[${ts}] tool ${ev.agentId} -> ${ev.toolName}(${ev.argsSummary ?? ''})`);
          break;
        case 'finding:saved':
          console.error(`[${ts}] finding [${ev.severity.toUpperCase()}] ${ev.findingId} ${ev.title} (${ev.state})`);
          break;
        case 'agent:status':
          if (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'stopped') {
            console.error(`[${ts}] agent ${ev.agentId} -> ${ev.status}${ev.summary ? ` (${ev.summary})` : ''}`);
          }
          break;
        case 'run:completed':
          console.error(`[${ts}] completed units=${ev.unitsAudited} active_findings=${ev.activeFindings}`);
          break;
        case 'run:failed':
          console.error(`[${ts}] ${ev.status ?? 'failed'}: ${ev.error}`);
          break;
        default:
          break;
      }
    });

    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    const result = await runAuditPipeline({
      signal: controller.signal,
      targetPath,
      config,
      router,
      runId,
      runsDir,
      briefPath,
      entryFilter,
      scopeMode,
      diffBase,
      mode,
      verifyMode,
      maxBudgetUsd,
      nonInteractive,
      failOn,
      formats,
      liveTargetUrl,
      enablePatch,
      forceDeep,
      eventBus,
    }).finally(() => {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    });

    const active = result.findings.filter((f) => f.state !== 'RuledOut');
    console.log(`Audit ${result.meta.status}: ${result.runId}`);
    console.log(`  Run dir:        ${result.runDir}`);
    console.log(`  Units audited:  ${result.unitsAudited}`);
    console.log(`  LLM attempts:   ${result.meta.llmAttempts ?? 0}/${config.budget.maxLlmAttemptsPerRun ?? 'unlimited'}`);
    if (result.routingSummary) {
      console.log(
        `  Routing:        deep=${result.routingSummary.deepUnits}, triage=${result.routingSummary.triageUnits}, escalated=${result.routingSummary.escalatedUnits}`,
      );
    }
    console.log(`  Active findings:${active.length} (total recorded: ${result.findings.length})`);
    for (const [fmt, path] of Object.entries(result.reportPaths)) {
      console.log(`  Report (${fmt}):  ${path}`);
    }
    return result.exitCode;
  } catch (err) {
    console.error(`shrike audit failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
