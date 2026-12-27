import type { ProviderConfig } from '@shrike/schema';
import type {
  AgentInputMessage,
  AgentSession,
  AgentSessionRecovery,
  AgentTurnEvent,
  SessionRecoveryContext,
  SessionSpec,
} from './types';
import type { ResponseObserver } from './types';
import { ProviderRequestLimiter } from './request-limiter';
import type { ProviderSlotBroker } from './provider-slots-protocol';

export interface RecoveryModelTarget {
  readonly ref: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly provider: ProviderConfig;
}

interface ManagedSessionOptions {
  readonly session: AgentSession;
  readonly target: RecoveryModelTarget;
  readonly targetIndex: number;
  readonly candidates: readonly RecoveryModelTarget[];
  readonly spawnTarget: (target: RecoveryModelTarget, credentialId?: number) => Promise<AgentSession>;
  readonly listCredentialIds: (providerId: string) => readonly number[];
  readonly getRequestLimit: (providerId: string) => number | undefined;
  readonly getCooldown: (ref: string) => number | undefined;
  readonly noteCooldown: (ref: string, until: number) => void;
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
  private sendCount = 0;
  private closed = false;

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

  get providerId(): string {
    return this.currentTarget.providerId;
  }

  get modelId(): string {
    return this.currentTarget.modelId;
  }

  get credentialId(): number | undefined {
    return this.currentCredentialId;
  }

  async *send(input: AgentInputMessage, onResponse?: ResponseObserver): AsyncIterable<AgentTurnEvent> {
    this.sendCount += 1;
    if (this.closed || this.signal.aborted) {
      yield this.abortEvent();
      return;
    }

    const session = this.current;
    const target = this.currentTarget;
    const requestLimit = this.options.getRequestLimit(target.providerId);
    let releaseLocal: (() => void) | undefined;
    let releaseShared: (() => void) | undefined;
    try {
      releaseLocal = await this.options.limiter.acquire(
        target.providerId,
        requestLimit,
        this.signal,
      );
      if (requestLimit !== undefined && this.options.slotBroker) {
        releaseShared = await this.options.slotBroker.acquire(
          target.providerId,
          requestLimit,
          this.signal,
        );
      }
      for await (const event of session.send(input, onResponse)) yield event;
    } catch (error) {
      if (this.signal.aborted || this.closed) {
        yield this.abortEvent();
      } else {
        yield {
          type: 'error',
          payload: { message: error instanceof Error ? error.message : String(error), retryable: true },
          timestampMs: Date.now(),
        };
      }
    } finally {
      releaseShared?.();
      releaseLocal?.();
    }
  }

  async recover(context: SessionRecoveryContext): Promise<AgentSessionRecovery | undefined> {
    if (this.closed || this.signal.aborted) return undefined;
    const fromRef = this.currentTarget.ref;
    const mayRotate = context.quotaExhausted || [401, 402, 403, 429].includes(context.status ?? 0);
    if (mayRotate && this.currentCredentialId !== undefined) {
      let credentialIds: readonly number[] = [];
      try {
        credentialIds = this.options.listCredentialIds(this.currentTarget.providerId);
      } catch {
        credentialIds = [];
      }
      for (const credentialId of credentialIds) {
        if (this.usedCredentialIds.has(credentialId)) continue;
        const next = await this.trySpawn(this.currentTarget, credentialId);
        if (!next) continue;
        await this.activate(next, this.currentTarget, this.currentTargetIndex, credentialId, true);
        return { kind: 'credential', fromRef, toRef: fromRef };
      }
    }

    this.options.noteCooldown(fromRef, Date.now() + Math.max(1000, context.cooldownMs));
    for (let index = this.currentTargetIndex + 1; index < this.options.candidates.length; index++) {
      const target = this.options.candidates[index]!;
      const next = await this.trySpawn(target);
      if (!next) continue;
      await this.activate(next, target, index, next.credentialId);
      return { kind: 'model', fromRef, toRef: target.ref };
    }
    return undefined;
  }

  async restorePrimary(): Promise<AgentSessionRecovery | undefined> {
    if (this.closed || this.signal.aborted || this.currentTargetIndex === 0) return undefined;
    const primary = this.options.candidates[0]!;
    const cooldown = this.options.getCooldown(primary.ref);
    if (cooldown === undefined || cooldown > Date.now()) return undefined;
    const next = await this.trySpawn(primary);
    if (!next) return undefined;
    const fromRef = this.currentTarget.ref;
    await this.activate(next, primary, 0, next.credentialId);
    return { kind: 'model', fromRef, toRef: primary.ref };
  }

  private async trySpawn(target: RecoveryModelTarget, credentialId?: number): Promise<AgentSession | undefined> {
    const history = this.current.exportHistory?.();
    if (history === undefined && this.sendCount > 1) return undefined;
    let next: AgentSession;
    try {
      next = await this.options.spawnTarget(target, credentialId);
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
