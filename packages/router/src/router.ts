import {
  ALL_MODEL_ROLES,
  PolicyZoneViolationError,
  parseModelRef,
  validatePolicyZoneIsolation,
  type BillingKind,
  type EffortLevel,
  type ModelRole,
  type PolicyZone,
  type ProviderConfig,
  type ShrikeConfig,
} from '@shrike/schema';
import type { AuthStore } from './auth-store';
import { AnthropicApiRuntime } from './runtimes/anthropic-api';
import { HarnessRuntime } from './runtimes/harness';
import { OpenAICompatRuntime } from './runtimes/openai-compat';
import {
  QuotaExhaustedError,
  VerifierUnavailableError,
  type AgentRuntime,
  type AgentSession,
  type CostLedgerEntry,
  type HealthCheckResult,
  type SessionSpec,
  type UsagePayload,
} from './types';

export interface ResolvedModelTarget {
  readonly ref: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly provider: ProviderConfig;
}

export interface ResolvedRole {
  readonly role: ModelRole;
  readonly policyZone: PolicyZone;
  readonly effort: EffortLevel;
  readonly primary: ResolvedModelTarget;
  readonly fallbackChain: ResolvedModelTarget[];
}

export interface RoleTestReport {
  readonly role: ModelRole;
  readonly policyZone: PolicyZone;
  readonly effort: EffortLevel;
  readonly primary: {
    readonly ref: string;
    readonly runtime: string;
    readonly billing: BillingKind;
    readonly health?: HealthCheckResult;
  };
  readonly fallbacks: Array<{
    readonly ref: string;
    readonly runtime: string;
    readonly zoneOk: boolean;
    readonly health?: HealthCheckResult;
  }>;
  readonly isolationOk: boolean;
}

export class CostLedger {
  private readonly entries = new Map<string, CostLedgerEntry>();

  record(opts: {
    providerId: string;
    modelId: string;
    role: ModelRole;
    billing: BillingKind;
    usage: UsagePayload;
  }): void {
    const key = `${opts.role}|${opts.providerId}|${opts.modelId}`;
    const prev = this.entries.get(key);
    this.entries.set(key, {
      providerId: opts.providerId,
      modelId: opts.modelId,
      role: opts.role,
      billing: opts.billing,
      calls: (prev?.calls ?? 0) + 1,
      inputTokens: (prev?.inputTokens ?? 0) + opts.usage.inputTokens,
      outputTokens: (prev?.outputTokens ?? 0) + opts.usage.outputTokens,
      cacheReadTokens: (prev?.cacheReadTokens ?? 0) + (opts.usage.cacheReadTokens ?? 0),
      cacheWriteTokens: (prev?.cacheWriteTokens ?? 0) + (opts.usage.cacheWriteTokens ?? 0),
      durationMs: (prev?.durationMs ?? 0) + opts.usage.durationMs,
      estimatedUsd: (prev?.estimatedUsd ?? 0) + (opts.usage.estimatedUsd ?? 0),
    });
  }

  getTotalUsd(): number {
    let total = 0;
    for (const e of this.entries.values()) {
      if (e.billing === 'metered_usd') total += e.estimatedUsd;
    }
    return total;
  }

  snapshot(): CostLedgerEntry[] {
    return [...this.entries.values()];
  }
}

export class ModelRouter {
  readonly config: ShrikeConfig;
  readonly ledger = new CostLedger();
  private readonly runtimes: Map<string, AgentRuntime>;

  constructor(
    config: ShrikeConfig,
    customRuntimes?: Readonly<Record<string, AgentRuntime>>,
    opts?: { authStore?: AuthStore },
  ) {
    validatePolicyZoneIsolation(config);
    this.config = config;
    this.runtimes = new Map<string, AgentRuntime>([
      ['openai_compat', new OpenAICompatRuntime(config.providers, 'openai_compat', opts?.authStore)],
      ['direct_api:openai', new OpenAICompatRuntime(config.providers, 'direct_api', opts?.authStore)],
      ['direct_api:anthropic', new AnthropicApiRuntime(config.providers, opts?.authStore)],
      ['harness_acp', new HarnessRuntime(config.providers, 'harness_acp')],
      ['harness_jsonrpc', new HarnessRuntime(config.providers, 'harness_jsonrpc')],
    ]);
    if (customRuntimes) {
      for (const [key, rt] of Object.entries(customRuntimes)) {
        this.runtimes.set(key, rt);
      }
    }
  }

