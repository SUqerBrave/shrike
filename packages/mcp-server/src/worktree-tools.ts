import { PatchReviewSchema, type PatchReview } from '@shrike/schema';
import type { RegisteredTool } from './tools';

export function createWorktreeTools(): Record<string, RegisteredTool> {
  return {
    worktree_apply_patch: {
      definition: {
        name: 'worktree_apply_patch',
        description: 'Apply exact character-matched file edits inside the isolated Git Worktree (patch_author only).',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            files: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  before: { type: 'string' },
                  after: { type: 'string' },
                },
                required: ['path', 'before', 'after'],
              },
            },
          },
          required: ['findingId', 'files'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.worktreeSession) {
          return { success: false, error: 'No isolated worktree session attached' };
        }
        const files = rawArgs.files as Array<{ path: string; before: string; after: string }>;
        if (!Array.isArray(files) || files.length === 0) {
          return { success: false, error: 'files must be a non-empty array' };
        }
        const { applied } = ctx.worktreeSession.applyEdits(files);
        const { diff, sha256 } = await ctx.worktreeSession.exportDiff();
        return {
          success: true,
          applied,
          diffSha256: sha256,
          diffPreview: diff.slice(0, 8000),
        };
      },
    },

    worktree_run_checks: {
      definition: {
        name: 'worktree_run_checks',
        description: 'Run repository formatter/linter/typecheck/tests inside the isolated Git Worktree.',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            commands: { type: 'array', items: { type: 'string' } },
          },
          required: ['findingId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        if (!ctx.worktreeSession) {
          return { success: false, error: 'No isolated worktree session attached' };
        }
        const commands = Array.isArray(rawArgs.commands)
          ? rawArgs.commands.map((c) => String(c))
          : undefined;
        const checks = await ctx.worktreeSession.runChecks(commands);
        if (ctx.patchChecks) {
          ctx.patchChecks.push(...checks);
        }
        return {
          success: checks.every((c) => c.status !== 'failed'),
          checks,
        };
      },
    },

    submit_patch_review: {
      definition: {
        name: 'submit_patch_review',
        description: 'Submit the independent blind-review verdict for a candidate patch diff.',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            diffSha256: { type: 'string' },
            decision: { type: 'string', enum: ['approve', 'withhold'] },
            reason: { type: 'string' },
            scope: { type: 'string' },
          },
          required: ['findingId', 'diffSha256', 'decision', 'reason', 'scope'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const diffSha256 = String(rawArgs.diffSha256 ?? '');
        if (ctx.expectedDiffSha256 && diffSha256 !== ctx.expectedDiffSha256) {
          return {
            success: false,
            error: `diffSha256 mismatch: expected "${ctx.expectedDiffSha256}", got "${diffSha256}". Review rejected to prevent stale/tampered diff approval.`,
          };
        }
        const review: PatchReview = PatchReviewSchema.parse({
          findingId: String(rawArgs.findingId ?? ''),
          diffSha256,
          decision: rawArgs.decision,
          reason: String(rawArgs.reason ?? ''),
          scope: String(rawArgs.scope ?? ''),
          reviewerModel: ctx.reviewerModel ?? ctx.agentName,
          checks: ctx.patchChecks ?? [],
          reviewedAt: new Date().toISOString(),
        });
        return {
          success: true,
          completed: true,
          review,
        };
      },
    },
  };
}
