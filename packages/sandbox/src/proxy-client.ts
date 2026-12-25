export interface ProxyExchange {
  exchangeId: string;
  method: string;
  url: string;
  host: string;
  status: number;
  durationMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBodyPreview: string;
  responseBodyPreview: string;
}

export interface RaceBurstResult {
  mode: string;
  concurrency: number;
  statusCounts: Record<string, number>;
  exchangeIds: string[];
  items: Array<{
    index: number;
    exchangeId: string;
    status: number;
    durationMs: number;
    error: string | null;
  }>;
}

export class ShrikeProxyClient {
  readonly controlUrl: string;

  constructor(controlUrl: string) {
    this.controlUrl = controlUrl.replace(/\/+$/, '');
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await fetch(`${this.controlUrl}/health`);
      return res.ok;
    } catch {
      return false;
    }
  }

  async waitUntilReady(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.healthCheck()) return;
      await Bun.sleep(50);
    }
    throw new Error(`shrike-proxy control API did not become ready at ${this.controlUrl} within ${timeoutMs}ms`);
  }

  async listExchanges(opts?: { host?: string; pathContains?: string; method?: string; limit?: number }): Promise<ProxyExchange[]> {
    const res = await fetch(`${this.controlUrl}/api/exchanges`);
    if (!res.ok) throw new Error(`proxy_list_requests failed: HTTP ${res.status}`);
    let items = (await res.json()) as ProxyExchange[];
    if (opts?.host) items = items.filter((i) => i.host.includes(opts.host!));
    if (opts?.pathContains) items = items.filter((i) => i.url.includes(opts.pathContains!));
    if (opts?.method) items = items.filter((i) => i.method.toUpperCase() === opts.method!.toUpperCase());
    if (opts?.limit) items = items.slice(-opts.limit);
    return items;
  }

  async viewExchange(exchangeId: string): Promise<ProxyExchange> {
    const res = await fetch(`${this.controlUrl}/api/exchanges/${encodeURIComponent(exchangeId)}`);
    if (!res.ok) throw new Error(`Exchange "${exchangeId}" not found (HTTP ${res.status})`);
    return (await res.json()) as ProxyExchange;
  }

  async replayExchange(
    exchangeId: string,
    overrides?: { path?: string; headers?: Record<string, string>; body?: string },
  ): Promise<ProxyExchange> {
    const res = await fetch(`${this.controlUrl}/api/exchanges/${encodeURIComponent(exchangeId)}/replay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(overrides ?? {}),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`proxy_replay failed (HTTP ${res.status}): ${txt}`);
    }
    return (await res.json()) as ProxyExchange;
  }

  async runRaceBurst(req: {
    host: string;
    port: number;
    rawHttpRequest: string;
    concurrency: number;
  }): Promise<RaceBurstResult> {
    const res = await fetch(`${this.controlUrl}/api/race/burst`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`run_race_burst failed (HTTP ${res.status}): ${txt}`);
    }
    return (await res.json()) as RaceBurstResult;
  }

  async verifyExchangeIds(ids: readonly string[]): Promise<{ ok: boolean; missing: string[] }> {
    if (ids.length === 0) return { ok: true, missing: [] };
    const existing = await this.listExchanges({ limit: 100 });
    const known = new Set(existing.map((e) => e.exchangeId));
    const missing = ids.filter((id) => !known.has(id));
    return { ok: missing.length === 0, missing };
  }
}