  private resolveTarget(ref: string, expectedZone: PolicyZone): ResolvedModelTarget {
    const { providerId, modelId } = parseModelRef(ref);
    const provider = this.config.providers[providerId];
    if (!provider) {
      throw new PolicyZoneViolationError(`Unknown provider "${providerId}" in "${ref}"`);
    }
    if (this.config.policyZones.strictZoneIsolation && provider.policyZone !== expectedZone) {
      throw new PolicyZoneViolationError(
        `Cross-zone routing blocked: "${ref}" is in "${provider.policyZone}", expected "${expectedZone}"`,
      );
    }
    return { ref, providerId, modelId, provider };
  }

  resolveRole(role: ModelRole): ResolvedRole {
    const roleCfg = this.config.modelRoles[role];
    if (!roleCfg) {
      throw new PolicyZoneViolationError(`Missing configuration for role "${role}"`);
    }
    const primary = this.resolveTarget(roleCfg.primary, roleCfg.policyZone);
    const rawFallbacks = this.config.retry.fallbackChains[role] ?? [];
    const fallbackChain = rawFallbacks
      .filter((ref) => ref !== primary.ref)
      .map((ref) => this.resolveTarget(ref, roleCfg.policyZone));
    return {
      role,
      policyZone: roleCfg.policyZone,
      effort: roleCfg.effort,
      primary,
      fallbackChain,
    };
  }

  private getRuntime(provider: ProviderConfig): AgentRuntime {
    if (provider.runtime === 'direct_api') {
      const adapter = provider.adapter ?? 'openai';
      const rt = this.runtimes.get(`direct_api:${adapter}`) ?? this.runtimes.get('direct_api:openai');
      if (!rt) throw new Error(`No runtime registered for direct_api:${adapter}`);
      return rt;
    }
    const rt = this.runtimes.get(provider.runtime);
    if (!rt) throw new Error(`No runtime registered for "${provider.runtime}"`);
    return rt;
  }

  async spawnForRole(
    role: ModelRole,
    baseSpec: Omit<SessionSpec, 'role' | 'policyZone' | 'effort' | 'modelId'>,
  ): Promise<AgentSession> {
    const resolved = this.resolveRole(role);
    const candidates = [resolved.primary, ...resolved.fallbackChain];
    const tried: string[] = [];
    let lastError: unknown;

    for (const target of candidates) {
      const runtime = this.getRuntime(target.provider);
      for (let attempt = 1; attempt <= this.config.retry.maxAttemptsPerModel; attempt++) {
        try {
          if (attempt === 1) tried.push(target.ref);
          const spec: SessionSpec & { providerId: string } = {
            ...baseSpec,
            role,
            policyZone: resolved.policyZone,
            effort: resolved.effort,
            modelId: target.modelId,
            providerId: target.providerId,
          };
          return await runtime.spawnSession(spec);
        } catch (err) {
          lastError = err;
          if (err instanceof QuotaExhaustedError && this.config.retry.pauseOnQuotaExhausted) {
            throw err;
          }
          if (attempt < this.config.retry.maxAttemptsPerModel) {
            const delay = Math.min(
              this.config.retry.backoffMaxMs,
              this.config.retry.backoffBaseMs * 2 ** (attempt - 1),
            );
            await Bun.sleep(delay);
          }
        }
      }
    }

    if (role === 'poc_verifier' || resolved.policyZone === 'sandbox_verifier') {
      throw new VerifierUnavailableError(
        `All sandbox_verifier models unavailable (${tried.join(', ')}); downgrading to static_only_unverified. Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
        tried,
      );
    }

    throw new Error(
      `All providers failed for role "${role}" (${tried.join(', ')}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  async testRoles(opts?: { role?: ModelRole; live?: boolean }): Promise<RoleTestReport[]> {
    const roles: readonly ModelRole[] = opts?.role ? [opts.role] : ALL_MODEL_ROLES;
    const reports: RoleTestReport[] = [];

    for (const role of roles) {
      const resolved = this.resolveRole(role);
      const primaryRt = this.getRuntime(resolved.primary.provider);
      const primaryHealth = opts?.live
        ? await primaryRt.healthCheck(resolved.primary.providerId)
        : undefined;

      const fallbacks = [];
      for (const fb of resolved.fallbackChain) {
        const fbRt = this.getRuntime(fb.provider);
        const health = opts?.live ? await fbRt.healthCheck(fb.providerId) : undefined;
        fallbacks.push({
          ref: fb.ref,
          runtime: fb.provider.runtime,
          zoneOk: fb.provider.policyZone === resolved.policyZone,
          health,
        });
      }

      reports.push({
        role,
        policyZone: resolved.policyZone,
        effort: resolved.effort,
        primary: {
          ref: resolved.primary.ref,
          runtime: resolved.primary.provider.runtime,
          billing: resolved.primary.provider.billing,
          health: primaryHealth,
        },
        fallbacks,
        isolationOk:
          resolved.primary.provider.policyZone === resolved.policyZone &&
          fallbacks.every((f) => f.zoneOk),
      });
    }

    return reports;
  }
}
