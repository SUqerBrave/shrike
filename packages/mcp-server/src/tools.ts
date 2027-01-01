import type { ModelRouter, ToolDefinition } from '@shrike/router';
import type { SandboxSession, ShrikeProxyClient } from '@shrike/sandbox';
import type {
  AuditUnit,
  DependencyVulnerability,
  ModelRole,
  StaticSignal,
  VerificationTicket,
} from '@shrike/schema';
import type { RunStore } from '@shrike/store';
import type { WorktreeCheckResult, WorktreeSession } from '@shrike/worktree';
import { createFindingTools } from './finding-tools';
import { createRecordTools } from './record-tools';
import { createRepoTools } from './repo-tools';
import {
  buildNormalizedRaceRequest,
  createSandboxTools,
  type RaceRequestInput,
} from './sandbox-tools';
import { createWorkflowTools } from './workflow-tools';
import { createWorktreeTools } from './worktree-tools';

export { buildNormalizedRaceRequest, type RaceRequestInput };

export interface AgentGraphReader {
  renderGraph(): string;
}

export type InvestigationRiskArea =
  | 'business_logic'
  | 'authnz'
  | 'race_condition'
  | 'injection'
  | 'ssrf'
  | 'path_traversal'
  | 'other';

export type DispatchPriority = 'high' | 'medium' | 'low';
export type VerificationStrategy = 'live_target' | 'container_boot' | 'harness_test';

export interface DispatchInvestigationRequest {
  readonly targetRef: string;
  readonly riskArea: InvestigationRiskArea;
  readonly hypothesis: string;
  readonly evidenceRefs: string[];
  readonly priority: DispatchPriority;
}

export interface DispatchVerificationRequest {
  readonly findingId?: string;
  readonly targetRef: string;
  readonly hypothesis: string;
  readonly strategy: VerificationStrategy;
  readonly expectedOutcome: string;
  readonly priority?: DispatchPriority;
}

export interface DispatchReceipt {
  readonly status: 'already_covered' | 'merged' | 'deferred' | 'dispatched' | 'queued';
  readonly dedupeKey: string;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly followUpId?: string;
  readonly existingRef?: string;
  readonly mergedSourcesCount?: number;
  readonly reason?: string;
  readonly message: string;
}

export interface ToolContext {
  readonly repoRoot: string;
  readonly runStore: RunStore;
  readonly units: readonly AuditUnit[];
  readonly signals?: readonly StaticSignal[];
  readonly dependencies?: readonly DependencyVulnerability[];
  readonly agentId: string;
  readonly agentName: string;
  readonly role: ModelRole;
  readonly isRoot: boolean;
  readonly router?: ModelRouter;
  readonly beforeLlmAttempt?: () => boolean;
  readonly coordinator?: AgentGraphReader;
  readonly sandboxSession?: SandboxSession;
  readonly proxyClient?: ShrikeProxyClient;
  readonly maxRaceConcurrency?: number;
  readonly verificationTicket?: VerificationTicket;
  readonly worktreeSession?: WorktreeSession;
  readonly patchChecks?: WorktreeCheckResult[];
  readonly expectedDiffSha256?: string;
  readonly reviewerModel?: string;
  readonly onEscalate?: (req: {
    reason: string;
    suspectedCategories: string[];
    focusFiles: string[];
  }) => void;
  readonly onRequestInvestigation?: (req: DispatchInvestigationRequest) => DispatchReceipt;
  readonly onRequestVerification?: (req: DispatchVerificationRequest) => DispatchReceipt;
  readonly autoVerifyStaticConfirmed?: boolean;
  readonly autoVerifyHighValueNeedsConfirmation?: boolean;
  readonly defaultVerificationStrategy?: VerificationStrategy;
}

export interface RegisteredTool {
  readonly definition: ToolDefinition;
  readonly handler: (ctx: ToolContext, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export function createBuiltinTools(): Record<string, RegisteredTool> {
  return {
    ...createRecordTools(),
    ...createRepoTools(),
    ...createFindingTools(),
    ...createWorkflowTools(),
    ...createSandboxTools(),
    ...createWorktreeTools(),
  };
}
