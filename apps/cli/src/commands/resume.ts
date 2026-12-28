import { findLatestRunId, resumeAuditRun } from '@shrike/core';
import { ModelRouter, loadConfig, resolveCoordinationRoot } from '@shrike/router';

import { parseArgs } from 'node:util';
import { RunMetadataSchema } from '@shrike/schema';

export async function runResumeCommand(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: {
        config: { type: 'string' }, 'runs-dir': { type: 'string' }, 'max-budget': { type: 'string' },
        verify: { type: 'string' }, patch: { type: 'boolean' },
      },
    });
    const maxBudgetUsd = values['max-budget'] === undefined ? undefined : Number(values['max-budget']);
    if (maxBudgetUsd !== undefined && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0)) {
      throw new Error('--max-budget must be a positive finite number');
    }
    const configPath = values.config;
    const explicitRunId = positionals[0];
    const verifyMode = RunMetadataSchema.shape.verifyMode.optional().parse(values.verify);
    const enablePatch = values.patch;
    const { config, path: resolvedConfigPath } = loadConfig(configPath);
    const runsDir = values['runs-dir'] ?? config.reporting.runsDir;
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
      maxBudgetUsd,
    });

    console.log(`Resumed run (${res.meta.status}): ${res.runId}`);
    console.log(`  Run dir:        ${res.runDir}`);
    console.log(`  Skipped agents: ${res.skippedAgents}`);
    console.log(`  Findings:       ${res.findings.length}`);
    if (res.patchSummary) {
      console.log(`  Patch approved: ${res.patchSummary.approved.join(', ') || '(none)'}`);
      console.log(`  Patch withheld: ${res.patchSummary.withheld.join(', ') || '(none)'}`);
    }
    return res.exitCode;
  } catch (err) {
    console.error(`shrike resume failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
