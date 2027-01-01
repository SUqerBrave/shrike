import { z } from 'zod';

export const PolicyZoneNameSchema = z.enum([
  'defensive_frontier',
  'sandbox_verifier',
  'fast_utility',
]);
export type PolicyZone = z.infer<typeof PolicyZoneNameSchema>;

export const ModelRoleNameSchema = z.enum([
  'brief_architect',
  'sast_triage',
  'auditor_deep',
  'poc_verifier',
  'patch_author',
  'patch_reviewer',
  'smol',
]);
export type ModelRole = z.infer<typeof ModelRoleNameSchema>;

export const ALL_MODEL_ROLES: readonly ModelRole[] = [
  'brief_architect',
  'sast_triage',
  'auditor_deep',
  'poc_verifier',
  'patch_author',
  'patch_reviewer',
  'smol',
] as const;

export const RuntimeKindSchema = z.enum([
  'harness_acp',
  'harness_jsonrpc',
  'direct_api',
  'openai_compat',
]);
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>;

export const BillingKindSchema = z.enum([
  'subscription',
  'metered_usd',
  'self_hosted',
]);
export type BillingKind = z.infer<typeof BillingKindSchema>;

export const EffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);
export type EffortLevel = z.infer<typeof EffortSchema>;

export const ProviderCapabilitiesSchema = z.object({
  replayReasoningContent: z.boolean().optional(),
  strictToolSchema: z.boolean().optional(),
  rewriteToolCallIds: z.boolean().optional(),
  repairMalformedToolJson: z.boolean().optional(),
  maxToolCallsPerTurn: z.number().int().positive().optional(),
  firstEventTimeoutSec: z.number().positive().optional(),
  streamIdleTimeoutSec: z.number().positive().optional(),
  totalTimeoutSec: z.number().positive().optional(),
  disableStreamingFallback: z.boolean().optional(),
  maxToolOutputLines: z.number().int().positive().optional(),
  maxToolOutputBytes: z.number().int().positive().optional(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const ProviderConfigSchema = z.object({
  runtime: RuntimeKindSchema,
  rateLimitGroup: z.string().trim().min(1).optional(),
  adapter: z.enum(['anthropic', 'openai', 'gemini']).optional(),
  command: z.string().min(1).optional(),
  defaultArgs: z.array(z.string()).optional(),
  baseUrl: z.string().url().optional(),
  apiKeyEnv: z.string().min(1).optional(),
  policyZone: PolicyZoneNameSchema,
  billing: BillingKindSchema,
  promptCaching: z.boolean().optional(),
  timeoutSec: z.number().positive().optional(),
  capabilities: ProviderCapabilitiesSchema.optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const PolicyZoneRuleSchema = z.object({
  allowCloudProviders: z.boolean(),
  allowRawExploitPayloads: z.boolean().optional(),
  onAllUnavailable: z.enum(['downgrade_static_only', 'pause_run']).optional(),
});

export const PolicyZonesSchema = z.object({
  strictZoneIsolation: z.boolean().default(true),
  defensive_frontier: PolicyZoneRuleSchema,
  sandbox_verifier: PolicyZoneRuleSchema,
  fast_utility: PolicyZoneRuleSchema,
});
export type PolicyZonesConfig = z.infer<typeof PolicyZonesSchema>;

export const ModelRefSchema = z
  .string()
  .min(3)
  .refine((v) => {
    const idx = v.indexOf('/');
    return idx > 0 && idx < v.length - 1;
  }, 'Model reference must be formatted as "<providerId>/<modelId>"');

export const ModelRoleConfigSchema = z.object({
  primary: ModelRefSchema,
  effort: EffortSchema,
  policyZone: PolicyZoneNameSchema,
});
export type ModelRoleConfig = z.infer<typeof ModelRoleConfigSchema>;

export const RetryConfigSchema = z.object({
  maxAttemptsPerModel: z.number().int().positive().default(3),
  backoffBaseMs: z.number().int().nonnegative().default(1000),
  backoffMaxMs: z.number().int().positive().default(15000),
  maxWaitMs: z.number().int().nonnegative().default(300000),
  pauseOnQuotaExhausted: z.boolean().default(true),
  fallbackChains: z.record(z.string(), z.array(ModelRefSchema)).default({}),
});
export type RetryConfig = z.infer<typeof RetryConfigSchema>;

export const AdaptiveRateSchema = z.object({
  initialRequestsPerMinute: z.number().int().positive().default(30),
  minRequestsPerMinute: z.number().int().positive().default(5),
  increaseStep: z.number().int().positive().default(5),
  decreaseFactor: z.number().gt(0).lt(1).default(0.5),
  recoveryIntervalSec: z.number().int().positive().default(30),
});

export const RateLimitSchema = z.object({
  mode: z.enum(['off', 'fixed', 'adaptive']).default('fixed'),
  requestsPerMinute: z.number().int().positive().default(60),
  tokensPerMinute: z.number().int().positive().optional(),
  burst: z.number().int().positive().default(1),
});
export type RateLimit = z.infer<typeof RateLimitSchema>;

export const RequestLimitsConfigSchema = z.object({
  rateLimits: z.record(z.string().min(1), RateLimitSchema).default({}),
  adaptive: AdaptiveRateSchema.default({}),
  maxQueueWaitMs: z.number().int().nonnegative().default(120000),
  maxInFlightRequests: z.record(z.string().min(1), z.number().int().positive()).default({}),
});
export type RequestLimitsConfig = z.infer<typeof RequestLimitsConfigSchema>;

export const StaticEngineConfigSchema = z.object({
  useNativeIndexer: z.boolean().default(true),
  maxCallChainDepth: z.number().int().positive().default(6),
  scanners: z
    .object({
      opengrep: z.boolean().default(true),
      astGrep: z.boolean().default(true),
      gitleaks: z.boolean().default(true),
      trivyFs: z.boolean().default(true),
    })
    .default({}),
  ignoreGlobs: z.array(z.string()).default([]),
});
export type StaticEngineConfig = z.infer<typeof StaticEngineConfigSchema>;

export const SandboxConfigSchema = z.object({
  backend: z.enum(['docker']).default('docker'),
  image: z.string().min(1),
  browserImage: z.string().min(1).optional(),
  enableBrowser: z.boolean().default(false),
  requiredProtocolLabel: z.string().min(1).default('v1'),
  verifyMode: z.enum(['auto', 'dynamic', 'static-only']).default('auto'),
  preferredDynamicStrategy: z
    .array(z.enum(['live_target', 'container_boot', 'harness_test']))
    .default(['live_target', 'container_boot', 'harness_test']),
  deferredBringUp: z.boolean().default(true),
  mountSourceReadOnly: z.boolean().default(true),
  proxy: z
    .object({
      enabled: z.boolean().default(true),
      listenPort: z.number().int().positive().default(48080),
      controlPort: z.number().int().positive().default(48081),
      redactHeaders: z.array(z.string()).default([]),
    })
    .default({}),
  raceBurst: z
    .object({
      defaultMode: z.enum(['h1_last_byte', 'h2_single_packet']).default('h1_last_byte'),
      maxConcurrency: z.number().int().positive().default(30),
    })
    .default({}),
  resources: z
    .object({
      memLimit: z.string().optional(),
      cpus: z.number().positive().optional(),
      pidsLimit: z.number().int().positive().optional(),
      shmSize: z.string().optional(),
      logMaxSize: z.string().optional(),
      logMaxFile: z.number().int().positive().optional(),
    })
    .default({}),
  timeoutSec: z.number().positive().default(300),
});
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

export const BudgetConfigSchema = z.object({
  maxUsd: z.number().positive().nullable().default(null),
  maxConcurrentAgents: z.number().int().positive().default(5),
  maxLlmAttemptsPerRun: z.number().int().positive().nullable().default(null),
  maxTurnsPerAgent: z.number().int().positive().default(40),
  maxTurnsByRole: z.record(z.string(), z.number().int().positive()).default({}),
  maxWallClockSecPerAgent: z.number().positive().nullable().default(null),
  submitGraceTurns: z.number().int().nonnegative().default(2),
  warnThresholds: z.array(z.number().gt(0).lt(1)).default([0.8, 0.95]),
});
export type BudgetConfig = z.infer<typeof BudgetConfigSchema>;

export function resolveMaxTurnsForRole(
  budget: BudgetConfig,
  role: ModelRole,
  _mode?: 'quick' | 'standard' | 'deep',
): number {
  const override = budget.maxTurnsByRole?.[role];
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return override;
  }
  return budget.maxTurnsPerAgent;
}

export const ReportingConfigSchema = z.object({
  runsDir: z.string().min(1).default('.shrike/runs'),
  defaultFormats: z.array(z.enum(['md', 'json', 'sarif'])).default(['md', 'json']),
  defaultFailOn: z.enum(['high', 'medium']).default('high'),
  includeRuledOutSafetyPoints: z.boolean().default(true),
});
export type ReportingConfig = z.infer<typeof ReportingConfigSchema>;

export const DispatchConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxDelegationDepth: z.number().int().min(0).max(6).default(2),
  maxDynamicTasksPerRun: z.number().int().nonnegative().nullable().default(null),
  maxAuditUnits: z.number().int().positive().nullable().default(null),
  maxConcurrentVerifiers: z.number().int().min(1).max(16).default(3),
  autoVerifyStaticConfirmed: z.boolean().default(true),
  autoVerifyHighValueNeedsConfirmation: z.boolean().default(true),
});
export type DispatchConfig = z.infer<typeof DispatchConfigSchema>;

export const ShrikeConfigSchema = z.object({
  version: z.literal(1),
  providers: z.record(z.string().min(1), ProviderConfigSchema),
  policyZones: PolicyZonesSchema,
  modelRoles: z.record(z.string().min(1), ModelRoleConfigSchema),
  retry: RetryConfigSchema,
  requestLimits: RequestLimitsConfigSchema.default({}),
  staticEngine: StaticEngineConfigSchema.default({}),
  sandbox: SandboxConfigSchema,
  budget: BudgetConfigSchema.default({}),
  dispatch: DispatchConfigSchema.default({}),
  reporting: ReportingConfigSchema.default({}),
});
export type ShrikeConfig = z.infer<typeof ShrikeConfigSchema>;

export function parseModelRef(ref: string): { providerId: string; modelId: string } {
  const idx = ref.indexOf('/');
  if (idx <= 0 || idx >= ref.length - 1) {
    throw new PolicyZoneViolationError(`Invalid model reference: "${ref}"`);
  }
  return {
    providerId: ref.slice(0, idx),
    modelId: ref.slice(idx + 1),
  };
}

export class PolicyZoneViolationError extends Error {
  readonly violations: string[];

  constructor(message: string, violations: string[] = [message]) {
    super(message);
    this.name = 'PolicyZoneViolationError';
    this.violations = violations;
  }
}

export function validatePolicyZoneIsolation(config: ShrikeConfig): void {
  const violations: string[] = [];

  for (const role of ALL_MODEL_ROLES) {
    const roleCfg = config.modelRoles[role];
    if (!roleCfg) {
      violations.push(`Missing required modelRoles.${role} configuration`);
      continue;
    }

    const { providerId } = parseModelRef(roleCfg.primary);
    const provider = config.providers[providerId];
    if (!provider) {
      violations.push(
        `modelRoles.${role}.primary references unknown provider "${providerId}"`,
      );
      continue;
    }

    if (config.policyZones.strictZoneIsolation && provider.policyZone !== roleCfg.policyZone) {
      violations.push(
        `Cross-zone primary violation for role "${role}": role zone is "${roleCfg.policyZone}", provider "${providerId}" is in "${provider.policyZone}"`,
      );
    }

    const fallbacks = config.retry.fallbackChains[role] ?? [];
    for (const fb of fallbacks) {
      const { providerId: fbProviderId } = parseModelRef(fb);
      const fbProvider = config.providers[fbProviderId];
      if (!fbProvider) {
        violations.push(
          `retry.fallbackChains.${role} references unknown provider "${fbProviderId}" (${fb})`,
        );
        continue;
      }
      if (
        config.policyZones.strictZoneIsolation &&
        fbProvider.policyZone !== roleCfg.policyZone
      ) {
        violations.push(
          `Cross-zone fallback violation for role "${role}": fallback "${fb}" belongs to zone "${fbProvider.policyZone}", expected "${roleCfg.policyZone}"`,
        );
      }
    }
  }

  if (violations.length > 0) {
    throw new PolicyZoneViolationError(
      `PolicyZone validation failed with ${violations.length} violation(s):\n- ${violations.join('\n- ')}`,
      violations,
    );
  }
}

export function collectPolicyZoneAdvisories(config: ShrikeConfig): string[] {
  const advisories: string[] = [];
  const verifierRole = config.modelRoles.poc_verifier;
  if (verifierRole) {
    try {
      const { providerId } = parseModelRef(verifierRole.primary);
      const provider = config.providers[providerId];
      if (provider && provider.billing !== 'self_hosted') {
        advisories.push(
          `提示: poc_verifier 当前使用非自托管模型 (${verifierRole.primary})，建议使用自部署或无审查模型以保证动态验证质量。`,
        );
      }
    } catch {
      // Invalid ref is handled by validatePolicyZoneIsolation
    }
  }
  return advisories;
}
