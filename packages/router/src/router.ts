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
import { quotaGroup, quotaKey, QuotaWindows, type QuotaPause } from './quota';
import { listProviderCredentialCandidates, resolveProviderAuth, type AuthStore } from './auth-store';
import { ratePolicy } from './provider-governor';
import { ManagedAgentSession } from './managed-session';
import { ProviderRequestLimiter, processProviderRequestLimiter } from './request-limiter';
import { getProcessProviderSlotBroker, getProcessProviderSlotStatus } from './provider-slots-client';
import type { ProviderSlotBroker, ProviderSlotBrokerStatus } from './provider-slots-protocol';
import { RetryBudget, calculateRetryBackoffDelayMs, waitForRetry } from './retry-policy';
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
  readonly ledger = new CostLedger();
  private readonly initialConfig: ShrikeConfig;
  private readonly liveConfig?: () => ShrikeConfig;
  private readonly authStore?: AuthStore;
  private readonly runtimes: Map<string, AgentRuntime>;
  private readonly countInputTokens?: (model: string, serializedBody: string) => number;
  private readonly requestLimiter: ProviderRequestLimiter;
  private readonly slotBroker?: ProviderSlotBroker;
  private readonly coordinationKey?: string;
  private readonly quotas = new QuotaWindows();
  private readonly cooldowns = new Map<string, number>();
  private readonly credentialCooldowns = new Map<number, number>();

  constructor(
    config: ShrikeConfig,
    customRuntimes?: Readonly<Record<string, AgentRuntime>>,
    opts?: {
      authStore?: AuthStore;
      getConfig?: () => ShrikeConfig;
      requestLimiter?: ProviderRequestLimiter;
      countInputTokens?: (model: string, serializedBody: string) => number;
      coordinationKey?: string;
      slotBroker?: ProviderSlotBroker | false | null;
    },
  ) {
    validatePolicyZoneIsolation(config);
    this.initialConfig = config;
    this.liveConfig = opts?.getConfig;
    this.authStore = opts?.authStore;
    this.countInputTokens = opts?.countInputTokens;
    this.requestLimiter = opts?.requestLimiter ?? processProviderRequestLimiter;
    this.coordinationKey = opts?.coordinationKey;
    if (opts && 'slotBroker' in opts) {
      this.slotBroker = opts.slotBroker || undefined;
    } else if (opts?.coordinationKey) {
      this.slotBroker = getProcessProviderSlotBroker(opts.coordinationKey);
    }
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

  /** Current cross-process slot coordination status for UIs and diagnostics. */
  getProviderSlotStatus(): ProviderSlotBrokerStatus {
    if (this.slotBroker?.status) return this.slotBroker.status();
    if (this.slotBroker) return { state: 'idle' };
    if (this.coordinationKey) return getProcessProviderSlotStatus(this.coordinationKey);
    return { state: 'disabled', detail: 'no coordination key', rates: this.requestLimiter.governor.snapshots() };
  }

  get config(): ShrikeConfig {
    return this.liveConfig?.() ?? this.initialConfig;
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

  private safeListCredentialCandidates(providerId: string) {
    try {
      return listProviderCredentialCandidates(providerId, this.authStore);
    } catch {
      return [];
    }
  }

  private getStoredCredentialPause(
    providerId: string,
    provider: ProviderConfig,
    currentCredentialId?: number,
  ): QuotaPause | undefined {
    const group = quotaGroup(providerId, provider);
    if (currentCredentialId === undefined) {
      return this.quotas.current(group);
    }
    const currentPause = this.quotas.current(quotaKey(providerId, provider, currentCredentialId));
    if (!currentPause) return undefined;
    const creds = this.safeListCredentialCandidates(providerId);
    const allPauses = creds.map((cred) =>
      this.quotas.current(quotaKey(providerId, provider, cred.id)),
    );
    if (creds.length > 0 && allPauses.every((p): p is QuotaPause => Boolean(p))) {
      return { group, until: Math.min(...allPauses.map((p) => p.until)) };
    }
    return { group, until: currentPause.until };
  }

  private pickAvailableCredentialId(providerId: string, provider: ProviderConfig): number | undefined {
    if (resolveProviderAuth(providerId, provider, this.authStore).source === 'env') {
      return undefined;
    }
    const creds = this.safeListCredentialCandidates(providerId);
    if (creds.length === 0) return undefined;
    const now = Date.now();
    const healthy = creds.find(
      (cred) =>
        !this.quotas.current(quotaKey(providerId, provider, cred.id)) &&
        (this.credentialCooldowns.get(cred.id) ?? 0) <= now,
    );
    if (healthy) return healthy.id === creds[0]!.id ? undefined : healthy.id;
    const unpaused = creds.find(
      (cred) => !this.quotas.current(quotaKey(providerId, provider, cred.id)),
    );
    if (unpaused) return unpaused.id === creds[0]!.id ? undefined : unpaused.id;
    let earliest = creds[0]!;
    let earliestUntil = this.quotas.current(quotaKey(providerId, provider, earliest.id))?.until ?? Infinity;
    for (const cred of creds.slice(1)) {
      const until = this.quotas.current(quotaKey(providerId, provider, cred.id))?.until ?? Infinity;
      if (until < earliestUntil) {
        earliest = cred;
        earliestUntil = until;
      }
    }
    return earliest.id;
  }

  getQuotaPause(role: ModelRole) {
    if (!this.config.retry.pauseOnQuotaExhausted) return;
    const primary = this.config.modelRoles[role]?.primary;
    if (!primary) return;
    const { providerId } = parseModelRef(primary);
    const provider = this.config.providers[providerId];
    if (!provider) return;
    const group = quotaGroup(providerId, provider);
    if (resolveProviderAuth(providerId, provider, this.authStore).source === 'env') {
      return this.quotas.current(group);
    }
    const creds = this.safeListCredentialCandidates(providerId);
    if (creds.length === 0) return this.quotas.current(group);
    const pauses = creds.map((cred) =>
      this.quotas.current(quotaKey(providerId, provider, cred.id)),
    );
    if (pauses.some((p) => !p)) return undefined;
    return { group, until: Math.min(...pauses.map((p) => p!.until)) };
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
    const available = candidates.filter((target) => (this.cooldowns.get(target.ref) ?? 0) <= Date.now());
    const orderedCandidates = available.length > 0 ? available : candidates;
    const tried: string[] = [];
    let lastError: unknown;

    const initialBudget = new RetryBudget();
    const spawnTarget = async (
      target: ResolvedModelTarget,
      credentialId?: number,
      budget = initialBudget,
    ): Promise<AgentSession> => {
      const runtime = this.getRuntime(target.provider);
      // Local harnesses and custom runtimes handle their own authentication.
      if (target !== resolved.primary && credentialId === undefined &&
          (runtime instanceof AnthropicApiRuntime || (runtime instanceof OpenAICompatRuntime &&
            (target.provider.billing === 'metered_usd' || target.provider.billing === 'subscription'))) &&
          !resolveProviderAuth(target.providerId, target.provider, this.authStore).apiKey) {
        throw new Error(`Missing credentials for provider "${target.providerId}"`);
      }
      let attempt = 1;
      for (;;) {
        if (!budget.fitsDeadline()) throw new Error('Agent wall-clock deadline reached');
        try {
          const spec: SessionSpec & { providerId: string; credentialId?: number } = {
            ...baseSpec,
            role,
            policyZone: resolved.policyZone,
            effort: resolved.effort,
            modelId: target.modelId,
            providerId: target.providerId,
            ...(credentialId === undefined ? {} : { credentialId }),
          };
          return await runtime.spawnSession(spec);
        } catch (error) {
          lastError = error;
          if (error instanceof Error && /^Missing credentials for provider/i.test(error.message)) throw error;
          const retry = this.config.retry;
          const quotaPause = error instanceof QuotaExhaustedError && retry.pauseOnQuotaExhausted;
          if (quotaPause || attempt >= retry.maxAttemptsPerModel) {
            this.cooldowns.set(target.ref, Date.now() + Math.max(1000, retry.backoffMaxMs));
            throw error;
          }
          const delayMs = calculateRetryBackoffDelayMs(retry.backoffBaseMs, attempt, retry.backoffMaxMs);
          if (!budget.fitsDeadline(delayMs)) throw error;
          if (budget.exceedsWaitCap(delayMs, retry.maxWaitMs)) {
            throw new Error(`Retry requires ${budget.waitedMs + delayMs}ms cumulative wait, exceeds retry.maxWaitMs (${retry.maxWaitMs}ms). Original error: ${error instanceof Error ? error.message : String(error)}`);
          }
          budget.waitedMs += delayMs;
          await waitForRetry(delayMs, baseSpec.signal);
          attempt += 1;
        }
      }
    };

    for (const target of orderedCandidates) {
      tried.push(target.ref);
      try {
        const initialCredentialId = this.pickAvailableCredentialId(target.providerId, target.provider);
        const session = await spawnTarget(target, initialCredentialId);
        return new ManagedAgentSession({
          session,
          target,
          targetIndex: candidates.indexOf(target),
          quotas: this.quotas,
          pauseOnQuota: () => this.config.retry.pauseOnQuotaExhausted,
          candidates,
          spawnTarget,
          listCredentialIds: (providerId) =>
            this.safeListCredentialCandidates(providerId).map((cred) => cred.id),
          getRatePolicy: provider => ratePolicy(this.config, provider),
          getMaxQueueWait: () => this.config.requestLimits.maxQueueWaitMs,
          countInputTokens: this.countInputTokens,
          outputReserve: baseSpec.maxOutputTokens,
          systemPrompt: baseSpec.systemPrompt,
          getRequestLimit: (providerId) => this.config.requestLimits.maxInFlightRequests[providerId],
          getCooldown: (ref) => this.cooldowns.get(ref),
          noteCooldown: (ref, until) => this.cooldowns.set(ref, until),
          getCredentialCooldown: (id) => this.credentialCooldowns.get(id),
          noteCredentialCooldown: (id, until) => this.credentialCooldowns.set(id, until),
          getProviderQuotaPause: (pid, prov, cid) => this.getStoredCredentialPause(pid, prov, cid),
          limiter: this.requestLimiter,
          slotBroker: this.slotBroker,
          signal: baseSpec.signal,
        });
      } catch (error) {
        lastError = error;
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
