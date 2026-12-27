import { ProviderGovernor } from './provider-governor';

/** Per-process admission for deployments without a shared daemon. */
export class ProviderRequestLimiter {
  readonly governor = new ProviderGovernor();

  async acquire(providerId: string, limit: number | undefined, signal?: AbortSignal): Promise<() => void> {
    if (limit === undefined) return () => {};
    return this.governor.acquire(providerId, Math.max(1, Math.floor(limit)), signal);
  }
}

export const processProviderRequestLimiter = new ProviderRequestLimiter();
