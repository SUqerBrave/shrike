import type { RateLimit, RequestLimitsConfig, ShrikeConfig } from '@shrike/schema';
import { getRetryAfterMsFromHeaders } from './retry-policy';

export interface RatePolicy extends RateLimit {
  group: string;
  adaptive: RequestLimitsConfig['adaptive'];
}

export function ratePolicy(config: ShrikeConfig, provider: string): RatePolicy | undefined {
  const group = config.providers[provider]?.rateLimitGroup ?? provider;
  const rule = config.requestLimits.rateLimits[group];
  if (!Object.hasOwn(config.requestLimits.rateLimits, group) || !rule || rule.mode === 'off') return undefined;
  return { ...rule, group, adaptive: config.requestLimits.adaptive };
}

export interface Reservation {
  retry?: boolean;
  policy: RatePolicy;
  tokens: number;
}

export interface RateFeedback {
  status: number;
  retryAt?: number;
  requests?: number;
  requestReset?: number;
  tokens?: number;
  tokenReset?: number;
}

export interface RateSnapshot {
  group: string;
  active: number;
  waiting: number;
  rpm: number;
  effectiveRpm: number;
  tpm: number;
  blockedUntil: number;
  last429?: number;
  p50: number;
  p95: number;
  limited: number;
  retries: number;
  concurrencyPenalty: number;
}

export interface SlotRelease {
  (actualTokens?: number): void;
  feedback?(feedback: RateFeedback): void;
}

function resetAt(raw: string | null, now: number): number | undefined {
  if (!raw) return;
  const s = raw.trim();
  if (/^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(s)) {
    let duration = 0;
    for (const [, n, unit] of s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
      duration += Number(n) * (unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60000 : 3600000);
    }
    return now + duration;
  }
  const n = Number(s);
  const at = Number.isFinite(n) ? (n > 1e12 ? n : n > 1e9 ? n * 1000 : now + n * 1000) : Date.parse(s);
  return at > now ? at : undefined;
}

// Only normalized numeric signals go over the socket. Never forward raw headers or prompts.
export function rateFeedback(status: number, headers: Headers, now = Date.now()): RateFeedback {
  const get = (kind: string, field: string) =>
    headers.get('x-ratelimit-' + field + '-' + kind) ?? headers.get('anthropic-ratelimit-' + kind + '-' + field);
  const remaining = (kind: string) => {
    const raw = get(kind, 'remaining');
    return raw && /^\d+$/.test(raw) ? Number(raw) : undefined;
  };
  const wait = getRetryAfterMsFromHeaders(headers);
  return {
    status, retryAt: wait ? now + wait : undefined,
    requests: remaining('requests'), requestReset: resetAt(get('requests', 'reset'), now),
    tokens: remaining('tokens'), tokenReset: resetAt(get('tokens', 'reset'), now),
  };
}

class Bucket {
  requests: number;
  tokens: number;
  effective: number;
  updated: number;
  lastActivity = 0;
  healthySince: number;
  blockedUntil = 0;
  last429?: number;
  limited = 0;
  retries = 0;
  active = 0;
  overloads = 0;
  penalty = 0;
  lastOverload = 0;
  nextRequest = 0;
  spacing = 0;
  spacingUntil = 0;
  tokenReset = 0;
  remainingTokens = Infinity;
  waits: number[] = [];
  history: { at: number; tokens: number }[] = [];

  constructor(public policy: RatePolicy, now: number) {
    this.updated = this.healthySince = now;
    this.effective = this.initialRate();
    this.requests = policy.burst;
    this.tokens = policy.tokensPerMinute ?? Infinity;
  }

  private initialRate(): number {
    const { mode, adaptive, requestsPerMinute } = this.policy;
    return mode === 'adaptive'
      ? Math.min(requestsPerMinute, Math.max(adaptive.minRequestsPerMinute, adaptive.initialRequestsPerMinute))
      : requestsPerMinute;
  }

  refill(now: number): void {
    const elapsed = Math.max(0, now - this.updated) / 60000;
    this.updated = now;
    this.requests = Math.min(this.policy.burst, this.requests + elapsed * this.effective);
    const tpm = this.policy.tokensPerMinute;
    this.tokens = tpm ? Math.min(tpm, this.tokens + elapsed * tpm) : Infinity;
    if (now >= this.tokenReset) this.remainingTokens = Infinity;
    if (now >= this.spacingUntil) this.spacing = 0;
    while (this.history.length && this.history[0]!.at <= now - 60000) this.history.shift();
  }

