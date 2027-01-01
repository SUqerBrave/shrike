export type StopReason = 'cancelled' | 'budget_exceeded' | 'operator_pause';

export interface RunControlOptions {
  readonly limitUsd?: number | null;
  readonly external?: AbortSignal;
  readonly initialSpentUsd?: number;
  readonly onSpend?: (totalSpentUsd: number) => void;
}

// Per-run accounting with optional cross-invocation spend inheritance and recoverable pause.
export class RunControl {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private limit?: number | null;
  private reserveAttempt?: () => boolean;
  private persist?: (total: number) => void;
  get limitUsd() { return this.limit; }
  private spent = 0;
  private dynamicDispatched = 0;
  private readonly onSpend?: (totalSpentUsd: number) => void;

  constructor(limitUsdOrOpts?: number | null | RunControlOptions, external?: AbortSignal) {
    if (limitUsdOrOpts && typeof limitUsdOrOpts === 'object') {
      this.limit = limitUsdOrOpts.limitUsd;
      this.spent = Math.max(0, Number.isFinite(limitUsdOrOpts.initialSpentUsd ?? 0) ? (limitUsdOrOpts.initialSpentUsd ?? 0) : 0);
      this.onSpend = limitUsdOrOpts.onSpend;
      const ext = limitUsdOrOpts.external ?? external;
      this.signal = ext ? AbortSignal.any([ext, this.controller.signal]) : this.controller.signal;
    } else {
      this.limit = limitUsdOrOpts;
      this.signal = external ? AbortSignal.any([external, this.controller.signal]) : this.controller.signal;
    }
    if (this.limitUsd && this.spent >= this.limitUsd) {
      this.controller.abort('budget_exceeded');
    }
  }

  get reason(): StopReason | undefined {
    if (!this.signal.aborted) return;
    const reason = this.signal.reason;
    return reason === 'operator_pause' || reason === 'budget_exceeded' ? reason : 'cancelled';
  }

  get spentUsd(): number {
    return this.spent;
  }

  get dynamicTasksDispatched(): number {
    return this.dynamicDispatched;
  }

  recordDynamicDispatch(count = 1): number {
    this.dynamicDispatched += Math.max(0, Math.floor(count));
    return this.dynamicDispatched;
  }

  hasBudgetRemaining(): boolean {
    if (this.reason) return false;
    if (this.limit && this.spent >= this.limit) return false;
    return true;
  }

  pause(): void {
    if (!this.controller.signal.aborted) {
      this.controller.abort('operator_pause');
    }
  }

  cancel(): void {
    if (!this.controller.signal.aborted) {
      this.controller.abort('cancelled');
    }
  }

  tryStartLlmAttempt(): boolean {
    if (this.reason) return false;
    if (!this.reserveAttempt || this.reserveAttempt()) return true;
    this.controller.abort('budget_exceeded');
    return false;
  }

  bindAccounting(
    initial: number,
    limit: number | null,
    persist: (total: number) => void,
    reserveAttempt: () => boolean,
  ): () => void {
    if (this.persist) throw new Error('RunControl already attached to an active run');
    this.spent = Math.max(this.spent, initial);
    this.limit = this.limit ?? limit;
    if (this.limit && this.spent >= this.limit) this.controller.abort('budget_exceeded');
    this.persist = persist;
    this.reserveAttempt = reserveAttempt;
    return () => {
      this.persist = undefined;
      this.reserveAttempt = undefined;
    };
  }

  charge(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.spent += usd;
    if (this.limit && this.spent >= this.limit) this.controller.abort('budget_exceeded');
    try {
      this.persist?.(this.spent);
    } catch (error) {
      this.cancel();
      throw error;
    }
    this.onSpend?.(this.spent);
  }
}
