import { z } from 'zod';
import { runNativeComplianceGuard, runNativeFactGuard } from '@shrike/native';
import {
  CodeLocationSchema,
  DependencyMetadataSchema,
  FindingCategorySchema,
  FindingSeveritySchema,
  VerificationHintSchema,
  type Finding,
  type Precondition,
} from '@shrike/schema';
import { checkDependencyDuplicate, checkFindingDuplicate } from './dedupe';
import type { RegisteredTool } from './tools';

const SubmitFindingArgsSchema = z.object({
  title: z.string().min(1),
  severity: FindingSeveritySchema,
  category: FindingCategorySchema,
  callChain: z.array(CodeLocationSchema).min(1),
  rootCause: z.string().min(1),
  counterevidenceChecked: z.string().min(1),
  preconditionsToVerify: z.array(z.string()).default([]),
  businessImpact: z.string().min(1),
  remediationAdvice: z.string().min(1),
  suggestedPatchSnippet: z.string().optional(),
  verificationHint: VerificationHintSchema.optional(),
});

const SubmitDependencyFindingArgsSchema = z.object({
  title: z.string().min(1),
  severity: FindingSeveritySchema,
  dependencyMetadata: DependencyMetadataSchema,
  rootCause: z.string().min(1),
  businessImpact: z.string().min(1),
  remediationAdvice: z.string().min(1),
});

const UpdateFindingArgsSchema = z.object({
  findingId: z.string().min(1),
  title: z.string().min(1).optional(),
  severity: FindingSeveritySchema.optional(),
  confidence: z.enum(['high', 'medium', 'low']).optional(),
  rootCause: z.string().min(1).optional(),
  businessImpact: z.string().min(1).optional(),
  counterevidenceChecked: z.string().min(1).optional(),
  remediationAdvice: z.string().min(1).optional(),
  suggestedPatchSnippet: z.string().optional(),
  verificationSummary: z.string().optional(),
  chainedFromIds: z.array(z.string().min(1)).optional(),
  attackChainNote: z.string().min(1).optional(),
  cvssScore: z.number().min(0).max(10).optional(),
  cvssVector: z.string().min(1).optional(),
  exchangeIds: z.array(z.string().min(1)).optional(),
});

const RegisterPreconditionArgsSchema = z.object({
  statement: z.string().min(1),
  relatedFindingIds: z.array(z.string()).default([]),
  relatedSurface: z.string().min(1),
  defaultAssumption: z.enum(['unprotected', 'protected', 'unknown']).default('unknown'),
});

