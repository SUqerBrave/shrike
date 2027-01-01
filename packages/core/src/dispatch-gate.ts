import { createHash } from 'node:crypto';
import type {
  DispatchInvestigationRequest,
  DispatchReceipt,
  DispatchVerificationRequest,
} from '@shrike/mcp-server';
import type { DispatchConfig } from '@shrike/schema';
import type {
  RunStore,
  StoredDispatchMeta,
  StoredNeedsFollowUp,
  StoredTaskPriority,
  StoredTaskSpec,
} from '@shrike/store';
import type { AgentCoordinator } from './coordinator';
import type { RunControl } from './run-control';
import type { TaskScheduler } from './task-scheduler';

export function normalizeTargetRef(targetRef: string): string {
  return targetRef.trim().toLowerCase().replace(/\s+/g, '');
}

export function normalizeHypothesisHash(hypothesis: string): string {
  const normalized = hypothesis
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s:/._-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 10);
}

export function buildInvestigationDedupeKey(
  targetRef: string,
  riskArea: string,
  hypothesis: string,
): string {
  return `inv:${normalizeTargetRef(targetRef)}:${riskArea}:${normalizeHypothesisHash(hypothesis)}`;
}

export function buildVerificationDedupeKey(
  findingIdOrTarget: string,
  strategy: string,
): string {
  return `ver:${normalizeTargetRef(findingIdOrTarget)}:${strategy}`;
}

function shortLabel(raw: string, maxLen = 24): string {
  const cleaned = raw.trim().replace(/\s+/g, '_');
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen);
}

function skillsForRiskArea(riskArea: DispatchInvestigationRequest['riskArea']): string[] {
  switch (riskArea) {
    case 'business_logic':
      return ['business_logic', 'counterevidence'];
    case 'authnz':
      return ['authnz', 'counterevidence'];
    case 'race_condition':
      return ['race_conditions', 'counterevidence'];
    case 'injection':
      return ['source_aware_sast', 'injection', 'counterevidence'];
    case 'ssrf':
      return ['source_aware_sast', 'ssrf', 'counterevidence'];
    case 'path_traversal':
      return ['source_aware_sast', 'path_traversal', 'counterevidence'];
    case 'other':
    default:
      return ['business_logic', 'authnz', 'counterevidence'];
  }
}

export interface DispatchGateOptions {
  readonly config: DispatchConfig;
  readonly runStore: RunStore;
  readonly coordinator: AgentCoordinator;
  readonly control: RunControl;
  readonly scheduler: TaskScheduler;
  readonly allowDynamicVerification?: boolean;
}

export interface DispatchGateStats {
  readonly totalRequests: number;
  readonly dispatched: number;
  readonly queued: number;
  readonly merged: number;
  readonly alreadyCovered: number;
  readonly deferred: number;
}

/**
 * Central decision gate decoupling Agent proposals (`request_investigation`,
 * `request_verification`, and `submit_finding` auto-verification) from child
 * agent spawning.
 *
 * Enforces semantic deduplication, source merging, depth limits, dynamic task
 * budgets, run-stop checks, and live priority scheduling.
 */
export class DispatchGate {
  private totalRequests = 0;
  private dispatchedCount = 0;
  private queuedCount = 0;
  private mergedCount = 0;
  private alreadyCoveredCount = 0;
  private deferredCount = 0;
  private seq = 0;

  constructor(private readonly opts: DispatchGateOptions) {}

