import { join } from 'node:path';
import type { ToolBus } from '@shrike/mcp-server';
import { renderBlindReviewPrompt } from '@shrike/prompts';
import type { ModelRouter } from '@shrike/router';
import {
  resolveMaxTurnsForRole,
  type AuditUnit,
  type PatchReview,
  type ShrikeConfig,
} from '@shrike/schema';
import type { RunStore } from '@shrike/store';
import { WorktreeSession, type WorktreeCheckResult } from '@shrike/worktree';
import type { RunControl } from './run-control';
import { runAgentLoop } from './agent-loop';
import type { AgentCoordinator } from './coordinator';
import type { ShrikeEventBus } from './events';

export interface PatchStageSummary {
  readonly approved: string[];
  readonly withheld: string[];
}

export async function runPatchAndBlindReviewStage(opts: {
  runId: string;
  repoRoot: string;
  config: ShrikeConfig;
  router: ModelRouter;
  runStore: RunStore;
  coordinator: AgentCoordinator;
  toolBus: ToolBus;
  units: readonly AuditUnit[];
  control?: RunControl;
  eventBus?: ShrikeEventBus;
}): Promise<PatchStageSummary> {
  const candidates = opts.runStore
    .listFindings()
    .filter(
      (f) =>
        f.state === 'DynamicallyVerified' ||
        f.state === 'StaticConfirmed' ||
        f.state === 'StaticOnlyConfirmed',
    );

  const approved: string[] = [];
  const withheld: string[] = [];
  const worktreeBaseDir = join(opts.runStore.runDir, 'worktrees');

  for (const finding of candidates) {
    if (opts.control?.reason) break;
    const wt = await WorktreeSession.create({
      repoRoot: opts.repoRoot,
      worktreeBaseDir,
      findingId: finding.id,
    });
    const checks: WorktreeCheckResult[] = [];
    const authorId = `patch-${finding.id}`;
    const reviewerId = `review-${finding.id}`;

    try {
      // 1. Stage 4a: patch_author writes minimal fix inside isolated worktree
      opts.coordinator.register({
        agentId: authorId,
        parentId: 'root',
        name: `patch_author@${finding.id}`,
        role: 'patch_author',
        status: 'running',
      });

      const authorSession = await opts.router.spawnForRole('patch_author', {
        signal: opts.control?.signal,
        runId: opts.runId,
        agentId: authorId,
        systemPrompt:
          'You are a defensive security patch engineer. Apply the smallest safe repository-native fix inside the isolated worktree using worktree_apply_patch, verify with worktree_run_checks, then call agent_finish.',
        allowedTools: opts.toolBus.getToolDefinitions('patch_author', false).map((t) => t.name),
        tools: opts.toolBus.getToolDefinitions('patch_author', false),
        workspacePath: wt.worktreeDir,
        workspaceMode: 'worktree_writable',
      });

      const sanitizedFinding = {
        id: finding.id,
        title: finding.title,
        severity: finding.severity,
        category: finding.category,
        callChain: finding.callChain,
        rootCause: finding.rootCause,
        remediationAdvice: finding.remediationAdvice,
        verificationSummary: finding.verificationSummary,
      };

      try {
        await runAgentLoop({
        session: authorSession,
        initialInput: `Prepare a minimal defensive patch for this finding in the isolated worktree and run checks:\n\n${JSON.stringify(sanitizedFinding, null, 2)}`,
        toolBus: opts.toolBus,
        toolContext: {
          repoRoot: wt.worktreeDir,
          runStore: opts.runStore,
          units: opts.units,
          agentId: authorId,
          agentName: `patch_author@${finding.id}`,
          role: 'patch_author',
          isRoot: false,
          router: opts.router,
          coordinator: opts.coordinator,
          worktreeSession: wt,
          patchChecks: checks,
        },
        router: opts.router,
        maxTurns: resolveMaxTurnsForRole(opts.config.budget, 'patch_author'),
        control: opts.control,
        maxBudgetUsd: opts.control?.limitUsd ?? opts.config.budget.maxUsd,
        maxWallClockSec: opts.config.budget.maxWallClockSecPerAgent,
        submitGraceTurns: opts.config.budget.submitGraceTurns,
        retryConfig: () => opts.router.config.retry,
        eventBus: opts.eventBus,
        runId: opts.runId,
        });
      } finally {
        await authorSession.close();
      }
      if (opts.control?.reason) {
        opts.coordinator.setStatus(authorId, 'stopped', opts.control.reason);
        break;
      }
      opts.coordinator.setStatus(authorId, 'completed');

      const { diff, sha256 } = await wt.exportDiff();
      if (!diff.trim()) {
        const emptyReview: PatchReview = {
          findingId: finding.id,
          diffSha256: sha256,
          decision: 'withhold',
          reason: 'patch_author produced an empty diff.',
          scope: 'none',
          reviewerModel: 'runtime',
          checks,
          reviewedAt: new Date().toISOString(),
        };
        opts.runStore.savePatchArtifact(finding.id, '', emptyReview);
        opts.runStore.saveFinding({
          ...finding,
          state: 'PatchWithheld',
          updatedAt: new Date().toISOString(),
        });
        withheld.push(finding.id);
        continue;
      }

      // Mark drafted before independent review
      opts.runStore.saveFinding({
        ...finding,
        state: 'PatchDrafted',
        updatedAt: new Date().toISOString(),
      });

      // 2. Stage 4b: Independent blind reviewer (inherit_context = false, fresh session)
      opts.coordinator.register({
        agentId: reviewerId,
        parentId: 'root',
        name: `patch_reviewer@${finding.id}`,
        role: 'patch_reviewer',
        status: 'running',
      });

      const resolvedReviewer = opts.router.resolveRole('patch_reviewer');
      const reviewerSession = await opts.router.spawnForRole('patch_reviewer', {
        signal: opts.control?.signal,
        runId: opts.runId,
        agentId: reviewerId,
        systemPrompt:
          'You are an independent read-only security patch reviewer with no prior context. Approve ONLY if the diff closes the vulnerability cleanly without breaking legitimate callers; otherwise withhold.',
        allowedTools: opts.toolBus.getToolDefinitions('patch_reviewer', false).map((t) => t.name),
        tools: opts.toolBus.getToolDefinitions('patch_reviewer', false),
        workspacePath: opts.repoRoot,
        workspaceMode: 'readonly',
      });

      const checkSummary =
        checks.length > 0
          ? checks.map((c) => `- \`${c.command}\`: **${c.status}** ${c.detail ? `(${c.detail.slice(0, 200)})` : ''}`).join('\n')
          : '- (no automated checks executed: `not_run`)';

      let capturedReview: PatchReview | null = null;
      const reviewMessagesStart = opts.runStore.listMessages(reviewerId).length;

      try {
        await runAgentLoop({
        session: reviewerSession,
        initialInput: renderBlindReviewPrompt({
          finding,
          diff,
          diffSha256: sha256,
          checkSummary,
        }),
        toolBus: opts.toolBus,
        toolContext: {
          repoRoot: opts.repoRoot,
          runStore: opts.runStore,
          units: opts.units,
          agentId: reviewerId,
          agentName: `patch_reviewer@${finding.id}`,
          role: 'patch_reviewer',
          isRoot: false,
          router: opts.router,
          coordinator: opts.coordinator,
          expectedDiffSha256: sha256,
          reviewerModel: resolvedReviewer.primary.ref,
          patchChecks: checks,
        },
        router: opts.router,
        maxTurns: resolveMaxTurnsForRole(opts.config.budget, 'patch_reviewer'),
        control: opts.control,
        maxBudgetUsd: opts.control?.limitUsd ?? opts.config.budget.maxUsd,
        maxWallClockSec: opts.config.budget.maxWallClockSecPerAgent,
        submitGraceTurns: opts.config.budget.submitGraceTurns,
        retryConfig: () => opts.router.config.retry,
        eventBus: opts.eventBus,
        runId: opts.runId,
        });
      } finally {
        await reviewerSession.close();
      }

      if (opts.control?.reason) {
        opts.coordinator.setStatus(reviewerId, 'stopped', opts.control.reason);
        break;
      }
      // Extract submitted review from reviewer tool_result log
      const msgs = opts.runStore.listMessages(reviewerId).slice(reviewMessagesStart);
      for (const m of msgs) {
        if (m.role !== 'tool_result') continue;
        const payload = m.content as { name?: string; result?: { success?: boolean; review?: PatchReview } };
        if (payload.name === 'submit_patch_review' && payload.result?.success && payload.result.review) {
          capturedReview = payload.result.review;
        }
      }

      if (!capturedReview) {
        capturedReview = {
          findingId: finding.id,
          diffSha256: sha256,
          decision: 'withhold',
          reason: 'Reviewer did not submit an explicit approval verdict.',
          scope: 'unreviewed',
          reviewerModel: resolvedReviewer.primary.ref,
          checks,
          reviewedAt: new Date().toISOString(),
        };
      }

      opts.runStore.savePatchArtifact(finding.id, diff, capturedReview);
      if (capturedReview.decision === 'approve') {
        opts.runStore.saveFinding({
          ...finding,
          state: 'PatchApproved',
          updatedAt: new Date().toISOString(),
        });
        approved.push(finding.id);
        opts.coordinator.setStatus(reviewerId, 'completed', 'approved');
      } else {
        opts.runStore.saveFinding({
          ...finding,
          state: 'PatchWithheld',
          updatedAt: new Date().toISOString(),
        });
        withheld.push(finding.id);
        opts.coordinator.setStatus(reviewerId, 'completed', `withheld: ${capturedReview.reason}`);
      }
    } catch (err) {
      opts.coordinator.setStatus(
        authorId,
        'failed',
        err instanceof Error ? err.message : String(err),
      );
      opts.runStore.saveFinding({
        ...finding,
        state: 'PatchWithheld',
        updatedAt: new Date().toISOString(),
      });
      withheld.push(finding.id);
    } finally {
      await wt.cleanup();
    }
  }

  return { approved, withheld };
}
