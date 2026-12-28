import { z } from 'zod';
import type { RegisteredTool } from './tools';

const RequestInvestigationArgsSchema = z.object({
  targetRef: z.string().min(1),
  riskArea: z.enum([
    'business_logic',
    'authnz',
    'race_condition',
    'injection',
    'ssrf',
    'path_traversal',
    'other',
  ]),
  hypothesis: z.string().min(1),
  evidenceRefs: z.array(z.string().min(1)).default([]),
  priority: z.enum(['high', 'medium', 'low']).default('medium'),
});

const RequestVerificationArgsSchema = z.object({
  findingId: z.string().min(1).optional(),
  targetRef: z.string().min(1),
  hypothesis: z.string().min(1),
  strategy: z.enum(['live_target', 'container_boot', 'harness_test']).default('harness_test'),
  expectedOutcome: z.string().min(1),
  priority: z.enum(['high', 'medium', 'low']).optional(),
});

export function createWorkflowTools(): Record<string, RegisteredTool> {
  return {
    view_agent_graph: {
      definition: {
        name: 'view_agent_graph',
        description: 'View the multi-agent coordination tree.',
        parameters: { type: 'object', properties: {} },
      },
      handler: async (ctx) => ({
        success: true,
        graph: ctx.coordinator?.renderGraph() ?? '(single agent)',
      }),
    },

    agent_finish: {
      definition: {
        name: 'agent_finish',
        description: 'Finish this worker agent and submit its concise summary and open items.',
        parameters: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            openItems: { type: 'array', items: { type: 'string' } },
          },
          required: ['summary'],
        },
      },
      handler: async (_ctx, rawArgs) => ({
        success: true,
        completed: true,
        summary: String(rawArgs.summary ?? ''),
        openItems: Array.isArray(rawArgs.openItems) ? rawArgs.openItems : [],
      }),
    },

    finish_audit: {
      definition: {
        name: 'finish_audit',
        description: 'Complete the root audit run.',
        parameters: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
          },
          required: ['summary'],
        },
      },
      handler: async (_ctx, rawArgs) => ({
        success: true,
        completed: true,
        summary: String(rawArgs.summary ?? ''),
      }),
    },

    escalate_to_deep: {
      definition: {
        name: 'escalate_to_deep',
        description:
          'Escalate the current AuditUnit from sast_triage to auditor_deep when subtle cross-file business logic, AuthN/AuthZ, or concurrency risks are detected.',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'Concrete code-based reason why deep frontier auditing is required.' },
            suspectedCategories: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional suspected vulnerability categories.',
            },
            focusFiles: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional relative file paths for deep auditor focus.',
            },
          },
          required: ['reason'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const reason = String(rawArgs.reason ?? '').trim();
        if (!reason) {
          return { success: false, error: 'reason is required for escalate_to_deep' };
        }
        const suspectedCategories = Array.isArray(rawArgs.suspectedCategories)
          ? rawArgs.suspectedCategories.map((s) => String(s))
          : [];
        const focusFiles = Array.isArray(rawArgs.focusFiles)
          ? rawArgs.focusFiles.map((s) => String(s))
          : [];
        ctx.onEscalate?.({ reason, suspectedCategories, focusFiles });
        return {
          success: true,
          completed: true,
          escalated: true,
          reason,
          suspectedCategories,
          focusFiles,
        };
      },
    },

    request_investigation: {
      definition: {
        name: 'request_investigation',
        description:
          'Propose a follow-up deep security investigation for a newly discovered entrypoint, bypass chain, shared-state race, or secondary attack surface. Non-blocking: the Dispatch Gate decides whether to dispatch immediately, queue, merge into an existing task, or record as needs_follow_up.',
        parameters: {
          type: 'object',
          properties: {
            targetRef: {
              type: 'string',
              description: 'Target code reference (file:line, unitId, symbol, or route).',
            },
            riskArea: {
              type: 'string',
              enum: [
                'business_logic',
                'authnz',
                'race_condition',
                'injection',
                'ssrf',
                'path_traversal',
                'other',
              ],
            },
            hypothesis: {
              type: 'string',
              description: 'Concrete, falsifiable one-sentence security hypothesis.',
            },
            evidenceRefs: {
              type: 'array',
              items: { type: 'string' },
              description: 'Supporting file:line or response evidence references already inspected.',
            },
            priority: {
              type: 'string',
              enum: ['high', 'medium', 'low'],
              description: 'Dispatch priority (high > medium > low).',
            },
          },
          required: ['targetRef', 'riskArea', 'hypothesis', 'evidenceRefs', 'priority'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const parsed = RequestInvestigationArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            error: `Invalid request_investigation arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          };
        }
        const req = parsed.data;
        if (ctx.onRequestInvestigation) {
          const receipt = ctx.onRequestInvestigation(req);
          return { success: true, ...receipt };
        }
        const followUpId = `fu-${crypto.randomUUID().slice(0, 8)}`;
        const dedupeKey = `inv:${req.targetRef.trim().toLowerCase()}:${req.riskArea}:unwired`;
        ctx.runStore.saveNeedsFollowUp({
          followUpId,
          kind: 'investigation',
          callerAgentId: ctx.agentId,
          targetRef: req.targetRef,
          riskArea: req.riskArea,
          hypothesis: req.hypothesis,
          evidenceRefs: req.evidenceRefs,
          priority: req.priority,
          reason: 'dispatch_disabled',
          dedupeKey,
          createdAt: new Date().toISOString(),
        });
        return {
          success: true,
          status: 'deferred',
          reason: 'dispatch_disabled',
          followUpId,
          dedupeKey,
          message: 'Dynamic dispatch gate is not active; saved to needs_follow_up.',
        };
      },
    },

    request_verification: {
      definition: {
        name: 'request_verification',
        description:
          'Propose a dynamic PoC verification task for a finding or concrete security hypothesis. Non-blocking: the Dispatch Gate handles deduplication, verifier concurrency limits, and live scheduling.',
        parameters: {
          type: 'object',
          properties: {
            findingId: {
              type: 'string',
              description: 'Optional existing finding ID (e.g. vuln-0001).',
            },
            targetRef: {
              type: 'string',
              description: 'Target entrypoint, file:line, or route to verify.',
            },
            hypothesis: {
              type: 'string',
              description: 'Specific falsifiable security hypothesis to prove or disprove dynamically.',
            },
            strategy: {
              type: 'string',
              enum: ['live_target', 'container_boot', 'harness_test'],
              description: 'Preferred dynamic verification strategy.',
            },
            expectedOutcome: {
              type: 'string',
              description: 'Observable result that confirms or refutes the hypothesis.',
            },
            priority: {
              type: 'string',
              enum: ['high', 'medium', 'low'],
              description: 'Optional dispatch priority.',
            },
          },
          required: ['targetRef', 'hypothesis', 'strategy', 'expectedOutcome'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const parsed = RequestVerificationArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            error: `Invalid request_verification arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          };
        }
        const req = parsed.data;
        if (ctx.onRequestVerification) {
          const receipt = ctx.onRequestVerification(req);
          return { success: true, ...receipt };
        }
        const followUpId = `fu-${crypto.randomUUID().slice(0, 8)}`;
        const dedupeKey = `ver:${(req.findingId ?? req.targetRef).trim().toLowerCase()}:${req.strategy}`;
        ctx.runStore.saveNeedsFollowUp({
          followUpId,
          kind: 'verification',
          callerAgentId: ctx.agentId,
          targetRef: req.targetRef,
          findingId: req.findingId,
          strategy: req.strategy,
          expectedOutcome: req.expectedOutcome,
          hypothesis: req.hypothesis,
          evidenceRefs: [],
          priority: req.priority ?? 'high',
          reason: 'dispatch_disabled',
          dedupeKey,
          createdAt: new Date().toISOString(),
        });
        return {
          success: true,
          status: 'deferred',
          reason: 'dispatch_disabled',
          followUpId,
          dedupeKey,
          message: 'Dynamic dispatch gate is not active; saved to needs_follow_up.',
        };
      },
    },
  };
}
