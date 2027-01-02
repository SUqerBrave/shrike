import { rateFeedback, type RatePolicy, type SlotRelease } from './provider-governor';
import type { ProviderConfig } from '@shrike/schema';
import type {
  AgentInputMessage,
  AgentSession,
  AgentSessionRecovery,
  AgentTurnEvent,
  SessionRecoveryContext,
  ResponseObserver,
  SendOptions,
} from './types';
import { getRetryAfterMsFromHeaders, type RetryBudget } from './retry-policy';
import { isQuotaResponse, quotaKey, resetDelay, type QuotaPause, type QuotaWindows } from './quota';
import { ProviderRequestLimiter } from './request-limiter';
import type { ProviderSlotBroker } from './provider-slots-protocol';

export interface RecoveryModelTarget {
  readonly ref: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly provider: ProviderConfig;
}

interface ManagedSessionOptions {
  readonly quotas?: QuotaWindows;
  readonly pauseOnQuota?: () => boolean;
  readonly session: AgentSession;
  readonly target: RecoveryModelTarget;
  readonly targetIndex: number;
  readonly candidates: readonly RecoveryModelTarget[];
  readonly spawnTarget: (target: RecoveryModelTarget, credentialId?: number, budget?: RetryBudget) => Promise<AgentSession>;
  readonly listCredentialIds: (providerId: string) => readonly number[];
  readonly getRatePolicy?: (provider: string) => RatePolicy | undefined;
  readonly getMaxQueueWait?: () => number;
  readonly countInputTokens?: (model: string, serializedBody: string) => number;
  readonly outputReserve?: number;
  readonly systemPrompt?: string;
  readonly getRequestLimit: (providerId: string) => number | undefined;
  readonly getCooldown: (ref: string) => number | undefined;
  readonly noteCooldown: (ref: string, until: number) => void;
  readonly getCredentialCooldown?: (credentialId: number) => number | undefined;
  readonly noteCredentialCooldown?: (credentialId: number, until: number) => void;
  readonly getProviderQuotaPause?: (
    providerId: string,
    provider: ProviderConfig,
    currentCredentialId?: number,
  ) => QuotaPause | undefined;
  readonly limiter: ProviderRequestLimiter;
  readonly slotBroker?: ProviderSlotBroker;
  readonly signal?: AbortSignal;
}

/** Owns provider slots and safe credential/model handoffs for one logical role session. */
export class ManagedAgentSession implements AgentSession {
  readonly sessionId: string;
  readonly policyZone;
  readonly signal: AbortSignal;
  private readonly lifetime = new AbortController();
  private readonly options: ManagedSessionOptions;
  private current: AgentSession;
  private currentTarget: RecoveryModelTarget;
  private currentTargetIndex: number;
  private currentCredentialId?: number;
  private readonly usedCredentialIds = new Set<number>();
  private hasCompletedTurn = false;
  private closed = false;
  private previousUsage?: { size: number; input: number };

  constructor(options: ManagedSessionOptions) {
    this.options = options;
    this.current = options.session;
    this.currentTarget = options.target;
    this.currentTargetIndex = options.targetIndex;
    this.currentCredentialId = options.session.credentialId;
    if (this.currentCredentialId !== undefined) this.usedCredentialIds.add(this.currentCredentialId);
    this.sessionId = options.session.sessionId;
    this.policyZone = options.session.policyZone;
    this.signal = options.signal
      ? AbortSignal.any([options.signal, this.lifetime.signal])
      : this.lifetime.signal;
    this.signal.addEventListener('abort', () => void this.current.cancel(), { once: true });
  }

  get quotaPause() {
    if (this.options.pauseOnQuota?.() === false) return;
    if (this.options.getProviderQuotaPause) {
      return this.options.getProviderQuotaPause(
        this.providerId,
        this.currentTarget.provider,
        this.currentCredentialId,
      );
    }
    return this.options.quotas?.current(
      quotaKey(this.providerId, this.currentTarget.provider, this.currentCredentialId),
    );
  }

  get providerId(): string {
    return this.currentTarget.providerId;
  }

  get modelId(): string {
    return this.currentTarget.modelId;
  }

  get credentialId(): number | undefined {
    return this.currentCredentialId;
  }

  get exportHistory(): AgentSession['exportHistory'] {
    return this.current.exportHistory?.bind(this.current);
  }

  get importHistory(): AgentSession['importHistory'] {
    return this.current.importHistory?.bind(this.current);
  }

