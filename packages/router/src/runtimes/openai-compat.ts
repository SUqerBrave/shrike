import type { ProviderCapabilities, ProviderConfig } from '@shrike/schema';
import { resolveProviderAuth, type AuthStore } from '../auth-store';
import {
  OutputSpillManager,
  ReasoningReplayState,
  ToolCallIdRewriter,
  clampToolCalls,
  repairToolArguments,
} from '../turn-guard';
import type {
  AgentHistoryEntry,
  AgentInputMessage,
  AgentRuntime,
  AgentSession,
  AgentTurnEvent,
  HealthCheckResult,
  ResponseObserver,
  SendOptions,
  SessionSpec,
  ToolCallPayload,
} from '../types';

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

interface StreamDeltaToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIResponseChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: StreamDeltaToolCall[];
    };
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function isQuotaError(status: number, body: string): boolean {
  if (status === 402) return true;
  if (status === 429 && /quota|insufficient_quota|billing|credit/i.test(body)) {
    return true;
  }
  return false;
}

function stripCachePoint(prompt: string, marker = '<cache_point>'): string {
  return prompt.split(marker).join('').trim();
}

function cloneHistoryEntry(entry: AgentHistoryEntry): AgentHistoryEntry {
  if (entry.role === 'assistant') {
    return {
      ...entry,
      toolCalls: entry.toolCalls.map((call) => ({ ...call })),
    };
  }
  if (entry.role === 'tool_results') {
    return { ...entry, results: entry.results.map((result) => ({ ...result })) };
  }
  return { ...entry };
}

export class OpenAICompatRuntime implements AgentRuntime {
  readonly kind;
  private readonly providers: Readonly<Record<string, ProviderConfig>>;
  private readonly authStore?: AuthStore;

  constructor(
    providers: Readonly<Record<string, ProviderConfig>>,
    kind: 'openai_compat' | 'direct_api' = 'openai_compat',
    authStore?: AuthStore,
  ) {
    this.providers = providers;
    this.kind = kind;
    this.authStore = authStore;
  }

  private getProvider(providerId: string): ProviderConfig {
    const provider = this.providers[providerId];
    if (!provider) {
      throw new Error(`Unknown provider "${providerId}"`);
    }
    return provider;
  }

  private resolveBaseUrl(provider: ProviderConfig, authBaseUrl?: string): string {
    if (authBaseUrl) return normalizeBaseUrl(authBaseUrl);
    if (provider.baseUrl) return normalizeBaseUrl(provider.baseUrl);
    if (provider.adapter === 'openai') return 'https://api.openai.com/v1';
    throw new Error('OpenAI-compatible provider requires baseUrl');
  }

