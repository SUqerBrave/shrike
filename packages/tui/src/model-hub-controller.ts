import {
  BUILTIN_LOGIN_PROVIDERS,
  CONFIG_PROFILES,
  applyConfigProfile,
  resolveCoordinationRoot,
  updateProcessProviderLimits,
  type ConfigProfileName,
} from '@shrike/router';
import {
  ALL_MODEL_ROLES,
  PolicyZoneNameSchema,
  validatePolicyZoneIsolation,
  type EffortLevel,
} from '@shrike/schema';
import type { KeypressEvent } from './ansi';
import { getFilteredModelCandidates } from './renderer';
import { providerSettings } from './request-settings';
import type { ModelHubTab, TuiState } from './state';

const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];
const MODEL_HUB_TABS: readonly ModelHubTab[] = ['roles', 'providers', 'presets', 'requests'];

export interface ModelHubHost {
  readonly state: TuiState;
  notify(): void;
  refreshAuthStatus(): void;
  saveCurrentConfig(): void;
  refreshModelCatalog(providerId?: string): Promise<void>;
  runLiveRouterTest(): Promise<void>;
  openLoginOverlay(providerId?: string): Promise<void>;
  logoutProvider(providerId: string, accountLabel?: string): void;
}

export class ModelHubController {
  constructor(private readonly host: ModelHubHost) {}

  private cycleRoleEffort(): void {
    const role = ALL_MODEL_ROLES[this.host.state.selectedRoleIdx]!;
    const cur = this.host.state.config.modelRoles[role]!;
    const nextEffort = EFFORTS[(EFFORTS.indexOf(cur.effort) + 1) % EFFORTS.length]!;
    const next = structuredClone(this.host.state.config);
    next.modelRoles[role] = { ...cur, effort: nextEffort };
    validatePolicyZoneIsolation(next);
    this.host.state.config = next;
    this.host.state.configDirty = true;
    this.host.state.statusNotice = `${role} effort → ${nextEffort} (press [s] to save)`;
    this.host.notify();
  }

  private adjustRequestSetting(direction: -1 | 1): void {
    const next = structuredClone(this.host.state.config);
    let label: string;
    let value: string;
    switch (this.host.state.selectedRequestSettingIdx) {
      case 0:
        next.budget.maxConcurrentAgents = Math.max(1, next.budget.maxConcurrentAgents + direction);
        label = 'Agent 并发上限';
        value = String(next.budget.maxConcurrentAgents);
        break;
      case 1:
        next.retry.maxAttemptsPerModel = Math.max(1, next.retry.maxAttemptsPerModel + direction);
        label = '每模型总尝试次数';
        value = String(next.retry.maxAttemptsPerModel);
        break;
      case 2:
        next.retry.backoffBaseMs = Math.max(0, next.retry.backoffBaseMs + direction * 100);
        label = 'Retry 基础退避';
        value = `${next.retry.backoffBaseMs}ms`;
        break;
      case 3:
        next.retry.backoffMaxMs = Math.max(1, next.retry.backoffMaxMs + direction * 500);
        label = 'Retry 最大退避';
        value = `${next.retry.backoffMaxMs}ms`;
        break;
      case 4:
        next.retry.pauseOnQuotaExhausted = !next.retry.pauseOnQuotaExhausted;
        label = '配额耗尽时暂停';
        value = next.retry.pauseOnQuotaExhausted ? 'ON' : 'OFF';
        break;
      case 5:
        next.retry.maxWaitMs = Math.max(0, next.retry.maxWaitMs + direction * 5000);
        label = 'Retry 最长等待';
        value = next.retry.maxWaitMs === 0 ? '不限' : `${next.retry.maxWaitMs}ms`;
        break;
      case 6:
        next.sandbox.raceBurst.maxConcurrency = Math.max(1, next.sandbox.raceBurst.maxConcurrency + direction);
        label = 'PoC 并发发包上限';
        value = String(next.sandbox.raceBurst.maxConcurrency);
        break;
      default: {
        const index = this.host.state.selectedRequestSettingIdx - 7;
        providerSettings(next)[index]!.adjust(direction);
        ({ label, value } = providerSettings(next)[index]!);
        updateProcessProviderLimits(resolveCoordinationRoot(this.host.state.configPath), next);
        break;
      }
    }
    this.host.state.config = next;
    this.host.state.configDirty = true;
    const effective =
      this.host.state.selectedRequestSettingIdx === 0 || this.host.state.selectedRequestSettingIdx === 6
        ? '下次审计生效'
        : '后续请求/恢复决策生效';
    this.host.state.statusNotice = `${label} → ${value}；${effective}（按 s 保存）`;
  }

