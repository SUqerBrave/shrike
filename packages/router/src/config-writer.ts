import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  ALL_MODEL_ROLES,
  ShrikeConfigSchema,
  validatePolicyZoneIsolation,
  type EffortLevel,
  type ModelRole,
  type PolicyZone,
  type ProviderConfig,
  type ShrikeConfig,
} from '@shrike/schema';

export interface RoleMetadata {
  readonly title: string;
  readonly defaultZone: PolicyZone;
  readonly recommendedEffort: EffortLevel;
  readonly recommendedHint: string;
  readonly description: string;
}

export const ROLE_METADATA: Readonly<Record<ModelRole, RoleMetadata>> = {
  brief_architect: {
    title: 'Brief Architect (测绘)',
    defaultZone: 'defensive_frontier',
    recommendedEffort: 'medium',
    recommendedHint: '推荐: 中高端闭源推理模型',
    description: '生成与维护 AuditBrief（业务背景、角色权限与信任边界）。',
  },
  sast_triage: {
    title: 'SAST Triage (分诊)',
    defaultZone: 'fast_utility',
    recommendedEffort: 'low',
    recommendedHint: '推荐: 低成本快模型 (Flash/Haiku/本地)',
    description: '对常规路由与外部 SAST/SCA 告警做低成本初筛，疑难自动 escalate_to_deep。',
  },
  auditor_deep: {
    title: 'Auditor Deep (深审)',
    defaultZone: 'defensive_frontier',
    recommendedEffort: 'high',
    recommendedHint: '推荐: 最强闭源推理模型',
    description: '核心跨文件业务逻辑、鉴权越权（AuthN/AuthZ）与并发竞态深度白盒审计。',
  },
  poc_verifier: {
    title: 'PoC Verifier (动态验证)',
    defaultZone: 'sandbox_verifier',
    recommendedEffort: 'medium',
    recommendedHint: '推荐: 自部署或无审查模型（以保证验证质量）',
    description: '在隔离沙箱内执行动态复现与并发竞态实锤（建议使用自部署或无审查模型以保证质量）。',
  },
  patch_author: {
    title: 'Patch Author (补丁生成)',
    defaultZone: 'defensive_frontier',
    recommendedEffort: 'high',
    recommendedHint: '推荐: 强代码生成与推理模型',
    description: '在隔离 Git Worktree 中编写最小化安全修复补丁并跑检查。',
  },
  patch_reviewer: {
    title: 'Patch Reviewer (盲审)',
    defaultZone: 'defensive_frontier',
    recommendedEffort: 'high',
    recommendedHint: '推荐: 异构强推理模型 (避开同源盲区)',
    description: '独立异构模型盲审候选 Diff 与校验 SHA-256，防止同源盲区。',
  },
  smol: {
    title: 'Smol (轻量杂务)',
    defaultZone: 'fast_utility',
    recommendedEffort: 'low',
    recommendedHint: '推荐: 轻量高速低成本模型',
    description: '摘要、分类与辅助性文本处理，优先走低成本本地或 Haiku 模型。',
  },
};

export interface ModelRecommendation {
  readonly recommended: boolean;
  readonly tag?: string;
}

const FAST_MODEL_RE = /flash|haiku|mini|nano|small|lite|fast|7b|8b|35b|air/i;
const FRONTIER_MODEL_RE = /opus|sonnet|max|pro|gpt-5|gpt-4\.1|glm-5|deepseek-v4|r1|o3|o4/i;
const VERIFIER_MODEL_RE = /deepseek|uncensored|abliterated|dolphin/i;

export function evaluateModelRecommendation(
  role: ModelRole,
  modelId: string,
  provider?: ProviderConfig,
): ModelRecommendation {
  if (role === 'poc_verifier') {
    if (provider?.billing === 'self_hosted' || VERIFIER_MODEL_RE.test(modelId)) {
      return { recommended: true, tag: '★推荐' };
    }
    return { recommended: false, tag: '建议自部署/无审查' };
  }

  if (role === 'sast_triage' || role === 'smol') {
    if (provider?.policyZone === 'fast_utility' || FAST_MODEL_RE.test(modelId)) {
      return { recommended: true, tag: '★推荐' };
    }
    return { recommended: false };
  }

  // defensive_frontier roles: auditor_deep / patch_author / patch_reviewer / brief_architect
  if (provider?.policyZone === 'defensive_frontier') {
    if (FRONTIER_MODEL_RE.test(modelId) || !FAST_MODEL_RE.test(modelId)) {
      return { recommended: true, tag: '★推荐' };
    }
  } else if (FRONTIER_MODEL_RE.test(modelId) && !FAST_MODEL_RE.test(modelId)) {
    return { recommended: true, tag: '★推荐' };
  }
  return { recommended: false };
}