  configure(policy: RatePolicy, now: number): void {
    this.refill(now);
    const old = this.policy;
    this.policy = policy;
    if (policy.mode !== 'adaptive') this.penalty = 0;
    if (old.mode !== policy.mode || policy.mode !== 'adaptive') this.effective = this.initialRate();
    else this.effective = Math.min(policy.requestsPerMinute, Math.max(policy.adaptive.minRequestsPerMinute, this.effective));
    this.requests = Math.min(policy.burst, this.requests + Math.max(0, policy.burst - old.burst));
    const extra = Math.max(0, (policy.tokensPerMinute ?? 0) - (old.tokensPerMinute ?? 0));
    this.tokens = policy.tokensPerMinute ? Math.min(policy.tokensPerMinute, this.tokens + extra) : Infinity;
  }

  delay(now: number, tokens: number): number {
    this.refill(now);
    const tpm = this.policy.tokensPerMinute;
    // Oversized prompts may consume one full bucket and carry debt into subsequent requests.
    return Math.max(0, this.blockedUntil - now, this.nextRequest - now,
      (1 - this.requests) * 60000 / this.effective,
      tpm ? (Math.min(tokens, tpm) - this.tokens) * 60000 / tpm : 0,
      this.remainingTokens < tokens ? this.tokenReset - now : 0);
  }

  take(now: number, tokens: number, wait: number, retry: boolean) {
    this.refill(now);
    this.lastActivity = now;
    this.requests--;
    this.tokens -= tokens;
    this.remainingTokens -= tokens;
    this.active++;
    this.nextRequest = now + this.spacing;
    if (retry) this.retries++;
    this.waits.push(wait);
    if (this.waits.length > 256) this.waits.shift();
    const record = { at: now, tokens };
    this.history.push(record);
    return (at: number, actual?: number) => {
      this.active--;
      this.lastActivity = at;
      if (actual === undefined || !Number.isFinite(actual) || actual < 0) return;
      this.refill(at);
      this.tokens = Math.min(this.policy.tokensPerMinute ?? Infinity, this.tokens + tokens - actual);
      record.tokens = actual;
    };
  }

  feedback(f: RateFeedback, now: number, queued: boolean): void {
    this.refill(now);
    const { adaptive, mode, requestsPerMinute } = this.policy;
    const interval = adaptive.recoveryIntervalSec * 1000;
    if (f.status === 429) {
      this.limited++;
      if (mode === 'adaptive' && now >= this.blockedUntil && now - (this.last429 ?? -Infinity) >= 1000) {
        this.effective = Math.min(requestsPerMinute, Math.max(adaptive.minRequestsPerMinute,
          Math.floor(this.effective * adaptive.decreaseFactor)));
      }
      this.last429 = now;
      this.blockedUntil = Math.max(this.blockedUntil, f.retryAt ?? now + 1000);
      this.healthySince = this.blockedUntil;
    } else if (f.status === 503) {
      this.healthySince = this.lastOverload = now;
      if (mode === 'adaptive' && ++this.overloads >= 2) {
        this.penalty++;
        this.overloads = 0;
      }
      this.blockedUntil = Math.max(this.blockedUntil, f.retryAt ?? 0);
    } else if (f.status >= 200 && f.status < 300) {
      this.overloads = 0;
      if (mode === 'adaptive' && queued && now - this.healthySince >= interval) {
        this.effective = Math.min(requestsPerMinute, this.effective + adaptive.increaseStep);
        this.healthySince = now;
      }
      if (this.penalty && now - this.lastOverload >= 60000) {
        this.penalty--;
        this.lastOverload = now;
      }
    } else {
      if (f.status >= 500) this.healthySince = now;
      return;
    }
    if (f.requestReset && f.requestReset > now && f.requests !== undefined) {
      if (f.requests === 0) this.blockedUntil = Math.max(this.blockedUntil, f.requestReset);
      else {
        this.spacing = (f.requestReset - now) / f.requests;
        this.spacingUntil = f.requestReset;
        this.nextRequest = Math.max(this.nextRequest, now + this.spacing);
      }
    }
    if (f.tokenReset && f.tokenReset > now && f.tokens !== undefined) {
      this.tokenReset = f.tokenReset;
      this.remainingTokens = f.tokens;
    }
  }

  snapshot(now: number, waiting: number): RateSnapshot {
    this.refill(now);
    const waits = [...this.waits].sort((a, b) => a - b);
    const percentile = (p: number) => waits[Math.ceil(waits.length * p) - 1] ?? 0;
    return {
      group: this.policy.group, active: this.active, waiting,
      rpm: this.history.length, effectiveRpm: this.effective,
      tpm: this.history.reduce((sum, record) => sum + record.tokens, 0),
      blockedUntil: this.blockedUntil, last429: this.last429,
      p50: percentile(0.5), p95: percentile(0.95), limited: this.limited,
      retries: this.retries, concurrencyPenalty: this.penalty,
    };
  }
}

