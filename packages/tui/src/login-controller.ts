import {
  BUILTIN_LOGIN_PROVIDERS,
  buildProviderConfigFromLogin,
  getDefaultAuthStore,
  getLoginProviderDef,
  listProviderCredentialCandidates,
  maskSecret,
  registerLoggedInProviderInConfig,
  resolveProviderAuth,
  validateApiKeyEndpoint,
  type AuthStore,
  type LoginProviderDef,
} from '@shrike/router';
import type { KeypressEvent } from './ansi';
import type { TranscriptBlockKind, TuiState } from './state';

export interface LoginControllerHost {
  readonly state: TuiState;
  readonly authStore?: AuthStore;
  readonly fetchImpl?: typeof fetch;
  notify(): void;
  appendBlock(kind: TranscriptBlockKind, lines: string[], title?: string): void;
  refreshModelCatalog(providerId?: string): Promise<void>;
}

export class LoginOverlayController {
  constructor(private readonly host: LoginControllerHost) {}

  refreshAuthStatus(): void {
    const map: Record<string, { source: string; detail: string; expired?: boolean; accountCount?: number; accountLabels?: string[] }> = {};
    const store = this.host.authStore;
    const accountInfo = (id: string): { accountCount?: number; accountLabels?: string[] } => {
      try {
        const creds = listProviderCredentialCandidates(id, store);
        return { accountCount: creds.length, accountLabels: creds.map((c) => c.accountLabel) };
      } catch {
        return {};
      }
    };
    for (const def of BUILTIN_LOGIN_PROVIDERS) {
      const cfg = this.host.state.config.providers[def.id] ?? buildProviderConfigFromLogin(def);
      const res = resolveProviderAuth(def.id, cfg, store);
      map[def.id] = { source: res.source, detail: res.detail, expired: res.expired, ...accountInfo(def.id) };
    }
    for (const [pid, cfg] of Object.entries(this.host.state.config.providers)) {
      const res = resolveProviderAuth(pid, cfg, store);
      map[pid] = { source: res.source, detail: res.detail, expired: res.expired, ...accountInfo(pid) };
    }
    this.host.state.authStatusMap = map;
    this.host.notify();
  }

  async openLoginOverlay(providerId?: string, accountLabel?: string): Promise<void> {
    this.refreshAuthStatus();
    const normalizedLabel = accountLabel?.trim() || 'default';
    if (providerId) {
      const idx = Object.keys(this.host.state.authStatusMap).indexOf(providerId);
      const def = getLoginProviderDef(providerId);
      if (idx >= 0) {
        this.host.state.loginWizard = {
          step: 'select_provider',
          selectedProviderIdx: idx,
          providerId,
          accountLabel: normalizedLabel,
          selectedEndpointIdx: 0,
          baseUrl: def?.defaultBaseUrl ?? '',
          protocol: def?.defaultProtocol ?? 'openai',
          input: '',
        };
        this.host.state.overlay = 'login';
        if (def) await this.advanceLoginFromProvider(def);
        this.host.notify();
        return;
      }
      this.host.appendBlock('error', [
        `Unknown login provider "${providerId}". Available: ${BUILTIN_LOGIN_PROVIDERS.map((p) => p.id).join(', ')}`,
      ]);
      this.host.notify();
      return;
    }

    this.host.state.loginWizard = {
      step: 'select_provider',
      selectedProviderIdx: 0,
      accountLabel: normalizedLabel,
      selectedEndpointIdx: 0,
      baseUrl: '',
      protocol: 'openai',
      input: '',
    };
    this.host.state.overlay = 'login';
    this.host.notify();
  }

  openLogoutOverlay(): void {
    const store = this.host.authStore ?? getDefaultAuthStore();
    this.host.state.logoutAccounts = store.listCredentials().map(({ providerId, accountLabel }) => ({
      providerId,
      accountLabel,
    }));
    if (!this.host.state.logoutAccounts.length) {
      this.host.appendBlock('system', ['没有可退出的本地账号。环境变量提供的密钥需在终端中取消设置。']);
      return;
    }
    this.host.state.logoutIndex = 0;
    this.host.state.overlay = 'logout';
    this.host.notify();
  }

  logoutProvider(providerId: string, accountLabel?: string): void {
    const store = this.host.authStore ?? getDefaultAuthStore();
    const removed = store.deleteCredential(providerId, accountLabel);
    this.refreshAuthStatus();
    const label = accountLabel ? `${providerId} / ${accountLabel}` : providerId;
    const msg =
      removed > 0
        ? `Logged out "${label}" (removed ${removed} stored credential(s)).`
        : `No stored credential found for "${label}".`;
    this.host.state.statusNotice = msg;
    this.host.appendBlock('system', [msg]);
    this.host.notify();
  }

