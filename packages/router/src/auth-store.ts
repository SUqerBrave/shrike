import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { ProviderConfig } from '@shrike/schema';

export const DEFAULT_AUTH_DB_PATH = resolve(homedir(), '.shrike', 'auth.db');

export type CredentialType = 'api_key' | 'oauth' | 'cli_harness';

export interface StoredCredential {
  readonly id: number;
  readonly providerId: string;
  readonly type: CredentialType;
  readonly accountLabel: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly baseUrl?: string;
  readonly metadata?: Record<string, unknown>;
  readonly isDefault: boolean;
  readonly updatedAt: string;
}

export interface SaveCredentialInput {
  readonly providerId: string;
  readonly type: CredentialType;
  readonly accountLabel?: string;
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly baseUrl?: string;
  readonly metadata?: Record<string, unknown>;
  readonly setAsDefault?: boolean;
}

export interface ResolvedProviderAuth {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly source: 'env' | 'api_key' | 'oauth' | 'cli_harness' | 'none';
  readonly detail: string;
  readonly credentialId?: number;
  readonly accountLabel?: string;
  readonly expired?: boolean;
}

export type OAuthRefresher = (
  cred: StoredCredential,
  signal?: AbortSignal,
) => Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}>;

interface CredentialRow {
  id: number;
  provider_id: string;
  type: string;
  account_label: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: number | null;
  base_url: string | null;
  metadata_json: string | null;
  is_default: number;
  updated_at: string;
}

function rowToCredential(row: CredentialRow): StoredCredential {
  let metadata: Record<string, unknown> | undefined;
  if (row.metadata_json) {
    try {
      const parsed: unknown = JSON.parse(row.metadata_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      metadata = undefined;
    }
  }
  return {
    id: row.id,
    providerId: row.provider_id,
    type: row.type as CredentialType,
    accountLabel: row.account_label,
    accessToken: row.access_token,
    refreshToken: row.refresh_token ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    baseUrl: row.base_url ?? undefined,
    metadata,
    isDefault: row.is_default === 1,
    updatedAt: row.updated_at,
  };
}

export class AuthStore {
  readonly dbPath: string;
  private readonly db: Database;

  constructor(dbPath: string = DEFAULT_AUTH_DB_PATH) {
    this.dbPath = dbPath;
    const parent = dirname(dbPath);
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      try {
        chmodSync(parent, 0o700);
      } catch {
        // Best-effort for platform compatibility
      }
    }

    this.db = new Database(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_id TEXT NOT NULL,
        type TEXT NOT NULL,
        account_label TEXT NOT NULL DEFAULT 'default',
        access_token TEXT NOT NULL DEFAULT '',
        refresh_token TEXT,
        expires_at INTEGER,
        base_url TEXT,
        metadata_json TEXT,
        is_default INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        UNIQUE(provider_id, account_label)
      );
    `);
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Best-effort for platform compatibility
    }
  }

  saveCredential(input: SaveCredentialInput): StoredCredential {
    const accountLabel = (input.accountLabel ?? 'default').trim() || 'default';
    const accessToken = input.accessToken ?? '';
    const refreshToken = input.refreshToken ?? null;
    const expiresAt = input.expiresAt ?? null;
    const baseUrl = input.baseUrl?.trim() ? input.baseUrl.trim() : null;
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;
    const setAsDefault = input.setAsDefault !== false;
    const updatedAt = new Date().toISOString();

    const tx = this.db.transaction(() => {
      if (setAsDefault) {
        this.db
          .query('UPDATE credentials SET is_default = 0 WHERE provider_id = ?')
          .run(input.providerId);
      }
      this.db
        .query(
          `INSERT INTO credentials (
             provider_id, type, account_label, access_token, refresh_token,
             expires_at, base_url, metadata_json, is_default, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(provider_id, account_label) DO UPDATE SET
             type = excluded.type,
             access_token = excluded.access_token,
             refresh_token = excluded.refresh_token,
             expires_at = excluded.expires_at,
             base_url = excluded.base_url,
             metadata_json = excluded.metadata_json,
             is_default = CASE WHEN ? = 1 THEN 1 ELSE credentials.is_default END,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.providerId,
          input.type,
          accountLabel,
          accessToken,
          refreshToken,
          expiresAt,
          baseUrl,
          metadataJson,
          setAsDefault ? 1 : 0,
          updatedAt,
          setAsDefault ? 1 : 0,
        );
    });
    tx();

    const saved = this.getCredential(input.providerId, accountLabel);
    if (!saved) {
      throw new Error(`Failed to persist credential for "${input.providerId}"`);
    }
    return saved;
  }

  getCredential(providerId: string, accountLabel?: string): StoredCredential | null {
    if (accountLabel) {
      const row = this.db
        .query(
          'SELECT * FROM credentials WHERE provider_id = ? AND account_label = ? LIMIT 1',
        )
        .get(providerId, accountLabel) as CredentialRow | null;
      return row ? rowToCredential(row) : null;
    }

    const row = this.db
      .query(
        'SELECT * FROM credentials WHERE provider_id = ? ORDER BY is_default DESC, updated_at DESC, id DESC LIMIT 1',
      )
      .get(providerId) as CredentialRow | null;
    return row ? rowToCredential(row) : null;
  }

  getCredentialById(id: number): StoredCredential | null {
    const row = this.db
      .query('SELECT * FROM credentials WHERE id = ? LIMIT 1')
      .get(id) as CredentialRow | null;
    return row ? rowToCredential(row) : null;
  }

  listCredentials(providerId?: string): StoredCredential[] {
    const rows = providerId
      ? (this.db
          .query(
            'SELECT * FROM credentials WHERE provider_id = ? ORDER BY is_default DESC, updated_at DESC, id DESC',
          )
          .all(providerId) as CredentialRow[])
      : (this.db
          .query(
            'SELECT * FROM credentials ORDER BY provider_id ASC, is_default DESC, updated_at DESC, id DESC',
          )
          .all() as CredentialRow[]);
    return rows.map(rowToCredential);
  }

  deleteCredential(providerId: string, accountLabel?: string): number {
    const result = accountLabel
      ? this.db
          .query('DELETE FROM credentials WHERE provider_id = ? AND account_label = ?')
          .run(providerId, accountLabel)
      : this.db.query('DELETE FROM credentials WHERE provider_id = ?').run(providerId);
    return result.changes;
  }

  clearAll(): number {
    const result = this.db.query('DELETE FROM credentials').run();
    return result.changes;
  }

  hasCredential(providerId: string): boolean {
    const row = this.db
      .query('SELECT 1 FROM credentials WHERE provider_id = ? LIMIT 1')
      .get(providerId);
    return row !== null;
  }

  close(): void {
    this.db.close();
  }
}