  getStats(): DispatchGateStats {
    return {
      totalRequests: this.totalRequests,
      dispatched: this.dispatchedCount,
      queued: this.queuedCount,
      merged: this.mergedCount,
      alreadyCovered: this.alreadyCoveredCount,
      deferred: this.deferredCount,
    };
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}-${crypto.randomUUID().slice(0, 4)}`;
  }

  private deferToFollowUp(
    input: Omit<StoredNeedsFollowUp, 'followUpId' | 'createdAt'>,
    message: string,
  ): DispatchReceipt {
    this.deferredCount += 1;
    const followUpId = this.nextId('fu');
    this.opts.runStore.saveNeedsFollowUp({
      ...input,
      followUpId,
      createdAt: new Date().toISOString(),
    });
    return {
      status: 'deferred',
      dedupeKey: input.dedupeKey,
      followUpId,
      reason: input.reason,
      message,
    };
  }

  requestInvestigation(
    callerAgentId: string,
    req: DispatchInvestigationRequest,
  ): DispatchReceipt {
    this.totalRequests += 1;
    const dedupeKey = buildInvestigationDedupeKey(req.targetRef, req.riskArea, req.hypothesis);

    if (!this.opts.config.enabled) {
      return this.deferToFollowUp(
        {
          kind: 'investigation',
          callerAgentId,
          targetRef: req.targetRef,
          riskArea: req.riskArea,
          hypothesis: req.hypothesis,
          evidenceRefs: [...req.evidenceRefs],
          priority: req.priority,
          reason: 'dispatch_disabled',
          dedupeKey,
        },
        'Dynamic dispatch is disabled in config; recorded in needs_follow_up.',
      );
    }

    // 1. Check already_covered: completed task with same dedupeKey or ruled_out/reported coverage
    const existingTask = this.opts.runStore.findTaskByDedupeKey(dedupeKey);
    if (existingTask && existingTask.status === 'completed') {
      this.alreadyCoveredCount += 1;
      return {
        status: 'already_covered',
        dedupeKey,
        taskId: existingTask.taskId,
        agentId: existingTask.agentId,
        existingRef: existingTask.agentId,
        message: `Investigation already completed by ${existingTask.agentId}.`,
      };
    }

    const normTarget = normalizeTargetRef(req.targetRef);
    const matchingCoverage = this.opts.runStore.listCoverage().find(
      (c) =>
        normalizeTargetRef(c.surface) === normTarget &&
        c.riskArea === req.riskArea &&
        (c.outcome === 'ruled_out' || c.outcome === 'not_applicable'),
    );
    if (matchingCoverage) {
      this.alreadyCoveredCount += 1;
      return {
        status: 'already_covered',
        dedupeKey,
        existingRef: matchingCoverage.entryId,
        message: `Target (${req.targetRef}, ${req.riskArea}) already covered as ${matchingCoverage.outcome} (${matchingCoverage.entryId}).`,
      };
    }

    // 2. Check merged: active (pending/running) task with same dedupeKey
    if (existingTask && (existingTask.status === 'pending' || existingTask.status === 'running')) {
      const updated = this.opts.runStore.appendTaskSource(existingTask.taskId, {
        callerAgentId,
        evidenceRefs: [...req.evidenceRefs],
        hypothesis: req.hypothesis,
        recordedAt: new Date().toISOString(),
      });
      if (updated?.dispatchMeta) {
        this.opts.coordinator.updateDispatchMeta(existingTask.agentId, updated.dispatchMeta);
      }
      this.mergedCount += 1;
      return {
        status: 'merged',
        dedupeKey,
        taskId: existingTask.taskId,
        agentId: existingTask.agentId,
        mergedSourcesCount: updated?.sources.length ?? existingTask.sources.length + 1,
        message: `Merged into active investigation ${existingTask.agentId}.`,
      };
    }

    // 3. Check depth limit
    const callerDepth = this.opts.coordinator.getDepth(callerAgentId);
    const nextDepth = callerDepth + 1;
    if (nextDepth > this.opts.config.maxDelegationDepth) {
      return this.deferToFollowUp(
        {
          kind: 'investigation',
          callerAgentId,
          targetRef: req.targetRef,
          riskArea: req.riskArea,
          hypothesis: req.hypothesis,
          evidenceRefs: [...req.evidenceRefs],
          priority: req.priority,
          reason: 'depth_limit',
          dedupeKey,
        },
        `Delegation depth ${nextDepth} exceeds maxDelegationDepth (${this.opts.config.maxDelegationDepth}); recorded in needs_follow_up.`,
      );
    }

    // 4. Check run stopped / paused / cancelled
    if (this.opts.control.reason) {
      const reason =
        this.opts.control.reason === 'budget_exceeded' ? 'budget_limit' : 'run_stopped';
      return this.deferToFollowUp(
        {
          kind: 'investigation',
          callerAgentId,
          targetRef: req.targetRef,
          riskArea: req.riskArea,
          hypothesis: req.hypothesis,
          evidenceRefs: [...req.evidenceRefs],
          priority: req.priority,
          reason,
          dedupeKey,
        },
        `Run stopped (${this.opts.control.reason}); recorded in needs_follow_up.`,
      );
    }

    // 5. Check dynamic task budget & USD budget
    if (
      (this.opts.config.maxDynamicTasksPerRun != null &&
        this.opts.control.dynamicTasksDispatched >= this.opts.config.maxDynamicTasksPerRun) ||
      !this.opts.control.hasBudgetRemaining()
    ) {
      return this.deferToFollowUp(
        {
          kind: 'investigation',
          callerAgentId,
          targetRef: req.targetRef,
          riskArea: req.riskArea,
          hypothesis: req.hypothesis,
          evidenceRefs: [...req.evidenceRefs],
          priority: req.priority,
          reason: 'budget_limit',
          dedupeKey,
        },
        `Dynamic task budget reached (${this.opts.control.dynamicTasksDispatched}/${this.opts.config.maxDynamicTasksPerRun}); recorded in needs_follow_up.`,
      );
    }

    // 6. Enqueue live
    const now = new Date().toISOString();
    const taskId = this.nextId('inv');
    const sources = [
      {
        callerAgentId,
        evidenceRefs: [...req.evidenceRefs],
        hypothesis: req.hypothesis,
        recordedAt: now,
      },
    ];
    const dispatchMeta: StoredDispatchMeta = {
      dispatchedBy: callerAgentId,
      taskKind: 'investigation',
      hypothesis: req.hypothesis,
      targetRef: req.targetRef,
      riskArea: req.riskArea,
      priority: req.priority,
      dedupeKey,
      sources,
    };

    const promptLines = [
      `[Follow-up Investigation dispatched by ${callerAgentId}]`,
      `Target: ${req.targetRef}`,
      `Risk Area: ${req.riskArea}`,
      `Priority: ${req.priority}`,
      `Hypothesis: ${req.hypothesis}`,
      ...(req.evidenceRefs.length > 0
        ? ['Supporting Evidence Refs:', ...req.evidenceRefs.map((e) => `- ${e}`)]
        : []),
      '',
      'Investigate this hypothesis thoroughly using read_file / rg_search / ast_query / get_call_chain.',
      'If confirmed, submit a validated finding via submit_finding; if disproven, record counterevidence via record_coverage(outcome="ruled_out"). Finish with agent_finish.',
    ];

    const spec: StoredTaskSpec = {
      taskId,
      unitId: req.targetRef,
      agentId: taskId,
      agentName: `inv:${shortLabel(req.targetRef, 22)}`,
      role: 'auditor_deep',
      parentId: callerAgentId,
      depth: nextDepth,
      priority: req.priority,
      taskKind: 'investigation',
      dedupeKey,
      sources,
      dispatchMeta,
      payload: {
        skills: skillsForRiskArea(req.riskArea),
        prompt: promptLines.join('\n'),
        extraContext: `由 ${callerAgentId} 动态派发的定向深度调查（${req.riskArea}）：${req.hypothesis}`,
        investigation: {
          targetRef: req.targetRef,
          riskArea: req.riskArea,
          hypothesis: req.hypothesis,
          evidenceRefs: [...req.evidenceRefs],
        },
      },
    };

    this.opts.control.recordDynamicDispatch(1);
    const res = this.opts.scheduler.enqueueLive(spec);
    if (res.status === 'dispatched') this.dispatchedCount += 1;
    else this.queuedCount += 1;

    return {
      status: res.status,
      dedupeKey,
      taskId: spec.taskId,
      agentId: spec.agentId,
      message:
        res.status === 'dispatched'
          ? `Dispatched follow-up investigation ${spec.agentId} immediately.`
          : `Queued follow-up investigation ${spec.agentId} (priority=${req.priority}).`,
    };
  }

  requestVerification(
    callerAgentId: string,
    req: DispatchVerificationRequest,
  ): DispatchReceipt {
    this.totalRequests += 1;
    const priority: StoredTaskPriority = req.priority ?? 'high';
    const keyTarget = req.findingId ?? req.targetRef;
    const dedupeKey = buildVerificationDedupeKey(keyTarget, req.strategy);

    if (!this.opts.config.enabled || this.opts.allowDynamicVerification === false) {
      return this.deferToFollowUp(
        {
          kind: 'verification',
          callerAgentId,
          targetRef: req.targetRef,
          findingId: req.findingId,
          strategy: req.strategy,
          expectedOutcome: req.expectedOutcome,
          hypothesis: req.hypothesis,
          evidenceRefs: [],
          priority,
          reason: 'dispatch_disabled',
          dedupeKey,
        },
        'Dynamic verification dispatch is disabled; recorded in needs_follow_up.',
      );
    }

    // 1. Check already_covered: finding already DynamicallyVerified/RuledOut or completed verification task
    if (req.findingId) {
      const finding = this.opts.runStore.getFinding(req.findingId);
      if (
        finding &&
        (finding.state === 'DynamicallyVerified' || finding.state === 'RuledOut')
      ) {
        this.alreadyCoveredCount += 1;
        return {
          status: 'already_covered',
          dedupeKey,
          existingRef: finding.id,
          message: `Finding ${finding.id} already resolved as ${finding.state}.`,
        };
      }
    }

    const existingTask = this.opts.runStore.findTaskByDedupeKey(dedupeKey);
    if (existingTask && existingTask.status === 'completed') {
      this.alreadyCoveredCount += 1;
      return {
        status: 'already_covered',
        dedupeKey,
        taskId: existingTask.taskId,
        agentId: existingTask.agentId,
        existingRef: existingTask.agentId,
        message: `Verification already completed by ${existingTask.agentId}.`,
      };
    }

    // 2. Check merged: active verification task with same dedupeKey
    if (existingTask && (existingTask.status === 'pending' || existingTask.status === 'running')) {
      const updated = this.opts.runStore.appendTaskSource(existingTask.taskId, {
        callerAgentId,
        evidenceRefs: req.findingId ? [req.findingId] : [req.targetRef],
        hypothesis: req.hypothesis,
        recordedAt: new Date().toISOString(),
      });
      if (updated?.dispatchMeta) {
        this.opts.coordinator.updateDispatchMeta(existingTask.agentId, updated.dispatchMeta);
      }
      this.mergedCount += 1;
      return {
        status: 'merged',
        dedupeKey,
        taskId: existingTask.taskId,
        agentId: existingTask.agentId,
        mergedSourcesCount: updated?.sources.length ?? existingTask.sources.length + 1,
        message: `Merged into active verification ${existingTask.agentId}.`,
      };
    }

    // 3. Check depth limit
    const callerDepth = this.opts.coordinator.getDepth(callerAgentId);
    const nextDepth = callerDepth + 1;
    if (nextDepth > this.opts.config.maxDelegationDepth) {
      return this.deferToFollowUp(
        {
          kind: 'verification',
          callerAgentId,
          targetRef: req.targetRef,
          findingId: req.findingId,
          strategy: req.strategy,
          expectedOutcome: req.expectedOutcome,
          hypothesis: req.hypothesis,
          evidenceRefs: [],
          priority,
          reason: 'depth_limit',
          dedupeKey,
        },
        `Delegation depth ${nextDepth} exceeds maxDelegationDepth (${this.opts.config.maxDelegationDepth}); recorded in needs_follow_up.`,
      );
    }

    // 4. Check run stopped
    if (this.opts.control.reason) {
      const reason =
        this.opts.control.reason === 'budget_exceeded' ? 'budget_limit' : 'run_stopped';
      return this.deferToFollowUp(
        {
          kind: 'verification',
          callerAgentId,
          targetRef: req.targetRef,
          findingId: req.findingId,
          strategy: req.strategy,
          expectedOutcome: req.expectedOutcome,
          hypothesis: req.hypothesis,
          evidenceRefs: [],
          priority,
          reason,
          dedupeKey,
        },
        `Run stopped (${this.opts.control.reason}); recorded in needs_follow_up.`,
      );
    }

    // 5. Check dynamic task budget & USD budget
    if (
      (this.opts.config.maxDynamicTasksPerRun != null &&
        this.opts.control.dynamicTasksDispatched >= this.opts.config.maxDynamicTasksPerRun) ||
      !this.opts.control.hasBudgetRemaining()
    ) {
      return this.deferToFollowUp(
        {
          kind: 'verification',
          callerAgentId,
          targetRef: req.targetRef,
          findingId: req.findingId,
          strategy: req.strategy,
          expectedOutcome: req.expectedOutcome,
          hypothesis: req.hypothesis,
          evidenceRefs: [],
          priority,
          reason: 'budget_limit',
          dedupeKey,
        },
        `Dynamic task budget reached (${this.opts.control.dynamicTasksDispatched}/${this.opts.config.maxDynamicTasksPerRun}); recorded in needs_follow_up.`,
      );
    }

    // 6. Enqueue live verification task
    const now = new Date().toISOString();
    const taskId = req.findingId ? `ver-${req.findingId}` : this.nextId('ver');
    const sources = [
      {
        callerAgentId,
        evidenceRefs: req.findingId ? [req.findingId] : [req.targetRef],
        hypothesis: req.hypothesis,
        recordedAt: now,
      },
    ];
    const dispatchMeta: StoredDispatchMeta = {
      dispatchedBy: callerAgentId,
      taskKind: 'verification',
      hypothesis: req.hypothesis,
      targetRef: req.targetRef,
      findingId: req.findingId,
      strategy: req.strategy,
      expectedOutcome: req.expectedOutcome,
      priority,
      dedupeKey,
      sources,
    };

    const spec: StoredTaskSpec = {
      taskId,
      unitId: req.findingId ?? req.targetRef,
      agentId: taskId,
      agentName: `ver:${shortLabel(req.findingId ?? req.targetRef, 22)}`,
      role: 'poc_verifier',
      parentId: callerAgentId,
      depth: nextDepth,
      priority,
      taskKind: 'verification',
      dedupeKey,
      sources,
      dispatchMeta,
      payload: {
        skills: [],
        prompt: [
          `[Dynamic Verification dispatched by ${callerAgentId}]`,
          ...(req.findingId ? [`Finding ID: ${req.findingId}`] : []),
          `Target: ${req.targetRef}`,
          `Strategy: ${req.strategy}`,
          `Hypothesis: ${req.hypothesis}`,
          `Expected Outcome: ${req.expectedOutcome}`,
        ].join('\n'),
        verification: {
          findingId: req.findingId,
          targetRef: req.targetRef,
          hypothesis: req.hypothesis,
          strategy: req.strategy,
          expectedOutcome: req.expectedOutcome,
        },
      },
    };

    this.opts.control.recordDynamicDispatch(1);
    const res = this.opts.scheduler.enqueueLive(spec);
    if (res.status === 'dispatched') this.dispatchedCount += 1;
    else this.queuedCount += 1;

    return {
      status: res.status,
      dedupeKey,
      taskId: spec.taskId,
      agentId: spec.agentId,
      message:
        res.status === 'dispatched'
          ? `Dispatched verification ${spec.agentId} immediately.`
          : `Queued verification ${spec.agentId} (verifier slots full or busy).`,
    };
  }
}
