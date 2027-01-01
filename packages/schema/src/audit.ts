import { z } from 'zod';

export const CertaintySchema = z.enum(['inferred', 'verified']);
export type Certainty = z.infer<typeof CertaintySchema>;

export const CodeLocationRoleSchema = z.enum([
  'entry',
  'middleware',
  'control',
  'sink',
  'schema',
]);
export type CodeLocationRole = z.infer<typeof CodeLocationRoleSchema>;

export const CodeLocationSchema = z.object({
  file: z
    .string()
    .min(1)
    .refine(
      (p) => !p.startsWith('/') && !p.includes('..'),
      'file path must be relative and must not contain ".."',
    ),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  symbol: z.string().min(1),
  role: CodeLocationRoleSchema,
  snippet: z.string().min(1),
});
export type CodeLocation = z.infer<typeof CodeLocationSchema>;

export const AuditBriefRoleSchema = z.object({
  role: z.string().min(1),
  allowedActions: z.array(z.string()),
  scopeConstraint: z.string(),
  certainty: CertaintySchema,
});

export const AuditBriefBoundarySchema = z.object({
  source: z.string().min(1),
  trustLevel: z.enum(['trusted', 'untrusted', 'conditional']),
  enforcement: z.string(),
  certainty: CertaintySchema,
});

export const AuditBriefProtectionSchema = z.object({
  category: z.enum([
    'db_isolation',
    'auth_middleware',
    'gateway',
    'csrf',
    'lock',
    'other',
  ]),
  description: z.string().min(1),
  certainty: CertaintySchema,
});