let defaultStoreInstance: AuthStore | null = null;
let defaultStorePath: string | null = null;

export function getDefaultAuthStore(): AuthStore {
  const targetPath = process.env.SHRIKE_AUTH_DB?.trim()
    ? resolve(process.env.SHRIKE_AUTH_DB.trim())
    : DEFAULT_AUTH_DB_PATH;
  if (!defaultStoreInstance || defaultStorePath !== targetPath) {
    defaultStoreInstance?.close();
    defaultStoreInstance = new AuthStore(targetPath);
    defaultStorePath = targetPath;
  }
  return defaultStoreInstance;
}

const SIBLING_SUFFIXES = ['_fast', '_utility', '_frontier', '_sandbox'] as const;

function candidateCredentialIds(providerId: string): string[] {
  const ids = [providerId];
  for (const suffix of SIBLING_SUFFIXES) {
    if (providerId.endsWith(suffix)) {
      const base = providerId.slice(0, -suffix.length);
      if (base) {
        if (!ids.includes(base)) ids.push(base);
        const apiAlias = `${base}_api`;
        if (!ids.includes(apiAlias)) ids.push(apiAlias);
      }
    }
  }
  return ids;
}

export function listProviderCredentialCandidates(
  providerId: string,
  authStore?: AuthStore,
): StoredCredential[] {
  const store = authStore ?? getDefaultAuthStore();
  const candidates: StoredCredential[] = [];
  const seen = new Set<number>();
  for (const candidateProviderId of candidateCredentialIds(providerId)) {
    for (const cred of store.listCredentials(candidateProviderId)) {
      if (seen.has(cred.id)) continue;
      seen.add(cred.id);
      candidates.push(cred);
    }
  }
  return candidates;
}

function findCredentialWithSibling(
  store: AuthStore,
  providerId: string,
): { cred: StoredCredential; matchedProviderId: string } | null {
  for (const cid of candidateCredentialIds(providerId)) {
    const cred = store.getCredential(cid);
    if (cred) {
      return { cred, matchedProviderId: cid };
    }
  }
  return null;
}

