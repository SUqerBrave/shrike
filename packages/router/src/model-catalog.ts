import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { ProviderConfig, ShrikeConfig } from '@shrike/schema';
import { getLoginProviderDef, isSupportedProviderModelEntry } from './auth-providers';
import { resolveProviderAuth, type AuthStore } from './auth-store';
import { MODEL_PRESETS } from './config-writer';

export type ModelSource = 'live' | 'cache' | 'configured' | 'preset' | 'custom';

export interface DiscoveredModel {
  readonly id: string;
  readonly ref: string;
  readonly providerId: string;
  readonly displayName?: string;
  readonly ownedBy?: string;
  readonly source: ModelSource;
}

export type ProviderDiscoveryStatus =
  | 'ok'
  | 'unauthenticated'
  | 'unavailable'
  | 'static_only'
  | 'error';

export interface ProviderDiscoveryResult {
  readonly providerId: string;
  readonly status: ProviderDiscoveryStatus;
  readonly models: DiscoveredModel[];
  readonly fetchedAt: string;
  readonly latencyMs: number;
  readonly detail?: string;
}

interface CacheEntry {
  models: Array<{ id: string; displayName?: string; ownedBy?: string }>;
  fetchedAt: string;
}

export const DEFAULT_MODEL_CACHE_PATH = resolve(homedir(), '.shrike', 'model-cache.json');

function resolveProviderBaseUrl(provider: ProviderConfig, authBaseUrl?: string): string | null {
  if (authBaseUrl) return authBaseUrl.replace(/\/+$/, '');
  if (provider.baseUrl) return provider.baseUrl.replace(/\/+$/, '');
  if (provider.runtime === 'direct_api') {
    if ((provider.adapter ?? 'openai') === 'anthropic') {
      return 'https://api.anthropic.com';
    }
    if (provider.adapter === 'openai') {
      return 'https://api.openai.com/v1';
    }
  }
  return null;
}

function cacheKeyFor(providerId: string, provider: ProviderConfig, authBaseUrl?: string): string {
  return `${providerId}|${resolveProviderBaseUrl(provider, authBaseUrl) ?? provider.runtime}`;
}

export function loadModelCache(cachePath: string = DEFAULT_MODEL_CACHE_PATH): Record<string, CacheEntry> {
  try {
    if (!existsSync(cachePath)) return {};
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, CacheEntry>;
    }
    return {};
  } catch {
    return {};
  }
}

export function saveModelCache(
  entries: Readonly<Record<string, CacheEntry>>,
  cachePath: string = DEFAULT_MODEL_CACHE_PATH,
): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, cachePath);
  } catch {
    // Non-fatal in read-only or sandboxed environments
  }
}

