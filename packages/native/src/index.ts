import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditUnit, CodeLocation } from '@shrike/schema';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

export type NativeBinaryName = 'shrike-indexer' | 'shrike-guard' | 'shrike-proxy';

export function findNativeBinary(name: NativeBinaryName): string | null {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [
    process.env.SHRIKE_NATIVE_BIN_DIR ? resolve(process.env.SHRIKE_NATIVE_BIN_DIR, exe) : null,
    resolve(REPO_ROOT, 'target/release', exe),
    resolve(REPO_ROOT, 'target/debug', exe),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return Bun.which(exe);
}

export function nativeStatus(): Record<NativeBinaryName, { available: boolean; path: string | null }> {
  const names: NativeBinaryName[] = ['shrike-indexer', 'shrike-guard', 'shrike-proxy'];
  const status = {} as Record<NativeBinaryName, { available: boolean; path: string | null }>;
  for (const name of names) {
    const path = findNativeBinary(name);
    status[name] = { available: path !== null, path };
  }
  return status;
}

export interface IndexerOptions {
  root: string;
  ignoreGlobs?: readonly string[];
  maxDepth?: number;
}

export async function runNativeIndexer(options: IndexerOptions): Promise<AuditUnit[]> {
  const bin = findNativeBinary('shrike-indexer');
  if (!bin) {
    throw new Error('shrike-indexer binary not found. Run "cargo build --workspace --offline" first.');
  }
  const args = ['--root', resolve(options.root)];
  if (options.maxDepth) {
    args.push('--max-depth', String(options.maxDepth));
  }
  for (const glob of options.ignoreGlobs ?? []) {
    args.push('--ignore', glob);
  }
  const proc = Bun.spawn([bin, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`shrike-indexer exited with code ${code}: ${stderr.trim()}`);
  }
  return JSON.parse(stdout) as AuditUnit[];
}

export interface FactGuardIssue {
  index: number;
  file: string;
  code: string;
  message: string;
  suggestedStartLine?: number;
  suggestedEndLine?: number;
}

export interface FactGuardResult {
  ok: boolean;
  checked: number;
  issues: FactGuardIssue[];
}

export async function runNativeFactGuard(
  repoRoot: string,
  locations: readonly CodeLocation[],
): Promise<FactGuardResult> {
  const bin = findNativeBinary('shrike-guard');
  if (!bin) {
    throw new Error('shrike-guard binary not found. Run "cargo build --workspace --offline" first.');
  }
  const payload = JSON.stringify({
    mode: 'fact_check',
    repoRoot: resolve(repoRoot),
    locations,
  });
  const proc = Bun.spawn([bin], {
    stdin: new Response(payload),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`shrike-guard fact_check failed (exit ${code}): ${stderr.trim()}`);
  }
  return JSON.parse(stdout) as FactGuardResult;
}

export interface ComplianceGuardResult {
  ok: boolean;
  blockedPatterns: Array<{ field: string; rule: string; snippet: string }>;
  redactedFields: Record<string, string>;
  secretsFound: Array<{ field: string; kind: string }>;
}

export async function runNativeComplianceGuard(
  fields: Readonly<Record<string, string>>,
): Promise<ComplianceGuardResult> {
  const bin = findNativeBinary('shrike-guard');
  if (!bin) {
    throw new Error('shrike-guard binary not found. Run "cargo build --workspace --offline" first.');
  }
  const payload = JSON.stringify({
    mode: 'compliance_check',
    fields,
  });
  const proc = Bun.spawn([bin], {
    stdin: new Response(payload),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`shrike-guard compliance_check failed (exit ${code}): ${stderr.trim()}`);
  }
  return JSON.parse(stdout) as ComplianceGuardResult;
}
