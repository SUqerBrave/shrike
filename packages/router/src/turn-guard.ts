import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolCallPayload } from './types';

/**
 * 1. ReasoningReplayState: preserves and replays `reasoning_content` across tool-call turns
 * for reasoning models like DeepSeek Flash 1214.
 */
export class ReasoningReplayState {
  private readonly enabled: boolean;
  private lastReasoning = '';

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  record(delta: string): void {
    if (!this.enabled || !delta) return;
    this.lastReasoning += delta;
  }

  consumeForAssistantMessage(): string | undefined {
    if (!this.enabled || !this.lastReasoning) return undefined;
    const content = this.lastReasoning;
    this.lastReasoning = '';
    return content;
  }

  reset(): void {
    this.lastReasoning = '';
  }
}

/**
 * 2. ToolCallIdRewriter: prevents per-turn tool_call_id collisions on self-hosted inference engines
 * that reset counters (`call_0`, `call_1`, ...) every turn.
 */
export class ToolCallIdRewriter {
  private readonly enabled: boolean;
  private turn = 0;
  private readonly rewrittenToOriginal = new Map<string, string>();
  private readonly originalToLatestRewritten = new Map<string, string>();
  private readonly seenIds = new Set<string>();

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  nextTurn(): void {
    this.turn += 1;
  }

  rewriteIncomingId(rawId: string, index: number): string {
    const base = rawId && rawId.trim().length > 0 ? rawId.trim() : `call_${index}`;
    if (!this.enabled) {
      return base;
    }
    let rewritten = `t${String(this.turn).padStart(2, '0')}_${base}`;
    let suffix = 1;
    while (this.seenIds.has(rewritten)) {
      rewritten = `t${String(this.turn).padStart(2, '0')}_${base}_${suffix}`;
      suffix += 1;
    }
    this.seenIds.add(rewritten);
    this.rewrittenToOriginal.set(rewritten, base);
    this.originalToLatestRewritten.set(base, rewritten);
    return rewritten;
  }

  resolveForUpstream(rewrittenId: string): string {
    if (!this.enabled) return rewrittenId;
    return this.rewrittenToOriginal.get(rewrittenId) ?? rewrittenId;
  }

  getLatestRewritten(originalId: string): string {
    return this.originalToLatestRewritten.get(originalId) ?? originalId;
  }
}

export interface RepairResult {
  readonly ok: boolean;
  readonly parsed?: Record<string, unknown>;
  readonly repairedRaw: string;
  readonly wasRepaired: boolean;
  readonly error?: string;
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return undefined;
}

/**
 * 3. repairToolArguments: repairs common malformed JSON emitted by open-weight models
 * (markdown code fences, trailing commas, missing closing braces, raw newlines inside strings).
 * When unrecoverable, returns a structured self-correction message instead of crashing the session.
 */
export function repairToolArguments(raw: string, enabled = true): RepairResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, parsed: {}, repairedRaw: '{}', wasRepaired: raw !== '{}' };
  }

  try {
    const direct = tryParseObject(trimmed);
    if (direct !== undefined) {
      return { ok: true, parsed: direct, repairedRaw: trimmed, wasRepaired: false };
    }
    return {
      ok: false,
      repairedRaw: trimmed,
      wasRepaired: false,
      error: 'Tool arguments must be a JSON object. Please re-issue the tool call with a valid JSON object.',
    };
  } catch (directErr) {
    if (!enabled) {
      return {
        ok: false,
        repairedRaw: trimmed,
        wasRepaired: false,
        error: `Invalid JSON arguments: ${directErr instanceof Error ? directErr.message : String(directErr)}. Please re-issue the tool call with valid JSON.`,
      };
    }
  }

  let candidate = trimmed;

  // Strip ```json ... ``` fences
  if (candidate.startsWith('```')) {
    candidate = candidate.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }

  // Extract outermost object slice if prose leaked around JSON
  const firstBrace = candidate.indexOf('{');
  if (firstBrace >= 0) {
    candidate = candidate.slice(firstBrace);
  }

  // Escape literal newlines inside JSON string literals
  candidate = escapeNewlinesInStrings(candidate);

  // Balance unclosed quotes / brackets / braces
  candidate = balanceDelimiters(candidate);

  // Replace trailing commas before } or ] (including commas left right before newly closed braces)
  candidate = candidate.replace(/,\s*([}\]])/g, '$1');

  try {
    const repaired = tryParseObject(candidate);
    if (repaired !== undefined) {
      return { ok: true, parsed: repaired, repairedRaw: candidate, wasRepaired: true };
    }
  } catch {
    // Fall through to structured self-correction error
  }

  return {
    ok: false,
    repairedRaw: trimmed,
    wasRepaired: false,
    error: `Malformed tool arguments JSON could not be repaired automatically (snippet: ${trimmed.slice(0, 120)}). Please re-issue with a strictly valid JSON object.`,
  };
}