function parseModelsPayload(
  providerId: string,
  payload: unknown,
): DiscoveredModel[] {
  const obj = payload as { data?: unknown; models?: unknown } | null;
  const rawList = Array.isArray(obj?.data)
    ? obj.data
    : Array.isArray(obj?.models)
      ? obj.models
      : Array.isArray(payload)
        ? payload
        : [];

  const seen = new Set<string>();
  const out: DiscoveredModel[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as {
      id?: unknown;
      name?: unknown;
      display_name?: unknown;
      owned_by?: unknown;
      type?: unknown;
      info?: unknown;
    };
    if (!isSupportedProviderModelEntry(providerId, rec)) continue;
    let infoName: unknown;
    if (rec.info && typeof rec.info === 'object' && 'name' in rec.info) {
      infoName = rec.info.name;
    }
    const rawId =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim().replace(/^models\//, '')
          : '';
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    const rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
    const displayName =
      providerId === 'aimlapi'
        ? (typeof infoName === 'string' ? infoName.trim() : '') ||
          rawName ||
          (typeof rec.display_name === 'string' ? rec.display_name : undefined)
        : typeof rec.display_name === 'string'
          ? rec.display_name
          : undefined;
    out.push({
      id: rawId,
      ref: `${providerId}/${rawId}`,
      providerId,
      displayName: displayName || undefined,
      ownedBy: typeof rec.owned_by === 'string' ? rec.owned_by : undefined,
      source: 'live',
    });
  }

  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function discoverProviderModels(
  providerId: string,
  provider: ProviderConfig,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; authStore?: AuthStore },
): Promise<ProviderDiscoveryResult> {
  const started = performance.now();
  const fetchedAt = new Date().toISOString();
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts?.timeoutMs ?? 6000;

  if (provider.runtime === 'harness_acp' || provider.runtime === 'harness_jsonrpc') {
    const cmd = provider.command ?? '';
    const found = cmd ? Bun.which(cmd) : null;
    return {
      providerId,
      status: 'static_only',
      models: [],
      fetchedAt,
      latencyMs: Math.round(performance.now() - started),
      detail: found ? `CLI detected (${found})` : `CLI not found (${cmd || 'unset'})`,
    };
  }

  const auth = resolveProviderAuth(providerId, provider, opts?.authStore);
  const baseUrl = resolveProviderBaseUrl(provider, auth.baseUrl);
  if (!baseUrl) {
    return {
      providerId,
      status: 'unavailable',
      models: [],
      fetchedAt,
      latencyMs: Math.round(performance.now() - started),
      detail: 'Missing baseUrl',
    };
  }

  const isAnthropic =
    provider.runtime === 'direct_api' && (provider.adapter ?? 'openai') === 'anthropic';
  const apiKey = auth.apiKey;

  if ((provider.billing === 'metered_usd' || provider.billing === 'subscription') && !apiKey) {
    return {
      providerId,
      status: 'unauthenticated',
      models: [],
      fetchedAt,
      latencyMs: Math.round(performance.now() - started),
      detail: getLoginProviderDef(providerId) ? auth.detail : 'No credentials resolved for this custom provider',
    };
  }

  const endpoint = isAnthropic ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
  const headers: Record<string, string> = {};
  if (isAnthropic) {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);

  try {
    const res = await fetchFn(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - started);

    if (res.status === 401 || res.status === 403) {
      return {
        providerId,
        status: 'unauthenticated',
        models: [],
        fetchedAt,
        latencyMs,
        detail: res.status === 401
          ? `HTTP 401 from ${endpoint}: credentials were rejected`
          : `HTTP 403 from ${endpoint}: access to the model catalog was denied`,
      };
    }
    if (!res.ok) {
      return {
        providerId,
        status: 'error',
        models: [],
        fetchedAt,
        latencyMs,
        detail: res.status === 429
          ? `HTTP 429 from ${endpoint}: model catalog request was rate limited`
          : `HTTP ${res.status} from ${endpoint}`,
      };
    }

    const json: unknown = await res.json();
    const models = parseModelsPayload(providerId, json);
    return {
      providerId,
      status: 'ok',
      models,
      fetchedAt,
      latencyMs,
      detail: `${models.length} model(s) via ${endpoint}`,
    };
  } catch (err) {
    return {
      providerId,
      status: 'unavailable',
      models: [],
      fetchedAt,
      latencyMs: Math.round(performance.now() - started),
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function collectConfiguredModelIdsByProvider(config: ShrikeConfig): Record<string, string[]> {
  const map: Record<string, Set<string>> = {};
  const addRef = (ref: string) => {
    const slash = ref.indexOf('/');
    if (slash <= 0 || slash >= ref.length - 1) return;
    const pid = ref.slice(0, slash);
    const mid = ref.slice(slash + 1);
    if (!map[pid]) map[pid] = new Set();
    map[pid]!.add(mid);
  };

  for (const rc of Object.values(config.modelRoles)) {
    addRef(rc.primary);
  }
  for (const list of Object.values(config.retry.fallbackChains)) {
    for (const ref of list) addRef(ref);
  }

  const out: Record<string, string[]> = {};
  for (const [pid, set] of Object.entries(map)) {
    out[pid] = [...set].sort();
  }
  return out;
}

export function hydrateCatalogFromCache(
  config: ShrikeConfig,
  cachePath: string = DEFAULT_MODEL_CACHE_PATH,
): Record<string, ProviderDiscoveryResult> {
  const cache = loadModelCache(cachePath);
  const out: Record<string, ProviderDiscoveryResult> = {};
  for (const [pid, provider] of Object.entries(config.providers)) {
    const entry = cache[cacheKeyFor(pid, provider)];
    if (!entry || !Array.isArray(entry.models) || entry.models.length === 0) continue;
    out[pid] = {
      providerId: pid,
      status: 'ok',
      models: entry.models.map((m) => ({
        id: m.id,
        ref: `${pid}/${m.id}`,
        providerId: pid,
        displayName: m.displayName,
        ownedBy: m.ownedBy,
        source: 'cache' as const,
      })),
      fetchedAt: entry.fetchedAt,
      latencyMs: 0,
      detail: `${entry.models.length} cached`,
    };
  }
  return out;
}

export async function discoverAllProviderModels(
  config: ShrikeConfig,
  opts?: {
    providerId?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    cachePath?: string;
    authStore?: AuthStore;
  },
): Promise<Record<string, ProviderDiscoveryResult>> {
  const cachePath = opts?.cachePath ?? DEFAULT_MODEL_CACHE_PATH;
  const cache = loadModelCache(cachePath);
  const configured = collectConfiguredModelIdsByProvider(config);

  const targets = opts?.providerId
    ? Object.entries(config.providers).filter(([id]) => id === opts.providerId)
    : Object.entries(config.providers);

  const results = await Promise.all(
    targets.map(async ([pid, provider]) => {
      const auth = resolveProviderAuth(pid, provider, opts?.authStore);
      const live = await discoverProviderModels(pid, provider, {
        fetchImpl: opts?.fetchImpl,
        timeoutMs: opts?.timeoutMs,
        authStore: opts?.authStore,
      });
      const ck = cacheKeyFor(pid, provider, auth.baseUrl);

      if (live.status === 'ok' && live.models.length > 0) {
        cache[ck] = {
          models: live.models.map((m) => ({
            id: m.id,
            displayName: m.displayName,
            ownedBy: m.ownedBy,
          })),
          fetchedAt: live.fetchedAt,
        };
        // Also append configured refs that the gateway didn't list
        const seen = new Set(live.models.map((m) => m.id));
        const extra: DiscoveredModel[] = [];
        for (const mid of configured[pid] ?? []) {
          if (!seen.has(mid)) {
            extra.push({
              id: mid,
              ref: `${pid}/${mid}`,
              providerId: pid,
              source: 'configured',
            });
          }
        }
        return [pid, { ...live, models: [...live.models, ...extra] }] as const;
      }

      // Fall back to cache when offline/unauthenticated
      const cached = cache[ck];
      if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
        const models: DiscoveredModel[] = cached.models.map((m) => ({
          id: m.id,
          ref: `${pid}/${m.id}`,
          providerId: pid,
          displayName: m.displayName,
          ownedBy: m.ownedBy,
          source: 'cache',
        }));
        return [
          pid,
          {
            ...live,
            models,
            detail: `${live.detail ?? live.status} (using ${models.length} cached)`,
          },
        ] as const;
      }

      return [pid, live] as const;
    }),
  );

  saveModelCache(cache, cachePath);

  const out: Record<string, ProviderDiscoveryResult> = {};
  for (const [pid, res] of results) {
    out[pid] = { ...res, models: [...res.models] };
  }
  return out;
}

export function getProviderModelCandidates(
  config: ShrikeConfig,
  providerId: string,
  catalog?: Readonly<Record<string, ProviderDiscoveryResult>>,
): DiscoveredModel[] {
  const seen = new Set<string>();
  const out: DiscoveredModel[] = [];

  const push = (m: DiscoveredModel) => {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    out.push(m);
  };

  // 1. Live or cached models discovered from provider endpoint
  const entry = catalog?.[providerId];
  if (entry && entry.models.length > 0) {
    for (const m of entry.models) push(m);
  }

  // 2. Models explicitly configured in modelRoles / fallbackChains
  const configured = collectConfiguredModelIdsByProvider(config)[providerId] ?? [];
  for (const mid of configured) {
    push({
      id: mid,
      ref: `${providerId}/${mid}`,
      providerId,
      source: 'configured',
    });
  }

  // 3. Fallback presets ONLY if no live/cache/configured models were found at all
  if (out.length === 0) {
    for (const mid of MODEL_PRESETS[providerId] ?? []) {
      push({
        id: mid,
        ref: `${providerId}/${mid}`,
        providerId,
        source: 'preset',
      });
    }
  }

  return out;
}