interface Job {
  lane: string;
  limit: number;
  bucket?: Bucket;
  tokens: number;
  start: number;
  retry: boolean;
  grant: (release: SlotRelease) => void;
}

/** FIFO within each quota group. An occupied provider does not stall unrelated lanes. */
export class ProviderGovernor {
  readonly counts = new Map<string, number>();
  private readonly buckets = new Map<string, Bucket>();
  private pending: Job[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly changed?: () => void, private readonly now = Date.now) {}

  get waiting(): number { return this.pending.length; }

  get retainUntil(): number {
    let until = 0;
    for (const bucket of this.buckets.values()) {
      until = Math.max(until, bucket.blockedUntil, bucket.tokenReset, bucket.spacingUntil,
        bucket.lastActivity + 60000,
        bucket.updated + (bucket.policy.burst - bucket.requests) * 60000 / bucket.effective,
        bucket.updated + (bucket.policy.tokensPerMinute ? (1 - bucket.tokens / bucket.policy.tokensPerMinute) * 60000 : 0));
    }
    return until;
  }

  snapshots(): RateSnapshot[] {
    return [...this.buckets.values()].map(b => b.snapshot(this.now(), this.pending.filter(j => j.bucket === b).length));
  }

  configure(lane: string, limit: number, policy?: RatePolicy): void {
    const bucket = policy ? this.bucket(policy) : undefined;
    for (const job of this.pending) {
      if (job.lane !== lane) continue;
      job.limit = limit;
      job.bucket = bucket;
    }
    this.drain();
  }

  private bucket(policy: RatePolicy): Bucket {
    let bucket = this.buckets.get(policy.group);
    if (!bucket) {
      bucket = new Bucket(policy, this.now());
      this.buckets.set(policy.group, bucket);
    } else bucket.configure(policy, this.now());
    return bucket;
  }

  enqueue(lane: string, limit: number, reservation: Reservation | undefined,
    grant: Job['grant'], adopt = false): () => void {
    const bucket = reservation && this.bucket(reservation.policy);
    const job: Job = { lane, limit, bucket, tokens: reservation?.tokens ?? 0,
      retry: reservation?.retry ?? false, start: this.now(), grant };
    if (adopt) this.start(job);
    else this.pending.push(job);
    this.drain();
    return () => {
      this.pending = this.pending.filter(j => j !== job);
      this.drain();
    };
  }

  acquire(lane: string, limit: number, signal?: AbortSignal, reservation?: Reservation): Promise<SlotRelease> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => { cancel(); reject(signal?.reason); };
      signal?.addEventListener('abort', abort, { once: true });
      const cancel = this.enqueue(lane, limit, reservation, release => {
        signal?.removeEventListener('abort', abort);
        resolve(release);
      });
    });
  }

  private start(job: Job): void {
    const { lane, bucket } = job;
    const now = this.now();
    this.counts.set(lane, (this.counts.get(lane) ?? 0) + 1);
    const settle = bucket?.take(now, job.tokens, now - job.start, job.retry);
    let released = false;
    const release: SlotRelease = actual => {
      if (released) return;
      released = true;
      settle?.(this.now(), actual);
      const count = this.counts.get(lane)! - 1;
      if (count) this.counts.set(lane, count);
      else this.counts.delete(lane);
      this.drain();
    };
    release.feedback = feedback => {
      if (released || !bucket) return;
      bucket.feedback(feedback, this.now(), this.pending.some(j => j.bucket === bucket));
      this.drain();
    };
    job.grant(release);
  }

  private drain(): void {
    clearTimeout(this.timer);
    const blocked = new Set<Bucket>();
    let delay = Infinity;
    this.pending = this.pending.filter(job => {
      const { bucket, lane } = job;
      if ((this.counts.get(lane) ?? 0) >= Math.max(1, job.limit - (bucket?.penalty ?? 0))) return true;
      if (bucket) {
        if (blocked.has(bucket)) return true;
        const wait = bucket.delay(this.now(), job.tokens);
        if (wait > 0) {
          blocked.add(bucket);
          delay = Math.min(delay, wait);
          return true;
        }
      }
      this.start(job);
      return false;
    });
    if (Number.isFinite(delay)) this.timer = setTimeout(() => this.drain(), Math.min(2147483647, Math.ceil(delay)));
    this.changed?.();
  }
}
