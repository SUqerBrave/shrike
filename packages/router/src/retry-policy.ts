import { scheduler } from 'node:timers/promises';

/** Shared across all models and credentials in one recovery operation. */
export class RetryBudget {
  waitedMs = 0;

  constructor(readonly deadlineMs = Infinity) {}

  fitsDeadline(delayMs = 0): boolean {
    return Date.now() + delayMs < this.deadlineMs;
  }

  exceedsWaitCap(delayMs: number, maxWaitMs: number): boolean {
    return maxWaitMs > 0 && this.waitedMs + delayMs > maxWaitMs;
  }
}

function parseRetryAfterMsHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = Number(value.trim());
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms) : undefined;
}

function parseRetryAfterHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) return numeric > 0 ? Math.ceil(numeric * 1000) : undefined;
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return dateMs > Date.now() ? Math.ceil(dateMs - Date.now()) : undefined;
}

function parseResetHeader(value: string | null, unit: 'ms' | 's'): number | undefined {
  if (!value) return undefined;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  if (unit === 's' && numeric <= 1e9) return Math.ceil(numeric * 1000);
  if (unit === 'ms' && numeric <= 1e9) return Math.ceil(numeric);

  const targetMs = numeric > 1e12 ? numeric : unit === 's' ? numeric * 1000 : numeric > 1e9 ? numeric * 1000 : numeric;
  return targetMs > Date.now() ? Math.ceil(targetMs - Date.now()) : undefined;
}

/** Longest provider-declared wait wins across common retry/reset headers. */
export function getRetryAfterMsFromHeaders(headers: Headers): number | undefined {
  const candidates = [
    parseRetryAfterMsHeader(headers.get('retry-after-ms')),
    parseRetryAfterHeader(headers.get('retry-after')),
    parseResetHeader(headers.get('x-ratelimit-reset-ms'), 'ms'),
    parseResetHeader(headers.get('x-ratelimit-reset'), 's'),
  ].filter((value): value is number => value !== undefined);
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

/** One-based retry attempt, capped exponential growth, and 75–100% jitter. */
export function calculateRetryBackoffDelayMs(
  baseDelayMs: number,
  attempt: number,
  maxBackoffMs: number,
  random: () => number = Math.random,
): number {
  if (baseDelayMs <= 0) return 0;
  const capped = Math.min(maxBackoffMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.max(0, Math.round(capped * (0.75 + random() * 0.25)));
}

export async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    signal?.throwIfAborted();
    return;
  }
  await scheduler.wait(Math.ceil(delayMs), { signal });
}
