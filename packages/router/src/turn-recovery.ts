import type { RetryConfig } from '@shrike/schema';
import {
  RetryBudget,
  calculateRetryBackoffDelayMs,
  getRetryAfterMsFromHeaders,
  waitForRetry,
} from './retry-policy';
import type {
  AgentInputMessage,
  AgentSession,
  AgentSessionRecovery,
  ToolCallPayload,
  UsagePayload,
} from './types';

interface RetryPolicy {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxBackoffMs: number;
  readonly maxWaitMs: number;
  readonly pauseOnQuotaExhausted: boolean;
}

export interface TurnRecoveryOptions {
  readonly session: AgentSession;
  readonly signal?: AbortSignal;
  readonly onQuotaWait?: (pause: import('./quota').QuotaPause) => void;
  readonly beforeAttempt?: () => boolean;
  readonly retryConfig?: () => RetryConfig;
  readonly maxTransientTurnRetries?: number;
  readonly retryBackoffBaseMs?: number;
  readonly retryBackoffMaxMs?: number;
  readonly retryMaxWaitMs?: number;
  readonly retryRandom?: () => number;
  readonly retryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
  readonly deadlineMs?: number;
  readonly wallRemaining?: () => boolean;
  readonly onResponse?: (session: AgentSession, status: number, headers: Headers) => void;
  readonly onUsage?: (session: AgentSession, usage: UsagePayload) => void;
  readonly onNotice?: (text: string, retryAttempt?: number) => void;
  readonly onModelChanged?: (recovery: AgentSessionRecovery) => void;
  readonly onTextDelta?: (accumulatedText: string) => void;
  readonly onReasoningDelta?: (accumulatedReasoning: string) => void;
}

export interface TurnRecoveryResult {
  readonly text: string;
  readonly reasoning?: string;
  readonly toolCalls: ToolCallPayload[];
  readonly error?: string;
  readonly aborted?: boolean;
  readonly wallClockExceeded?: boolean;
}

/** Same-model retries, credential rotation, model fallback, and replay safety for one turn. */
export class TurnRecovery {
  private readonly options: TurnRecoveryOptions;
  private pendingBudget?: RetryBudget;

  constructor(options: TurnRecoveryOptions) {
    this.options = options;
  }

  async restorePrimary(): Promise<void> {
    this.pendingBudget = new RetryBudget(this.options.deadlineMs);
    const recovery = await this.options.session.restorePrimary?.(this.pendingBudget);
    if (recovery) this.noteRecovery(recovery);
  }

