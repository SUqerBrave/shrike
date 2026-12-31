import {
  validatePolicyZoneIsolation,
  type BillingKind,
  type PolicyZone,
  type ProviderConfig,
  type RuntimeKind,
  type ShrikeConfig,
} from '@shrike/schema';

export type LoginCategory =
  | 'subscription_plan'
  | 'subscription_cli'
  | 'direct_api'
  | 'self_hosted';

export interface EndpointOption {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly protocol: 'openai' | 'anthropic';
}

export interface LoginProviderDef {
  readonly id: string;
  readonly name: string;
  readonly category: LoginCategory;
  readonly description: string;
  readonly authUrl?: string;
  readonly cliCommand?: string;
  readonly cliLoginArgs?: readonly string[];
  readonly endpoints?: readonly EndpointOption[];
  readonly defaultBaseUrl?: string;
  readonly defaultProtocol?: 'openai' | 'anthropic';
  readonly defaultApiKeyEnv?: string;
  readonly defaultPolicyZone: PolicyZone;
  readonly defaultRuntime: RuntimeKind;
  readonly defaultBilling: BillingKind;
  readonly requireApiKey: boolean;
  readonly companionFastUtilityId?: string;
}

export const BUILTIN_LOGIN_PROVIDERS: readonly LoginProviderDef[] = [
  {
    id: 'qwen_token_plan',
    name: 'QwenCloud / 阿里云百炼 Token Plan',
    category: 'subscription_plan',
    description: 'Token Plan 个人版/订阅套餐，支持 Qwen / DeepSeek / GLM 多模型',
    authUrl: 'https://www.alibabacloud.com/help/en/model-studio/get-api-key',
    endpoints: [
      {
        id: 'intl-openai',
        label: 'International (OpenAI protocol)',
        baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
        protocol: 'openai',
      },
      {
        id: 'intl-anthropic',
        label: 'International (Anthropic protocol)',
        baseUrl: 'https://token-plan.maas.qianwenaiapi.com/apps/anthropic',
        protocol: 'anthropic',
      },
      {
        id: 'cn-openai',
        label: 'China Beijing (DashScope OpenAI)',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        protocol: 'openai',
      },
      {
        id: 'custom',
        label: 'Custom Base URL',
        baseUrl: '',
        protocol: 'openai',
      },
    ],
    defaultBaseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'TOKEN_PLAN_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'subscription',
    requireApiKey: true,
    companionFastUtilityId: 'qwen_token_plan_fast',
  },
  {
    id: 'dtmaas',
    name: 'Ant Digital MaaS',
    category: 'subscription_plan',
    description: '蚂蚁数科 MaaS（OpenAI 兼容接口）',
    defaultBaseUrl: 'https://maas-api.antdigital.com/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'DTMAAS_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'subscription',
    requireApiKey: true,
  },
  {
    id: 'opencode_go',
    name: 'OpenCode Go (Subscription Plan)',
    category: 'subscription_plan',
    description: 'OpenCode Go 订阅套餐（API Key 认证），支持 DeepSeek 等多模型',
    authUrl: 'https://opencode.ai/zen/go',
    endpoints: [
      {
        id: 'zen-go-openai',
        label: 'OpenCode Zen Go (OpenAI protocol)',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        protocol: 'openai',
      },
      {
        id: 'inference-go-openai',
        label: 'OpenCode Inference Go (OpenAI protocol)',
        baseUrl: 'https://opencode.ai/inference/go/v1',
        protocol: 'openai',
      },
      {
        id: 'zen-go-anthropic',
        label: 'OpenCode Zen Go (Anthropic protocol)',
        baseUrl: 'https://opencode.ai/zen/go',
        protocol: 'anthropic',
      },
      {
        id: 'custom',
        label: 'Custom Base URL',
        baseUrl: '',
        protocol: 'openai',
      },
    ],
    defaultBaseUrl: 'https://opencode.ai/zen/go/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'OPENCODE_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'subscription',
    requireApiKey: true,
    companionFastUtilityId: 'opencode_go_fast',
  },
  {
    id: 'claude_code',
    name: 'Claude Code Subscription (BYOS CLI)',
    category: 'subscription_cli',
    description: '复用本地官方 claude CLI（Claude Pro / Max 订阅）',
    authUrl: 'https://docs.anthropic.com/en/docs/claude-code',
    cliCommand: 'claude',
    cliLoginArgs: ['login'],
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'harness_acp',
    defaultBilling: 'subscription',
    requireApiKey: false,
  },
  {
    id: 'codex_local',
    name: 'OpenAI Codex Subscription (BYOS CLI)',
    category: 'subscription_cli',
    description: '复用本地官方 codex CLI（ChatGPT Plus / Pro 订阅）',
    authUrl: 'https://developers.openai.com/codex/cli',
    cliCommand: 'codex',
    cliLoginArgs: ['login'],
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'harness_jsonrpc',
    defaultBilling: 'subscription',
    requireApiKey: false,
  },
  {
    id: 'anthropic_api',
    name: 'Anthropic Direct API',
    category: 'direct_api',
    description: '官方 Anthropic Messages API（Claude Sonnet / Opus / Haiku）',
    authUrl: 'https://console.anthropic.com/settings/keys',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultProtocol: 'anthropic',
    defaultApiKeyEnv: 'ANTHROPIC_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'metered_usd',
    requireApiKey: true,
    companionFastUtilityId: 'anthropic_utility',
  },
  {
    id: 'openai_api',
    name: 'OpenAI Direct API',
    category: 'direct_api',
    description: '官方 OpenAI API（GPT-5 / GPT-4.1 系列）',
    authUrl: 'https://platform.openai.com/api-keys',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'OPENAI_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'metered_usd',
    requireApiKey: true,
  },
  {
    id: 'deepseek_api',
    name: 'DeepSeek Direct API',
    category: 'direct_api',
    description: '官方 DeepSeek 开放平台 API',
    authUrl: 'https://platform.deepseek.com/api_keys',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'DEEPSEEK_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'metered_usd',
    requireApiKey: true,
  },
  {
    id: 'zhipu_glm',
    name: 'Zhipu BigModel / GLM',
    category: 'direct_api',
    description: '智谱 AI 开放平台 GLM 系列',
    authUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'ZHIPU_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'metered_usd',
    requireApiKey: true,
  },
  {
    id: 'moonshot_kimi',
    name: 'Moonshot / Kimi',
    category: 'direct_api',
    description: '月之暗面 Kimi 开放平台',
    authUrl: 'https://platform.moonshot.cn/console/api-keys',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'MOONSHOT_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'metered_usd',
    requireApiKey: true,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    category: 'direct_api',
    description: 'OpenRouter 统一多模型网关',
    authUrl: 'https://openrouter.ai/keys',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'OPENROUTER_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'metered_usd',
    requireApiKey: true,
  },
  {
    id: 'aimlapi',
    name: 'AIML API',
    category: 'direct_api',
    description: 'AIML API 统一多模型网关（OpenAI 兼容，仅保留 chat-completions 模型）',
    authUrl: 'https://aimlapi.com/app/keys/',
    defaultBaseUrl: 'https://api.aimlapi.com/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'AIMLAPI_API_KEY',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'metered_usd',
    requireApiKey: true,
  },
  {
    id: 'github_models',
    name: 'GitHub Models',
    category: 'direct_api',
    description: 'GitHub Models 推理端点（支持 PAT 或导入 gh auth token）',
    authUrl: 'https://github.com/settings/tokens',
    defaultBaseUrl: 'https://models.github.ai/inference',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'GITHUB_TOKEN',
    defaultPolicyZone: 'defensive_frontier',
    defaultRuntime: 'direct_api',
    defaultBilling: 'subscription',
    requireApiKey: true,
  },
  {
    id: 'local_self_hosted',
    name: 'Self-Hosted Open-Weights (vLLM / Ollama)',
    category: 'self_hosted',
    description: '本地自托管开源模型（用于 sandbox_verifier 动态验证隔离域）',
    endpoints: [
      {
        id: 'vllm',
        label: 'Local vLLM / SGLang (127.0.0.1:8000)',
        baseUrl: 'http://127.0.0.1:8000/v1',
        protocol: 'openai',
      },
      {
        id: 'ollama',
        label: 'Local Ollama (127.0.0.1:11434)',
        baseUrl: 'http://127.0.0.1:11434/v1',
        protocol: 'openai',
      },
      {
        id: 'custom',
        label: 'Custom URL',
        baseUrl: '',
        protocol: 'openai',
      },
    ],
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    defaultProtocol: 'openai',
    defaultApiKeyEnv: 'LOCAL_VLLM_API_KEY',
    defaultPolicyZone: 'sandbox_verifier',
    defaultRuntime: 'openai_compat',
    defaultBilling: 'self_hosted',
    requireApiKey: false,
  },
];

