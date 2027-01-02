import type { AgentStatus } from '@shrike/core';
import type { StoredDispatchMeta } from '@shrike/store';
import type { ProviderDiscoveryResult } from '@shrike/router';
import type {
  Finding,
  FindingSeverity,
  ModelRole,
  PolicyZone,
  Precondition,
  ShrikeConfig,
  VerificationResult,
} from '@shrike/schema';

export type TuiTab = 'audit' | 'models' | 'findings' | 'bench' | 'doctor';
export type OverlayKind = 'models' | 'findings' | 'bench' | 'agents' | 'dashboard' | 'login' | 'logout' | 'sessions';
export interface SessionEntry {
  id: string;
  kind: 'run' | 'view';
  dir: string;
  label: string;
  updated: number;
}
export type ModelHubTab = 'roles' | 'providers' | 'presets' | 'requests';

export interface ModelRequestStats {
  responses: number;
  forbidden: number;
  limited: number;
  retries: number;
  remainingRequests?: number;
  requestLimit?: number;
}
export type TuiFocusedPane = 'agents' | 'detail' | 'composer';

export interface TuiAgentLogEntry {
  ts: string;
  kind: 'turn' | 'text' | 'reasoning' | 'tool_call' | 'tool_ok' | 'tool_err' | 'finding' | 'status';
  text: string;
}

export interface TuiAutoAuditOptions {
  targetPath: string;
  liveTargetUrl?: string;
  runsDir?: string;
  runId?: string;
  briefPath?: string;
  entryFilter?: string;
  scopeMode?: 'auto' | 'diff' | 'full';
  diffBase?: string;
  mode?: 'quick' | 'standard' | 'deep';
  verifyMode?: 'auto' | 'dynamic' | 'static-only';
  maxBudgetUsd?: number;
  failOn?: FindingSeverity;
  formats?: Array<'md' | 'json' | 'sarif'>;
  enablePatch?: boolean;
  forceDeep?: boolean;
}

export interface LoginWizardState {
  step: 'select_provider' | 'input_account' | 'select_endpoint' | 'input_custom_url' | 'input_key' | 'validating';
  selectedProviderIdx: number;
  providerId?: string;
  accountLabel?: string;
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
  accountCount?: number;
  accountLabels?: string[];
}

export interface TuiAgentItem {
  agentId: string;
  parentId: string | null;
  depth?: number;
  name: string;
  role: ModelRole;
  status: AgentStatus;
  summary?: string;
  dispatchMeta?: StoredDispatchMeta;
  modelRef?: string;
  turn: number;
  maxTurns?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  toolCalls: number;
  findingsCount: number;
  startedAtMs: number;
  endedAtMs?: number;
  lastTool?: string;
  logs: TuiAgentLogEntry[];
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
  sessions: SessionEntry[];
  sessionSearch: string;
  sessionIndex: number;
  sessionLines?: string[];
  sessionOffset: number;
  sessionDir: string;
  pausedView?: { id: string; transcript: TranscriptBlock[]; scrollOffset: number; draft: string };

  // Config & Model Hub (Ctrl+P / /models)
  configPath: string;
  config: ShrikeConfig;
  configDirty: boolean;
  modelHubTab: ModelHubTab;
  requestStats: Map<string, ModelRequestStats>;
  quotaWindows: Map<string, number>;
  requestOffset: number;
  selectedRequestSettingIdx: number;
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
  runsDir?: string;
  lastAuditExitCode?: number;
  auditMode: 'quick' | 'standard' | 'deep';
  forceDeep: boolean;
  splitAgentView: boolean;
  focusedPane: TuiFocusedPane;
  selectedAgentId: string | null;
  agentListScroll: number;
  detailScrollOffset: number;
  dagScrollOffset: number;
  viewportCols: number;
  viewportRows: number;
  agents: TuiAgentItem[];
  findings: Finding[];
  verificationsByFinding?: Record<string, VerificationResult>;
  selectedFindingIdx: number;
  findingScroll: number;
  findingsError?: string;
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
