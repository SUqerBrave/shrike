import { z } from 'zod';
import { AuditBriefSchema, CoverageOutcomeSchema, CoverageRiskAreaSchema } from '@shrike/schema';
import type { RegisteredTool } from './tools';

const AmendBriefArgsSchema = z.object({
  section: z.enum(['rolesAndPermissions', 'trustBoundaries', 'knownProtections', 'moduleOverview']),
  previousClaim: z.string().optional(),
  correction: z.string().min(1),
  evidenceLocation: z.string().min(1),
});

const RecordCoverageArgsSchema = z.object({
  surface: z.string().min(1),
  riskArea: CoverageRiskAreaSchema,
  outcome: CoverageOutcomeSchema,
  evidence: z.string().default(''),
});

const UpdateCoverageArgsSchema = z.object({
  entryId: z.string().min(1),
  outcome: CoverageOutcomeSchema,
  evidence: z.string().default(''),
});

function formatBriefMarkdown(brief: z.infer<typeof AuditBriefSchema>): string {
  const lines: string[] = [
    '# AuditBrief',
    '',
    '## 1. 业务背景与安全假设',
    `- **模块功能**：${brief.moduleOverview}`,
    '- **角色与权限**：',
    ...brief.rolesAndPermissions.map(
      (r) => `  - \`${r.role}\` [${r.certainty}]：${r.allowedActions.join(', ')}（约束：${r.scopeConstraint}）`,
    ),
    '- **信任边界**：',
    ...brief.trustBoundaries.map(
      (b) => `  - \`${b.source}\` -> \`${b.trustLevel}\` [${b.certainty}]（防护：${b.enforcement}）`,
    ),
    '- **已知前置防护**：',
    ...brief.knownProtections.map(
      (p) => `  - \`${p.category}\` [${p.certainty}]：${p.description}`,
    ),
    '',
  ];
  return lines.join('\n');
}

export function createRecordTools(): Record<string, RegisteredTool> {
  return {
    get_audit_brief: {
      definition: {
        name: 'get_audit_brief',
        description: 'Read the current run AuditBrief and any append-only amendments.',
        parameters: { type: 'object', properties: {} },
      },
      handler: async (ctx) => ({
        success: true,
        brief: ctx.runStore.loadAuditBrief(),
        amendments: ctx.runStore.listAuditBriefAmendments(),
      }),
    },

    save_audit_brief: {
      definition: {
        name: 'save_audit_brief',
        description: 'Save the initial structured AuditBrief (Prompt 2 §1).',
        parameters: {
          type: 'object',
          properties: {
            moduleOverview: { type: 'string' },
            rolesAndPermissions: { type: 'array', items: { type: 'object' } },
            trustBoundaries: { type: 'array', items: { type: 'object' } },
            knownProtections: { type: 'array', items: { type: 'object' } },
            mermaidDiagram: { type: 'string' },
          },
          required: ['moduleOverview', 'rolesAndPermissions', 'trustBoundaries', 'knownProtections'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const brief = AuditBriefSchema.parse({
          ...rawArgs,
          updatedAt: new Date().toISOString(),
        });
        ctx.runStore.saveAuditBrief(brief, formatBriefMarkdown(brief));
        return { success: true, message: 'AuditBrief saved' };
      },
    },

    amend_audit_brief: {
      definition: {
        name: 'amend_audit_brief',
        description: 'Append a factual correction to the shared AuditBrief without overwriting it.',
        parameters: {
          type: 'object',
          properties: {
            section: {
              type: 'string',
              enum: ['rolesAndPermissions', 'trustBoundaries', 'knownProtections', 'moduleOverview'],
            },
            previousClaim: { type: 'string' },
            correction: { type: 'string' },
            evidenceLocation: { type: 'string' },
          },
          required: ['section', 'correction', 'evidenceLocation'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = AmendBriefArgsSchema.parse(rawArgs);
        const amendment = {
          id: `amd-${crypto.randomUUID().slice(0, 6)}`,
          ...args,
          authorAgent: ctx.agentName,
          createdAt: new Date().toISOString(),
        };
        ctx.runStore.appendAuditBriefAmendment(amendment);
        return { success: true, amendment };
      },
    },

    record_coverage: {
      definition: {
        name: 'record_coverage',
        description: 'Record that a surface was reviewed and how it closed (unique per surface + riskArea).',
        parameters: {
          type: 'object',
          properties: {
            surface: { type: 'string' },
            riskArea: { type: 'string', enum: ['business_logic', 'authnz', 'race_condition', 'injection', 'other'] },
            outcome: {
              type: 'string',
              enum: ['reported', 'no_issue_found', 'ruled_out', 'not_applicable', 'needs_follow_up'],
            },
            evidence: { type: 'string' },
          },
          required: ['surface', 'riskArea', 'outcome'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = RecordCoverageArgsSchema.parse(rawArgs);
        const res = ctx.runStore.recordCoverage({
          ...args,
          agentName: ctx.agentName,
        });
        return { ...res };
      },
    },

    update_coverage: {
      definition: {
        name: 'update_coverage',
        description: 'Update an existing coverage entry outcome while preserving history.',
        parameters: {
          type: 'object',
          properties: {
            entryId: { type: 'string' },
            outcome: {
              type: 'string',
              enum: ['reported', 'no_issue_found', 'ruled_out', 'not_applicable', 'needs_follow_up'],
            },
            evidence: { type: 'string' },
          },
          required: ['entryId', 'outcome'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = UpdateCoverageArgsSchema.parse(rawArgs);
        const res = ctx.runStore.updateCoverage({
          ...args,
          agentName: ctx.agentName,
        });
        return { ...res };
      },
    },

    list_coverage: {
      definition: {
        name: 'list_coverage',
        description: 'List coverage ledger entries for this run.',
        parameters: {
          type: 'object',
          properties: {
            outcome: { type: 'string' },
          },
        },
      },
      handler: async (ctx, rawArgs) => {
        const filter = typeof rawArgs.outcome === 'string' ? rawArgs.outcome : undefined;
        const entries = ctx.runStore
          .listCoverage()
          .filter((e) => !filter || e.outcome === filter);
        return { success: true, count: entries.length, entries };
      },
    },
  };
}
