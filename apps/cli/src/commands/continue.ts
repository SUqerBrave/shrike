import { parseArgs } from 'node:util';
import { continueAgent, findLatestRunId } from '@shrike/core';
import { ModelRouter, loadConfig, resolveCoordinationRoot } from '@shrike/router';

export async function runContinueCommand(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'runs-dir': { type: 'string' },
        'extra-turns': { type: 'string' },
        prompt: { type: 'string' },
        'max-budget': { type: 'string' },
      },
    });

    const extraTurns = values['extra-turns'] === undefined ? 30 : Number(values['extra-turns']);
    if (!Number.isInteger(extraTurns) || extraTurns <= 0) {
      throw new Error('--extra-turns must be a positive integer');
    }

    const maxBudgetUsd = values['max-budget'] === undefined ? undefined : Number(values['max-budget']);
    if (maxBudgetUsd !== undefined && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0)) {
      throw new Error('--max-budget must be a positive finite number');
    }

    const { config, path: resolvedConfigPath } = loadConfig(values.config);
    const runsDir = values['runs-dir'] ?? config.reporting.runsDir;

    let runId: string | undefined;
    let agentId: string | undefined;
    if (positionals.length === 1) {
      runId = findLatestRunId(runsDir) ?? undefined;
      agentId = positionals[0];
    } else if (positionals.length >= 2) {
      runId = positionals[0];
      agentId = positionals[1];
    }

    if (!runId || !agentId) {
      console.error('Usage: shrike continue [run-id] <agent-id> [--extra-turns 30] [--prompt "..."] [--runs-dir <dir>]');
      return 1;
    }

    const router = new ModelRouter(config, undefined, {
      coordinationKey: resolveCoordinationRoot(resolvedConfigPath),
    });

    const res = await continueAgent({
      runId,
      agentId,
      runsDir,
      config,
      router,
      extraTurns,
      prompt: values.prompt,
      maxBudgetUsd,
    });

    console.log(`Continued agent ${res.agentId} in ${res.runId}: turn ${res.previousTurn} -> ${res.finalTurn} (${res.stopReason})`);
    console.log(`  Completed: ${res.completed}`);
    console.log(`  Run dir:   ${res.runDir}`);
    console.log(`  Findings:  ${res.findings.length}`);
    if (res.error) console.log(`  Error:     ${res.error}`);
    return res.completed ? 0 : 1;
  } catch (err) {
    console.error(`shrike continue failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
