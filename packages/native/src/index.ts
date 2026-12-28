import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditUnit, CodeLocation } from '@shrike/schema';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const MAX_STDERR_BYTES = 64 * 1024;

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

export interface NativeJsonTransferStats {
  readonly stdoutBytes: number;
  readonly durationMs: number;
  readonly controllerRssBeforeBytes: number;
  readonly controllerRssAfterBytes: number;
}

async function readBoundedText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (kept < maxBytes) {
        const remaining = maxBytes - kept;
        const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
        chunks.push(slice);
        kept += slice.byteLength;
        if (value.byteLength > remaining) truncated = true;
      } else {
        truncated = true;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(merged);
  return truncated ? `${text}\n...[stderr truncated]` : text;
}

async function runNativeJsonProcess<T>(
  name: NativeBinaryName,
  args: readonly string[],
  label: string,
  stdinPayload?: unknown,
): Promise<{ data: T; stats: NativeJsonTransferStats }> {
  const bin = findNativeBinary(name);
  if (!bin) {
    throw new Error(`${name} binary not found. Run "cargo build --workspace --offline" first.`);
  }

  const controllerRssBeforeBytes = process.memoryUsage.rss();
  const startedAt = performance.now();
  const proc = Bun.spawn([bin, ...args], {
    stdin: stdinPayload !== undefined ? Response.json(stdinPayload) : undefined,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  // Stream stdout through a counting pass-through so Response.json() parses directly
  // without holding an extra UTF-8 intermediate string copy, while draining stderr concurrently.
  let stdoutBytes = 0;
  const countingStream = proc.stdout.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        stdoutBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
  );

  const [parsed, stderr, code] = await Promise.all([
    new Response(countingStream).json().then(
      (data) => ({ ok: true as const, data }),
      (error) => ({ ok: false as const, error }),
    ),
    readBoundedText(proc.stderr, MAX_STDERR_BYTES),
    proc.exited,
  ]);

  const durationMs = Math.round(performance.now() - startedAt);
  const controllerRssAfterBytes = process.memoryUsage.rss();

  if (code !== 0) {
    throw new Error(`${label} failed (exit ${code}): ${stderr.trim()}`);
  }
  if (!parsed.ok) {
    throw new Error(`${label} returned invalid JSON`);
  }
  return {
    data: parsed.data as T,
    stats: {
      stdoutBytes,
      durationMs,
      controllerRssBeforeBytes,
      controllerRssAfterBytes,
    },
  };
}

export interface IndexerOptions {
  root: string;
  ignoreGlobs?: readonly string[];
  maxDepth?: number;
}

export async function runNativeIndexerWithStats(
  options: IndexerOptions,
): Promise<{ units: AuditUnit[]; stats: NativeJsonTransferStats }> {
  const args = ['--root', resolve(options.root)];
  if (options.maxDepth) {
    args.push('--max-depth', String(options.maxDepth));
  }
  for (const glob of options.ignoreGlobs ?? []) {
    args.push('--ignore', glob);
  }
  const { data, stats } = await runNativeJsonProcess<AuditUnit[]>(
    'shrike-indexer',
    args,
    'shrike-indexer',
  );
  return { units: data, stats };
}

export async function runNativeIndexer(options: IndexerOptions): Promise<AuditUnit[]> {
  const { units } = await runNativeIndexerWithStats(options);
  return units;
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

export interface ComplianceGuardResult {
  ok: boolean;
  blockedPatterns: Array<{ field: string; rule: string; snippet: string }>;
  redactedFields: Record<string, string>;
  secretsFound: Array<{ field: string; kind: string }>;
}

type GuardRequest =
  | { mode: 'fact_check'; repoRoot: string; locations: readonly CodeLocation[] }
  | { mode: 'compliance_check'; fields: Readonly<Record<string, string>> };

async function runGuard<T>(request: GuardRequest): Promise<T> {
  const { data } = await runNativeJsonProcess<T>(
    'shrike-guard',
    [],
    `shrike-guard ${request.mode}`,
    request,
  );
  return data;
}

export function runNativeFactGuard(
  repoRoot: string,
  locations: readonly CodeLocation[],
): Promise<FactGuardResult> {
  return runGuard({ mode: 'fact_check', repoRoot: resolve(repoRoot), locations });
}

export function runNativeComplianceGuard(
  fields: Readonly<Record<string, string>>,
): Promise<ComplianceGuardResult> {
  return runGuard({ mode: 'compliance_check', fields });
}
