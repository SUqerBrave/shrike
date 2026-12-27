import type { AgentStatus } from '@shrike/core';
import type { ProviderDiscoveryResult } from '@shrike/router';
import type { Finding, ModelRole, PolicyZone, Precondition, ShrikeConfig } from '@shrike/schema';

export type TuiTab = 'audit' | 'models' | 'findings' | 'bench' | 'doctor';
export type OverlayKind = 'models' | 'findings' | 'bench' | 'agents' | 'login' | 'logout';
export type ModelHubTab = 'roles' | 'providers' | 'presets';

export interface LoginWizardState {
  step: 'select_provider' | 'select_endpoint' | 'input_custom_url' | 'input_key' | 'validating';
  selectedProviderIdx: number;
  providerId?: string;
  selectedEndpointIdx: number;
  baseUrl: string;
  protocol: 'openai' | 'anthropic';
  input: string;
  message?: string;
}

export interface AuthStatusSummary {
  source: string;
  detail: string;
  expired?: boolean;
}

export interface TuiAgentItem {
  agentId: string;
  parentId: string | null;
  name: string;
  role: ModelRole;
  status: AgentStatus;
  summary?: string;
}

export type TranscriptBlockKind = 'user' | 'assistant' | 'tool' | 'finding' | 'system' | 'error';

export interface TranscriptBlock {
  id: number;
  ts: string;
  kind: TranscriptBlockKind;
  title?: string;
  lines: string[];
}

export interface TuiBenchRunSummary {
  label: string;
  suiteId: string;
  tpr: number;
  fpr: number;
  f1: number;
  pairAcc: string;
  avgMs: number;
  totalTokens: number;
  path: string;
}

export interface TuiStats {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedUsd: number;
  startedAtMs?: number;
}

export interface ProviderEditorState {
  mode: 'edit' | 'add';
  providerId: string;
  field: 'id' | 'runtime' | 'zone' | 'baseUrl' | 'apiKeyEnv' | 'command';
  runtimeChoice: 'openai_compat' | 'direct_api_openai' | 'direct_api_anthropic';
  zone: PolicyZone;
  baseUrl: string;
  apiKeyEnv: string;
  command: string;
  input: string;
}

export interface TuiState {
  // Always-focused composer & transcript (OMP style)
  composerText: string;
  autocompleteIdx: number;
  transcript: TranscriptBlock[];
  scrollOffset: number; // lines scrolled up from bottom (0 = pinned to bottom)
  statusNotice: string;

  // Floating overlay (null = composer/transcript view)
  overlay: OverlayKind | null;

  // Config & Model Hub (Ctrl+P / /models)
  configPath: string;
  config: ShrikeConfig;
  configDirty: boolean;
  modelHubTab: ModelHubTab;
  selectedRoleIdx: number;
  modelPickerOpen: boolean;
  modelSearchQuery: string;
  modelPickerIdx: number;
  selectedProviderIdx: number;
  providerEditor: ProviderEditorState | null;
  presetPickerIdx: number;
  discoveredCatalog: Record<string, ProviderDiscoveryResult>;
  discoveringModels: boolean;
  loginWizard: LoginWizardState;
  logoutAccounts: Array<{ providerId: string; accountLabel: string }>;
  logoutIndex: number;
  authStatusMap: Record<string, AuthStatusSummary>;

  // Audit execution & dynamic dock
  auditRunning: boolean;
  currentRunId?: string;
  currentStage: string;
  targetPath: string;
  auditMode: 'quick' | 'standard' | 'deep';
  forceDeep: boolean;
  agents: TuiAgentItem[];
  findings: Finding[];
  selectedFindingIdx: number;
  preconditions: Precondition[];
  selectedPreconditionIdx: number;
  patchDiffPreview: string;
  stats: TuiStats;

  // Benchmark & doctor
  benchRunning: boolean;
  benchCases: string[];
  benchRuns: TuiBenchRunSummary[];
  doctorLines: string[];

  // Lifecycle
  tick: number;
  shouldQuit: boolean;
}