  async *send(input: AgentInputMessage, onResponse?: ResponseObserver, deadlineMs = Infinity, options?: SendOptions): AsyncIterable<AgentTurnEvent> {
    if (this.closed || this.signal.aborted) {
      yield this.abortEvent();
      return;
    }

    const session = this.current;
    const target = this.currentTarget;
    const provider = target.providerId;
    const policy = this.options.getRatePolicy?.(provider);
    const requestLimit = this.options.getRequestLimit(provider);
    let release: SlotRelease | undefined;
    let actual: number | undefined;
    let size = 0;
    let attempt = 0;
    let queueTimeout = false;
    let responseStatus = 0;
    let quotaResponse = false;
    let resetMs: number | undefined;
    const acquire = async (body: string, reserve: number, runtimeSignal?: AbortSignal) => {
      release?.(actual);
      release = undefined;
      actual = undefined;
      const maxWait = policy ? this.options.getMaxQueueWait?.() : undefined;
      const queueEnd = maxWait ? Date.now() + maxWait : Infinity;
      const end = Math.min(deadlineMs, queueEnd);
      const signals = [this.signal];
      if (runtimeSignal) signals.push(runtimeSignal);
      if (Number.isFinite(end)) signals.push(AbortSignal.timeout(Math.max(0, Math.ceil(end - Date.now()))));
      const signal = AbortSignal.any(signals);
      try {
        signal.throwIfAborted();
        if (policy) {
          size = Buffer.byteLength(body);
          const prior = this.previousUsage;
          const fallback = prior && size >= prior.size
            ? prior.input + Math.ceil((size - prior.size) / 3)
            : Math.ceil(size / 3);
          const measured = this.options.countInputTokens?.(target.ref, body);
          const estimated = measured !== undefined && Number.isSafeInteger(measured) && measured >= 0 ? measured : fallback;
          const reservation = { policy, tokens: estimated + reserve, retry: Boolean(options?.retry || attempt > 0) };
          attempt++;
          const broker = this.options.slotBroker ?? this.options.limiter.governor;
          release = await broker.acquire(provider, requestLimit ?? Number.MAX_SAFE_INTEGER, signal, reservation);
        } else {
          const local = await this.options.limiter.acquire(provider, requestLimit, signal);
          release = local;
          if (requestLimit !== undefined && this.options.slotBroker) {
            const shared = await this.options.slotBroker.acquire(provider, requestLimit, signal);
            release = () => { shared(); local(); };
          }
        }
        signal.throwIfAborted();
        // A sibling may have closed the window while we queued for a slot.
        if (this.quotaPause) throw new Error('Provider quota paused');
        if (Date.now() >= end) throw new Error('Agent wall-clock deadline reached');
      } catch (error) {
        if (queueEnd < deadlineMs && Date.now() >= queueEnd) {
          queueTimeout = true;
          throw new Error('Provider queue timeout: ' + provider);
        }
        throw error;
      }
    };
    const observe: ResponseObserver = (status, headers, quotaExhausted) => {
      responseStatus = status;
      quotaResponse = Boolean(quotaExhausted);
      resetMs = getRetryAfterMsFromHeaders(headers);
      if (policy && !quotaExhausted) release?.feedback?.(rateFeedback(status, headers));
      onResponse?.(status, headers);
    };
    try {
      const perRequest = policy && session.perRequestAdmission;
      if (!perRequest) {
        const body = policy ? JSON.stringify([this.options.systemPrompt, input]) : '';
        await acquire(body, this.options.outputReserve ?? 4096);
      }
      let failed = false;
      for await (const event of session.send(input, observe, deadlineMs, perRequest ? { beforeRequest: acquire } : undefined)) {
        if (event.type === 'error') {
          failed = true;
          if (this.options.pauseOnQuota?.() !== false &&
              (quotaResponse || event.payload.quotaExhausted || isQuotaResponse(responseStatus, event.payload.message))) {
            const delay = resetMs ?? resetDelay(event.payload.message);
            if (delay) {
              this.options.quotas?.pause(quotaKey(provider, target.provider, this.currentCredentialId), delay);
              yield { ...event, payload: { ...event.payload, quotaExhausted: true } };
              continue;
            }
          }
          if (queueTimeout) {
            yield { ...event, payload: { ...event.payload, retryable: false, queueTimeout } };
            continue;
          }
        }
        if (policy && event.type === 'usage') {
          const usage = event.payload;
          const inputTokens = usage.inputTokens + (target.provider.adapter === 'anthropic'
            ? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0);
          if (inputTokens > 0) {
            this.previousUsage = { size, input: inputTokens };
            actual = inputTokens + usage.outputTokens;
          }
        }
        yield event;
      }
      if (!failed) this.hasCompletedTurn = true;
    } catch (error) {
      if (this.signal.aborted || this.closed) {
        yield this.abortEvent();
      } else {
        yield {
          type: 'error',
          payload: { message: error instanceof Error ? error.message : String(error), retryable: !queueTimeout, queueTimeout },
          timestampMs: Date.now(),
        };
      }
    } finally {
      release?.(actual);
    }
  }