  private async handleProviderEditorKey(key: KeypressEvent): Promise<void> {
    const ed = this.host.state.providerEditor!;
    if (key.name === 'escape') {
      this.host.state.providerEditor = null;
      this.host.notify();
      return;
    }
    if (key.name === 'backspace') {
      ed.input = ed.input.slice(0, -1);
      this.host.notify();
      return;
    }
    if (key.name === 'enter') {
      const val = ed.input.trim();
      if (ed.mode === 'add') {
        if (ed.field === 'id') {
          if (!val || this.host.state.config.providers[val]) {
            this.host.state.statusNotice = 'Invalid or duplicate provider ID.';
            this.host.notify();
            return;
          }
          ed.providerId = val;
          ed.field = 'runtime';
          ed.input = 'openai_compat';
          this.host.notify();
          return;
        }
        if (ed.field === 'runtime') {
          const rt = val || 'openai_compat';
          if (rt !== 'openai_compat' && rt !== 'direct_api_openai' && rt !== 'direct_api_anthropic') {
            this.host.state.statusNotice =
              'runtime must be openai_compat | direct_api_openai | direct_api_anthropic';
            this.host.notify();
            return;
          }
          ed.runtimeChoice = rt;
          ed.field = 'zone';
          ed.input = rt === 'openai_compat' ? 'sandbox_verifier' : 'defensive_frontier';
          this.host.notify();
          return;
        }
        if (ed.field === 'zone') {
          const zp = PolicyZoneNameSchema.safeParse(val);
          if (!zp.success) {
            this.host.state.statusNotice = 'zone must be sandbox_verifier | fast_utility | defensive_frontier';
            this.host.notify();
            return;
          }
          ed.zone = zp.data;
          ed.field = 'baseUrl';
          ed.input =
            ed.runtimeChoice === 'direct_api_anthropic'
              ? 'https://api.anthropic.com'
              : ed.runtimeChoice === 'direct_api_openai'
                ? 'https://api.openai.com/v1'
                : ed.baseUrl;
          this.host.notify();
          return;
        }
        if (ed.field === 'baseUrl') {
          ed.baseUrl = val || 'http://127.0.0.1:8000/v1';
          ed.field = 'apiKeyEnv';
          ed.input =
            ed.runtimeChoice === 'direct_api_anthropic'
              ? 'ANTHROPIC_API_KEY'
              : ed.runtimeChoice === 'direct_api_openai'
                ? 'OPENAI_API_KEY'
                : ed.apiKeyEnv;
          this.host.notify();
          return;
        }
        ed.apiKeyEnv = val;
        const next = structuredClone(this.host.state.config);
        next.providers[ed.providerId] =
          ed.runtimeChoice === 'direct_api_anthropic'
            ? {
                runtime: 'direct_api',
                adapter: 'anthropic',
                baseUrl: ed.baseUrl,
                apiKeyEnv: ed.apiKeyEnv || undefined,
                policyZone: ed.zone,
                billing: 'metered_usd',
                promptCaching: true,
              }
            : ed.runtimeChoice === 'direct_api_openai'
              ? {
                  runtime: 'direct_api',
                  adapter: 'openai',
                  baseUrl: ed.baseUrl,
                  apiKeyEnv: ed.apiKeyEnv || undefined,
                  policyZone: ed.zone,
                  billing: 'metered_usd',
                  promptCaching: true,
                }
              : {
                  runtime: 'openai_compat',
                  baseUrl: ed.baseUrl,
                  apiKeyEnv: ed.apiKeyEnv || undefined,
                  policyZone: ed.zone,
                  billing: 'self_hosted',
                };
        try {
          validatePolicyZoneIsolation(next);
          this.host.state.config = next;
          this.host.state.configDirty = true;
          this.host.state.statusNotice = `Added provider "${ed.providerId}" (press [s] to save)`;
          void this.host.refreshModelCatalog(ed.providerId);
        } catch (err) {
          this.host.state.statusNotice = err instanceof Error ? err.message : String(err);
        }
        this.host.state.providerEditor = null;
        this.host.notify();
        return;
      }

      const next = structuredClone(this.host.state.config);
      const target = next.providers[ed.providerId]!;
      if (ed.field === 'baseUrl') target.baseUrl = val || undefined;
      else if (ed.field === 'apiKeyEnv') target.apiKeyEnv = val || undefined;
      else if (ed.field === 'command') target.command = val || undefined;
      try {
        validatePolicyZoneIsolation(next);
        this.host.state.config = next;
        this.host.state.configDirty = true;
        this.host.state.statusNotice = `Updated ${ed.providerId}.${ed.field} (press [s] to save)`;
        void this.host.refreshModelCatalog(ed.providerId);
      } catch (err) {
        this.host.state.statusNotice = err instanceof Error ? err.message : String(err);
      }
      this.host.state.providerEditor = null;
      this.host.notify();
      return;
    }

    if (key.name === 'char' && key.char) {
      ed.input += key.char;
      this.host.notify();
    }
  }