export function createFindingTools(): Record<string, RegisteredTool> {
  return {
    register_precondition: {
      definition: {
        name: 'register_precondition',
        description: 'Register an external precondition requiring human confirmation.',
        parameters: {
          type: 'object',
          properties: {
            statement: { type: 'string' },
            relatedFindingIds: { type: 'array', items: { type: 'string' } },
            relatedSurface: { type: 'string' },
            defaultAssumption: { type: 'string', enum: ['unprotected', 'protected', 'unknown'] },
          },
          required: ['statement', 'relatedSurface'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = RegisterPreconditionArgsSchema.parse(rawArgs);
        const existing = ctx.runStore
          .listPreconditions()
          .find((p) => p.statement.trim().toLowerCase() === args.statement.trim().toLowerCase());
        const now = new Date().toISOString();
        if (existing) {
          const mergedIds = [...new Set([...existing.relatedFindingIds, ...args.relatedFindingIds])];
          const updated: Precondition = {
            ...existing,
            relatedFindingIds: mergedIds,
            updatedAt: now,
          };
          ctx.runStore.savePrecondition(updated);
          return { success: true, deduplicated: true, precondition: updated };
        }
        const nextNum = ctx.runStore.listPreconditions().length + 1;
        const item: Precondition = {
          id: `pre-${String(nextNum).padStart(3, '0')}`,
          statement: args.statement,
          relatedFindingIds: args.relatedFindingIds,
          relatedSurface: args.relatedSurface,
          status: 'pending',
          defaultAssumption: args.defaultAssumption,
          updatedAt: now,
        };
        ctx.runStore.savePrecondition(item);
        return { success: true, precondition: item };
      },
    },

    submit_finding: {
      definition: {
        name: 'submit_finding',
        description:
          'Submit a validated defensive finding. Automatically runs Rust Fact Guard (file:line & snippet), Compliance Guard (no exploit payloads, secret redaction), and semantic deduplication.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            severity: { type: 'string', enum: ['high', 'medium'] },
            category: {
              type: 'string',
              enum: [
                'business_logic',
                'authnz',
                'race_condition',
                'injection',
                'ssrf',
                'path_traversal',
                'deserialization',
                'dependency_cve',
              ],
            },
            callChain: {
              type: 'array',
              minItems: 1,
              description: 'Ordered cross-file call chain verified from real source lines.',
              items: {
                type: 'object',
                properties: {
                  file: { type: 'string', description: 'Relative POSIX path inside repository (no leading slash or ..).' },
                  startLine: { type: 'integer', minimum: 1, description: '1-indexed start line number.' },
                  endLine: { type: 'integer', minimum: 1, description: '1-indexed end line number.' },
                  symbol: { type: 'string', description: 'Function, route, or method name.' },
                  role: {
                    type: 'string',
                    enum: ['entry', 'middleware', 'control', 'sink', 'schema'],
                    description: 'Node role in the call chain.',
                  },
                  snippet: { type: 'string', description: 'Exact source text from startLine..endLine.' },
                },
                required: ['file', 'startLine', 'endLine', 'symbol', 'role', 'snippet'],
              },
            },
            rootCause: { type: 'string' },
            counterevidenceChecked: { type: 'string' },
            preconditionsToVerify: { type: 'array', items: { type: 'string' } },
            businessImpact: { type: 'string' },
            remediationAdvice: { type: 'string' },
            suggestedPatchSnippet: { type: 'string' },
            verificationHint: {
              type: 'object',
              properties: {
                hypothesisAssertion: { type: 'string' },
                expectedInvariant: { type: 'string' },
                entryHint: {
                  type: 'object',
                  properties: {
                    method: { type: 'string' },
                    path: { type: 'string' },
                  },
                  required: ['method', 'path'],
                },
              },
              required: ['hypothesisAssertion', 'expectedInvariant'],
            },
          },
          required: [
            'title',
            'severity',
            'category',
            'callChain',
            'rootCause',
            'counterevidenceChecked',
            'businessImpact',
            'remediationAdvice',
          ],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = SubmitFindingArgsSchema.parse(rawArgs);

        const fact = await runNativeFactGuard(ctx.repoRoot, args.callChain);
        if (!fact.ok) {
          return {
            success: false,
            stage: 'fact_guard',
            error: 'Fact Guard rejected one or more code locations. Verify real file paths, line numbers, and snippets with read_file before re-submitting.',
            guardErrors: fact.issues,
          };
        }

        const complianceFields: Record<string, string> = {
          rootCause: args.rootCause,
          businessImpact: args.businessImpact,
          remediationAdvice: args.remediationAdvice,
          ...(args.suggestedPatchSnippet ? { suggestedPatchSnippet: args.suggestedPatchSnippet } : {}),
        };
        const comp = await runNativeComplianceGuard(complianceFields);
        if (!comp.ok) {
          return {
            success: false,
            stage: 'compliance_guard',
            error: 'Compliance Guard blocked offensive/exploit content. Re-submit strictly in defensive analysis terms without exploit payloads.',
            blockedPatterns: comp.blockedPatterns,
          };
        }

        const existing = ctx.runStore.listFindings();
        const dedupe = await checkFindingDuplicate(
          {
            title: args.title,
            category: args.category,
            callChain: args.callChain,
            rootCause: comp.redactedFields.rootCause ?? args.rootCause,
          },
          existing,
          { router: ctx.router, beforeAttempt: ctx.beforeLlmAttempt },
        );
        if (dedupe.isDuplicate) {
          return {
            success: true,
            duplicate: true,
            duplicateId: dedupe.duplicateId,
            reason: dedupe.reason,
            method: dedupe.method,
          };
        }

        const id = `vuln-${String(existing.length + 1).padStart(4, '0')}`;
        const now = new Date().toISOString();
        const needsConfirm = args.preconditionsToVerify.length > 0;
        const finding: Finding = {
          id,
          title: args.title,
          severity: args.severity,
          category: args.category,
          state: needsConfirm ? 'NeedsConfirmation' : 'StaticConfirmed',
          confidence: needsConfirm ? 'low' : 'medium',
          callChain: args.callChain,
          rootCause: comp.redactedFields.rootCause ?? args.rootCause,
          counterevidenceChecked: args.counterevidenceChecked,
          preconditionsToVerify: args.preconditionsToVerify,
          businessImpact: comp.redactedFields.businessImpact ?? args.businessImpact,
          remediationAdvice: comp.redactedFields.remediationAdvice ?? args.remediationAdvice,
          suggestedPatchSnippet: comp.redactedFields.suggestedPatchSnippet ?? args.suggestedPatchSnippet,
          verificationHint: args.verificationHint,
          createdAt: now,
          updatedAt: now,
        };
        ctx.runStore.saveFinding(finding);

        const surface = args.callChain[0]
          ? `${args.callChain[0].file}:${args.callChain[0].symbol}`
          : args.title;
        for (const stmt of args.preconditionsToVerify) {
          const allPre = ctx.runStore.listPreconditions();
          const hit = allPre.find((p) => p.statement.trim().toLowerCase() === stmt.trim().toLowerCase());
          if (hit) {
            ctx.runStore.savePrecondition({
              ...hit,
              relatedFindingIds: [...new Set([...hit.relatedFindingIds, id])],
              updatedAt: now,
            });
          } else {
            ctx.runStore.savePrecondition({
              id: `pre-${String(allPre.length + 1).padStart(3, '0')}`,
              statement: stmt,
              relatedFindingIds: [id],
              relatedSurface: surface,
              status: 'pending',
              defaultAssumption: 'unknown',
              updatedAt: now,
            });
          }
        }

        ctx.runStore.recordCoverage({
          surface,
          riskArea: args.category,
          outcome: 'reported',
          evidence: `Filed ${id} (${args.severity}): ${args.title}`,
          agentName: ctx.agentName,
        });

        let verificationDispatch;
        const autoVerifyStatic =
          (finding.state === 'StaticConfirmed' || finding.state === 'QueuedForPoC') &&
          ctx.autoVerifyStaticConfirmed !== false;
        const autoVerifyHighValue =
          finding.state === 'NeedsConfirmation' &&
          ctx.autoVerifyHighValueNeedsConfirmation !== false &&
          (finding.severity === 'high' || Boolean(finding.verificationHint));
        if ((autoVerifyStatic || autoVerifyHighValue) && ctx.onRequestVerification) {
          verificationDispatch = ctx.onRequestVerification({
            findingId: finding.id,
            targetRef: surface,
            hypothesis: finding.verificationHint?.hypothesisAssertion ?? finding.rootCause,
            strategy: ctx.defaultVerificationStrategy ?? 'harness_test',
            expectedOutcome:
              finding.verificationHint?.expectedInvariant ??
              'Observe concrete security invariant violation with recorded proxy exchanges.',
            priority: finding.severity === 'high' ? 'high' : 'medium',
          });
        }

        return {
          success: true,
          duplicate: false,
          findingId: id,
          state: finding.state,
          secretsRedacted: comp.secretsFound.length,
          ...(verificationDispatch ? { verificationDispatch } : {}),
        };
      },
    },

    submit_dependency_finding: {
      definition: {
        name: 'submit_dependency_finding',
        description: 'Submit a contextualized SCA dependency CVE finding with reachability evidence (deduplicated by CVE + package + ecosystem + manifestPath).',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            severity: { type: 'string', enum: ['high', 'medium'] },
            dependencyMetadata: { type: 'object' },
            rootCause: { type: 'string' },
            businessImpact: { type: 'string' },
            remediationAdvice: { type: 'string' },
          },
          required: ['title', 'severity', 'dependencyMetadata', 'rootCause', 'businessImpact', 'remediationAdvice'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const parsed = SubmitDependencyFindingArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            error: `Invalid dependency finding: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          };
        }
        const args = parsed.data;
        const existing = ctx.runStore.listFindings();
        const dup = checkDependencyDuplicate(args.dependencyMetadata, existing);
        if (dup) {
          return {
            success: true,
            duplicate: true,
            duplicateId: dup.duplicateId,
            reason: dup.reason,
            method: dup.method,
          };
        }

        const id = `vuln-${String(existing.length + 1).padStart(4, '0')}`;
        const now = new Date().toISOString();
        const finding: Finding = {
          id,
          title: args.title,
          severity: args.severity,
          category: 'dependency_cve',
          state: 'StaticConfirmed',
          confidence: args.dependencyMetadata.reachable ? 'high' : 'medium',
          callChain: [
            {
              file: args.dependencyMetadata.manifestPath,
              startLine: 1,
              endLine: 1,
              symbol: `${args.dependencyMetadata.packageName}@${args.dependencyMetadata.installedVersion}`,
              role: 'schema',
              snippet: `${args.dependencyMetadata.cve}: ${args.dependencyMetadata.packageName}@${args.dependencyMetadata.installedVersion}`,
            },
          ],
          rootCause: args.rootCause,
          counterevidenceChecked: args.dependencyMetadata.reachabilityEvidence,
          preconditionsToVerify: [],
          businessImpact: args.businessImpact,
          remediationAdvice: args.remediationAdvice,
          dependencyMetadata: args.dependencyMetadata,
          createdAt: now,
          updatedAt: now,
        };
        ctx.runStore.saveFinding(finding);
        ctx.runStore.recordCoverage({
          surface: `${args.dependencyMetadata.manifestPath}:${args.dependencyMetadata.packageName}`,
          riskArea: 'dependency_cve',
          outcome: 'reported',
          evidence: `Filed ${id} (${args.dependencyMetadata.cve}, reachable=${args.dependencyMetadata.reachable})`,
          agentName: ctx.agentName,
        });
        return { success: true, duplicate: false, findingId: id, state: finding.state };
      },
    },

    update_finding: {
      definition: {
        name: 'update_finding',
        description:
          'Update an existing finding in place: chain related prerequisite findings, upgrade severity/confidence/CVSS, and attach proxy exchange IDs or verification summaries.',
        parameters: {
          type: 'object',
          properties: {
            findingId: { type: 'string' },
            title: { type: 'string' },
            severity: { type: 'string', enum: ['high', 'medium'] },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            rootCause: { type: 'string' },
            businessImpact: { type: 'string' },
            counterevidenceChecked: { type: 'string' },
            remediationAdvice: { type: 'string' },
            suggestedPatchSnippet: { type: 'string' },
            verificationSummary: { type: 'string' },
            chainedFromIds: { type: 'array', items: { type: 'string' } },
            attackChainNote: { type: 'string' },
            cvssScore: { type: 'number', minimum: 0, maximum: 10 },
            cvssVector: { type: 'string' },
            exchangeIds: { type: 'array', items: { type: 'string' } },
          },
          required: ['findingId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const args = UpdateFindingArgsSchema.parse(rawArgs);
        const current = ctx.runStore.getFinding(args.findingId);
        if (!current) return { success: false, error: `Finding "${args.findingId}" not found` };
        const mergedChains = args.chainedFromIds
          ? Array.from(new Set([...(current.chainedFromIds ?? []), ...args.chainedFromIds.filter((id) => id !== current.id)]))
          : current.chainedFromIds;
        const mergedExchanges = args.exchangeIds
          ? Array.from(new Set([...(current.exchangeIds ?? []), ...args.exchangeIds]))
          : current.exchangeIds;
        const updated: Finding = {
          ...current,
          title: args.title ?? current.title,
          severity: args.severity ?? current.severity,
          confidence: args.confidence ?? current.confidence,
          rootCause: args.rootCause ?? current.rootCause,
          businessImpact: args.businessImpact ?? current.businessImpact,
          counterevidenceChecked: args.counterevidenceChecked ?? current.counterevidenceChecked,
          remediationAdvice: args.remediationAdvice ?? current.remediationAdvice,
          suggestedPatchSnippet: args.suggestedPatchSnippet ?? current.suggestedPatchSnippet,
          verificationSummary: args.verificationSummary ?? current.verificationSummary,
          chainedFromIds: mergedChains,
          attackChainNote: args.attackChainNote ?? current.attackChainNote,
          cvssScore: args.cvssScore ?? current.cvssScore,
          cvssVector: args.cvssVector ?? current.cvssVector,
          exchangeIds: mergedExchanges,
          updatedAt: new Date().toISOString(),
        };
        ctx.runStore.saveFinding(updated);
        return { success: true, finding: updated };
      },
    },

    list_findings: {
      definition: {
        name: 'list_findings',
        description: 'List findings recorded in this run.',
        parameters: { type: 'object', properties: {} },
      },
      handler: async (ctx) => {
        const findings = ctx.runStore.listFindings();
        return { success: true, count: findings.length, findings };
      },
    },

    get_finding: {
      definition: {
        name: 'get_finding',
        description: 'Read a single finding by id.',
        parameters: {
          type: 'object',
          properties: { findingId: { type: 'string' } },
          required: ['findingId'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const finding = ctx.runStore.getFinding(String(rawArgs.findingId ?? ''));
        if (!finding) return { success: false, error: 'Finding not found' };
        return { success: true, finding };
      },
    },
  };
}