  async recover(context: SessionRecoveryContext): Promise<AgentSessionRecovery | undefined> {
    if (this.closed || this.signal.aborted) return undefined;
    const fromRef = this.currentTarget.ref;
    const mayRotate = context.quotaExhausted || [401, 402, 403, 429].includes(context.status ?? 0);
    if (mayRotate && this.currentCredentialId !== undefined) {
      const currentKey = quotaKey(
        this.currentTarget.providerId,
        this.currentTarget.provider,
        this.currentCredentialId,
      );
      if (this.options.noteCredentialCooldown && !this.options.quotas?.current(currentKey)) {
        this.options.noteCredentialCooldown(
          this.currentCredentialId,
          Date.now() + Math.max(1000, context.cooldownMs),
        );
      }
      let credentialIds: readonly number[] = [];
      try {
        credentialIds = this.options.listCredentialIds(this.currentTarget.providerId);
      } catch {
        credentialIds = [];
      }
      for (const credentialId of credentialIds) {
        if (credentialId === this.currentCredentialId) continue;
        if (
          this.options.quotas?.current(
            quotaKey(this.currentTarget.providerId, this.currentTarget.provider, credentialId),
          )
        ) {
          continue;
        }
        if (this.options.getCredentialCooldown) {
          if ((this.options.getCredentialCooldown(credentialId) ?? 0) > Date.now()) continue;
        } else if (this.usedCredentialIds.has(credentialId)) {
          continue;
        }
        const next = await this.trySpawn(this.currentTarget, credentialId, context.budget);
        if (!next) continue;
        await this.activate(next, this.currentTarget, this.currentTargetIndex, credentialId, true);
        return { kind: 'credential', fromRef, toRef: fromRef };
      }
    }

    if (context.credentialOnly) return undefined;

    this.options.noteCooldown(fromRef, Date.now() + Math.max(1000, context.cooldownMs));
    for (let index = this.currentTargetIndex + 1; index < this.options.candidates.length; index++) {
      const target = this.options.candidates[index]!;
      if ((this.options.getCooldown(target.ref) ?? 0) > Date.now()) continue;
      const next = await this.trySpawn(target, undefined, context.budget);
      if (!next) continue;
      await this.activate(next, target, index, next.credentialId);
      return { kind: 'model', fromRef, toRef: target.ref };
    }
    return undefined;
  }

  async restorePrimary(budget?: RetryBudget): Promise<AgentSessionRecovery | undefined> {
    if (this.closed || this.signal.aborted || this.currentTargetIndex === 0) return undefined;
    const primary = this.options.candidates[0]!;
    const cooldown = this.options.getCooldown(primary.ref);
    if (cooldown === undefined || cooldown > Date.now()) return undefined;
    const next = await this.trySpawn(primary, undefined, budget);
    if (!next) return undefined;
    const fromRef = this.currentTarget.ref;
    await this.activate(next, primary, 0, next.credentialId);
    return { kind: 'model', fromRef, toRef: primary.ref };
  }

  private async trySpawn(
    target: RecoveryModelTarget,
    credentialId?: number,
    budget?: RetryBudget,
  ): Promise<AgentSession | undefined> {
    const history = this.current.exportHistory?.();
    if (history === undefined && this.hasCompletedTurn) return undefined;
    let next: AgentSession;
    try {
      next = await this.options.spawnTarget(target, credentialId, budget);
    } catch {
      return undefined;
    }
    if (history && history.length > 0) {
      if (!next.importHistory) {
        await next.close();
        return undefined;
      }
      next.importHistory(history);
    }
    return next;
  }

  private async activate(
    next: AgentSession,
    target: RecoveryModelTarget,
    targetIndex: number,
    credentialId?: number,
    preserveCredentialHistory = false,
  ): Promise<void> {
    const previous = this.current;
    this.previousUsage = undefined;
    this.current = next;
    this.currentTarget = target;
    this.currentTargetIndex = targetIndex;
    this.currentCredentialId = credentialId ?? next.credentialId;
    if (!preserveCredentialHistory) this.usedCredentialIds.clear();
    if (this.currentCredentialId !== undefined) this.usedCredentialIds.add(this.currentCredentialId);
    await previous.close();
  }

  private abortEvent(): AgentTurnEvent {
    const reason = this.signal.reason ?? new Error('cancelled');
    return {
      type: 'error',
      payload: { message: reason instanceof Error ? reason.message : String(reason), retryable: false },
      timestampMs: Date.now(),
    };
  }

  async cancel(): Promise<void> {
    if (this.closed) return;
    this.lifetime.abort(new Error('cancelled'));
    await this.current.cancel();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort(new Error('session closed'));
    await this.current.close();
  }
}
