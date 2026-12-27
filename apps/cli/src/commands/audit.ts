import { ShrikeEventBus, runAuditPipeline, type ShrikeEvent } from '@shrike/core';
import { ModelRouter, loadConfig, resolveCoordinationRoot } from '@shrike/router';
import type { FindingSeverity } from '@shrike/schema';
import { launchTui } from '@shrike/tui';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function getAllFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) {
      values.push(args[i + 1]!);
    }
  }
  return values;
}

export async function runAuditCommand(args: string[]): Promise<number> {
  const targets = [
    ...getAllFlagValues(args, '-t'),
    ...getAllFlagValues(args, '--target'),
  ];
  if (targets.length === 0) {
    const firstPositional = args.find((a) => !a.startsWith('-'));
    if (firstPositional) targets.push(firstPositional);
  }

  const liveTargetUrl = targets.find((t) => /^https?:\/\//i.test(t));
  const targetPath = targets.find((t) => !/^https?:\/\//i.test(t));

  if (!targetPath) {
    console.error(
      'Usage: shrike audit -t <target-path> [--brief <file>] [--entry <spec>] [--scope auto|diff|full] [--diff-base <ref>] [--mode quick|standard|deep] [--verify auto|dynamic|static-only] [--max-budget <usd>] [--no-tui] [-n] [--fail-on high|medium] [--format md,json,sarif] [--config <path>] [--runs-dir <dir>] [--run-id <id>]',
    );
    return 1;
  }

  const configPath = getFlagValue(args, '--config');
  const briefPath = getFlagValue(args, '--brief');
  const entryFilter = getFlagValue(args, '--entry');
  const scopeMode = (getFlagValue(args, '--scope') ?? 'auto') as 'auto' | 'diff' | 'full';
  const diffBase = getFlagValue(args, '--diff-base');
  const mode = (getFlagValue(args, '--mode') ?? 'deep') as 'quick' | 'standard' | 'deep';
  const verifyMode = (getFlagValue(args, '--verify') ?? 'static-only') as 'auto' | 'dynamic' | 'static-only';
  const maxBudgetRaw = getFlagValue(args, '--max-budget');
  const maxBudgetUsd = maxBudgetRaw ? Number(maxBudgetRaw) : undefined;
  const nonInteractive = args.includes('-n') || args.includes('--non-interactive');
  const noTui = args.includes('--no-tui');
  const enablePatch = args.includes('--patch');
  const forceDeep = args.includes('--force-deep');
  const failOn = (getFlagValue(args, '--fail-on') ?? 'high') as FindingSeverity;
  const formatRaw = getFlagValue(args, '--format');
  const formats = formatRaw
    ? (formatRaw.split(',').map((s) => s.trim()).filter(Boolean) as Array<'md' | 'json' | 'sarif'>)
    : undefined;
  const runsDir = getFlagValue(args, '--runs-dir');
  const runId = getFlagValue(args, '--run-id');

  if (maxBudgetUsd !== undefined && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0)) {
    console.error('--max-budget must be a positive finite number');
    return 1;
  }

  try {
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
          console.error(`[${ts}] failed: ${ev.error}`);
          break;
        default:
          break;
      }
    });

    const result = await runAuditPipeline({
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
    });

    const active = result.findings.filter((f) => f.state !== 'RuledOut');
    console.log(`Audit completed: ${result.runId}`);
    console.log(`  Run dir:        ${result.runDir}`);
    console.log(`  Units audited:  ${result.unitsAudited}`);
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
