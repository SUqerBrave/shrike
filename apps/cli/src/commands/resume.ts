import { findLatestRunId, resumeAuditRun } from '@shrike/core';
import { ModelRouter, loadConfig, resolveCoordinationRoot } from '@shrike/router';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

export async function runResumeCommand(args: string[]): Promise<number> {
  const configPath = getFlagValue(args, '--config');
  const explicitRunId = args.find((a) => !a.startsWith('-'));
  const verifyMode = getFlagValue(args, '--verify') as 'auto' | 'dynamic' | 'static-only' | undefined;
  const enablePatch = args.includes('--patch');

  try {
    const { config, path: resolvedConfigPath } = loadConfig(configPath);
    const runsDir = getFlagValue(args, '--runs-dir') ?? config.reporting.runsDir;
    const runId = explicitRunId ?? findLatestRunId(runsDir);
    if (!runId) {
      console.error(`No resumable run found under "${runsDir}".`);
      return 1;
    }

    const router = new ModelRouter(config, undefined, {
      coordinationKey: resolveCoordinationRoot(resolvedConfigPath),
    });
    const res = await resumeAuditRun({
      runId,
      runsDir,
      config,
      router,
      verifyMode,
      enablePatch,
    });

    console.log(`Resumed and completed run: ${res.runId}`);
    console.log(`  Run dir:        ${res.runDir}`);
    console.log(`  Skipped agents: ${res.skippedAgents}`);
    console.log(`  Findings:       ${res.findings.length}`);
    if (res.patchSummary) {
      console.log(`  Patch approved: ${res.patchSummary.approved.join(', ') || '(none)'}`);
      console.log(`  Patch withheld: ${res.patchSummary.withheld.join(', ') || '(none)'}`);
    }
    return 0;
  } catch (err) {
    console.error(`shrike resume failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
