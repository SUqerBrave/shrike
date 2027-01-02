import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AnthropicApiRuntime,
  AuthStore,
  OpenAICompatRuntime,
  discoverAllProviderModels,
  getLoginProviderDef,
  loadConfigFromYamlString,
  maskSecret,
  pollDeviceCodeFlow,
  registerLoggedInProviderInConfig,
  resolveProviderAuth,
  resolveProviderAuthAsync,
  serializeShrikeConfigYaml,
  validateApiKeyEndpoint,
} from '../packages/router/src';
import { validatePolicyZoneIsolation } from '../packages/schema/src';
import { TuiController, renderFrame } from '../packages/tui/src';

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix = 'shrike-auth-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setTempEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key];
  }
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function loadTemplateConfig() {
  const raw = readFileSync(resolve(import.meta.dir, '../config.example.yml'), 'utf8');
  return loadConfigFromYamlString(raw);
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('AuthStore CRUD & permissions', () => {
  test('saves, updates, switches default account, lists, and deletes credentials', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'auth.db');
    const store = new AuthStore(dbPath);
    try {
      if (process.platform !== 'win32') {
        const mode = statSync(dbPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      store.saveCredential({
        providerId: 'qwen_token_plan',
        type: 'api_key',
        accountLabel: 'personal',
        accessToken: 'key-personal-111',
        baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      });
      expect(store.hasCredential('qwen_token_plan')).toBe(true);
      expect(store.getCredential('qwen_token_plan')?.accessToken).toBe('key-personal-111');

      store.saveCredential({
        providerId: 'qwen_token_plan',
        type: 'api_key',
        accountLabel: 'work',
        accessToken: 'key-work-222',
        setAsDefault: true,
      });
      expect(store.getCredential('qwen_token_plan')?.accountLabel).toBe('work');
      expect(store.getCredential('qwen_token_plan', 'personal')?.accessToken).toBe('key-personal-111');
      expect(store.listCredentials('qwen_token_plan').length).toBe(2);

      // Update without overriding default
      store.saveCredential({
        providerId: 'qwen_token_plan',
        type: 'api_key',
        accountLabel: 'personal',
        accessToken: 'key-personal-updated',
        setAsDefault: false,
      });
      expect(store.getCredential('qwen_token_plan')?.accountLabel).toBe('work');
      expect(store.getCredential('qwen_token_plan', 'personal')?.accessToken).toBe('key-personal-updated');

      expect(store.deleteCredential('qwen_token_plan', 'work')).toBe(1);
      expect(store.getCredential('qwen_token_plan')?.accountLabel).toBe('personal');
      expect(store.deleteCredential('qwen_token_plan')).toBe(1);
      expect(store.hasCredential('qwen_token_plan')).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe('resolveProviderAuth cascade', () => {
  test('prefers env var over stored key, inherits sibling *_fast/*_utility, and refreshes expired OAuth', async () => {
    const dir = makeTempDir();
    const store = new AuthStore(join(dir, 'auth.db'));
    try {
      setTempEnv('TOKEN_PLAN_API_KEY', undefined);
      setTempEnv('ANTHROPIC_API_KEY', undefined);

      store.saveCredential({
        providerId: 'qwen_token_plan',
        type: 'api_key',
        accessToken: 'stored-qwen-key',
        baseUrl: 'https://custom-qwen.example/v1',
      });

      const cfg = {
        runtime: 'direct_api' as const,
        adapter: 'openai' as const,
        baseUrl: 'https://default-qwen.example/v1',
        apiKeyEnv: 'TOKEN_PLAN_API_KEY',
        policyZone: 'defensive_frontier' as const,
        billing: 'subscription' as const,
      };

      // Stored key & baseUrl override when env is unset
      const storedRes = resolveProviderAuth('qwen_token_plan', cfg, store);
      expect(storedRes.source).toBe('api_key');
      expect(storedRes.apiKey).toBe('stored-qwen-key');
      expect(storedRes.baseUrl).toBe('https://custom-qwen.example/v1');

      // Sibling inheritance: qwen_token_plan_fast inherits qwen_token_plan
      const siblingRes = resolveProviderAuth(
        'qwen_token_plan_fast',
        { ...cfg, policyZone: 'fast_utility' },
        store,
      );
      expect(siblingRes.source).toBe('api_key');
      expect(siblingRes.apiKey).toBe('stored-qwen-key');

      // Env var takes precedence over stored key
      setTempEnv('TOKEN_PLAN_API_KEY', 'env-qwen-key');
      const envRes = resolveProviderAuth('qwen_token_plan', cfg, store);
      expect(envRes.source).toBe('env');
      expect(envRes.apiKey).toBe('env-qwen-key');

      // Anthropic utility sibling inherits anthropic_api
      store.saveCredential({
        providerId: 'anthropic_api',
        type: 'api_key',
        accessToken: 'stored-anthropic-key',
      });
      const anthSibling = resolveProviderAuth(
        'anthropic_utility',
        {
          runtime: 'direct_api',
          adapter: 'anthropic',
          apiKeyEnv: 'ANTHROPIC_API_KEY',
          policyZone: 'fast_utility',
          billing: 'metered_usd',
        },
        store,
      );
      expect(anthSibling.source).toBe('api_key');
      expect(anthSibling.apiKey).toBe('stored-anthropic-key');

      // Expired OAuth token refreshes via resolveProviderAuthAsync
      store.saveCredential({
        providerId: 'oauth_demo',
        type: 'oauth',
        accessToken: 'expired-tok',
        refreshToken: 'refresh-tok-1',
        expiresAt: Date.now() - 10_000,
      });
      const oauthCfg = {
        runtime: 'direct_api' as const,
        adapter: 'openai' as const,
        policyZone: 'defensive_frontier' as const,
        billing: 'subscription' as const,
      };
      const expired = resolveProviderAuth('oauth_demo', oauthCfg, store);
      expect(expired.expired).toBe(true);
      expect(expired.apiKey).toBe('');

      const refreshed = await resolveProviderAuthAsync('oauth_demo', oauthCfg, {
        authStore: store,
        refreshers: {
          oauth_demo: async (cred) => {
            expect(cred.refreshToken).toBe('refresh-tok-1');
            return {
              accessToken: 'fresh-tok-2',
              refreshToken: 'refresh-tok-2',
              expiresAt: Date.now() + 3_600_000,
            };
          },
        },
      });
      expect(refreshed.source).toBe('oauth');
      expect(refreshed.apiKey).toBe('fresh-tok-2');
      expect(refreshed.expired).toBeUndefined();
      expect(store.getCredential('oauth_demo')?.accessToken).toBe('fresh-tok-2');
    } finally {
      store.close();
    }
  });
});

describe('Auth provider helpers', () => {
  test('validateApiKeyEndpoint handles OpenAI & Anthropic protocols and 401 errors', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push(headers);
      if (url.includes('bad-key')) {
        return new Response('unauthorized', { status: 401 });
      }
      if (url.endsWith('/v1/models')) {
        return Response.json({ data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-5' }] });
      }
      return Response.json({ data: [{ id: 'qwen4-max' }, { id: 'glm-5.4' }] });
    }) as unknown as typeof fetch;

    const okOpenAI = await validateApiKeyEndpoint({
      baseUrl: 'https://example.test/v1',
      protocol: 'openai',
      apiKey: 'sk-openai-test',
      fetchImpl: fakeFetch,
    });
    expect(okOpenAI.ok).toBe(true);
    expect(okOpenAI.modelsCount).toBe(2);
    expect(seenHeaders[0]?.Authorization).toBe('Bearer sk-openai-test');

    const okAnth = await validateApiKeyEndpoint({
      baseUrl: 'https://example.test',
      protocol: 'anthropic',
      apiKey: 'sk-ant-test',
      fetchImpl: fakeFetch,
    });
    expect(okAnth.ok).toBe(true);
    expect(okAnth.modelIds).toContain('claude-sonnet-4-5');
    expect(seenHeaders[1]?.['x-api-key']).toBe('sk-ant-test');
    expect(seenHeaders[1]?.['anthropic-version']).toBe('2023-06-01');

    const bad = await validateApiKeyEndpoint({
      baseUrl: 'https://bad-key.test/v1',
      protocol: 'openai',
      apiKey: 'wrong',
      fetchImpl: fakeFetch,
    });
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(401);
  });

  test('AIML API validation and discovery keep only chat-completions models', async () => {
    setTempEnv('AIMLAPI_API_KEY', undefined);
    const def = getLoginProviderDef('aimlapi')!;
    expect(def.name).toBe('AIML API');
    expect(def.authUrl).toBe('https://aimlapi.com/app/keys/');
    expect(def.defaultBaseUrl).toBe('https://api.aimlapi.com/v1');
    expect(def.defaultApiKeyEnv).toBe('AIMLAPI_API_KEY');

    const payload = {
      data: [
        {
          id: 'deepseek/deepseek-chat',
          type: 'openai/chat-completions',
          info: { name: 'DeepSeek Chat', contextLength: 64000, outputMax: 8192 },
        },
        { id: 'gpt-5-mini', type: 'openai/chat-completions', name: 'GPT-5 Mini' },
        { id: 'flux/schnell', type: 'image/generations' },
        { id: 'meta/llama-embed', type: 'openai/embeddings' },
      ],
    };
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.aimlapi.com/v1/models');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-aiml-key');
      return Response.json(payload);
    }) as unknown as typeof fetch;

    const validation = await validateApiKeyEndpoint({
      baseUrl: 'https://api.aimlapi.com/v1',
      protocol: 'openai',
      apiKey: 'test-aiml-key',
      providerId: def.id,
      fetchImpl,
    });
    expect(validation.ok).toBe(true);
    expect(validation.modelIds).toEqual(['deepseek/deepseek-chat', 'gpt-5-mini']);

    const dir = makeTempDir();
    const store = new AuthStore(join(dir, 'auth.db'));
    try {
      store.saveCredential({
        providerId: 'aimlapi',
        type: 'api_key',
        accessToken: 'test-aiml-key',
        baseUrl: def.defaultBaseUrl,
      });
      const cfg = registerLoggedInProviderInConfig(loadTemplateConfig(), def);
      expect(cfg.providers.aimlapi?.runtime).toBe('direct_api');
      expect(cfg.providers.aimlapi?.adapter).toBe('openai');
      expect(cfg.providers.aimlapi?.baseUrl).toBe('https://api.aimlapi.com/v1');
      expect(cfg.providers.aimlapi?.billing).toBe('metered_usd');
      expect(serializeShrikeConfigYaml(cfg)).not.toContain('test-aiml-key');

      const discovered = await discoverAllProviderModels(cfg, {
        providerId: 'aimlapi',
        authStore: store,
        fetchImpl,
        cachePath: join(dir, 'model-cache.json'),
      });
      expect(discovered.aimlapi?.status).toBe('ok');
      expect(discovered.aimlapi?.models.map((m) => m.id)).toEqual([
        'deepseek/deepseek-chat',
        'gpt-5-mini',
      ]);
      expect(
        discovered.aimlapi?.models.find((m) => m.id === 'deepseek/deepseek-chat')?.displayName,
      ).toBe('DeepSeek Chat');
      expect(
        discovered.aimlapi?.models.find((m) => m.id === 'gpt-5-mini')?.displayName,
      ).toBe('GPT-5 Mini');
    } finally {
      store.close();
    }
  });

  test('pollDeviceCodeFlow handles pending -> success and access_denied', async () => {
    let step = 0;
    const fastFetch = (async () => {
      step += 1;
      if (step === 1) return Response.json({ error: 'authorization_pending' });
      return Response.json({ access_token: 'oauth-device-tok', expires_in: 3600 });
    }) as unknown as typeof fetch;

    const ok = await pollDeviceCodeFlow({
      tokenUrl: 'https://auth.example/token',
      clientId: 'shrike-cli',
      deviceCode: 'dev-123',
      intervalSec: 0.01,
      expiresInSec: 10,
      fetchImpl: fastFetch,
    });
    expect(ok.accessToken).toBe('oauth-device-tok');
    expect(step).toBe(2);

    const denyFetch = (async () =>
      Response.json({ error: 'access_denied' })) as unknown as typeof fetch;
    await expect(
      pollDeviceCodeFlow({
        tokenUrl: 'https://auth.example/token',
        clientId: 'shrike-cli',
        deviceCode: 'dev-123',
        intervalSec: 1,
        expiresInSec: 10,
        fetchImpl: denyFetch,
      }),
    ).rejects.toThrow(/denied/i);
  });

  test('registerLoggedInProviderInConfig keeps PolicyZone isolated and never serializes secrets', () => {
    const def = getLoginProviderDef('qwen_token_plan')!;
    const baseCfg = loadTemplateConfig();
    const updated = registerLoggedInProviderInConfig(baseCfg, def, {
      baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      protocol: 'openai',
    });

    expect(() => validatePolicyZoneIsolation(updated)).not.toThrow();
    expect(updated.providers.qwen_token_plan?.policyZone).toBe('defensive_frontier');
    expect(updated.providers.qwen_token_plan_fast?.policyZone).toBe('fast_utility');
    expect(updated.providers.qwen_token_plan?.billing).toBe('subscription');

    const yaml = serializeShrikeConfigYaml(updated);
    expect(yaml).toContain('qwen_token_plan:');
    expect(yaml).toContain('qwen_token_plan_fast:');
    expect(yaml).not.toContain('accessToken');
    expect(maskSecret('sk-sp-1234567890abcdef')).toBe('sk-sp••••def');
  });
});

describe('Runtimes & model discovery use AuthStore without env vars', () => {
  test('OpenAICompatRuntime, AnthropicApiRuntime, and discoverAllProviderModels send stored Authorization headers', async () => {
    const dir = makeTempDir();
    const store = new AuthStore(join(dir, 'auth.db'));
    const cachePath = join(dir, 'model-cache.json');
    const seen: Array<{ path: string; auth?: string; xApiKey?: string }> = [];

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const url = new URL(req.url);
        seen.push({
          path: url.pathname,
          auth: req.headers.get('authorization') ?? undefined,
          xApiKey: req.headers.get('x-api-key') ?? undefined,
        });
        if (url.pathname.endsWith('/models')) {
          return Response.json({ data: [{ id: 'stored-live-model' }] });
        }
        return Response.json({ error: 'unexpected' }, { status: 404 });
      },
    });

    try {
      setTempEnv('TOKEN_PLAN_API_KEY', undefined);
      setTempEnv('ANTHROPIC_API_KEY', undefined);

      const openaiBase = `http://127.0.0.1:${server.port}/v1`;
      const anthBase = `http://127.0.0.1:${server.port}`;

      store.saveCredential({
        providerId: 'qwen_token_plan',
        type: 'api_key',
        accessToken: 'stored-openai-secret',
        baseUrl: openaiBase,
      });
      store.saveCredential({
        providerId: 'anthropic_api',
        type: 'api_key',
        accessToken: 'stored-anth-secret',
        baseUrl: anthBase,
      });

      const baseCfg = loadTemplateConfig();
      const cfg = registerLoggedInProviderInConfig(baseCfg, getLoginProviderDef('qwen_token_plan')!, {
        baseUrl: openaiBase,
        protocol: 'openai',
      });

      const oaiRt = new OpenAICompatRuntime(cfg.providers, 'direct_api', store);
      const oaiHealth = await oaiRt.healthCheck('qwen_token_plan');
      expect(oaiHealth.ok).toBe(true);
      expect(seen.some((s) => s.auth === 'Bearer stored-openai-secret')).toBe(true);

      const anthRt = new AnthropicApiRuntime(cfg.providers, store);
      const anthHealth = await anthRt.healthCheck('anthropic_api');
      expect(anthHealth.ok).toBe(true);
      expect(anthHealth.detail).toContain('STORED:default');

      const discovered = await discoverAllProviderModels(cfg, {
        providerId: 'qwen_token_plan',
        authStore: store,
        cachePath,
      });
      expect(discovered.qwen_token_plan?.status).toBe('ok');
      expect(discovered.qwen_token_plan?.models.map((m) => m.id)).toContain('stored-live-model');

      const anthDiscovered = await discoverAllProviderModels(cfg, {
        providerId: 'anthropic_api',
        authStore: store,
        cachePath,
      });
      expect(anthDiscovered.anthropic_api?.status).toBe('ok');
      expect(seen.some((s) => s.xApiKey === 'stored-anth-secret')).toBe(true);
    } finally {
      server.stop(true);
      store.close();
    }
  });
});