  async handleModelHubKey(key: KeypressEvent): Promise<void> {
    if (this.host.state.providerEditor) {
      await this.handleProviderEditorKey(key);
      return;
    }

    if (this.host.state.modelPickerOpen) {
      const cands = getFilteredModelCandidates(this.host.state);
      if (key.name === 'escape') {
        this.host.state.modelPickerOpen = false;
        this.host.state.modelSearchQuery = '';
      } else if (key.name === 'up' && cands.length > 0) {
        this.host.state.modelPickerIdx = (this.host.state.modelPickerIdx - 1 + cands.length) % cands.length;
      } else if (key.name === 'down' && cands.length > 0) {
        this.host.state.modelPickerIdx = (this.host.state.modelPickerIdx + 1) % cands.length;
      } else if (key.name === 'pageup' && cands.length > 0) {
        this.host.state.modelPickerIdx = Math.max(0, this.host.state.modelPickerIdx - 5);
      } else if (key.name === 'pagedown' && cands.length > 0) {
        this.host.state.modelPickerIdx = Math.min(cands.length - 1, this.host.state.modelPickerIdx + 5);
      } else if (key.name === 'backspace') {
        this.host.state.modelSearchQuery = this.host.state.modelSearchQuery.slice(0, -1);
        this.host.state.modelPickerIdx = 0;
      } else if (key.name === 'enter') {
        const picked = cands[this.host.state.modelPickerIdx]?.ref ?? this.host.state.modelSearchQuery.trim();
        if (picked) {
          const role = ALL_MODEL_ROLES[this.host.state.selectedRoleIdx]!;
          const prev = this.host.state.config.modelRoles[role]!;
          const next = structuredClone(this.host.state.config);
          let assignedRef = picked;
          let verifierAdvisory: string | undefined;
          const slash = picked.indexOf('/');
          if (slash > 0 && slash < picked.length - 1) {
            const pid = picked.slice(0, slash);
            const mid = picked.slice(slash + 1);
            const provider = next.providers[pid];
            if (provider && provider.policyZone !== prev.policyZone) {
              const suffix =
                prev.policyZone === 'fast_utility'
                  ? '_fast'
                  : prev.policyZone === 'sandbox_verifier'
                    ? '_sandbox'
                    : '_frontier';
              const aliasId = pid.endsWith(suffix) ? pid : `${pid}${suffix}`;
              if (!next.providers[aliasId]) {
                next.providers[aliasId] = { ...provider, policyZone: prev.policyZone };
              }
              assignedRef = `${aliasId}/${mid}`;
            }
            const finalPid = assignedRef.slice(0, assignedRef.indexOf('/'));
            const finalProvider = next.providers[finalPid];
            if (role === 'poc_verifier' && finalProvider && finalProvider.billing !== 'self_hosted') {
              verifierAdvisory = `poc_verifier → ${assignedRef}（提示: 建议使用自部署或无审查模型以保证验证质量；按 [s] 保存）`;
            }
          }
          next.modelRoles[role] = { ...prev, primary: assignedRef };
          try {
            validatePolicyZoneIsolation(next);
            this.host.state.config = next;
            this.host.state.configDirty = true;
            this.host.refreshAuthStatus();
            this.host.state.statusNotice =
              verifierAdvisory ?? `${role} → ${assignedRef} (press [s] to save)`;
            this.host.state.modelPickerOpen = false;
            this.host.state.modelSearchQuery = '';
          } catch (err) {
            this.host.state.statusNotice = `PolicyZone violation: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      } else if (key.name === 'char' && key.char) {
        this.host.state.modelSearchQuery += key.char;
        this.host.state.modelPickerIdx = 0;
      }
      this.host.notify();
      return;
    }

    if (key.name === 'escape') {
      this.host.state.overlay = null;
      this.host.notify();
      return;
    }
    if (key.name === 'tab' || (key.name === 'right' && this.host.state.modelHubTab !== 'requests')) {
      const idx = (MODEL_HUB_TABS.indexOf(this.host.state.modelHubTab) + 1) % MODEL_HUB_TABS.length;
      this.host.state.modelHubTab = MODEL_HUB_TABS[idx]!;
      this.host.notify();
      return;
    }
    if (key.name === 'left' && this.host.state.modelHubTab !== 'requests') {
      const idx =
        (MODEL_HUB_TABS.indexOf(this.host.state.modelHubTab) - 1 + MODEL_HUB_TABS.length) %
        MODEL_HUB_TABS.length;
      this.host.state.modelHubTab = MODEL_HUB_TABS[idx]!;
      this.host.notify();
      return;
    }
    if (this.host.state.modelHubTab === 'requests') {
      if (key.name === 'up' || key.name === 'down') {
        const delta = key.name === 'up' ? -1 : 1;
        const count = 7 + providerSettings(this.host.state.config).length;
        this.host.state.selectedRequestSettingIdx =
          (this.host.state.selectedRequestSettingIdx + delta + count) % count;
      } else if (key.name === 'left' || key.name === 'right') {
        this.adjustRequestSetting(key.name === 'left' ? -1 : 1);
      } else if (key.name === 'pageup' || key.name === 'pagedown') {
        const delta = key.name === 'pageup' ? -5 : 5;
        this.host.state.requestOffset = Math.max(
          0,
          Math.min(Math.max(0, this.host.state.requestStats.size - 1), this.host.state.requestOffset + delta),
        );
      } else if (key.char === 's') {
        this.host.saveCurrentConfig();
        return;
      }
      this.host.notify();
      return;
    }
    if (key.char === 's') {
      this.host.saveCurrentConfig();
      return;
    }
    if (key.char === 'r') {
      await this.host.refreshModelCatalog();
      return;
    }
    if (key.char === 't') {
      await this.host.runLiveRouterTest();
      return;
    }

    if (this.host.state.modelHubTab === 'roles') {
      if (key.name === 'up') {
        this.host.state.selectedRoleIdx =
          (this.host.state.selectedRoleIdx - 1 + ALL_MODEL_ROLES.length) % ALL_MODEL_ROLES.length;
      } else if (key.name === 'down') {
        this.host.state.selectedRoleIdx = (this.host.state.selectedRoleIdx + 1) % ALL_MODEL_ROLES.length;
      } else if (key.name === 'enter') {
        this.host.state.modelPickerOpen = true;
        this.host.state.modelSearchQuery = '';
        this.host.state.modelPickerIdx = 0;
      } else if (key.char === 'e') {
        this.cycleRoleEffort();
        return;
      }
    } else if (this.host.state.modelHubTab === 'providers') {
      const ids = Object.keys(this.host.state.config.providers);
      if (key.name === 'up' && ids.length > 0) {
        this.host.state.selectedProviderIdx =
          (this.host.state.selectedProviderIdx - 1 + ids.length) % ids.length;
      } else if (key.name === 'down' && ids.length > 0) {
        this.host.state.selectedProviderIdx = (this.host.state.selectedProviderIdx + 1) % ids.length;
      } else if (key.char === 'l') {
        const pid = ids[this.host.state.selectedProviderIdx];
        const idx = pid ? BUILTIN_LOGIN_PROVIDERS.findIndex((p) => p.id === pid) : -1;
        if (pid && idx < 0) {
          await this.host.openLoginOverlay(pid);
          return;
        }
        this.host.refreshAuthStatus();
        this.host.state.loginWizard = {
          step: 'select_provider',
          selectedProviderIdx: idx >= 0 ? idx : 0,
          selectedEndpointIdx: 0,
          baseUrl: '',
          protocol: 'openai',
          input: '',
        };
        this.host.state.overlay = 'login';
      } else if (key.char === 'x' && ids.length > 0) {
        const pid = ids[this.host.state.selectedProviderIdx]!;
        this.host.logoutProvider(pid);
        return;
      } else if (key.char === 'a') {
        this.host.state.providerEditor = {
          mode: 'add',
          providerId: '',
          field: 'id',
          runtimeChoice: 'openai_compat',
          zone: 'sandbox_verifier',
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKeyEnv: 'LOCAL_VLLM_API_KEY',
          command: '',
          input: '',
        };
      } else if (key.name === 'enter' && ids.length > 0) {
        const pid = ids[this.host.state.selectedProviderIdx]!;
        const p = this.host.state.config.providers[pid]!;
        const field =
          p.runtime === 'openai_compat'
            ? 'baseUrl'
            : p.runtime === 'direct_api'
              ? 'apiKeyEnv'
              : 'command';
        const curVal =
          field === 'baseUrl' ? p.baseUrl ?? '' : field === 'apiKeyEnv' ? p.apiKeyEnv ?? '' : p.command ?? '';
        this.host.state.providerEditor = {
          mode: 'edit',
          providerId: pid,
          field,
          runtimeChoice:
            p.runtime === 'openai_compat'
              ? 'openai_compat'
              : p.adapter === 'anthropic'
                ? 'direct_api_anthropic'
                : 'direct_api_openai',
          zone: p.policyZone,
          baseUrl: p.baseUrl ?? '',
          apiKeyEnv: p.apiKeyEnv ?? '',
          command: p.command ?? '',
          input: curVal,
        };
      }
    } else if (this.host.state.modelHubTab === 'presets') {
      const names = Object.keys(CONFIG_PROFILES) as ConfigProfileName[];
      if (key.name === 'up') {
        this.host.state.presetPickerIdx = (this.host.state.presetPickerIdx - 1 + names.length) % names.length;
      } else if (key.name === 'down') {
        this.host.state.presetPickerIdx = (this.host.state.presetPickerIdx + 1) % names.length;
      } else if (key.name === 'enter') {
        const picked = names[this.host.state.presetPickerIdx]!;
        this.host.state.config = applyConfigProfile(this.host.state.config, picked);
        this.host.state.configDirty = true;
        this.host.state.statusNotice = `Applied preset "${picked}" (press [s] to save)`;
      }
    }
    this.host.notify();
  }
}
