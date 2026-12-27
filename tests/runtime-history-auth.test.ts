import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderConfig } from '../packages/schema/src';
import {
  AnthropicApiRuntime,
  AuthStore,
  OpenAICompatRuntime,
  resolveProviderAuth,
  type AgentHistoryEntry,
  type SessionSpec,
} from '../packages/router/src';

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'shrike-runtime-history-'));
  tempDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

function makeSpec(providerId: string, credentialId?: number): SessionSpec & { providerId: string } {
  return {
    providerId,
    credentialId,
    runId: 'history-run',
    agentId: 'history-agent',
    role: 'auditor_deep',
    policyZone: 'defensive_frontier',
    effort: 'low',
    modelId: 'test-model',
    systemPrompt: 'original system prompt',
    allowedTools: [],
    workspacePath: process.cwd(),
    workspaceMode: 'readonly',
  };
}

function importedHistory(): AgentHistoryEntry[] {
  return [
    { role: 'user', content: 'investigate' },
    {
      role: 'assistant',
      content: 'using tools',
      toolCalls: [
        {
          id: 'call_lookup',
          name: 'lookup',
          argumentsRaw: '{"query":"shrike"}',
          parsedArguments: { query: 'shrike' },
        },
        { id: 'call_status', name: 'status', argumentsRaw: '{}' },
      ],
    },
    {
      role: 'tool_result',
      toolCallId: 'call_lookup',
      name: 'lookup',
      content: 'lookup result',
    },
    {
      role: 'tool_results',
      results: [
        { toolCallId: 'call_status', name: 'status', content: 'status result' },
      ],
    },
  ];
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('explicit runtime credentials', () => {
  test('selects the requested account instead of env or default and exposes its id', async () => {
    const store = new AuthStore(join(makeTempDir(), 'auth.db'));
    setEnv('RUNTIME_HISTORY_API_KEY', 'environment-secret');
    try {
      const defaultCredential = store.saveCredential({
        providerId: 'history_openai',
        type: 'api_key',
        accountLabel: 'default',
        accessToken: 'default-secret',
      });
      const selectedCredential = store.saveCredential({
        providerId: 'history_openai',
        type: 'api_key',
        accountLabel: 'selected',
        accessToken: 'selected-secret',
        setAsDefault: false,
      });
      const provider: ProviderConfig = {
        runtime: 'openai_compat',
        adapter: 'openai',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'RUNTIME_HISTORY_API_KEY',
        policyZone: 'defensive_frontier',
        billing: 'subscription',
      };

      const resolved = resolveProviderAuth('history_openai', provider, store, {
        credentialId: selectedCredential.id,
      });
      expect(resolved.apiKey).toBe('selected-secret');
      expect(resolved.credentialId).toBe(selectedCredential.id);
      expect(resolved.accountLabel).toBe('selected');
      expect(store.getCredentialById(defaultCredential.id)?.accountLabel).toBe('default');
      expect(
        resolveProviderAuth('history_openai', provider, store, { credentialId: 999_999 }).source,
      ).toBe('none');

      const runtime = new OpenAICompatRuntime(
        { history_openai: provider },
        'openai_compat',
        store,
      );
      const session = await runtime.spawnSession(
        makeSpec('history_openai', selectedCredential.id),
      );
      expect(session.credentialId).toBe(selectedCredential.id);
      expect(JSON.stringify(session.exportHistory?.())).not.toContain('selected-secret');
      await session.close();
    } finally {
      store.close();
    }
  });

  test('Anthropic spawnSession uses the explicitly selected credential', async () => {
    const store = new AuthStore(join(makeTempDir(), 'auth.db'));
    setEnv('ANTHROPIC_API_KEY', 'anthropic-environment-secret');
    try {
      store.saveCredential({
        providerId: 'history_anthropic',
        type: 'api_key',
        accountLabel: 'default',
        accessToken: 'anthropic-default-secret',
      });
      const selected = store.saveCredential({
        providerId: 'history_anthropic',
        type: 'api_key',
        accountLabel: 'selected',
        accessToken: 'anthropic-selected-secret',
        setAsDefault: false,
      });
      const provider: ProviderConfig = {
        runtime: 'direct_api',
        adapter: 'anthropic',
        baseUrl: 'http://127.0.0.1:9',
        policyZone: 'defensive_frontier',
        billing: 'metered_usd',
      };
      const runtime = new AnthropicApiRuntime({ history_anthropic: provider }, store);
      const session = await runtime.spawnSession(
        makeSpec('history_anthropic', selected.id),
      );
      expect(session.credentialId).toBe(selected.id);
      await session.close();
    } finally {
      store.close();
    }
  });
});

describe('neutral runtime history', () => {
  test('OpenAI history round-trips and preserves the original system prompt', async () => {
    const store = new AuthStore(join(makeTempDir(), 'auth.db'));
    let requestBody: {
      messages?: Array<Record<string, unknown>>;
    } = {};
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        requestBody = (await req.json()) as typeof requestBody;
        return new Response(
          'data: {"choices":[{"delta":{"content":"after import"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
    });
    try {
      const credential = store.saveCredential({
        providerId: 'history_openai',
        type: 'api_key',
        accessToken: 'openai-history-secret',
      });
      const provider: ProviderConfig = {
        runtime: 'openai_compat',
        adapter: 'openai',
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        policyZone: 'defensive_frontier',
        billing: 'subscription',
        capabilities: { rewriteToolCallIds: false },
      };
      const runtime = new OpenAICompatRuntime(
        { history_openai: provider },
        'openai_compat',
        store,
      );
      const session = await runtime.spawnSession(
        makeSpec('history_openai', credential.id),
      );
      const history = importedHistory();
      session.importHistory?.(history);
      expect(session.exportHistory?.()).toEqual(history);

      for await (const _event of session.send({ role: 'user', content: 'continue' })) {
        // Consume the turn so the request and assistant history are committed.
      }
      const messages = requestBody.messages ?? [];
      expect(messages[0]).toEqual({ role: 'system', content: 'original system prompt' });
      expect(messages.filter((message) => message.role === 'system')).toHaveLength(1);
      expect(messages[2]).toMatchObject({
        role: 'assistant',
        content: 'using tools',
        tool_calls: [
          {
            id: 'call_lookup',
            function: { name: 'lookup', arguments: '{"query":"shrike"}' },
          },
          { id: 'call_status', function: { name: 'status', arguments: '{}' } },
        ],
      });
      expect(messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_lookup' });
      expect(messages[4]).toMatchObject({ role: 'tool', tool_call_id: 'call_status' });
      expect(messages.at(-1)).toEqual({ role: 'user', content: 'continue' });
      expect(session.exportHistory?.().at(-1)).toMatchObject({
        role: 'assistant',
        content: 'after import',
        toolCalls: [],
      });
      expect(JSON.stringify(session.exportHistory?.())).not.toContain('openai-history-secret');
      await session.close();
    } finally {
      server.stop(true);
      store.close();
    }
  });

  test('Anthropic history round-trips and preserves the original system prompt', async () => {
    const store = new AuthStore(join(makeTempDir(), 'auth.db'));
    let requestBody: {
      system?: Array<{ text: string }>;
      messages?: Array<Record<string, unknown>>;
    } = {};
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        requestBody = (await req.json()) as typeof requestBody;
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'after import' }],
          usage: { input_tokens: 1, output_tokens: 2 },
        });
      },
    });
    try {
      const credential = store.saveCredential({
        providerId: 'history_anthropic',
        type: 'api_key',
        accessToken: 'anthropic-history-secret',
      });
      const provider: ProviderConfig = {
        runtime: 'direct_api',
        adapter: 'anthropic',
        baseUrl: `http://127.0.0.1:${server.port}`,
        policyZone: 'defensive_frontier',
        billing: 'metered_usd',
      };
      const runtime = new AnthropicApiRuntime({ history_anthropic: provider }, store);
      const session = await runtime.spawnSession(
        makeSpec('history_anthropic', credential.id),
      );
      const history = importedHistory();
      session.importHistory?.(history);
      expect(session.exportHistory?.()).toEqual(history);

      for await (const _event of session.send({ role: 'user', content: 'continue' })) {
        // Consume the turn so the request and assistant history are committed.
      }
      const messages = requestBody.messages ?? [];
      expect(requestBody.system?.map((block) => block.text)).toEqual(['original system prompt']);
      expect(messages[0]).toEqual({ role: 'user', content: 'investigate' });
      expect(messages[1]).toMatchObject({
        role: 'assistant',
        content: [
          { type: 'text', text: 'using tools' },
          { type: 'tool_use', id: 'call_lookup', name: 'lookup', input: { query: 'shrike' } },
          { type: 'tool_use', id: 'call_status', name: 'status', input: {} },
        ],
      });
      expect(messages[2]).toMatchObject({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_lookup', content: 'lookup result' }],
      });
      expect(messages[3]).toMatchObject({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_status', content: 'status result' }],
      });
      expect(messages.at(-1)).toEqual({ role: 'user', content: 'continue' });
      expect(session.exportHistory?.().at(-1)).toMatchObject({
        role: 'assistant',
        content: 'after import',
        toolCalls: [],
      });
      expect(JSON.stringify(session.exportHistory?.())).not.toContain('anthropic-history-secret');
      await session.close();
    } finally {
      server.stop(true);
      store.close();
    }
  });
});
