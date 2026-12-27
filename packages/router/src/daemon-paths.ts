import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const SHRIKE_DAEMON_PROTOCOL_VERSION = 1;
export const PROVIDER_SLOTS_KIND = 'provider-slots';
export const PROVIDER_SLOTS_VERSION = 1;
export const SHRIKE_DAEMON_BUILD = '0.1.0';

export const DAEMON_DIR_ENV = 'SHRIKE_DAEMON_DIR';
export const DAEMON_IDLE_EXIT_GRACE_ENV = 'SHRIKE_DAEMON_IDLE_EXIT_GRACE_MS';
export const DAEMON_DISABLE_ENV = 'SHRIKE_DISABLE_DAEMON';

export const DAEMON_DEFAULT_IDLE_EXIT_GRACE_MS = 3_000;
export const DAEMON_STARTUP_IDLE_GRACE_MS = 3_000;

export function daemonDir(): string {
  const override = process.env[DAEMON_DIR_ENV]?.trim();
  if (override) return resolve(override);
  if (process.platform !== 'win32') {
    const runtime = process.env.XDG_RUNTIME_DIR?.trim();
    if (runtime) return join(resolve(runtime), 'shrike', 'daemon');
  }
  return join(homedir(), '.shrike', 'daemon');
}

export function daemonEndpoint(dir = daemonDir()): string {
  if (process.platform === 'win32') {
    const suffix = createHash('sha256').update(dir).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\shrike-daemon-${suffix}`;
  }
  return join(dir, 'd.sock');
}

export function daemonTokenPath(dir = daemonDir()): string {
  return join(dir, 'token');
}

export function daemonLockPath(dir = daemonDir()): string {
  return join(dir, 'daemon.lock');
}

export function daemonLaunchClaimPath(dir = daemonDir()): string {
  return join(dir, 'launch.claim');
}

export function daemonIdleExitGraceMs(): number {
  const raw = process.env[DAEMON_IDLE_EXIT_GRACE_ENV]?.trim();
  if (!raw) return DAEMON_DEFAULT_IDLE_EXIT_GRACE_MS;
  const parsed = Number(raw);
  if (parsed === -1) return Number.POSITIVE_INFINITY;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DAEMON_DEFAULT_IDLE_EXIT_GRACE_MS;
}

const coordinationRootCache = new Map<string, string>();

/** Canonical config-root directory used as the unit key shared by processes. */
export function resolveCoordinationRoot(configPath?: string): string {
  const directory = configPath ? dirname(resolve(configPath)) : resolve(process.cwd());
  const cached = coordinationRootCache.get(directory);
  if (cached) return cached;
  let canonical = directory;
  try {
    canonical = realpathSync(directory);
  } catch {
    // The config directory may not exist yet (e.g. template TUI config).
  }
  coordinationRootCache.set(directory, canonical);
  return canonical;
}

export function isBunTestRuntime(): boolean {
  if (process.env.SHRIKE_TEST_RUNTIME === '1') return true;
  const hasTestEnvironment = process.env.BUN_ENV === 'test' || process.env.NODE_ENV === 'test';
  return hasTestEnvironment && /[._](?:test|spec)\.[cm]?[jt]sx?$/.test(Bun.main);
}
