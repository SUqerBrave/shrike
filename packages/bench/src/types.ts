import {
  FindingCategorySchema,
  FindingSeveritySchema,
  FindingStateSchema,
} from '@shrike/schema';
import { z } from 'zod';

export const BenchmarkExpectedSchema = z.enum(['vulnerable', 'safe']);
export type BenchmarkExpected = z.infer<typeof BenchmarkExpectedSchema>;

export const BenchmarkSourceAdapterSchema = z.enum([
  'native',
  'xbow',
  'owasp-app',
  'git-pairs',
]);
export type BenchmarkSourceAdapter = z.infer<typeof BenchmarkSourceAdapterSchema>;

export const BenchmarkCaseSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  targetPath: z.string().min(1),
  expected: BenchmarkExpectedSchema,
  category: FindingCategorySchema,
  acceptedCategories: z.array(FindingCategorySchema).optional(),
  severity: FindingSeveritySchema.optional(),
  pairId: z.string().min(1).optional(),
  expectedFiles: z.array(z.string()).optional(),
  expectedSymbols: z.array(z.string()).optional(),
  cwe: z.string().optional(),
  tags: z.array(z.string()).optional(),
  briefPath: z.string().optional(),
  entryFilter: z.string().optional(),
  liveTargetUrl: z.string().optional(),
  bootPath: z.string().optional(),
  healthPath: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>;

export const BenchmarkSuiteSchema = z.object({
  suiteId: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  sourceAdapter: BenchmarkSourceAdapterSchema,
  description: z.string().optional(),
  cases: z.array(BenchmarkCaseSchema).min(1),
});
export type BenchmarkSuite = z.infer<typeof BenchmarkSuiteSchema>;

export const ObservedFindingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  category: FindingCategorySchema,
  severity: FindingSeveritySchema,
  state: FindingStateSchema,
  files: z.array(z.string()),
  symbols: z.array(z.string()),
  dynamicallyVerified: z.boolean().optional(),
  patchApproved: z.boolean().optional(),
});
export type ObservedFinding = z.infer<typeof ObservedFindingSchema>;

export const CaseVerdictSchema = z.enum(['TP', 'FP', 'TN', 'FN', 'ERROR']);
export type CaseVerdict = z.infer<typeof CaseVerdictSchema>;

export const CaseRunResultSchema = z.object({
  caseId: z.string().min(1),
  pairId: z.string().optional(),
  expected: BenchmarkExpectedSchema,
  category: FindingCategorySchema,
  verdict: CaseVerdictSchema,
  status: z.enum(['ok', 'error']),
  error: z.string().optional(),
  durationMs: z.number().nonnegative(),
  unitsAudited: z.number().int().nonnegative(),
  activeFindingCount: z.number().int().nonnegative(),
  ruledOutCount: z.number().int().nonnegative(),
  matchedFindingIds: z.array(z.string()),
  locationMatched: z.boolean(),
  symbolMatched: z.boolean(),
  dynamicallyVerified: z.boolean(),
  patchApproved: z.boolean(),
  costUsd: z.number().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  observedFindings: z.array(ObservedFindingSchema),
  runId: z.string().optional(),
});
export type CaseRunResult = z.infer<typeof CaseRunResultSchema>;

export const CategoryMetricsSchema = z.object({
  category: FindingCategorySchema,
  totalCases: z.number().int().nonnegative(),
  tp: z.number().int().nonnegative(),
  fp: z.number().int().nonnegative(),
  tn: z.number().int().nonnegative(),
  fn: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  tpr: z.number(),
  fpr: z.number(),
  precision: z.number(),
  f1: z.number(),
  youdenIndex: z.number(),
});
export type CategoryMetrics = z.infer<typeof CategoryMetricsSchema>;

export const RoleCostBreakdownSchema = z.object({
  role: z.string().min(1),
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  estimatedUsd: z.number().nonnegative(),
  billing: z.string(),
});
export type RoleCostBreakdown = z.infer<typeof RoleCostBreakdownSchema>;

export const CostAndLatencyMetricsSchema = z.object({
  totalDurationMs: z.number().nonnegative(),
  avgDurationMs: z.number().nonnegative(),
  totalUsd: z.number().nonnegative(),
  avgUsdPerCase: z.number().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  frontierTokens: z.number().int().nonnegative(),
  localTokens: z.number().int().nonnegative(),
  frontierTokenShare: z.number(),
  localTokenShare: z.number(),
  byRole: z.array(RoleCostBreakdownSchema),
});
export type CostAndLatencyMetrics = z.infer<typeof CostAndLatencyMetricsSchema>;