export const MODEL_PRESETS: Readonly<Record<string, readonly string[]>> = {
  claude_code: ['claude-sonnet-4.5', 'claude-opus-4.5'],
  codex_local: ['gpt-5.4', 'gpt-5.3-codex'],
  anthropic_api: ['claude-sonnet-4.5', 'claude-opus-4.5'],
  openai_api: ['gpt-5.4', 'gpt-4.1'],
  local_deepseek: ['deepseek-flash-1214', 'deepseek-r1-distill-qwen-32b'],
  local_deepseek_backup: ['deepseek-flash-1214', 'qwen2.5-coder-32b-instruct'],
  local_utility: ['deepseek-flash-1214', 'qwen2.5-coder-7b-instruct'],
  anthropic_utility: ['claude-haiku-4.5', 'claude-sonnet-4.5'],
};

export type ConfigProfileName =
  | 'hybrid-byos'
  | 'direct-api'
  | 'max-quality'
  | 'budget-saver';

export interface ConfigProfileSpec {
  readonly id: ConfigProfileName;
  readonly label: string;
  readonly description: string;
  readonly roles: Record<ModelRole, { primary: string; effort: EffortLevel; policyZone: PolicyZone }>;
  readonly fallbackChains: Record<ModelRole, string[]>;
}

export const CONFIG_PROFILES: Readonly<Record<ConfigProfileName, ConfigProfileSpec>> = {
  'hybrid-byos': {
    id: 'hybrid-byos',
    label: 'Hybrid BYOS (推荐)',
    description: '复用本地 Claude Code / Codex 订阅做深审与补丁，本地 DeepSeek 做分诊与沙箱验证，API 做异构盲审。',
    roles: {
      brief_architect: { primary: 'claude_code/claude-sonnet-4.5', effort: 'medium', policyZone: 'defensive_frontier' },
      sast_triage: { primary: 'local_utility/deepseek-flash-1214', effort: 'low', policyZone: 'fast_utility' },
      auditor_deep: { primary: 'claude_code/claude-opus-4.5', effort: 'high', policyZone: 'defensive_frontier' },
      poc_verifier: { primary: 'local_deepseek/deepseek-flash-1214', effort: 'medium', policyZone: 'sandbox_verifier' },
      patch_author: { primary: 'codex_local/gpt-5.4', effort: 'high', policyZone: 'defensive_frontier' },
      patch_reviewer: { primary: 'anthropic_api/claude-sonnet-4.5', effort: 'high', policyZone: 'defensive_frontier' },
      smol: { primary: 'local_utility/deepseek-flash-1214', effort: 'low', policyZone: 'fast_utility' },
    },
    fallbackChains: {
      brief_architect: ['claude_code/claude-sonnet-4.5', 'anthropic_api/claude-sonnet-4.5'],
      sast_triage: ['local_utility/deepseek-flash-1214', 'anthropic_utility/claude-haiku-4.5'],
      auditor_deep: ['claude_code/claude-opus-4.5', 'codex_local/gpt-5.4', 'anthropic_api/claude-sonnet-4.5'],
      poc_verifier: ['local_deepseek/deepseek-flash-1214', 'local_deepseek_backup/deepseek-flash-1214'],
      patch_author: ['codex_local/gpt-5.4', 'claude_code/claude-opus-4.5'],
      patch_reviewer: ['anthropic_api/claude-sonnet-4.5', 'openai_api/gpt-5.4'],
      smol: ['local_utility/deepseek-flash-1214', 'anthropic_utility/claude-haiku-4.5'],
    },
  },
  'direct-api': {
    id: 'direct-api',
    label: 'Direct API (CI/CD 无人值守)',
    description: '闭源角色全走 Anthropic/OpenAI Direct API（适合无本地 CLI 的 CI 环境），沙箱仍锁定本地 DeepSeek。',
    roles: {
      brief_architect: { primary: 'anthropic_api/claude-sonnet-4.5', effort: 'medium', policyZone: 'defensive_frontier' },
      sast_triage: { primary: 'anthropic_utility/claude-haiku-4.5', effort: 'low', policyZone: 'fast_utility' },
      auditor_deep: { primary: 'anthropic_api/claude-opus-4.5', effort: 'high', policyZone: 'defensive_frontier' },
      poc_verifier: { primary: 'local_deepseek/deepseek-flash-1214', effort: 'medium', policyZone: 'sandbox_verifier' },
      patch_author: { primary: 'openai_api/gpt-5.4', effort: 'high', policyZone: 'defensive_frontier' },
      patch_reviewer: { primary: 'anthropic_api/claude-sonnet-4.5', effort: 'high', policyZone: 'defensive_frontier' },
      smol: { primary: 'anthropic_utility/claude-haiku-4.5', effort: 'low', policyZone: 'fast_utility' },
    },
    fallbackChains: {
      brief_architect: ['anthropic_api/claude-sonnet-4.5', 'openai_api/gpt-5.4'],
      sast_triage: ['anthropic_utility/claude-haiku-4.5', 'local_utility/deepseek-flash-1214'],
      auditor_deep: ['anthropic_api/claude-opus-4.5', 'openai_api/gpt-5.4'],
      poc_verifier: ['local_deepseek/deepseek-flash-1214', 'local_deepseek_backup/deepseek-flash-1214'],
      patch_author: ['openai_api/gpt-5.4', 'anthropic_api/claude-sonnet-4.5'],
      patch_reviewer: ['anthropic_api/claude-sonnet-4.5', 'openai_api/gpt-5.4'],
      smol: ['anthropic_utility/claude-haiku-4.5', 'local_utility/deepseek-flash-1214'],
    },
  },
  'max-quality': {
    id: 'max-quality',
    label: 'Max Quality (上线前全量重审)',
    description: '测绘/深审/补丁/盲审全量拉满顶级闭源模型与 xhigh/high 推理档位，追求最高召回与最小误报。',
    roles: {
      brief_architect: { primary: 'claude_code/claude-opus-4.5', effort: 'high', policyZone: 'defensive_frontier' },
      sast_triage: { primary: 'anthropic_utility/claude-haiku-4.5', effort: 'medium', policyZone: 'fast_utility' },
      auditor_deep: { primary: 'claude_code/claude-opus-4.5', effort: 'xhigh', policyZone: 'defensive_frontier' },
      poc_verifier: { primary: 'local_deepseek/deepseek-flash-1214', effort: 'high', policyZone: 'sandbox_verifier' },
      patch_author: { primary: 'codex_local/gpt-5.4', effort: 'high', policyZone: 'defensive_frontier' },
      patch_reviewer: { primary: 'anthropic_api/claude-opus-4.5', effort: 'high', policyZone: 'defensive_frontier' },
      smol: { primary: 'anthropic_utility/claude-haiku-4.5', effort: 'low', policyZone: 'fast_utility' },
    },
    fallbackChains: {
      brief_architect: ['claude_code/claude-opus-4.5', 'anthropic_api/claude-opus-4.5'],
      sast_triage: ['anthropic_utility/claude-haiku-4.5', 'local_utility/deepseek-flash-1214'],
      auditor_deep: ['claude_code/claude-opus-4.5', 'anthropic_api/claude-opus-4.5', 'codex_local/gpt-5.4'],
      poc_verifier: ['local_deepseek/deepseek-flash-1214', 'local_deepseek_backup/deepseek-flash-1214'],
      patch_author: ['codex_local/gpt-5.4', 'claude_code/claude-opus-4.5'],
      patch_reviewer: ['anthropic_api/claude-opus-4.5', 'openai_api/gpt-5.4'],
      smol: ['anthropic_utility/claude-haiku-4.5', 'local_utility/deepseek-flash-1214'],
    },
  },
  'budget-saver': {
    id: 'budget-saver',
    label: 'Budget Saver (日常省钱档)',
    description: '测绘与深审降档至 Sonnet，分诊/验证/杂务全部走零边际成本的自托管本地模型。',
    roles: {
      brief_architect: { primary: 'claude_code/claude-sonnet-4.5', effort: 'low', policyZone: 'defensive_frontier' },
      sast_triage: { primary: 'local_utility/deepseek-flash-1214', effort: 'low', policyZone: 'fast_utility' },
      auditor_deep: { primary: 'claude_code/claude-sonnet-4.5', effort: 'medium', policyZone: 'defensive_frontier' },
      poc_verifier: { primary: 'local_deepseek/deepseek-flash-1214', effort: 'low', policyZone: 'sandbox_verifier' },
      patch_author: { primary: 'codex_local/gpt-5.4', effort: 'medium', policyZone: 'defensive_frontier' },
      patch_reviewer: { primary: 'anthropic_api/claude-sonnet-4.5', effort: 'medium', policyZone: 'defensive_frontier' },
      smol: { primary: 'local_utility/deepseek-flash-1214', effort: 'low', policyZone: 'fast_utility' },
    },
    fallbackChains: {
      brief_architect: ['claude_code/claude-sonnet-4.5', 'anthropic_api/claude-sonnet-4.5'],
      sast_triage: ['local_utility/deepseek-flash-1214'],
      auditor_deep: ['claude_code/claude-sonnet-4.5', 'anthropic_api/claude-sonnet-4.5'],
      poc_verifier: ['local_deepseek/deepseek-flash-1214', 'local_deepseek_backup/deepseek-flash-1214'],
      patch_author: ['codex_local/gpt-5.4', 'claude_code/claude-sonnet-4.5'],
      patch_reviewer: ['anthropic_api/claude-sonnet-4.5', 'openai_api/gpt-5.4'],
      smol: ['local_utility/deepseek-flash-1214'],
    },
  },
};