export function getLoginProviderDef(id: string): LoginProviderDef | undefined {
  return BUILTIN_LOGIN_PROVIDERS.find((p) => p.id === id);
}

export function maskSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return '(empty)';
  if (s.length <= 8) return '••••';
  const prefix = s.slice(0, Math.min(6, Math.floor(s.length / 4)));
  const suffix = s.slice(-3);
  return `${prefix}••••${suffix}`;
}

export interface ApiKeyValidationResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly modelsCount: number;
  readonly modelIds: string[];
  readonly latencyMs: number;
  readonly detail: string;
}

/**
 * AIML API `/v1/models` mixes chat completions with image/video/audio/embedding
 * SKUs. Only `openai/chat-completions` entries are usable by Shrike's runtimes.
 */
export function isSupportedProviderModelEntry(
  providerId: string,
  entry: { type?: unknown },
): boolean {
  return providerId !== 'aimlapi' || entry.type === 'openai/chat-completions';
}

function extractModelIds(payload: unknown, providerId?: string): string[] {
  const obj = payload as { data?: unknown; models?: unknown } | null;
  const rawList = Array.isArray(obj?.data)
    ? obj.data
    : Array.isArray(obj?.models)
      ? obj.models
      : Array.isArray(payload)
        ? payload
        : [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { id?: unknown; name?: unknown; type?: unknown };
    if (providerId && !isSupportedProviderModelEntry(providerId, rec)) continue;
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim().replace(/^models\//, '')
          : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids.sort((a, b) => a.localeCompare(b));
}

export async function validateApiKeyEndpoint(opts: {
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  apiKey: string;
  providerId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ApiKeyValidationResult> {
  const started = performance.now();
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const endpoint = opts.protocol === 'anthropic' ? `${baseUrl}/v1/models` : `${baseUrl}/models`;

  const headers: Record<string, string> = {};
  if (opts.protocol === 'anthropic') {
    if (opts.apiKey) headers['x-api-key'] = opts.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);

  try {
    const res = await fetchFn(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - started);

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        modelsCount: 0,
        modelIds: [],
        latencyMs,
        detail: `Authentication failed (HTTP ${res.status})`,
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        modelsCount: 0,
        modelIds: [],
        latencyMs,
        detail: `HTTP ${res.status} from ${endpoint}`,
      };
    }

    let modelIds: string[] = [];
    try {
      const json: unknown = await res.json();
      modelIds = extractModelIds(json, opts.providerId);
    } catch {
      modelIds = [];
    }

    return {
      ok: true,
      status: res.status,
      modelsCount: modelIds.length,
      modelIds,
      latencyMs,
      detail: `Verified HTTP ${res.status} (${modelIds.length} model(s), ${latencyMs}ms)`,
    };
  } catch (err) {
    return {
      ok: false,
      modelsCount: 0,
      modelIds: [],
      latencyMs: Math.round(performance.now() - started),
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('aborted'));
  }
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function pollDeviceCodeFlow(opts: {
  tokenUrl: string;
  clientId: string;
  deviceCode: string;
  intervalSec: number;
  expiresInSec: number;
  extraBody?: Record<string, string>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const deadline = Date.now() + Math.max(1, opts.expiresInSec) * 1000;
  let intervalMs = Math.max(1, opts.intervalSec) * 1000;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new Error('Device code flow aborted');
    }

    const body = new URLSearchParams({
      client_id: opts.clientId,
      device_code: opts.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      ...(opts.extraBody ?? {}),
    });

    const res = await fetchFn(opts.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: opts.signal,
    });

    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (data.access_token) {
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresIn: typeof data.expires_in === 'number' ? data.expires_in : undefined,
      };
    }

    if (data.error === 'authorization_pending') {
      await abortableSleep(intervalMs, opts.signal);
      continue;
    }
    if (data.error === 'slow_down') {
      intervalMs += 5000;
      await abortableSleep(intervalMs, opts.signal);
      continue;
    }
    if (data.error === 'expired_token') {
      throw new Error('Device code expired before authorization completed');
    }
    if (data.error === 'access_denied') {
      throw new Error('Device code authorization was denied by user');
    }

    throw new Error(
      `OAuth device code error: ${data.error_description ?? data.error ?? `HTTP ${res.status}`}`,
    );
  }

  throw new Error('Device code expired before authorization completed');
}