  handleLogoutKey(key: KeypressEvent): void {
    const { logoutAccounts, logoutIndex } = this.host.state;
    if (key.name === 'escape') {
      this.host.state.overlay = null;
    } else if (key.name === 'up' || key.name === 'down') {
      const delta = key.name === 'up' ? -1 : 1;
      this.host.state.logoutIndex = (logoutIndex + delta + logoutAccounts.length) % logoutAccounts.length;
    } else if (key.name === 'enter') {
      const account = logoutAccounts[logoutIndex]!;
      this.host.state.overlay = null;
      this.logoutProvider(account.providerId, account.accountLabel);
      return;
    }
    this.host.notify();
  }

  private async advanceLoginFromProvider(def: LoginProviderDef): Promise<void> {
    const wiz = this.host.state.loginWizard;
    wiz.providerId = def.id;
    wiz.selectedEndpointIdx = 0;
    wiz.input = '';
    wiz.message = undefined;

    if (def.category === 'subscription_cli') {
      const cmd = def.cliCommand ?? def.id;
      const found = Bun.which(cmd);
      if (!found) {
        wiz.message = `CLI "${cmd}" not found in PATH.${def.authUrl ? ` Docs: ${def.authUrl}` : ''}`;
        return;
      }
      const store = this.host.authStore ?? getDefaultAuthStore();
      store.saveCredential({
        providerId: def.id,
        type: 'cli_harness',
        accountLabel: wiz.accountLabel?.trim() || 'default',
        accessToken: '',
        metadata: { cliPath: found },
      });
      this.host.state.config = registerLoggedInProviderInConfig(this.host.state.config, def);
      this.host.state.configDirty = true;
      this.refreshAuthStatus();
      this.host.state.statusNotice = `Linked ${def.id} CLI (${found}). Press [s] to save config.`;
      this.host.appendBlock('system', [`Logged in via BYOS CLI: ${def.id} (${found})`]);
      this.host.state.overlay = 'models';
      this.host.state.modelHubTab = 'providers';
      return;
    }

    if (def.endpoints && def.endpoints.length > 1) {
      wiz.step = 'select_endpoint';
      wiz.baseUrl = def.endpoints[0]!.baseUrl;
      wiz.protocol = def.endpoints[0]!.protocol;
      return;
    }

    wiz.step = 'input_key';
    wiz.baseUrl = def.defaultBaseUrl ?? '';
    wiz.protocol = def.defaultProtocol ?? 'openai';
  }

  private async validateAndSaveLogin(def: LoginProviderDef, apiKey: string): Promise<void> {
    const wiz = this.host.state.loginWizard;
    const baseUrl = wiz.baseUrl.trim();
    const protocol = wiz.protocol;

    wiz.step = 'validating';
    wiz.input = '';
    wiz.message = `Validating ${baseUrl} (${protocol})...`;
    this.host.notify();

    const validation = await validateApiKeyEndpoint({
      baseUrl,
      protocol,
      apiKey,
      providerId: def.id,
      fetchImpl: this.host.fetchImpl,
    });

    if (this.host.state.loginWizard !== wiz || this.host.state.overlay !== 'login' || wiz.step !== 'validating') return;
    if (!validation.ok) {
      wiz.step = 'input_key';
      wiz.message = `Validation failed: ${validation.detail}`;
      this.host.notify();
      return;
    }

    const store = this.host.authStore ?? getDefaultAuthStore();
    const accountLabel = wiz.accountLabel?.trim() || 'default';
    try {
      const updated = registerLoggedInProviderInConfig(this.host.state.config, def, {
        baseUrl,
        protocol,
      });
      store.saveCredential({
        providerId: def.id,
        type: 'api_key',
        accountLabel,
        accessToken: apiKey,
        baseUrl,
        metadata: { protocol, modelsCount: validation.modelsCount },
      });
      this.host.state.configDirty ||= JSON.stringify(updated.providers) !== JSON.stringify(this.host.state.config.providers);
      this.host.state.config = updated;
    } catch (err) {
      wiz.step = 'input_key';
      wiz.message = err instanceof Error ? err.message : String(err);
      this.host.notify();
      return;
    }

    this.host.state.quotaWindows.clear();
    this.refreshAuthStatus();
    const count = this.host.state.authStatusMap[def.id]?.accountCount ?? 1;
    const rotateNote = count > 1 ? ` · ${count} accounts, auto-rotate enabled` : '';
    const masked = maskSecret(apiKey);
    const saveHint = this.host.state.configDirty ? ' (press [s] to save config)' : '';
    this.host.state.statusNotice = `Logged in "${def.id}" [account=${accountLabel}] (${masked}) · ${validation.modelsCount} models${rotateNote}${saveHint}`;
    this.host.appendBlock(
      'assistant',
      [
        `Credential stored in ${store.dbPath} (0600) — no secrets written to config.yml`,
        `Account: ${accountLabel}${rotateNote}`,
        `Key: ${masked}  ·  ${validation.detail}`,
      ],
      `Logged in: ${def.id}`,
    );
    this.host.state.overlay = 'models';
    this.host.state.modelHubTab = 'providers';
    this.host.state.loginWizard.input = '';
    this.host.state.loginWizard.message = undefined;
    await this.host.refreshModelCatalog(def.id);
  }