function resolveStoredCredential(
  cred: StoredCredential,
  provider: ProviderConfig,
): ResolvedProviderAuth | null {
  const baseUrl = cred.baseUrl ?? provider.baseUrl;
  if (cred.type === 'oauth') {
    const isExpired =
      cred.expiresAt !== undefined && Date.now() >= cred.expiresAt - 60_000;
    if (isExpired) {
      return {
        apiKey: '',
        baseUrl,
        source: 'oauth',
        credentialId: cred.id,
        accountLabel: cred.accountLabel,
        detail: 'OAuth token expired',
        expired: true,
      };
    }
    return {
      apiKey: cred.accessToken,
      baseUrl,
      source: 'oauth',
      credentialId: cred.id,
      accountLabel: cred.accountLabel,
      detail: `OAUTH:${cred.accountLabel}`,
    };
  }
  if (cred.type === 'api_key' && cred.accessToken) {
    return {
      apiKey: cred.accessToken,
      baseUrl,
      source: 'api_key',
      credentialId: cred.id,
      accountLabel: cred.accountLabel,
      detail: `STORED:${cred.accountLabel}`,
    };
  }
  return null;
}

export function resolveProviderAuth(
  providerId: string,
  provider: ProviderConfig,
  authStore?: AuthStore,
  options?: { credentialId?: number },
): ResolvedProviderAuth {
  if (provider.runtime === 'harness_acp' || provider.runtime === 'harness_jsonrpc') {
    const cmd = provider.command ?? (provider.runtime === 'harness_jsonrpc' ? 'codex' : 'claude');
    const resolved = Bun.which(cmd);
    if (resolved) {
      return { apiKey: '', source: 'cli_harness', detail: `CLI:${cmd}` };
    }
    return { apiKey: '', source: 'none', detail: `CLI missing: ${cmd}` };
  }

  const isAnthropic =
    provider.runtime === 'direct_api' && (provider.adapter ?? 'openai') === 'anthropic';
  const envName = provider.apiKeyEnv ?? (isAnthropic ? 'ANTHROPIC_API_KEY' : undefined);
  const credentialId = options?.credentialId;

  // An explicit credential bypasses environment and default-account selection.
  if (credentialId === undefined && envName) {
    const envVal = process.env[envName]?.trim();
    if (envVal) {
      return {
        apiKey: envVal,
        baseUrl: provider.baseUrl,
        source: 'env',
        detail: `ENV:${envName}`,
      };
    }
  }

  let found: { cred: StoredCredential; matchedProviderId: string } | null = null;
  try {
    const store = authStore ?? getDefaultAuthStore();
    if (credentialId !== undefined) {
      const cred = store.getCredentialById(credentialId);
      found = cred ? { cred, matchedProviderId: cred.providerId } : null;
    } else {
      found = findCredentialWithSibling(store, providerId);
    }
  } catch {
    found = null;
  }

  if (found) {
    const resolved = resolveStoredCredential(found.cred, provider);
    if (resolved) return resolved;
  }

  return {
    apiKey: '',
    baseUrl: provider.baseUrl,
    source: 'none',
    detail:
      credentialId !== undefined
        ? `Credential #${credentialId} not found or unusable`
        : envName
          ? `Unauthenticated (${envName} / shrike login ${providerId})`
          : 'No credentials',
  };
}

export async function resolveProviderAuthAsync(
  providerId: string,
  provider: ProviderConfig,
  opts?: {
    authStore?: AuthStore;
    refreshers?: Readonly<Record<string, OAuthRefresher>>;
    signal?: AbortSignal;
    credentialId?: number;
  },
): Promise<ResolvedProviderAuth> {
  const initial = resolveProviderAuth(providerId, provider, opts?.authStore, {
    credentialId: opts?.credentialId,
  });
  if (!initial.expired) return initial;

  const store = opts?.authStore ?? getDefaultAuthStore();
  let found: { cred: StoredCredential; matchedProviderId: string } | null;
  if (opts?.credentialId !== undefined) {
    const cred = store.getCredentialById(opts.credentialId);
    found = cred ? { cred, matchedProviderId: cred.providerId } : null;
  } else {
    found = findCredentialWithSibling(store, providerId);
  }
  if (!found) return initial;

  const refresher =
    opts?.refreshers?.[found.matchedProviderId] ?? opts?.refreshers?.[providerId];
  if (!refresher) return initial;

  const refreshed = await refresher(found.cred, opts?.signal);
  const updated = store.saveCredential({
    providerId: found.matchedProviderId,
    type: 'oauth',
    accountLabel: found.cred.accountLabel,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken ?? found.cred.refreshToken,
    expiresAt: refreshed.expiresAt,
    baseUrl: found.cred.baseUrl,
    metadata: found.cred.metadata,
    setAsDefault: found.cred.isDefault,
  });

  return {
    apiKey: updated.accessToken,
    baseUrl: updated.baseUrl ?? provider.baseUrl,
    source: 'oauth',
    credentialId: updated.id,
    accountLabel: updated.accountLabel,
    detail: `OAUTH:${updated.accountLabel}`,
  };
}