  async healthCheck(providerId: string): Promise<HealthCheckResult> {
    const started = performance.now();
    try {
      const provider = this.getProvider(providerId);
      const auth = resolveProviderAuth(providerId, provider, this.authStore);
      const baseUrl = this.resolveBaseUrl(provider, auth.baseUrl);
      const apiKey = auth.apiKey;
      if ((provider.billing === 'metered_usd' || provider.billing === 'subscription') && !apiKey) {
        return {
          ok: false,
          latencyMs: Math.round(performance.now() - started),
          detail: auth.detail,
        };
      }
      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(`${baseUrl}/models`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        const latencyMs = Math.round(performance.now() - started);
        if (!res.ok) {
          return { ok: false, latencyMs, detail: `HTTP ${res.status}` };
        }
        return { ok: true, latencyMs, detail: `HTTP ${res.status} (${baseUrl})` };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async spawnSession(spec: SessionSpec & { providerId: string }): Promise<AgentSession> {
    const provider = this.getProvider(spec.providerId);
    const caps: ProviderCapabilities = provider.capabilities ?? {};
    const auth = resolveProviderAuth(spec.providerId, provider, this.authStore, {
      credentialId: spec.credentialId,
    });
    const baseUrl = this.resolveBaseUrl(provider, auth.baseUrl);
    return new OpenAICompatSession({
      providerId: spec.providerId,
      baseUrl,
      apiKey: auth.apiKey,
      credentialId: auth.credentialId,
      spec,
      capabilities: caps,
      defaultTimeoutSec: provider.timeoutSec ?? 240,
    });
  }
}

class OpenAICompatSession implements AgentSession {
  readonly perRequestAdmission = true;
  readonly sessionId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly policyZone;
  readonly credentialId?: number;
  readonly signal?: AbortSignal;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly spec: SessionSpec;
  private readonly caps: ProviderCapabilities;
  private readonly defaultTimeoutSec: number;
  private readonly messages: OpenAIMessage[] = [];
  private readonly history: AgentHistoryEntry[] = [];
  private readonly reasoningReplay: ReasoningReplayState;
  private idRewriter: ToolCallIdRewriter;
  private readonly spillManager?: OutputSpillManager;
  private activeAbort?: AbortController;

  constructor(opts: {
    providerId: string;
    baseUrl: string;
    apiKey: string;
    credentialId?: number;
    spec: SessionSpec;
    capabilities: ProviderCapabilities;
    defaultTimeoutSec: number;
  }) {
    this.sessionId = `${opts.spec.agentId}-${Date.now()}`;
    this.providerId = opts.providerId;
    this.modelId = opts.spec.modelId;
    this.policyZone = opts.spec.policyZone;
    this.credentialId = opts.credentialId;
    this.signal = opts.spec.signal;
    this.baseUrl = opts.baseUrl;
    this.apiKey = opts.apiKey;
    this.spec = opts.spec;
    this.caps = opts.capabilities;
    this.defaultTimeoutSec = opts.defaultTimeoutSec;
    this.reasoningReplay = new ReasoningReplayState(opts.capabilities.replayReasoningContent ?? false);
    this.idRewriter = new ToolCallIdRewriter(opts.capabilities.rewriteToolCallIds ?? true);
    if (opts.spec.spillDir) {
      this.spillManager = new OutputSpillManager({
        spillDir: opts.spec.spillDir,
        maxLines: opts.capabilities.maxToolOutputLines,
        maxBytes: opts.capabilities.maxToolOutputBytes,
      });
    }
    if (opts.spec.systemPrompt) {
      this.messages.push({
        role: 'system',
        content: stripCachePoint(opts.spec.systemPrompt, opts.spec.cachePointMarker),
      });
    }
  }

  private appendInput(input: AgentInputMessage): void {
    if (input.role === 'user') {
      this.messages.push({ role: 'user', content: input.content });
    } else if (input.role === 'tool_result') {
      const bounded = this.spillManager
        ? this.spillManager.bound(input.content, input.name).content
        : input.content;
      this.messages.push({
        role: 'tool',
        tool_call_id: input.toolCallId,
        name: input.name,
        content: bounded,
      });
    } else {
      for (const r of input.results) {
        const bounded = this.spillManager
          ? this.spillManager.bound(r.content, r.name).content
          : r.content;
        this.messages.push({
          role: 'tool',
          tool_call_id: r.toolCallId,
          name: r.name,
          content: bounded,
        });
      }
    }
    this.history.push(input);
  }

  async *send(input: AgentInputMessage, onResponse?: ResponseObserver, _deadlineMs?: number, options?: SendOptions): AsyncIterable<AgentTurnEvent> {
    const prevMsgLen = this.messages.length;
    const prevHistoryLen = this.history.length;
    this.appendInput(input);

    this.idRewriter.nextTurn();
    const started = Date.now();
    const controller = new AbortController();
    this.activeAbort = controller;
    const totalTimeoutMs = (this.caps.totalTimeoutSec ?? this.defaultTimeoutSec) * 1000;
    const totalTimer = setTimeout(() => controller.abort(new Error('total_timeout')), totalTimeoutMs);

    try {
      const events: AgentTurnEvent[] = [];
      const streamController = new AbortController();
      try {
        for await (const ev of this.executeRequest(true, AbortSignal.any([controller.signal, streamController.signal]), started, onResponse, options)) {
          events.push(ev);
        }
      } catch (streamErr) {
        streamController.abort();
        const admissionBlocked = options?.beforeRequest && streamErr instanceof Error &&
          /^(HTTP (?:429|503)|Provider queue timeout|Agent wall-clock)/.test(streamErr.message);
        if (this.caps.disableStreamingFallback && !controller.signal.aborted && !admissionBlocked) {
          yield {
            type: 'warning',
            payload: {
              message: `Streaming failed (${streamErr instanceof Error ? streamErr.message : String(streamErr)}); falling back to non-streaming mode`,
            },
            timestampMs: Date.now(),
          };
          events.length = 0;
          for await (const ev of this.executeRequest(false, controller.signal, started, onResponse, options)) {
            events.push(ev);
          }
        } else {
          throw streamErr;
        }
      }
      for (const ev of events) {
        if (ev.type === 'error') {
          this.messages.length = prevMsgLen;
          this.history.length = prevHistoryLen;
        }
        yield ev;
      }
    } catch (err) {
      this.messages.length = prevMsgLen;
      this.history.length = prevHistoryLen;
      const message = err instanceof Error ? err.message : String(err);
      yield {
        type: 'error',
        payload: {
          message,
          retryable: !/401|403|402|quota/i.test(message),
          quotaExhausted: /quota|insufficient_quota|402/i.test(message),
        },
        timestampMs: Date.now(),
      };
    } finally {
      clearTimeout(totalTimer);
      this.activeAbort = undefined;
    }
  }

  private buildPayload(stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.modelId,
      messages: this.messages,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
    if (this.spec.maxOutputTokens) {
      body.max_tokens = this.spec.maxOutputTokens;
    }
    if (this.spec.tools && this.spec.tools.length > 0) {
      body.tools = this.spec.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          ...(this.caps.strictToolSchema === false ? {} : { strict: true }),
        },
      }));
    }
    return body;
  }

  private async *executeRequest(
    stream: boolean,
    parentSignal: AbortSignal,
    startedMs: number,
    onResponse?: ResponseObserver,
    options?: SendOptions,
  ): AsyncIterable<AgentTurnEvent> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    if (this.providerId.startsWith('opencode') || this.baseUrl.includes('opencode.ai')) {
      headers['x-opencode-session'] = this.sessionId;
    }

    const body = JSON.stringify(this.buildPayload(stream));
    await options?.beforeRequest?.(body, this.spec.maxOutputTokens ?? 4096, parentSignal);
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body,
      signal: parentSignal,
    });
    if (!res.ok) {
      const errText = await res.text();
      const quotaExhausted = isQuotaError(res.status, errText);
      onResponse?.(res.status, res.headers, quotaExhausted);
      if (quotaExhausted) {
        yield {
          type: 'error',
          payload: { message: `HTTP ${res.status}: ${errText}`, retryable: false, quotaExhausted: true },
          timestampMs: Date.now(),
        };
        return;
      }
      throw new Error(`HTTP ${res.status}: ${errText}`);
    }

    onResponse?.(res.status, res.headers);
    let text = '';
    let finishReason = 'stop';
    let usagePrompt = 0;
    let usageCompletion = 0;
    let usageCacheRead = 0;
    const rawToolCalls = new Map<number, { id: string; name: string; args: string }>();

    if (stream) {
      const reader = res.body?.getReader();
      if (!reader) {
        throw new Error('Response body is not readable for streaming');
      }
      const decoder = new TextDecoder();
      let buffer = '';
      let sawFirstEvent = false;
      const firstTimeoutMs = (this.caps.firstEventTimeoutSec ?? 30) * 1000;
      const idleTimeoutMs = (this.caps.streamIdleTimeoutSec ?? 45) * 1000;

      while (true) {
        const timeoutMs = sawFirstEvent ? idleTimeoutMs : firstTimeoutMs;
        const readResult = await readWithTimeout(reader, timeoutMs);
        if (readResult.done) break;
        sawFirstEvent = true;
        buffer += decoder.decode(readResult.value, { stream: true });

        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx >= 0) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf('\n');

          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          const chunk = JSON.parse(data) as OpenAIResponseChunk;
          if (chunk.usage) {
            usagePrompt = chunk.usage.prompt_tokens ?? usagePrompt;
            usageCompletion = chunk.usage.completion_tokens ?? usageCompletion;
            usageCacheRead = chunk.usage.prompt_tokens_details?.cached_tokens ?? usageCacheRead;
          }
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta;
          if (delta?.reasoning_content) {
            this.reasoningReplay.record(delta.reasoning_content);
            yield {
              type: 'reasoning_delta',
              payload: { text: delta.reasoning_content },
              timestampMs: Date.now(),
            };
          }
          if (delta?.content) {
            text += delta.content;
            yield {
              type: 'text_delta',
              payload: { text: delta.content },
              timestampMs: Date.now(),
            };
          }
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = rawToolCalls.get(idx) ?? { id: '', name: '', args: '' };
              if (tc.id) existing.id += tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.args += tc.function.arguments;
              rawToolCalls.set(idx, existing);
            }
          }
        }
      }
    } else {
      const json = (await res.json()) as OpenAIResponseChunk;
      if (json.usage) {
        usagePrompt = json.usage.prompt_tokens ?? 0;
        usageCompletion = json.usage.completion_tokens ?? 0;
        usageCacheRead = json.usage.prompt_tokens_details?.cached_tokens ?? 0;
      }
      const choice = json.choices?.[0];
      finishReason = choice?.finish_reason ?? 'stop';
      const message = choice?.message;
      if (message?.reasoning_content) {
        this.reasoningReplay.record(message.reasoning_content);
        yield {
          type: 'reasoning_delta',
          payload: { text: message.reasoning_content },
          timestampMs: Date.now(),
        };
      }
      if (message?.content) {
        text = message.content;
        yield {
          type: 'text_delta',
          payload: { text },
          timestampMs: Date.now(),
        };
      }
      if (message?.tool_calls) {
        message.tool_calls.forEach((tc, idx) => {
          rawToolCalls.set(idx, {
            id: tc.id ?? `call_${idx}`,
            name: tc.function?.name ?? '',
            args: tc.function?.arguments ?? '{}',
          });
        });
      }
    }

    const builtCalls: ToolCallPayload[] = [...rawToolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([idx, tc]) => {
        const rewrittenId = this.idRewriter.rewriteIncomingId(tc.id, idx);
        const repaired = repairToolArguments(tc.args, this.caps.repairMalformedToolJson ?? true);
        return {
          id: rewrittenId,
          name: tc.name,
          argumentsRaw: repaired.repairedRaw,
          parsedArguments: repaired.parsed,
          repairError: repaired.ok ? undefined : repaired.error,
        };
      });

    const maxCalls = this.caps.maxToolCallsPerTurn ?? 16;
    const { kept, droppedCount } = clampToolCalls(builtCalls, maxCalls);
    if (droppedCount > 0) {
      yield {
        type: 'warning',
        payload: { message: `Dropped ${droppedCount} excess tool call(s) exceeding maxToolCallsPerTurn=${maxCalls}` },
        timestampMs: Date.now(),
      };
    }

    const reasoningReplay = this.reasoningReplay.consumeForAssistantMessage();
    const assistantMessage: OpenAIMessage = {
      role: 'assistant',
      content: text || null,
      ...(reasoningReplay ? { reasoning_content: reasoningReplay } : {}),
      ...(kept.length > 0
        ? {
            tool_calls: kept.map((c) => ({
              id: c.id,
              type: 'function' as const,
              function: { name: c.name, arguments: c.argumentsRaw },
            })),
          }
        : {}),
    };
    this.messages.push(assistantMessage);
    this.history.push({ role: 'assistant', content: text, toolCalls: kept });

    for (const call of kept) {
      yield { type: 'tool_call', payload: call, timestampMs: Date.now() };
    }

    yield {
      type: 'usage',
      payload: {
        inputTokens: usagePrompt,
        outputTokens: usageCompletion,
        cacheReadTokens: usageCacheRead,
        durationMs: Date.now() - startedMs,
      },
      timestampMs: Date.now(),
    };

    yield {
      type: 'done',
      payload: { finishReason, text },
      timestampMs: Date.now(),
    };
  }

  exportHistory(): readonly AgentHistoryEntry[] {
    return this.history.map(cloneHistoryEntry);
  }

  importHistory(history: readonly AgentHistoryEntry[]): void {
    const imported = history.map(cloneHistoryEntry);
    const systemMessages = this.messages.filter((message) => message.role === 'system');
    this.messages.length = 0;
    this.messages.push(...systemMessages);
    this.history.length = 0;
    this.reasoningReplay.reset();
    this.idRewriter = new ToolCallIdRewriter(this.caps.rewriteToolCallIds ?? true);
    for (const entry of imported) {
      if (entry.role !== 'assistant') {
        this.appendInput(entry);
        continue;
      }
      this.messages.push({
        role: 'assistant',
        content: entry.content || null,
        ...(entry.toolCalls.length > 0
          ? {
              tool_calls: entry.toolCalls.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: call.argumentsRaw },
              })),
            }
          : {}),
      });
      this.history.push(entry);
    }
  }

  async cancel(): Promise<void> {
    this.activeAbort?.abort(new Error('cancelled'));
  }

  async close(): Promise<void> {
    await this.cancel();
    this.reasoningReplay.reset();
  }
}

async function readWithTimeout(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  timeoutMs: number,
): Promise<{ done: boolean; value?: Uint8Array }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`stream_idle_timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