  async handleLoginOverlayKey(key: KeypressEvent): Promise<void> {
    const wiz = this.host.state.loginWizard;
    if (wiz.step === 'validating') {
      if (key.name === 'escape') {
        this.host.state.loginWizard = { ...wiz, step: 'input_key', message: 'Validation dismissed.' };
        this.host.notify();
      }
      return;
    }

    if (wiz.step === 'select_provider') {
      const providerIds = Object.keys(this.host.state.authStatusMap);
      const def = getLoginProviderDef(providerIds[wiz.selectedProviderIdx] ?? '');
      if (key.name === 'escape') {
        this.host.state.overlay = null;
      } else if (key.name === 'up') {
        wiz.selectedProviderIdx =
          (wiz.selectedProviderIdx - 1 + providerIds.length) % providerIds.length;
        wiz.message = undefined;
      } else if (key.name === 'down') {
        wiz.selectedProviderIdx = (wiz.selectedProviderIdx + 1) % providerIds.length;
        wiz.message = undefined;
      } else if (key.char === 'a' && def) {
        const existing = new Set(this.host.state.authStatusMap[def.id]?.accountLabels ?? []);
        let n = Math.max(2, existing.size + 1);
        while (existing.has(`account-${n}`)) n += 1;
        wiz.providerId = def.id;
        wiz.step = 'input_account';
        wiz.input = `account-${n}`;
        wiz.message = undefined;
      } else if (key.char === 'x' && def) {
        this.logoutProvider(def.id);
        return;
      } else if (key.name === 'enter' && def) {
        wiz.accountLabel = 'default';
        await this.advanceLoginFromProvider(def);
      }
      this.host.notify();
      return;
    }

    const def = wiz.providerId ? getLoginProviderDef(wiz.providerId) : undefined;
    if (!def) {
      wiz.step = 'select_provider';
      this.host.notify();
      return;
    }

    if (wiz.step === 'input_account') {
      if (key.name === 'escape') {
        wiz.step = 'select_provider';
        wiz.input = '';
        wiz.message = undefined;
      } else if (key.name === 'backspace') {
        wiz.input = wiz.input.slice(0, -1);
      } else if (key.name === 'enter') {
        wiz.accountLabel = wiz.input.trim() || 'default';
        wiz.input = '';
        wiz.message = undefined;
        await this.advanceLoginFromProvider(def);
      } else if (key.name === 'char' && key.char) {
        wiz.input += key.char;
      }
      this.host.notify();
      return;
    }

    if (wiz.step === 'select_endpoint') {
      const eps = def.endpoints ?? [];
      if (key.name === 'escape') {
        wiz.step = 'select_provider';
        wiz.message = undefined;
      } else if (key.name === 'up' && eps.length > 0) {
        wiz.selectedEndpointIdx = (wiz.selectedEndpointIdx - 1 + eps.length) % eps.length;
      } else if (key.name === 'down' && eps.length > 0) {
        wiz.selectedEndpointIdx = (wiz.selectedEndpointIdx + 1) % eps.length;
      } else if (key.name === 'enter' && eps.length > 0) {
        const ep = eps[wiz.selectedEndpointIdx]!;
        wiz.protocol = ep.protocol;
        wiz.message = undefined;
        if (ep.baseUrl) {
          wiz.baseUrl = ep.baseUrl;
          wiz.step = 'input_key';
          wiz.input = '';
        } else {
          wiz.step = 'input_custom_url';
          wiz.input = def.defaultBaseUrl ?? 'https://';
        }
      }
      this.host.notify();
      return;
    }

    if (wiz.step === 'input_custom_url') {
      if (key.name === 'escape') {
        wiz.step = def.endpoints && def.endpoints.length > 1 ? 'select_endpoint' : 'select_provider';
        wiz.input = '';
        wiz.message = undefined;
      } else if (key.name === 'backspace') {
        wiz.input = wiz.input.slice(0, -1);
      } else if (key.name === 'enter') {
        const url = wiz.input.trim();
        if (!url) {
          wiz.message = 'Base URL is required.';
        } else {
          wiz.baseUrl = url;
          wiz.input = '';
          wiz.message = undefined;
          wiz.step = 'input_key';
        }
      } else if (key.name === 'char' && key.char) {
        wiz.input += key.char;
      }
      this.host.notify();
      return;
    }

    if (key.name === 'escape') {
      wiz.step = def.endpoints && def.endpoints.length > 1 ? 'select_endpoint' : 'select_provider';
      wiz.input = '';
      wiz.message = undefined;
      this.host.notify();
      return;
    }
    if (key.name === 'backspace') {
      wiz.input = wiz.input.slice(0, -1);
      this.host.notify();
      return;
    }
    if (key.name === 'enter') {
      const apiKey = wiz.input.trim();
      if (def.requireApiKey && !apiKey) {
        wiz.message = 'API key is required for this provider.';
        this.host.notify();
        return;
      }
      await this.validateAndSaveLogin(def, apiKey);
      return;
    }
    if (key.name === 'char' && key.char) {
      wiz.input += key.char;
      this.host.notify();
    }
  }
}