export function buildProviderConfigFromLogin(
  def: LoginProviderDef,
  opts?: {
    baseUrl?: string;
    protocol?: 'openai' | 'anthropic';
    zone?: PolicyZone;
  },
): ProviderConfig {
  const zone = opts?.zone ?? def.defaultPolicyZone;

  if (def.defaultRuntime === 'harness_acp' || def.defaultRuntime === 'harness_jsonrpc') {
    return {
      runtime: def.defaultRuntime,
      command: def.cliCommand,
      policyZone: zone,
      billing: def.defaultBilling,
    };
  }

  const baseUrl = (opts?.baseUrl ?? def.defaultBaseUrl ?? '').trim().replace(/\/+$/, '');
  const protocol = opts?.protocol ?? def.defaultProtocol ?? 'openai';

  if (def.defaultRuntime === 'openai_compat') {
    return {
      runtime: 'openai_compat',
      baseUrl: baseUrl || undefined,
      apiKeyEnv: def.defaultApiKeyEnv,
      policyZone: zone,
      billing: def.defaultBilling,
    };
  }

  return {
    runtime: 'direct_api',
    adapter: protocol,
    baseUrl: baseUrl || undefined,
    apiKeyEnv: def.defaultApiKeyEnv,
    policyZone: zone,
    billing: def.defaultBilling,
    promptCaching: true,
  };
}

export function registerLoggedInProviderInConfig(
  config: ShrikeConfig,
  def: LoginProviderDef,
  opts?: {
    baseUrl?: string;
    protocol?: 'openai' | 'anthropic';
    includeFastUtilityCompanion?: boolean;
  },
): ShrikeConfig {
  const next = structuredClone(config);
  const primaryCfg = buildProviderConfigFromLogin(def, {
    baseUrl: opts?.baseUrl,
    protocol: opts?.protocol,
    zone: def.defaultPolicyZone,
  });
  const existing = next.providers[def.id];
  if (existing && def.id === 'dtmaas') {
    existing.baseUrl = primaryCfg.baseUrl;
  } else {
    next.providers[def.id] = primaryCfg;
  }

  if (
    opts?.includeFastUtilityCompanion !== false &&
    def.companionFastUtilityId &&
    !next.providers[def.companionFastUtilityId]
  ) {
    next.providers[def.companionFastUtilityId] = buildProviderConfigFromLogin(def, {
      baseUrl: opts?.baseUrl,
      protocol: opts?.protocol,
      zone: 'fast_utility',
    });
  }

  validatePolicyZoneIsolation(next);
  return next;
}
