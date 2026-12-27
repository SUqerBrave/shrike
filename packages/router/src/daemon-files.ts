import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { scheduler } from 'node:timers/promises';
import {
  daemonDir,
  daemonLaunchClaimPath,
  daemonLockPath,
  daemonTokenPath,
} from './daemon-paths';

const LAUNCH_CLAIM_HOLD_MS = 1_000;

/** Publish a private file atomically with hard-link exclusivity, like OMP's token/lock publication. */
function writeExclusive(path: string, contents: string): boolean {
  const temp = `${path}.${process.pid}.${randomUUID()}`;
  writeFileSync(temp, contents, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Best effort cleanup of the private staging file.
    }
  }
}

export async function readDaemonToken(dir = daemonDir()): Promise<string | undefined> {
  try {
    const token = readFileSync(daemonTokenPath(dir), 'utf8').trim();
    return token || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readOrCreateDaemonToken(dir = daemonDir()): Promise<string> {
  const path = daemonTokenPath(dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 100; attempt++) {
    const existing = await readDaemonToken(dir);
    if (existing) return existing;
    const token = `${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    if (writeExclusive(path, token)) return token;
    await scheduler.wait(10);
  }
  throw new Error(`Timed out initializing daemon token at ${path}`);
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      if (state === 'Z') return false;
    } catch {
      return false;
    }
  } else if (process.platform === 'darwin') {
    const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    if (result.status === 0 && result.stdout.trim().startsWith('Z')) return false;
  }
  return true;
}

/** One client at a time claims daemon launch; the mtime bounds a crashed launcher's claim. */
export function claimDaemonLaunch(dir = daemonDir(), holdMs = LAUNCH_CLAIM_HOLD_MS): boolean {
  const path = daemonLaunchClaimPath(dir);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (writeExclusive(path, JSON.stringify({ pid: process.pid, at: Date.now() }))) return true;
    try {
      const age = Math.abs(Date.now() - statSync(path).mtimeMs);
      if (age < holdMs) return false;
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return false;
}

/** Single-instance daemon lock. A stale PID from a crash is reclaimed. */
export function acquireDaemonLock(dir = daemonDir()): string | undefined {
  const path = daemonLockPath(dir);
  for (let attempt = 0; attempt < 5; attempt++) {
    if (writeExclusive(path, JSON.stringify({ pid: process.pid, at: Date.now() }))) return path;
    let existingPid = 0;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown };
      existingPid = typeof parsed.pid === 'number' ? parsed.pid : 0;
    } catch {
      existingPid = 0;
    }
    if (existingPid > 0 && isPidAlive(existingPid)) return undefined;
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
  }
  return undefined;
}

export function releaseDaemonLock(path: string): void {
  try {
    if (!existsSync(path)) return;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown };
    if (parsed.pid === process.pid) unlinkSync(path);
  } catch {
    // The lock is removed on a best-effort basis during shutdown.
  }
}
