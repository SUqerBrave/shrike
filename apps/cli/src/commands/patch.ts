import { join } from 'node:path';
import { loadConfig } from '@shrike/router';
import { RunStore } from '@shrike/store';
import { applyDiffToRepo } from '@shrike/worktree';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

export async function runPatchCommand(args: string[]): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  const configPath = getFlagValue(rest, '--config');
  let runsDir = getFlagValue(rest, '--runs-dir');
  if (!runsDir) {
    try {
      runsDir = loadConfig(configPath).config.reporting.runsDir;
    } catch {
      runsDir = '.shrike/runs';
    }
  }

  if (sub === 'list') {
    const runId = rest.find((a) => !a.startsWith('-'));
    if (!runId) {
      console.error('Usage: shrike patch list <run-id> [--runs-dir <dir>] [--status approved|withheld]');
      return 1;
    }
    const statusFilter = getFlagValue(rest, '--status');
    const store = RunStore.openExisting(runsDir, runId);
    try {
      const reviews = store.listPatchReviews().filter((r) => {
        if (!statusFilter) return true;
        return statusFilter === 'approved' ? r.decision === 'approve' : r.decision === 'withhold';
      });
      if (reviews.length === 0) {
        console.log(`No patches found for run "${runId}".`);
        return 0;
      }
      for (const r of reviews) {
        console.log(
          `[${r.decision.toUpperCase()}] ${r.findingId} sha256=${r.diffSha256.slice(0, 12)} reviewer=${r.reviewerModel} reason=${r.reason}`,
        );
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (sub === 'diff') {
    const positionals = rest.filter((a) => !a.startsWith('-'));
    const runId = positionals[0];
    const findingId = positionals[1];
    if (!runId || !findingId) {
      console.error('Usage: shrike patch diff <run-id> <finding-id> [--runs-dir <dir>]');
      return 1;
    }
    const store = RunStore.openExisting(runsDir, runId);
    try {
      const diff = store.loadPatchDiff(findingId);
      const review = store.loadPatchReview(findingId);
      if (diff === null) {
        console.error(`No patch diff found for ${findingId} in run "${runId}".`);
        return 1;
      }
      if (review) {
        console.log(`# Review [${review.decision.toUpperCase()}] sha256=${review.diffSha256}`);
        console.log(`# Reason: ${review.reason}`);
      }
      console.log(diff);
      return 0;
    } finally {
      store.close();
    }
  }

  if (sub === 'apply') {
    const positionals = rest.filter((a) => !a.startsWith('-'));
    const runId = positionals[0];
    const findingId = positionals[1];
    if (!runId || !findingId) {
      console.error('Usage: shrike patch apply <run-id> <finding-id> [--runs-dir <dir>] [--repo <path>] [--dry-run]');
      return 1;
    }
    const dryRun = rest.includes('--dry-run');
    const explicitRepo = getFlagValue(rest, '--repo');
    const store = RunStore.openExisting(runsDir, runId);
    try {
      const review = store.loadPatchReview(findingId);
      if (!review || review.decision !== 'approve') {
        console.error(
          `Refusing to apply patch for "${findingId}": blind review decision is "${review?.decision ?? 'missing'}", not "approve".`,
        );
        return 1;
      }
      const meta = store.getRunMetadata(runId);
      const repoRoot = explicitRepo ?? meta?.targets.find((t) => !/^https?:\/\//i.test(t));
      if (!repoRoot) {
        console.error('Could not determine repository root. Pass --repo <path>.');
        return 1;
      }
      const diffPath = join(store.runDir, 'patches', `${findingId}.diff`);
      const res = await applyDiffToRepo({ repoRoot, diffPath, dryRun });
      if (!res.ok) {
        console.error(res.detail);
        return 1;
      }
      console.log(res.detail);
      return 0;
    } finally {
      store.close();
    }
  }

  console.error('Usage: shrike patch <list|diff|apply> ...');
  return 1;
}