function escapeNewlinesInStrings(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      out += ch;
      continue;
    }
    if (inString && ch === '\n') {
      out += '\\n';
      continue;
    }
    if (inString && ch === '\r') {
      out += '\\r';
      continue;
    }
    out += ch;
  }
  return out;
}

function balanceDelimiters(input: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
      }
    }
  }
  let suffix = inString ? '"' : '';
  while (stack.length > 0) {
    suffix += stack.pop();
  }
  return input + suffix;
}

/**
 * 4. clampToolCalls: protects against degenerate responses emitting hundreds of tool calls.
 */
export function clampToolCalls(
  calls: readonly ToolCallPayload[],
  maxToolCallsPerTurn: number,
): { kept: ToolCallPayload[]; droppedCount: number } {
  if (calls.length <= maxToolCallsPerTurn) {
    return { kept: [...calls], droppedCount: 0 };
  }
  return {
    kept: calls.slice(0, maxToolCallsPerTurn),
    droppedCount: calls.length - maxToolCallsPerTurn,
  };
}

export interface SpillResult {
  readonly content: string;
  readonly spilled: boolean;
  readonly spillPath?: string;
  readonly totalLines: number;
  readonly totalBytes: number;
}

/**
 * 5. OutputSpillManager: atomically writes oversized tool outputs to `.shrike-spill/`
 * and returns head/tail previews plus the file path so context windows do not overflow.
 */
export class OutputSpillManager {
  private readonly spillDir: string;
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private counter = 0;

  constructor(options: { spillDir: string; maxLines?: number; maxBytes?: number }) {
    this.spillDir = options.spillDir;
    this.maxLines = options.maxLines ?? 300;
    this.maxBytes = options.maxBytes ?? 24_576;
  }

  bound(output: string, label = 'output'): SpillResult {
    const lines = output.split(/\r?\n/);
    const totalLines = lines.length;
    const totalBytes = Buffer.byteLength(output, 'utf8');

    if (totalLines <= this.maxLines && totalBytes <= this.maxBytes) {
      return { content: output, spilled: false, totalLines, totalBytes };
    }

    mkdirSync(this.spillDir, { recursive: true });
    this.counter += 1;
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'output';
    const fileName = `${String(this.counter).padStart(4, '0')}-${safeLabel}.txt`;
    const filePath = join(this.spillDir, fileName);
    const tmpPath = `${filePath}.tmp`;
    writeFileSync(tmpPath, output, 'utf8');
    renameSync(tmpPath, filePath);

    const headCount = Math.max(10, Math.floor(this.maxLines * 0.4));
    const tailCount = Math.max(10, Math.floor(this.maxLines * 0.4));
    const head = lines.slice(0, headCount).join('\n');
    const tail = lines.slice(Math.max(headCount, lines.length - tailCount)).join('\n');
    const truncatedBytes = Math.min(head.length, Math.floor(this.maxBytes * 0.45));
    const headBounded = head.length > truncatedBytes ? `${head.slice(0, truncatedBytes)}...` : head;
    const tailBounded = tail.length > truncatedBytes ? `...${tail.slice(tail.length - truncatedBytes)}` : tail;

    const preview = [
      `[OUTPUT SPILLED to ${filePath} | total=${totalLines} lines, ${totalBytes} bytes]`,
      '--- HEAD ---',
      headBounded,
      `--- ... (${Math.max(0, totalLines - headCount - tailCount)} lines omitted) ... ---`,
      '--- TAIL ---',
      tailBounded,
    ].join('\n');

    return {
      content: preview,
      spilled: true,
      spillPath: filePath,
      totalLines,
      totalBytes,
    };
  }
}