describe('TUI /login & /logout overlay flow', () => {
  test('/logout selects one stored account, supports cancel and handles an empty store', async () => {
    const dir = makeTempDir();
    const store = new AuthStore(join(dir, 'auth.db'));
    const ctrl = new TuiController({ authStore: store, configPath: join(dir, 'config.yml') });
    try {
      await ctrl.executeCommand('/logout');
      expect(ctrl.state.overlay).toBeNull();
      expect(ctrl.state.transcript.at(-1)?.lines[0]).toContain('没有可退出');
      for (const accountLabel of ['personal', 'work']) {
        store.saveCredential({ providerId: 'dtmaas', accountLabel, type: 'api_key', accessToken: 'private-test-key' });
      }
      await ctrl.executeCommand('/logout');
      expect(ctrl.state.overlay).toBe('logout');
      const frame = renderFrame(ctrl.state, 90, 24);
      expect(frame).toContain('personal');
      expect(frame).toContain('work');
      expect(frame).not.toContain('private-test-key');
      await ctrl.handleKey({ name: 'escape', raw: '\x1b' });
      expect(ctrl.state.overlay).toBeNull();
      expect(store.listCredentials()).toHaveLength(2);
      await ctrl.executeCommand('/logout');
      await ctrl.handleKey({ name: 'down', raw: '' });
      expect(ctrl.state.logoutIndex).toBe(1);
      const selected = ctrl.state.logoutAccounts[1]!;
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.overlay).toBeNull();
      expect(store.getCredential('dtmaas', selected.accountLabel)).toBeNull();
      expect(store.listCredentials()).toHaveLength(1);
      await ctrl.executeCommand('/logout dtmaas');
      expect(store.hasCredential('dtmaas')).toBe(false);
    } finally {
      ctrl.dispose();
      store.close();
    }
  });

  test('dtmaas login preserves provider settings and stored credentials across failed rotation and restart', async () => {
    setTempEnv('DTMAAS_API_KEY', undefined);
    const dir = makeTempDir();
    const dbPath = join(dir, 'auth.db');
    const configPath = join(dir, 'config.yml');
    const cachePath = join(dir, 'models.json');
    const fetchImpl = (async (input, init) => {
      expect(String(input)).toBe('https://maas-api.antdigital.com/v1/models');
      const auth = new Headers(init?.headers).get('Authorization');
      return auth === 'Bearer test-dtmaas-secret'
        ? Response.json({ data: [{ id: 'test-model' }] })
        : new Response(null, { status: 401 });
    }) as typeof fetch;
    const store = new AuthStore(dbPath);
    const ctrl = new TuiController({ authStore: store, configPath, cachePath, fetchImpl });
    const enter = { name: 'enter', raw: '\r' } as const;
    try {
      await ctrl.executeCommand('/login');
      await ctrl.handleKey({ name: 'down', raw: '' });
      await ctrl.handleKey(enter);
      expect(ctrl.state.loginWizard.providerId).toBe('dtmaas');
      expect(ctrl.state.loginWizard.step).toBe('input_key');
      await ctrl.handleKey(enter);
      expect(store.hasCredential('dtmaas')).toBe(false);
      const key = 'test-dtmaas-secret';
      await ctrl.handleKey({ name: 'char', char: key, raw: key });
      expect(renderFrame(ctrl.state, 110, 30)).not.toContain(key);
      await ctrl.handleKey(enter);
      expect(store.getCredential('dtmaas')?.accessToken).toBe(key);
      ctrl.state.config.providers.dtmaas!.timeoutSec = 240;
      await ctrl.executeCommand('/login dtmaas');
      await ctrl.handleKey({ name: 'char', char: key, raw: key });
      await ctrl.handleKey(enter);
      expect(ctrl.state.config.providers.dtmaas?.timeoutSec).toBe(240);
      await ctrl.executeCommand('/save');
      expect(readFileSync(configPath, 'utf8')).not.toContain(key);
      await ctrl.executeCommand('/login dtmaas');
      await ctrl.handleKey({ name: 'char', char: 'invalid', raw: 'invalid' });
      await ctrl.handleKey(enter);
      expect(ctrl.state.loginWizard.message).toContain('401');
      expect(ctrl.state.loginWizard.input).toBe('');
      expect(store.getCredential('dtmaas')?.accessToken).toBe(key);
    } finally {
      ctrl.dispose();
      store.close();
    }
    const reopened = new AuthStore(dbPath);
    const restarted = new TuiController({ authStore: reopened, configPath, cachePath, fetchImpl });
    try {
      expect(restarted.state.authStatusMap.dtmaas?.source).toBe('api_key');
      await restarted.executeCommand('/logout dtmaas');
      expect(reopened.hasCredential('dtmaas')).toBe(false);
    } finally {
      restarted.dispose();
      reopened.close();
    }
  });

  test('masks API key input, validates live, persists to AuthStore, discovers models, and logs out', async () => {
    const dir = makeTempDir();
    const store = new AuthStore(join(dir, 'auth.db'));
    const cachePath = join(dir, 'model-cache.json');
    const configPath = join(dir, 'config.yml');

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization === 'Bearer sk-tui-secret-999' && String(input).endsWith('/models')) {
        return Response.json({ data: [{ id: 'qwen4-max' }, { id: 'deepseek-v4.1-flash-1214' }] });
      }
      return new Response('unauthorized', { status: 401 });
    }) as unknown as typeof fetch;

    const ctrl = new TuiController({
      configPath,
      authStore: store,
      cachePath,
      fetchImpl: fakeFetch,
    });

    try {
      await ctrl.executeCommand('/login');
      expect(ctrl.state.overlay).toBe('login');
      expect(ctrl.state.loginWizard.step).toBe('select_provider');

      // qwen_token_plan is index 0 -> Enter -> select_endpoint
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.loginWizard.step).toBe('select_endpoint');

      // intl-openai is index 0 -> Enter -> input_key
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.loginWizard.step).toBe('input_key');

      // Type secret key and verify frame masks it
      for (const ch of 'sk-tui-secret-999') {
        await ctrl.handleKey({ name: 'char', char: ch, raw: ch });
      }
      const keyFrame = renderFrame(ctrl.state, 100, 30);
      expect(keyFrame).not.toContain('sk-tui-secret-999');
      expect(keyFrame).toContain('••••');

      // Submit key -> validates -> saves -> opens models/providers tab & discovers live models
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(store.getCredential('qwen_token_plan')?.accessToken).toBe('sk-tui-secret-999');
      expect(ctrl.state.overlay).toBe('models');
      expect(ctrl.state.modelHubTab).toBe('providers');
      expect(ctrl.state.authStatusMap.qwen_token_plan?.source).toBe('api_key');
      expect(
        ctrl.state.discoveredCatalog.qwen_token_plan?.models.map((m) => m.id),
      ).toContain('qwen4-max');

      const modelsFrame = renderFrame(ctrl.state, 110, 30);
      expect(modelsFrame).toContain('AUTH:STORED');

      // Logout removes stored credential
      await ctrl.executeCommand('/logout qwen_token_plan');
      expect(store.hasCredential('qwen_token_plan')).toBe(false);
      expect(ctrl.state.authStatusMap.qwen_token_plan?.source).not.toBe('api_key');
    } finally {
      ctrl.dispose();
      store.close();
    }
  });

  test('multi-account /login stores multiple opencode_go accounts, updates badge, and clears stale quotaWindows', async () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'config.yml');
    const authDbPath = join(dir, 'auth.db');
    const cachePath = join(dir, 'model-catalog.json');

    const store = new AuthStore(authDbPath);
    store.saveCredential({
      providerId: 'opencode_go',
      type: 'api_key',
      accountLabel: 'default',
      accessToken: 'sk-go-acct1',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      setAsDefault: true,
    });

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.Authorization === 'Bearer sk-go-acct2' && String(input).endsWith('/models')) {
        return Response.json({ data: [{ id: 'deepseek-v4.1-flash' }] });
      }
      if (headers.Authorization === 'Bearer sk-go-acct3' && String(input).endsWith('/models')) {
        return Response.json({ data: [{ id: 'deepseek-v4.1-flash' }] });
      }
      return new Response('unauthorized', { status: 401 });
    }) as unknown as typeof fetch;

    const ctrl = new TuiController({
      configPath,
      authStore: store,
      cachePath,
      fetchImpl: fakeFetch,
    });

    try {
      // Simulate stale quota countdown banner leftover from exhausted acct1
      ctrl.state.quotaWindows.set('OPENCODE_API_KEY', Date.now() + 43 * 3600_000);

      // Direct CLI-style /login opencode_go acct2
      await ctrl.executeCommand('/login opencode_go acct2');
      expect(ctrl.state.overlay).toBe('login');
      expect(ctrl.state.loginWizard.accountLabel).toBe('acct2');
      expect(ctrl.state.loginWizard.step).toBe('select_endpoint');

      // Choose first endpoint (OpenCode Zen Go)
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.loginWizard.step).toBe('input_key');
      for (const ch of 'sk-go-acct2') {
        await ctrl.handleKey({ name: 'char', char: ch, raw: ch });
      }
      await ctrl.handleKey({ name: 'enter', raw: '\r' });

      expect(store.getCredential('opencode_go', 'default')?.accessToken).toBe('sk-go-acct1');
      expect(store.getCredential('opencode_go', 'acct2')?.accessToken).toBe('sk-go-acct2');
      expect(ctrl.state.authStatusMap.opencode_go?.accountCount).toBe(2);
      expect(ctrl.state.quotaWindows.size).toBe(0);

      // Overlay 'a' add-account flow
      await ctrl.executeCommand('/login');
      const idx = Object.keys(ctrl.state.authStatusMap).indexOf('opencode_go');
      ctrl.state.loginWizard.selectedProviderIdx = idx;
      const listFrame = renderFrame(ctrl.state, 110, 30);
      expect(listFrame).toContain('stored(2)');

      await ctrl.handleKey({ name: 'char', char: 'a', raw: 'a' });
      expect(ctrl.state.loginWizard.step).toBe('input_account');
      expect(ctrl.state.loginWizard.input).toBe('account-3');
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      expect(ctrl.state.loginWizard.accountLabel).toBe('account-3');
      expect(ctrl.state.loginWizard.step).toBe('select_endpoint');
      await ctrl.handleKey({ name: 'enter', raw: '\r' });
      for (const ch of 'sk-go-acct3') {
        await ctrl.handleKey({ name: 'char', char: ch, raw: ch });
      }
      await ctrl.handleKey({ name: 'enter', raw: '\r' });

      expect(store.listCredentials('opencode_go').map((c) => c.accountLabel).sort()).toEqual([
        'account-3',
        'acct2',
        'default',
      ]);
      expect(ctrl.state.authStatusMap.opencode_go?.accountCount).toBe(3);
    } finally {
      ctrl.dispose();
      store.close();
    }
  });
});
