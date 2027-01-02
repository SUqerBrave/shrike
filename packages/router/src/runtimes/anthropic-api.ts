import { isQuotaResponse } from '../quota';
import type { ProviderConfig } from '@shrike/schema';
import { resolveProviderAuth, type AuthStore } from '../auth-store';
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

function toolCallInput(call: ToolCallPayload): Record<string, unknown> {
  if (call.parsedArguments) return call.parsedArguments;
  try {
    const parsed: unknown = JSON.parse(call.argumentsRaw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Invalid imported arguments are represented as an empty Anthropic tool input.
  }
  return {};
}

export interface AnthropicSystemBlock {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral' };
}

/**
 * Splits a system prompt on `<cache_point>` so the stable prefix gets Anthropic prompt caching.
 */
export function buildAnthropicSystemBlocks(
  systemPrompt: string,
  enableCaching: boolean,
  marker = '<cache_point>',
): AnthropicSystemBlock[] {
  if (!systemPrompt.trim()) return [];
  const idx = systemPrompt.indexOf(marker);
  if (idx < 0) {
    return [
      {
        type: 'text',
        text: systemPrompt.trim(),
        ...(enableCaching ? { cache_control: { type: 'ephemeral' } } : {}),
      },
    ];
  }
  const prefix = systemPrompt.slice(0, idx).trim();
  const suffix = systemPrompt.slice(idx + marker.length).trim();
  const blocks: AnthropicSystemBlock[] = [];
  if (prefix) {
    blocks.push({
      type: 'text',
      text: prefix,
      ...(enableCaching ? { cache_control: { type: 'ephemeral' } } : {}),
    });
  }
  if (suffix) {
    blocks.push({ type: 'text', text: suffix });
  }
  return blocks;
}

export class AnthropicApiRuntime implements AgentRuntime {
  readonly kind = 'direct_api' as const;
  private readonly providers: Readonly<Record<string, ProviderConfig>>;
  private readonly authStore?: AuthStore;

  constructor(providers: Readonly<Record<string, ProviderConfig>>, authStore?: AuthStore) {
    this.providers = providers;
    this.authStore = authStore;
  }

  private getProvider(providerId: string): ProviderConfig {
    const provider = this.providers[providerId];
    if (!provider) throw new Error(`Unknown provider "${providerId}"`);
    return provider;
  }

  async healthCheck(providerId: string): Promise<HealthCheckResult> {
    const started = performance.now();
    const provider = this.getProvider(providerId);
    const auth = resolveProviderAuth(providerId, provider, this.authStore);
    if (!auth.apiKey) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        detail: auth.detail,
      };
    }
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
      detail: `Authenticated (${auth.detail})`,
    };
  }

  async spawnSession(spec: SessionSpec & { providerId: string }): Promise<AgentSession> {
    const provider = this.getProvider(spec.providerId);
    const auth = resolveProviderAuth(spec.providerId, provider, this.authStore, {
      credentialId: spec.credentialId,
    });
    if (!auth.apiKey) {
      throw new Error(
        `Missing credentials for provider "${spec.providerId}": ${auth.detail}`,
      );
    }
    const baseUrl = (auth.baseUrl ?? provider.baseUrl ?? 'https://api.anthropic.com').replace(
      /\/+$/,
      '',
    );
    return new AnthropicApiSession(spec, provider, auth.apiKey, baseUrl, auth.credentialId);
  }
}

class AnthropicApiSession implements AgentSession {
  readonly perRequestAdmission = true;
  readonly sessionId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly policyZone;
  readonly credentialId?: number;
  readonly signal?: AbortSignal;
  private readonly spec: SessionSpec;
  private readonly provider: ProviderConfig;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly messages: Array<Record<string, unknown>> = [];
  private readonly history: AgentHistoryEntry[] = [];
  private abortController?: AbortController;

  constructor(
    spec: SessionSpec & { providerId: string },
    provider: ProviderConfig,
    apiKey: string,
    baseUrl?: string,
    credentialId?: number,
  ) {
    this.sessionId = `${spec.agentId}-${Date.now()}`;
    this.providerId = spec.providerId;
    this.modelId = spec.modelId;
    this.policyZone = spec.policyZone;
    this.credentialId = credentialId;
    this.signal = spec.signal;
    this.spec = spec;
    this.provider = provider;
    this.apiKey = apiKey;
    this.baseUrl = (baseUrl ?? provider.baseUrl ?? 'https://api.anthropic.com').replace(
      /\/+$/,
      '',
    );
  }

