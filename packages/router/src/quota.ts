import type { ProviderConfig } from '@shrike/schema';

export interface QuotaPause {
  readonly group: string;
  readonly until: number;
}

// Share a window across aliases without inspecting or retaining secret values.
export function quotaGroup(id: string, provider: ProviderConfig): string {
  return provider.rateLimitGroup ?? provider.apiKeyEnv ?? id;
}

// Scope quota pause windows per stored credential when present so multiple accounts rotate independently.
export function quotaKey(id: string, provider: ProviderConfig, credentialId?: number): string {
  const base = quotaGroup(id, provider);
  return credentialId !== undefined ? `${base}#cred:${credentialId}` : base;
}

export function isQuotaResponse(status: number, body: string): boolean {
  return status === 402 || (status === 429 &&
    /quota|billing|credit|GoUsageLimitError|usage limit reached/i.test(body));
}

export function resetDelay(message: string): number | undefined {
  const duration = /resets? in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(message)?.[1];
  if (!duration) return;
  const units: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
  let seconds = 0;
  for (const [, count, unit] of duration.toLowerCase().matchAll(/(\d+)\s*([dhms])/g)) {
    seconds += Number(count) * units[unit!]!;
  }
  if (seconds > 0 && Number.isSafeInteger(seconds * 1000)) return seconds * 1000;
}

export class QuotaWindows {
  private readonly resets = new Map<string, number>();

  current(group: string): QuotaPause | undefined {
    const until = this.resets.get(group);
    if (until && until > Date.now()) return { group, until };
    this.resets.delete(group);
  }

  pause(group: string, delayMs: number): void {
    const until = Date.now() + delayMs;
    if (Number.isSafeInteger(until) && until > (this.resets.get(group) ?? 0)) {
      this.resets.set(group, until);
    }
  }

  clear(group: string): void {
    this.resets.delete(group);
  }
}
