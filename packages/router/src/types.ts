import type { RetryBudget } from './retry-policy';
import type {
  BillingKind,
  EffortLevel,
  ModelRole,
  PolicyZone,
  RuntimeKind,
} from '@shrike/schema';

export interface McpEndpointSpec {
  readonly transport: 'stdio' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface SessionSpec {
  readonly runId: string;
  readonly agentId: string;
  readonly role: ModelRole;
  readonly policyZone: PolicyZone;
  readonly effort: EffortLevel;
  readonly modelId: string;
  readonly credentialId?: number;
  readonly systemPrompt: string;
  readonly cachePointMarker?: string;
  readonly mcpEndpoint?: McpEndpointSpec;
  readonly allowedTools: readonly string[];
  readonly tools?: readonly ToolDefinition[];
  readonly workspacePath: string;
  readonly workspaceMode: 'readonly' | 'worktree_writable';
  readonly maxOutputTokens?: number;
  readonly spillDir?: string;
  readonly signal?: AbortSignal;
}

export interface ToolCallPayload {
  readonly id: string;
  readonly name: string;
  readonly argumentsRaw: string;
  readonly parsedArguments?: Record<string, unknown>;
  readonly repairError?: string;
}

export interface UsagePayload {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly durationMs: number;
  readonly estimatedUsd?: number;
}

export type AgentTurnEvent =
  | { readonly type: 'text_delta'; readonly payload: { text: string }; readonly timestampMs: number }
  | { readonly type: 'reasoning_delta'; readonly payload: { text: string }; readonly timestampMs: number }
  | { readonly type: 'tool_call'; readonly payload: ToolCallPayload; readonly timestampMs: number }
  | { readonly type: 'tool_result'; readonly payload: { callId: string; content: string }; readonly timestampMs: number }
  | { readonly type: 'usage'; readonly payload: UsagePayload; readonly timestampMs: number }
  | { readonly type: 'warning'; readonly payload: { message: string }; readonly timestampMs: number }
  | { readonly type: 'done'; readonly payload: { finishReason: string; text: string }; readonly timestampMs: number }
  | { readonly type: 'error'; readonly payload: { message: string; retryable?: boolean; quotaExhausted?: boolean; queueTimeout?: boolean }; readonly timestampMs: number };

export type AgentInputMessage =
  | { readonly role: 'user'; readonly content: string }
  | { readonly role: 'tool_result'; readonly toolCallId: string; readonly name: string; readonly content: string }
  | {
      readonly role: 'tool_results';
      readonly results: readonly {
        readonly toolCallId: string;
        readonly name: string;
        readonly content: string;
      }[];
    };

export type AgentHistoryEntry =
  | AgentInputMessage
  | {
      readonly role: 'assistant';
      readonly content: string;
      readonly toolCalls: readonly ToolCallPayload[];
    };

export interface SessionRecoveryContext {
  readonly budget?: RetryBudget;
  readonly message: string;
  readonly status?: number;
  readonly quotaExhausted: boolean;
  readonly cooldownMs: number;
  readonly credentialOnly?: boolean;
}

export interface AgentSessionRecovery {
  readonly kind: 'credential' | 'model';
  readonly fromRef: string;
  readonly toRef: string;
}

export interface SendOptions {
  retry?: boolean;
  beforeRequest?: (body: string, outputReserve: number, signal: AbortSignal) => Promise<void>;
}

export interface AgentSession {
  readonly quotaPause?: import('./quota').QuotaPause;
  readonly perRequestAdmission?: boolean;
  readonly sessionId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly policyZone: PolicyZone;
  readonly credentialId?: number;
  readonly signal?: AbortSignal;
  send(input: AgentInputMessage, onResponse?: ResponseObserver, deadlineMs?: number, options?: SendOptions): AsyncIterable<AgentTurnEvent>;
  exportHistory?(): readonly AgentHistoryEntry[];
  importHistory?(history: readonly AgentHistoryEntry[]): void;
  recover?(context: SessionRecoveryContext): Promise<AgentSessionRecovery | undefined>;
  restorePrimary?(budget?: RetryBudget): Promise<AgentSessionRecovery | undefined>;
  cancel(mode?: 'after_turn' | 'immediate'): Promise<void>;
  close(): Promise<void>;
}

export type ResponseObserver = (status: number, headers: Headers, quotaExhausted?: boolean) => void;

export interface HealthCheckResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly detail?: string;
}

export interface AgentRuntime {
  readonly kind: RuntimeKind;
  healthCheck(providerId: string): Promise<HealthCheckResult>;
  spawnSession(spec: SessionSpec): Promise<AgentSession>;
}

export interface CostLedgerEntry {
  readonly providerId: string;
  readonly modelId: string;
  readonly role: ModelRole;
  readonly billing: BillingKind;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly durationMs: number;
  readonly estimatedUsd: number;
}

export class VerifierUnavailableError extends Error {
  readonly triedModels: string[];

  constructor(message: string, triedModels: string[] = []) {
    super(message);
    this.name = 'VerifierUnavailableError';
    this.triedModels = triedModels;
  }
}

export class QuotaExhaustedError extends Error {
  readonly providerId: string;

  constructor(providerId: string, message: string) {
    super(message);
    this.name = 'QuotaExhaustedError';
    this.providerId = providerId;
  }
}
