interface Waiter {
  readonly limit: number;
  readonly grant: () => void;
}

interface Lane {
  running: number;
  waiting: Waiter[];
}

/** Per-process, per-provider in-flight LLM request slots. */
export class ProviderRequestLimiter {
  private readonly lanes = new Map<string, Lane>();

  async acquire(providerId: string, limit: number | undefined, signal?: AbortSignal): Promise<() => void> {
    if (limit === undefined) return () => {};
    const normalized = Math.max(1, Math.floor(limit));
    let lane = this.lanes.get(providerId);
    if (!lane) {
      lane = { running: 0, waiting: [] };
      this.lanes.set(providerId, lane);
    }
    const owned = lane;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      owned.running -= 1;
      this.grant(providerId, owned);
    };

    if (owned.running < normalized) {
      owned.running += 1;
      return release;
    }
    if (signal?.aborted) throw signal.reason ?? new DOMException('Provider request aborted', 'AbortError');

    const { promise, resolve, reject } = Promise.withResolvers<() => void>();
    const waiter: Waiter = {
      limit: normalized,
      grant: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(release);
      },
    };
    const onAbort = (): void => {
      const index = owned.waiting.indexOf(waiter);
      if (index >= 0) owned.waiting.splice(index, 1);
      reject(signal?.reason ?? new DOMException('Provider request aborted', 'AbortError'));
    };
    owned.waiting.push(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
    return promise;
  }

  private grant(providerId: string, lane: Lane): void {
    const waiting: Waiter[] = [];
    for (const waiter of lane.waiting) {
      if (lane.running < waiter.limit) {
        lane.running += 1;
        waiter.grant();
      } else {
        waiting.push(waiter);
      }
    }
    lane.waiting = waiting;
    if (lane.running === 0 && waiting.length === 0) this.lanes.delete(providerId);
  }
}

/** Shared by Router instances so one process cannot bypass a provider cap by constructing another Router. */
export const processProviderRequestLimiter = new ProviderRequestLimiter();