export const AuditBriefSchema = z.object({
  moduleOverview: z.string().min(1),
  rolesAndPermissions: z.array(AuditBriefRoleSchema),
  trustBoundaries: z.array(AuditBriefBoundarySchema),
  knownProtections: z.array(AuditBriefProtectionSchema),
  mermaidDiagram: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type AuditBrief = z.infer<typeof AuditBriefSchema>;

export const AuditBriefAmendmentSchema = z.object({
  id: z.string().min(1),
  section: z.enum([
    'rolesAndPermissions',
    'trustBoundaries',
    'knownProtections',
    'moduleOverview',
  ]),
  previousClaim: z.string().optional(),
  correction: z.string().min(1),
  evidenceLocation: z.string().min(1),
  authorAgent: z.string().optional(),
  createdAt: z.string(),
});
export type AuditBriefAmendment = z.infer<typeof AuditBriefAmendmentSchema>;

export const StaticSignalSchema = z.object({
  id: z.string().min(1),
  scanner: z.enum(['shrike-indexer', 'opengrep', 'ast-grep', 'gitleaks', 'trivy']),
  ruleId: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
  message: z.string().min(1),
  file: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  snippet: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type StaticSignal = z.infer<typeof StaticSignalSchema>;

export const DependencyVulnerabilitySchema = z.object({
  cve: z.string().min(1),
  packageName: z.string().min(1),
  ecosystem: z.string().min(1),
  manifestPath: z.string().min(1),
  installedVersion: z.string().min(1),
  fixedVersion: z.string().optional(),
  advisoryCvss: z.number().min(0).max(10).optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
  title: z.string().optional(),
});
export type DependencyVulnerability = z.infer<typeof DependencyVulnerabilitySchema>;

export const DependencyMetadataSchema = z.object({
  cve: z.string().regex(/^CVE-\d{4}-\d{4,}$/, 'Invalid CVE format (expected CVE-YYYY-NNNN+)'),
  packageName: z.string().min(1),
  ecosystem: z.string().min(1),
  manifestPath: z.string().min(1),
  installedVersion: z.string().min(1),
  fixedVersion: z.string().optional(),
  advisoryCvss: z.number().min(0).max(10).optional(),
  reachable: z.boolean(),
  reachabilityEvidence: z.string().min(1),
});
export type DependencyMetadata = z.infer<typeof DependencyMetadataSchema>;

export const AuditUnitSiblingSchema = z.object({
  resource: z.string().min(1),
  file: z.string().min(1),
  line: z.number().int().positive(),
  symbol: z.string().min(1),
  operation: z.string().min(1),
});
export type AuditUnitSibling = z.infer<typeof AuditUnitSiblingSchema>;

export const AuditUnitSchema = z.object({
  unitId: z.string().min(1),
  title: z.string().min(1),
  language: z.string().min(1),
  entry: CodeLocationSchema,
  middlewares: z.array(CodeLocationSchema),
  callees: z.array(CodeLocationSchema),
  sinks: z.array(CodeLocationSchema),
  siblings: z.array(AuditUnitSiblingSchema),
  riskHints: z.array(z.string()).default([]),
});
export type AuditUnit = z.infer<typeof AuditUnitSchema>;

export const CoverageOutcomeSchema = z.enum([
  'reported',
  'no_issue_found',
  'ruled_out',
  'not_applicable',
  'needs_follow_up',
]);
export type CoverageOutcome = z.infer<typeof CoverageOutcomeSchema>;

export const CoverageRiskAreaSchema = z.enum([
  'business_logic',
  'authnz',
  'race_condition',
  'injection',
  'ssrf',
  'path_traversal',
  'deserialization',
  'dependency_cve',
  'other',
]);
export type CoverageRiskArea = z.infer<typeof CoverageRiskAreaSchema>;

export const CoverageHistoryItemSchema = z.object({
  outcome: CoverageOutcomeSchema,
  evidence: z.string(),
  agentName: z.string().optional(),
  recordedAt: z.string(),
});

export const CoverageEntrySchema = z.object({
  entryId: z.string().min(1),
  surface: z.string().min(1),
  riskArea: CoverageRiskAreaSchema,
  outcome: CoverageOutcomeSchema,
  evidence: z.string(),
  agentName: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  history: z.array(CoverageHistoryItemSchema).default([]),
  source: z.enum(['agent_reported', 'machine_observed']).default('agent_reported'),
});
export type CoverageEntry = z.infer<typeof CoverageEntrySchema>;

export const FindingStateSchema = z.enum([
  'Candidate',
  'RuledOut',
  'NeedsConfirmation',
  'StaticConfirmed',
  'QueuedForPoC',
  'DynamicallyVerified',
  'StaticOnlyConfirmed',
  'PatchDrafted',
  'PatchApproved',
  'PatchWithheld',
]);
export type FindingState = z.infer<typeof FindingStateSchema>;

export const FindingCategorySchema = z.enum([
  'business_logic',
  'authnz',
  'race_condition',
  'injection',
  'ssrf',
  'path_traversal',
  'deserialization',
  'dependency_cve',
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const FindingSeveritySchema = z.enum(['high', 'medium']);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const VerificationHintSchema = z.object({
  hypothesisAssertion: z.string().min(1),
  expectedInvariant: z.string().min(1),
  entryHint: z
    .object({
      method: z.string().min(1),
      path: z.string().min(1),
    })
    .optional(),
});

export const FindingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  severity: FindingSeveritySchema,
  category: FindingCategorySchema,
  state: FindingStateSchema,
  confidence: z.enum(['high', 'medium', 'low']),
  callChain: z.array(CodeLocationSchema).min(1),
  rootCause: z.string().min(1),
  counterevidenceChecked: z.string().min(1),
  preconditionsToVerify: z.array(z.string()),
  businessImpact: z.string().min(1),
  remediationAdvice: z.string().min(1),
  suggestedPatchSnippet: z.string().optional(),
  verificationHint: VerificationHintSchema.optional(),
  verificationSummary: z.string().optional(),
  chainedFromIds: z.array(z.string()).optional(),
  attackChainNote: z.string().optional(),
  cvssScore: z.number().min(0).max(10).optional(),
  cvssVector: z.string().optional(),
  exchangeIds: z.array(z.string()).optional(),
  dependencyMetadata: DependencyMetadataSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const PreconditionSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  relatedFindingIds: z.array(z.string()).default([]),
  relatedSurface: z.string().min(1),
  status: z.enum(['pending', 'protected', 'unprotected']).default('pending'),
  defaultAssumption: z.enum(['unprotected', 'protected', 'unknown']).default('unknown'),
  evidence: z.string().optional(),
  updatedAt: z.string(),
});
export type Precondition = z.infer<typeof PreconditionSchema>;

export const VerificationModeSchema = z.enum([
  'live_target',
  'container_boot',
  'harness_test',
]);
export type VerificationMode = z.infer<typeof VerificationModeSchema>;

export const VerificationTicketSchema = z.object({
  ticketId: z.string().min(1),
  findingId: z.string().min(1),
  category: FindingCategorySchema,
  verificationMode: VerificationModeSchema,
  targetBaseUrl: z.string().url().optional(),
  entryHint: z.object({
    method: z.string().min(1),
    path: z.string().min(1),
    file: z.string().min(1),
    line: z.number().int().positive(),
  }),
  callChainSummary: z.array(z.string()).min(1),
  hypothesisAssertion: z.string().min(1),
  expectedInvariant: z.string().min(1),
  testAccountsRef: z.array(z.string()).default([]),
  constraints: z.object({
    timeoutSec: z.number().positive(),
    maxConcurrency: z.number().int().positive(),
    readonlyRepoPath: z.string().min(1),
    workDir: z.string().min(1),
  }),
});
export type VerificationTicket = z.infer<typeof VerificationTicketSchema>;

export const VerificationOutcomeSchema = z.enum([
  'verified_reproducible',
  'blocked_by_control',
  'env_blocked',
]);
export type VerificationOutcome = z.infer<typeof VerificationOutcomeSchema>;

export const VerificationResultSchema = z.object({
  ticketId: z.string().min(1),
  findingId: z.string().min(1),
  outcome: VerificationOutcomeSchema,
  modeUsed: VerificationModeSchema,
  exchangeIds: z.array(z.string()).default([]),
  summaryForFrontier: z.string().min(1),
  controlObserved: z.string().nullable().default(null),
  stateDiffSummary: z
    .object({
      before: z.record(z.string(), z.unknown()),
      after: z.record(z.string(), z.unknown()),
    })
    .optional(),
  regressionAssertion: z.string().optional(),
  artifactPaths: z.array(z.string()).default([]),
});
export type VerificationResult = z.infer<typeof VerificationResultSchema>;

export const PatchReviewSchema = z.object({
  findingId: z.string().min(1),
  diffSha256: z.string().min(1),
  decision: z.enum(['approve', 'withhold']),
  reason: z.string().min(1),
  scope: z.string().min(1),
  reviewerModel: z.string().min(1),
  checks: z
    .array(
      z.object({
        command: z.string().min(1),
        status: z.enum(['passed', 'failed', 'not_run']),
        detail: z.string().optional(),
      }),
    )
    .default([]),
  reviewedAt: z.string(),
});
export type PatchReview = z.infer<typeof PatchReviewSchema>;

export const TargetGitRevisionSchema = z.object({
  commit: z.string().min(1),
  branch: z.string().optional(),
  dirty: z.boolean(),
});
export type TargetGitRevision = z.infer<typeof TargetGitRevisionSchema>;

export const RunMetadataSchema = z.object({
  runId: z.string().min(1),
  targets: z.array(z.string()).min(1),
  mode: z.enum(['quick', 'standard', 'deep']),
  verifyMode: z.enum(['auto', 'dynamic', 'static-only']),
  scopeMode: z.enum(['auto', 'diff', 'full']),
  status: z.enum(['running', 'paused', 'cancelled', 'completed', 'partial', 'failed']),
  formats: z.array(z.enum(['md', 'json', 'sarif'])).optional(),
  workers: z.object({
    total: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    unfinished: z.array(z.string()),
  }).optional(),
  pauseReason: z.string().optional(),
  reportVersion: z.number().int().positive().optional(),
  gitRevision: TargetGitRevisionSchema.optional(),
  configSnapshot: z.record(z.string(), z.unknown()).optional(),
  llmAttempts: z.number().int().nonnegative().optional(),
  spentUsd: z.number().nonnegative().optional(),
  maxBudgetUsd: z.number().positive().nullable().optional(),
  nonInteractive: z.boolean().optional(),
  failOn: FindingSeveritySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RunMetadata = z.infer<typeof RunMetadataSchema>;