export function applyConfigProfile(
  config: ShrikeConfig,
  profileName: ConfigProfileName,
): ShrikeConfig {
  const profile = CONFIG_PROFILES[profileName];
  if (!profile) {
    throw new Error(
      `Unknown profile "${profileName}". Available: ${Object.keys(CONFIG_PROFILES).join(', ')}`,
    );
  }
  const cloned: ShrikeConfig = structuredClone(config);
  for (const role of ALL_MODEL_ROLES) {
    cloned.modelRoles[role] = { ...profile.roles[role] };
    cloned.retry.fallbackChains[role] = [...profile.fallbackChains[role]];
  }
  const validated = ShrikeConfigSchema.parse(cloned);
  validatePolicyZoneIsolation(validated);
  return validated;
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const str = String(value);
  if (str === '') return '""';
  const needsQuotes =
    /^[\s]|[\s]$/.test(str) ||
    /^(true|false|null|~|yes|no|on|off)$/i.test(str) ||
    /^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(str) ||
    /[:#{}[\],&*?|<>!=%@`"'\\\n\r]/.test(str) ||
    str.startsWith('-');
  if (needsQuotes) {
    return JSON.stringify(str);
  }
  return str;
}

function emitYamlNode(value: unknown, indent: number): string[] {
  const pad = '  '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`];
    const lines: string[] = [];
    for (const item of value) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const objLines = emitYamlObject(item as Record<string, unknown>, indent + 1);
        if (objLines.length === 0) {
          lines.push(`${pad}- {}`);
        } else {
          lines.push(`${pad}- ${objLines[0]!.trimStart()}`);
          lines.push(...objLines.slice(1));
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }
  if (value !== null && typeof value === 'object') {
    return emitYamlObject(value as Record<string, unknown>, indent);
  }
  return [`${pad}${formatYamlScalar(value)}`];
}

function emitYamlObject(obj: Record<string, unknown>, indent: number): string[] {
  const pad = '  '.repeat(indent);
  const lines: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    const keyOut = /[:#{}[\],&*?|<>!=%@`"'\\\s]/.test(key) ? JSON.stringify(key) : key;
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${pad}${keyOut}: []`);
      } else {
        lines.push(`${pad}${keyOut}:`);
        lines.push(...emitYamlNode(val, indent + 1));
      }
    } else if (val !== null && typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>).filter(
        ([, v]) => v !== undefined,
      );
      if (entries.length === 0) {
        lines.push(`${pad}${keyOut}: {}`);
      } else {
        lines.push(`${pad}${keyOut}:`);
        lines.push(...emitYamlObject(val as Record<string, unknown>, indent + 1));
      }
    } else {
      lines.push(`${pad}${keyOut}: ${formatYamlScalar(val)}`);
    }
  }
  return lines;
}

export function serializeShrikeConfigYaml(config: ShrikeConfig): string {
  const validated = ShrikeConfigSchema.parse(config);
  validatePolicyZoneIsolation(validated);

  const sections: Array<[string, unknown, string]> = [
    ['version', validated.version, '# Shrike 配置文件 (OMP 风格 modelRoles + policyZone 硬隔离)'],
    ['providers', validated.providers, '# 1. 模型供应商与运行时定义'],
    ['policyZones', validated.policyZones, '# 2. 安全策略隔离域'],
    ['modelRoles', validated.modelRoles, '# 3. 7 角色逻辑路由表'],
    ['retry', validated.retry, '# 4. 同域重试与降级链'],
    ['requestLimits', validated.requestLimits, '# 5. Provider 并发与速率限制（按 Provider ID 或 rateLimitGroup 配置 rateLimits）'],
    ['staticEngine', validated.staticEngine, '# 6. 静态扫描与 Rust 切片器'],
    ['sandbox', validated.sandbox, '# 7. Docker 动态沙箱与 shrike-proxy'],
    ['budget', validated.budget, '# 8. 预算与轮次控制'],
    ['dispatch', validated.dispatch, '# 任务派发限制'],
    ['reporting', validated.reporting, '# 9. 报告输出配置'],
  ];

  const out: string[] = [];
  for (const [key, val, comment] of sections) {
    out.push(comment);
    out.push(...emitYamlObject({ [key]: val }, 0));
    out.push('');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

export function saveConfig(config: ShrikeConfig, targetPath: string): void {
  const yaml = serializeShrikeConfigYaml(config);
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, yaml, 'utf8');
  renameSync(tmpPath, targetPath);
}