export const BenchmarkMetricsSchema = z.object({
  totalCases: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  tp: z.number().int().nonnegative(),
  fp: z.number().int().nonnegative(),
  tn: z.number().int().nonnegative(),
  fn: z.number().int().nonnegative(),
  tpr: z.number(),
  fpr: z.number(),
  precision: z.number(),
  f1: z.number(),
  youdenIndex: z.number(),
  pairTotal: z.number().int().nonnegative(),
  pairPassed: z.number().int().nonnegative(),
  pairAccuracy: z.number(),
  locationAccuracy: z.number(),
  dynamicVerifiedCount: z.number().int().nonnegative(),
  dynamicVerifiedRate: z.number(),
  patchApprovedCount: z.number().int().nonnegative(),
  patchApprovedRate: z.number(),
  byCategory: z.array(CategoryMetricsSchema),
  costAndLatency: CostAndLatencyMetricsSchema,
});
export type BenchmarkMetrics = z.infer<typeof BenchmarkMetricsSchema>;

export const BenchmarkRunEngineSchema = z.enum([
  'full',
  'static-baseline',
  'sarif-import',
  'custom',
]);
export type BenchmarkRunEngine = z.infer<typeof BenchmarkRunEngineSchema>;

export const BenchmarkRunResultSchema = z.object({
  schemaVersion: z.literal('1.0'),
  runId: z.string().min(1),
  label: z.string().min(1),
  suiteId: z.string().min(1),
  suiteName: z.string().min(1),
  engine: BenchmarkRunEngineSchema,
  mode: z.string().optional(),
  verifyMode: z.string().optional(),
  configSummary: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
  metrics: BenchmarkMetricsSchema,
  cases: z.array(CaseRunResultSchema),
});
export type BenchmarkRunResult = z.infer<typeof BenchmarkRunResultSchema>;

export const RunDeltaSchema = z.object({
  label: z.string().min(1),
  tprDelta: z.number(),
  fprDelta: z.number(),
  precisionDelta: z.number(),
  f1Delta: z.number(),
  youdenDelta: z.number(),
  pairAccuracyDelta: z.number(),
  avgDurationMsDelta: z.number(),
  totalUsdDelta: z.number(),
  costSavingsPct: z.number(),
  frontierTokenShareDelta: z.number(),
  localTokenShareDelta: z.number(),
});
export type RunDelta = z.infer<typeof RunDeltaSchema>;

export const CaseTransitionSchema = z.object({
  candidateLabel: z.string().min(1),
  caseId: z.string().min(1),
  pairId: z.string().optional(),
  category: FindingCategorySchema,
  expected: BenchmarkExpectedSchema,
  baselineVerdict: CaseVerdictSchema,
  candidateVerdict: CaseVerdictSchema,
});
export type CaseTransition = z.infer<typeof CaseTransitionSchema>;

export const CategoryMatrixRowSchema = z.object({
  category: FindingCategorySchema,
  totalCases: z.number().int().nonnegative(),
  perRun: z.record(z.string(), CategoryMetricsSchema),
});
export type CategoryMatrixRow = z.infer<typeof CategoryMatrixRowSchema>;

export const CaseMatrixRowSchema = z.object({
  caseId: z.string().min(1),
  pairId: z.string().optional(),
  expected: BenchmarkExpectedSchema,
  category: FindingCategorySchema,
  verdicts: z.record(z.string(), CaseVerdictSchema),
  durationsMs: z.record(z.string(), z.number()),
  costsUsd: z.record(z.string(), z.number()),
});
export type CaseMatrixRow = z.infer<typeof CaseMatrixRowSchema>;

export const RoutingComparisonRowSchema = z.object({
  label: z.string().min(1),
  frontierTokens: z.number().int().nonnegative(),
  localTokens: z.number().int().nonnegative(),
  frontierTokenShare: z.number(),
  localTokenShare: z.number(),
  totalUsd: z.number().nonnegative(),
  avgUsdPerCase: z.number().nonnegative(),
  byRole: z.array(RoleCostBreakdownSchema),
});
export type RoutingComparisonRow = z.infer<typeof RoutingComparisonRowSchema>;

export const ComparisonReportSchema = z.object({
  generatedAt: z.string(),
  suiteId: z.string().min(1),
  baselineLabel: z.string().min(1),
  runs: z.array(BenchmarkRunResultSchema).min(2),
  deltas: z.array(RunDeltaSchema),
  categoryMatrix: z.array(CategoryMatrixRowSchema),
  caseMatrix: z.array(CaseMatrixRowSchema),
  improvements: z.array(CaseTransitionSchema),
  regressions: z.array(CaseTransitionSchema),
  routingComparison: z.array(RoutingComparisonRowSchema),
});
export type ComparisonReport = z.infer<typeof ComparisonReportSchema>;
