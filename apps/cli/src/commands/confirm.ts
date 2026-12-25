import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { applyPreconditionDecisions, type PreconditionDecision } from '@shrike/core';
import { loadConfig } from '@shrike/router';
import { RunStore } from '@shrike/store';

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

function parseSetSpec(raw: string): PreconditionDecision {
  const eqIdx = raw.indexOf('=');
  if (eqIdx <= 0) {
    throw new Error(`Invalid --set format "${raw}". Expected "<id>=protected|unprotected[:evidence]"`);
  }
  const id = raw.slice(0, eqIdx).trim();
  const rhs = raw.slice(eqIdx + 1);
  const colonIdx = rhs.indexOf(':');
  const statusStr = (colonIdx >= 0 ? rhs.slice(0, colonIdx) : rhs).trim();
  const evidence = colonIdx >= 0 ? rhs.slice(colonIdx + 1).trim() : undefined;
  if (statusStr !== 'protected' && statusStr !== 'unprotected') {
    throw new Error(`Invalid status "${statusStr}" for ${id}. Must be "protected" or "unprotected".`);
  }
  return { id, status: statusStr, evidence };
}

export async function runConfirmCommand(args: string[]): Promise<number> {
  const runId = args.find((a) => !a.startsWith('-'));
  if (!runId) {
    console.error('Usage: shrike confirm <run-id> [--runs-dir <dir>] [--config <path>] [--set <id>=protected|unprotected[:evidence]]');
    return 1;
  }

  const configPath = getFlagValue(args, '--config');
  let runsDir = getFlagValue(args, '--runs-dir');
  if (!runsDir) {
    try {
      runsDir = loadConfig(configPath).config.reporting.runsDir;
    } catch {
      runsDir = '.shrike/runs';
    }
  }

  try {
    const store = RunStore.openExisting(runsDir, runId);
    try {
      const setSpecs = getAllFlagValues(args, '--set');
      const decisions: PreconditionDecision[] = [];

      if (setSpecs.length > 0) {
        for (const raw of setSpecs) {
          decisions.push(parseSetSpec(raw));
        }
      } else {
        const pending = store.listPreconditions().filter((p) => p.status === 'pending');
        if (pending.length === 0) {
          console.log(`No pending preconditions in run "${runId}".`);
          return 0;
        }
        const rl = createInterface({ input: stdin, output: stdout });
        try {
          for (const p of pending) {
            console.log(`\n[${p.id}] Surface: ${p.relatedSurface}`);
            console.log(`  Statement: ${p.statement}`);
            console.log(`  Related findings: ${p.relatedFindingIds.join(', ') || '-'}`);
            const ans = (await rl.question('  Is this protected? (p=protected / u=unprotected / s=skip): ')).trim().toLowerCase();
            if (ans === 'p' || ans === 'protected') {
              const ev = (await rl.question('  Evidence (optional): ')).trim();
              decisions.push({ id: p.id, status: 'protected', evidence: ev || undefined });
            } else if (ans === 'u' || ans === 'unprotected') {
              const ev = (await rl.question('  Notes (optional): ')).trim();
              decisions.push({ id: p.id, status: 'unprotected', evidence: ev || undefined });
            }
          }
        } finally {
          rl.close();
        }
      }

      if (decisions.length === 0) {
        console.log('No decisions recorded.');
        return 0;
      }

      const summary = applyPreconditionDecisions(store, runId, decisions);
      console.log(`Updated ${summary.updatedPreconditions.length} precondition(s).`);
      if (summary.movedToRuledOut.length > 0) {
        console.log(`  Moved to RuledOut:        ${summary.movedToRuledOut.join(', ')}`);
      }
      if (summary.movedToStaticConfirmed.length > 0) {
        console.log(`  Moved to StaticConfirmed: ${summary.movedToStaticConfirmed.join(', ')}`);
      }
      console.log(`Reports refreshed in ${store.runDir}`);
      return 0;
    } finally {
      store.close();
    }
  } catch (err) {
    console.error(`shrike confirm failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