  async run(input: AgentInputMessage): Promise<TurnRecoveryResult> {
    const budget = this.pendingBudget ?? new RetryBudget(this.options.deadlineMs);
    this.pendingBudget = undefined;
    const expired = () => !budget.fitsDeadline() || this.options.wallRemaining?.() === false;
    const timeout = { text: '', toolCalls: [], wallClockExceeded: true, error: 'Agent wall-clock budget exhausted' };
    let retryAttempt = 0;
    let sent = false;
    for (;;) {
      if (this.aborted()) return { text: '', toolCalls: [], aborted: true };
      if (expired()) return timeout;
      const pause = this.options.session.quotaPause;
      if (pause) {
        if (this.options.session.recover) {
          const recovery = await this.options.session.recover({
            message: 'Provider quota paused',
            quotaExhausted: true,
            cooldownMs: Math.max(1000, pause.until - Date.now()),
            budget,
            credentialOnly: true,
          });
          if (this.aborted()) return { text: '', toolCalls: [], aborted: true };
          if (recovery) {
            this.noteRecovery(recovery, retryAttempt + 1);
            continue;
          }
        }
        const remaining = pause.until - Date.now();
        if (!budget.fitsDeadline(remaining)) return timeout;
        this.options.onQuotaWait?.(pause);
        try {
          const signals = [this.options.signal, this.options.session.signal].filter((s): s is AbortSignal => !!s);
          await waitForRetry(Math.min(remaining, 2_147_483_647), AbortSignal.any(signals));
        } catch {
          return { text: '', toolCalls: [], aborted: true };
        }
        continue;
      }
      let text = '';
      let reasoning = '';
      let error: string | undefined;
      let retryable = false;
      let quotaExhausted = false;
      let hasServerToolResults = false;
      let status: number | undefined;
      let retryAfterMs: number | undefined;
      const toolCalls: ToolCallPayload[] = [];
      const session = this.options.session;
      if (this.options.beforeAttempt?.() === false) {
        return { text: '', toolCalls: [], aborted: true };
      }

      try {
        for await (const event of session.send(input, (responseStatus, headers) => {
          status = responseStatus;
          retryAfterMs = getRetryAfterMsFromHeaders(headers);
          this.options.onResponse?.(session, responseStatus, headers);
        }, budget.deadlineMs, { retry: sent })) {
          if (event.type === 'text_delta') {
            text += event.payload.text;
            this.options.onTextDelta?.(text);
          } else if (event.type === 'reasoning_delta') {
            reasoning += event.payload.text;
            this.options.onReasoningDelta?.(reasoning);
          } else if (event.type === 'tool_call') toolCalls.push(event.payload);
          else if (event.type === 'tool_result') hasServerToolResults = true;
          else if (event.type === 'usage') this.options.onUsage?.(session, event.payload);
          else if (event.type === 'error') {
            error = event.payload.message;
            if (event.payload.queueTimeout) return { text, toolCalls, error };
            retryable = Boolean(event.payload.retryable);
            quotaExhausted = Boolean(event.payload.quotaExhausted);
          }
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
        retryable = true;
      }

      sent = true;
      if (this.aborted()) return { text, ...(reasoning ? { reasoning } : {}), toolCalls, error, aborted: true };
      if (!error || hasServerToolResults || isNonReplayableInputError(error, status)) {
        return { text, ...(reasoning ? { reasoning } : {}), toolCalls, error };
      }
      if (expired()) return timeout;

      // A provider-declared quota window is separate from transient backoff.
      // Replay only rejected requests, never turns with completed server tools.
      if ((quotaExhausted || error === 'Provider quota paused') && session.quotaPause) {
        if (session.recover) {
          const recovery = await session.recover({
            message: error,
            status,
            quotaExhausted: true,
            cooldownMs: Math.max(1000, session.quotaPause.until - Date.now()),
            budget,
            credentialOnly: true,
          });
          if (this.aborted()) return { text, toolCalls, error, aborted: true };
          if (recovery) {
            this.noteRecovery(recovery, retryAttempt + 1);
            continue;
          }
        }
        continue;
      }
      const policy = this.policy();
      status ??= parseHttpStatus(error);
      const backoffMs = calculateRetryBackoffDelayMs(
        policy.baseDelayMs,
        retryAttempt + 1,
        policy.maxBackoffMs,
        this.options.retryRandom,
      );
      const delayMs = Math.max(backoffMs, retryAfterMs ?? 0);
      const mayRetrySameModel =
        retryable &&
        (!quotaExhausted || !policy.pauseOnQuotaExhausted) &&
        retryAttempt < policy.maxRetries;
      const exceedsWaitCap = budget.exceedsWaitCap(delayMs, policy.maxWaitMs);
      const needsRecovery = !mayRetrySameModel || exceedsWaitCap || quotaExhausted;

      if (needsRecovery && session.recover) {
        const recovery = await session.recover({
          message: error,
          status,
          quotaExhausted,
          cooldownMs: delayMs,
          budget,
        });
        if (this.aborted()) return { text, toolCalls, error, aborted: true };
        if (recovery) {
          this.noteRecovery(recovery, retryAttempt + 1);
          retryAttempt = recovery.kind === 'model' ? 0 : retryAttempt + 1;
          continue;
        }
      }

      if (expired()) return timeout;
      if (budget.exceedsWaitCap(delayMs, policy.maxWaitMs)) {
        return {
          text,
          toolCalls,
          error: `Retry requires ${budget.waitedMs + delayMs}ms cumulative wait, exceeds retry.maxWaitMs (${policy.maxWaitMs}ms). Original error: ${error}`,
        };
      }

      if (mayRetrySameModel) {
        if (!budget.fitsDeadline(delayMs)) return timeout;
        budget.waitedMs += delayMs;
        retryAttempt += 1;
        this.options.onNotice?.(
          `[retry ${retryAttempt}/${policy.maxRetries}] transient turn error (${error}); retrying${delayMs > 0 ? ` in ${Math.ceil(delayMs)}ms` : ''}`,
          retryAttempt,
        );
        try {
          await (this.options.retryWait ?? waitForRetry)(delayMs, this.options.signal ?? session.signal);
        } catch {
          return { text, toolCalls, error, aborted: true };
        }
        continue;
      }
      return { text, toolCalls, error };
    }
  }

  private policy(): RetryPolicy {
    const config = this.options.retryConfig?.();
    return {
      maxRetries: this.options.maxTransientTurnRetries ?? (config ? config.maxAttemptsPerModel - 1 : 2),
      baseDelayMs: this.options.retryBackoffBaseMs ?? config?.backoffBaseMs ?? 1500,
      maxBackoffMs: this.options.retryBackoffMaxMs ?? config?.backoffMaxMs ?? 10_000,
      maxWaitMs: this.options.retryMaxWaitMs ?? config?.maxWaitMs ?? 300_000,
      pauseOnQuotaExhausted: config?.pauseOnQuotaExhausted ?? true,
    };
  }

  private noteRecovery(recovery: AgentSessionRecovery, retryAttempt?: number): void {
    const action = recovery.kind === 'credential' ? 'credential rotation' : 'model fallback';
    this.options.onNotice?.(`[recovery] ${action}: ${recovery.fromRef} → ${recovery.toRef}`, retryAttempt);
    if (recovery.kind === 'model') this.options.onModelChanged?.(recovery);
  }

  private aborted(): boolean {
    return Boolean((this.options.signal ?? this.options.session.signal)?.aborted);
  }
}

function parseHttpStatus(message: string): number | undefined {
  const match = /\bHTTP\s+(\d{3})\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

function isNonReplayableInputError(message: string, status: number | undefined): boolean {
  return status === 413 || /context(?:\s|_)*(?:length|window)|too many tokens|maximum context/i.test(message);
}