  private appendInput(input: AgentInputMessage): void {
    if (input.role === 'user') {
      this.messages.push({ role: 'user', content: input.content });
    } else if (input.role === 'tool_result') {
      this.messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: input.toolCallId,
            content: input.content,
          },
        ],
      });
    } else {
      this.messages.push({
        role: 'user',
        content: input.results.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.toolCallId,
          content: r.content,
        })),
      });
    }
    this.history.push(input);
  }

  async *send(input: AgentInputMessage, onResponse?: ResponseObserver, _deadlineMs?: number, options?: SendOptions): AsyncIterable<AgentTurnEvent> {
    const prevMsgLen = this.messages.length;
    const prevHistoryLen = this.history.length;
    this.appendInput(input);

    const started = Date.now();
    const controller = new AbortController();
    this.abortController = controller;
    const baseUrl = this.baseUrl;
    const systemBlocks = buildAnthropicSystemBlocks(
      this.spec.systemPrompt,
      this.provider.promptCaching ?? true,
      this.spec.cachePointMarker,
    );

    const payload: Record<string, unknown> = {
      model: this.modelId,
      max_tokens: this.spec.maxOutputTokens ?? 4096,
      system: systemBlocks,
      messages: this.messages,
    };
    if (this.spec.tools && this.spec.tools.length > 0) {
      payload.tools = this.spec.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    try {
      const body = JSON.stringify(payload);
      await options?.beforeRequest?.(body, this.spec.maxOutputTokens ?? 4096, controller.signal);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      };
      if (this.providerId.startsWith('opencode') || baseUrl.includes('opencode.ai')) {
        headers['x-opencode-session'] = this.sessionId;
      }
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      if (res.ok) onResponse?.(res.status, res.headers);
      if (!res.ok) {
        this.messages.length = prevMsgLen;
        this.history.length = prevHistoryLen;
        const errText = await res.text();
        const quotaExhausted = isQuotaResponse(res.status, errText) || /credit balance|quota/i.test(errText);
        onResponse?.(res.status, res.headers, quotaExhausted);
        yield {
          type: 'error',
          payload: {
            message: `HTTP ${res.status}: ${errText}`,
            retryable: res.status === 429 || res.status >= 500,
            quotaExhausted,
          },
          timestampMs: Date.now(),
        };
        return;
      }

      const data = (await res.json()) as {
        stop_reason?: string;
        content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      };

      const contentBlocks = data.content ?? [];
      const text = contentBlocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('');
      const toolCalls: ToolCallPayload[] = contentBlocks
        .filter((block) => block.type === 'tool_use' && block.id && block.name)
        .map((block) => ({
          id: block.id!,
          name: block.name!,
          argumentsRaw: JSON.stringify(block.input ?? {}),
          parsedArguments: block.input ?? {},
        }));
      this.messages.push({ role: 'assistant', content: contentBlocks });
      this.history.push({ role: 'assistant', content: text, toolCalls });

      for (const block of contentBlocks) {
        if (block.type === 'text' && block.text) {
          yield { type: 'text_delta', payload: { text: block.text }, timestampMs: Date.now() };
        } else if (block.type === 'tool_use' && block.id && block.name) {
          yield {
            type: 'tool_call',
            payload: {
              id: block.id,
              name: block.name,
              argumentsRaw: JSON.stringify(block.input ?? {}),
              parsedArguments: block.input ?? {},
            },
            timestampMs: Date.now(),
          };
        }
      }

      yield {
        type: 'usage',
        payload: {
          inputTokens: data.usage?.input_tokens ?? 0,
          outputTokens: data.usage?.output_tokens ?? 0,
          cacheReadTokens: data.usage?.cache_read_input_tokens ?? 0,
          cacheWriteTokens: data.usage?.cache_creation_input_tokens ?? 0,
          durationMs: Date.now() - started,
        },
        timestampMs: Date.now(),
      };
      yield {
        type: 'done',
        payload: { finishReason: data.stop_reason ?? 'end_turn', text },
        timestampMs: Date.now(),
      };
    } catch (err) {
      this.messages.length = prevMsgLen;
      this.history.length = prevHistoryLen;
      yield {
        type: 'error',
        payload: { message: err instanceof Error ? err.message : String(err), retryable: true },
        timestampMs: Date.now(),
      };
    } finally {
      this.abortController = undefined;
    }
  }

  exportHistory(): readonly AgentHistoryEntry[] {
    return this.history.map(cloneHistoryEntry);
  }

  importHistory(history: readonly AgentHistoryEntry[]): void {
    const imported = history.map(cloneHistoryEntry);
    this.messages.length = 0;
    this.history.length = 0;
    for (const entry of imported) {
      if (entry.role !== 'assistant') {
        this.appendInput(entry);
        continue;
      }
      const content: Array<Record<string, unknown>> = [];
      if (entry.content) content.push({ type: 'text', text: entry.content });
      for (const call of entry.toolCalls) {
        content.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: toolCallInput(call),
        });
      }
      this.messages.push({ role: 'assistant', content });
      this.history.push(entry);
    }
  }

  async cancel(): Promise<void> {
    this.abortController?.abort();
  }

  async close(): Promise<void> {
    await this.cancel();
  }
}
