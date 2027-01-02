import { join } from 'node:path';
import type { ToolBus } from '@shrike/mcp-server';
import { renderAuditUnitInput, renderAuditorSystemPrompt, type SkillName } from '@shrike/prompts';
import type { ModelRouter } from '@shrike/router';
import {
  DeferredSandboxSession,
  DockerSandboxSession,
  TargetContainerRunner,
  detectTargetBootManifest,
  selectVerificationMode,
  type SandboxSession,
  type ShrikeProxyClient,
  type TargetContainerSession,
} from '@shrike/sandbox';
import {
  resolveMaxTurnsForRole,
  type AuditBrief,
  type AuditUnit,
  type DependencyVulnerability,
  type ShrikeConfig,
  type StaticSignal,
  type VerificationMode,
} from '@shrike/schema';
import type { RunStore, StoredTaskRecord, StoredTaskSpec } from '@shrike/store';
import { runAgentLoop } from './agent-loop';
import type { AgentCoordinator } from './coordinator';
import { DispatchGate, type DispatchGateStats } from './dispatch-gate';
import type { ShrikeEventBus } from './events';
import { classifyAuditUnitTier } from './routing-tier';
import type { RunControl } from './run-control';
import { TaskScheduler } from './task-scheduler';
import { runSingleVerificationTask } from './verifier';

const SAST_SCA_SKILLS: SkillName[] = [
  'source_aware_sast',
  'injection',
  'ssrf',
  'path_traversal',
  'deserialization',
  'dependency_cve',
  'counterevidence',
];

function getDeepWorkerSpecs(
  mode: 'quick' | 'standard' | 'deep',
  hasExternalSast: boolean,
  hasDeps: boolean,
): Array<{ name: string; skills: SkillName[] }> {
  return mode === 'quick'
    ? [
        {
          name: 'combined_auditor',
          skills: [
            'business_logic',
            'authnz',
            'race_conditions',
            'counterevidence',
            ...(hasExternalSast ? (['source_aware_sast'] as SkillName[]) : []),
            ...(hasDeps ? (['dependency_cve'] as SkillName[]) : []),
          ],
        },
      ]
    : [
        { name: 'business_logic_auditor', skills: ['business_logic', 'counterevidence'] },
        { name: 'authnz_auditor', skills: ['authnz', 'counterevidence'] },
        { name: 'race_condition_auditor', skills: ['race_conditions', 'counterevidence'] },
      ];
}

export interface BuildInitialTasksOptions {
  readonly runId: string;
  readonly mode: 'quick' | 'standard' | 'deep';
  readonly brief: AuditBrief;
  readonly selectedUnits: readonly AuditUnit[];
  readonly signals: readonly StaticSignal[];
  readonly dependencies: readonly DependencyVulnerability[];
  readonly repoFiles: readonly string[];
  readonly forceDeep?: boolean;
  readonly eventBus?: ShrikeEventBus;
}

export interface BuildInitialTasksResult {
  readonly tasks: StoredTaskSpec[];
  readonly deepUnits: number;
  readonly triageUnits: number;
}

export function buildInitialWorkerTasks(opts: BuildInitialTasksOptions): BuildInitialTasksResult {
  const hasExternalSast = opts.signals.some(
    (s) => s.scanner === 'opengrep' || s.scanner === 'ast-grep' || s.scanner === 'gitleaks',
  );
  const hasDeps = opts.dependencies.length > 0;
  const deepWorkerSpecs = getDeepWorkerSpecs(opts.mode, hasExternalSast, hasDeps);

  const tasks: StoredTaskSpec[] = [];
  let deepUnits = 0;
  let triageUnits = 0;

  for (const unit of opts.selectedUnits) {
    const unitFiles = new Set([
      unit.entry.file,
      ...unit.middlewares.map((m) => m.file),
      ...unit.callees.map((c) => c.file),
      ...unit.sinks.map((s) => s.file),
    ]);
    const relatedSignals = opts.signals.filter(
      (s) => s.scanner !== 'shrike-indexer' && unitFiles.has(s.file),
    );
    const unitPrompt = renderAuditUnitInput(opts.brief, unit, relatedSignals, opts.repoFiles);
    const tierDecision = classifyAuditUnitTier(unit, relatedSignals, {
      forceDeep: opts.forceDeep,
    });
    opts.eventBus?.emit({
      runId: opts.runId,
      type: 'routing:classified',
      unitId: unit.unitId,
      entry: unit.entry.symbol,
      tier: tierDecision.tier,
      reasons: tierDecision.reasons,
    });

    if (tierDecision.tier === 'triage') {
      triageUnits += 1;
      const agentId = `${unit.unitId}-sast_triage`;
      tasks.push({
        taskId: agentId,
        unitId: unit.unitId,
        agentId,
        agentName: `sast_triage@${unit.unitId}`,
        role: 'sast_triage',
        parentId: 'root',
        depth: 1,
        priority: 'medium',
        taskKind: 'initial',
        payload: {
          skills: [...SAST_SCA_SKILLS],
          prompt: unitPrompt,
          extraContext:
            '你处于轻量分诊阶段（sast_triage）。若发现任何跨文件业务逻辑漏洞、越权/鉴权缺陷或并发竞态线索，请立即调用 escalate_to_deep 工具升级至 auditor_deep 深审，或调用 request_investigation 派发定向深查。',
          escalationKind: 'triage_to_deep',
        },
      });
    } else {
      deepUnits += 1;
      for (const spec of deepWorkerSpecs) {
        const agentId = `${unit.unitId}-${spec.name}`;
        tasks.push({
          taskId: agentId,
          unitId: unit.unitId,
          agentId,
          agentName: `${spec.name}@${unit.unitId}`,
          role: 'auditor_deep',
          parentId: 'root',
          depth: 1,
          priority: 'medium',
          taskKind: 'initial',
          payload: {
            skills: [...spec.skills],
            prompt: unitPrompt,
          },
        });
      }
      if (opts.mode !== 'quick' && (hasExternalSast || hasDeps)) {
        const sastRole = opts.forceDeep ? 'auditor_deep' : 'sast_triage';
        const agentId = `${unit.unitId}-sast_sca_auditor`;
        tasks.push({
          taskId: agentId,
          unitId: unit.unitId,
          agentId,
          agentName: `sast_sca_auditor@${unit.unitId}`,
          role: sastRole,
          parentId: 'root',
          depth: 1,
          priority: 'medium',
          taskKind: 'initial',
          payload: {
            skills: [...SAST_SCA_SKILLS],
            prompt: unitPrompt,
            extraContext:
              sastRole === 'sast_triage'
                ? '负责分诊 SAST/SCA 静态告警与已知模式；若发现需深度跨文件语义推理的隐蔽问题，请调用 escalate_to_deep 或 request_investigation。'
                : undefined,
            escalationKind: sastRole === 'sast_triage' ? 'sast_to_deep' : undefined,
          },
        });
      }
    }
  }

  return { tasks, deepUnits, triageUnits };
}

export interface RunWorkerStageOptions {
  readonly runId: string;
  readonly repoRoot: string;
  readonly mode: 'quick' | 'standard' | 'deep';
  readonly verifyMode?: 'auto' | 'dynamic' | 'static-only';
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly runStore: RunStore;
  readonly coordinator: AgentCoordinator;
  readonly toolBus: ToolBus;
  readonly control: RunControl;
  readonly eventBus: ShrikeEventBus;
  readonly selectedUnits: readonly AuditUnit[];
  readonly effectiveUnits: readonly AuditUnit[];
  readonly signals: readonly StaticSignal[];
  readonly dependencies: readonly DependencyVulnerability[];
  readonly initialTasks?: readonly StoredTaskSpec[];
  readonly liveTargetUrl?: string;
  readonly sandboxFactory?: () => Promise<SandboxSession>;
  readonly targetBootRunner?: (opts: { runId: string; bootRoot: string }) => Promise<TargetContainerSession>;
}

export interface RunWorkerStageResult {
  readonly escalatedUnits: number;
  readonly executedTasks: number;
  readonly skippedCompletedTasks: number;
  readonly workerUnits: Map<string, string>;
  readonly dispatchStats: DispatchGateStats;
}

export async function runWorkerStage(opts: RunWorkerStageOptions): Promise<RunWorkerStageResult> {
  const unitById = new Map<string, AuditUnit>();
  for (const u of opts.effectiveUnits) unitById.set(u.unitId, u);
  for (const u of opts.selectedUnits) unitById.set(u.unitId, u);

  const hasExternalSast = opts.signals.some(
    (s) => s.scanner === 'opengrep' || s.scanner === 'ast-grep' || s.scanner === 'gitleaks',
  );
  const hasDeps = opts.dependencies.length > 0;
  const deepWorkerSpecs = getDeepWorkerSpecs(opts.mode, hasExternalSast, hasDeps);

  const dispatchCfg = opts.config.dispatch;
  const verifyMode = opts.verifyMode ?? opts.config.sandbox.verifyMode;
  const allowDynamicVerification = verifyMode !== 'static-only';
  const defaultVerificationStrategy: VerificationMode = selectVerificationMode({
    targetUrl: opts.liveTargetUrl,
    repoRoot: opts.repoRoot,
    preferredStrategy: opts.config.sandbox.preferredDynamicStrategy,
    dockerAvailable: Boolean(opts.targetBootRunner) || Bun.which('docker') !== null,
  });

  const scheduler = new TaskScheduler({
    runStore: opts.runStore,
    coordinator: opts.coordinator,
    control: opts.control,
    maxConcurrent: opts.config.budget.maxConcurrentAgents,
    blockedUntil: role => opts.router.getQuotaPause(role)?.until,
    maxConcurrentVerifiers: dispatchCfg.maxConcurrentVerifiers,
  });

  const dispatchGate = new DispatchGate({
    config: dispatchCfg,
    runStore: opts.runStore,
    coordinator: opts.coordinator,
    control: opts.control,
    scheduler,
    allowDynamicVerification,
  });

  if (opts.initialTasks?.length) {
    scheduler.enqueue(opts.initialTasks);
  }

  let escalatedUnits = 0;

  // Lazy shared sandbox/target session for streaming poc_verifier tasks
  const streaming: {
    sandbox: DeferredSandboxSession | null;
    bootedTarget: TargetContainerSession | null;
    effectiveBaseUrl?: string;
    effectiveMode: VerificationMode;
    proxyClient?: ShrikeProxyClient;
    initPromise: Promise<void> | null;
  } = {
    sandbox: null,
    bootedTarget: null,
    effectiveBaseUrl: opts.liveTargetUrl,
    effectiveMode: defaultVerificationStrategy,
    proxyClient: undefined,
    initPromise: null,
  };

  const ensureStreamingSandbox = async (): Promise<DeferredSandboxSession> => {
    if (!streaming.initPromise) {
      streaming.initPromise = (async () => {
        const factory =
          opts.sandboxFactory ??
          (() =>
            DockerSandboxSession.start({
              runId: opts.runId,
              repoRoot: opts.repoRoot,
              workDir: join(opts.runStore.runDir, 'verifications'),
              config: opts.config.sandbox,
            }));
        streaming.sandbox = new DeferredSandboxSession(`sb-stream-${opts.runId}`, factory);
        const canBootTarget =
          !streaming.effectiveBaseUrl &&
          defaultVerificationStrategy === 'container_boot' &&
          (Boolean(opts.targetBootRunner) ||
            (!opts.sandboxFactory && Boolean(detectTargetBootManifest(opts.repoRoot))));
        if (canBootTarget) {
          try {
            const bootFn = opts.targetBootRunner ?? TargetContainerRunner.start;
            streaming.bootedTarget = await bootFn({
              runId: opts.runId,
              bootRoot: opts.repoRoot,
            });
            streaming.effectiveBaseUrl = streaming.bootedTarget.sandboxUrl;
          } catch {
            streaming.effectiveMode = 'harness_test';
            streaming.effectiveBaseUrl = undefined;
          }
        }
      })();
    }
    await streaming.initPromise;
    return streaming.sandbox!;
  };

  let schedulerResult;
  try {
    schedulerResult = await scheduler.drain(async (task: StoredTaskRecord) => {
      if (task.role === 'poc_verifier') {
        const sandbox = await ensureStreamingSandbox();
        const verSpec = task.payload.verification;
        const finding = verSpec?.findingId
          ? opts.runStore.getFinding(verSpec.findingId) ?? undefined
          : undefined;
        const requestedStrategy = verSpec?.strategy ?? streaming.effectiveMode;
        const modeToUse: VerificationMode =
          requestedStrategy === 'container_boot' && streaming.effectiveMode === 'harness_test'
            ? 'harness_test'
            : requestedStrategy;

        const outcome = await runSingleVerificationTask({
          runId: opts.runId,
          repoRoot: opts.repoRoot,
          config: opts.config,
          router: opts.router,
          runStore: opts.runStore,
          coordinator: opts.coordinator,
          toolBus: opts.toolBus,
          units: [...opts.effectiveUnits],
          sandboxSession: sandbox,
          proxyClient: streaming.proxyClient,
          mode: modeToUse,
          targetBaseUrl: streaming.effectiveBaseUrl,
          agentId: task.agentId,
          agentName: task.agentName,
          finding,
          adHoc: finding
            ? undefined
            : {
                targetRef: verSpec?.targetRef ?? task.unitId,
                hypothesis: verSpec?.hypothesis ?? task.payload.prompt,
                expectedOutcome:
                  verSpec?.expectedOutcome ??
                  'Observe concrete security invariant violation with recorded proxy exchanges.',
              },
          control: opts.control,
          eventBus: opts.eventBus,
          onRequestInvestigation: (req) =>
            dispatchGate.requestInvestigation(task.agentId, req),
        });
        streaming.proxyClient = outcome.proxyClient ?? streaming.proxyClient;
        return {
          status: outcome.status,
          summary: outcome.summary,
        };
      }

      const unit = unitById.get(task.unitId);
      const symbolLabel = unit ? `${unit.unitId} (${unit.entry.symbol})` : task.unitId;
      let escalated = false;
      let escalationReason: string | undefined;

      const tools = opts.toolBus.getToolDefinitions(task.role, false);
      const session = await opts.router.spawnForRole(task.role, {
        signal: opts.control.signal,
        runId: opts.runId,
        agentId: task.agentId,
        systemPrompt: renderAuditorSystemPrompt({
          skills: task.payload.skills as SkillName[],
          targetContext: [
            `目标单元：${symbolLabel}`,
            ...(task.payload.extraContext ? [task.payload.extraContext] : []),
          ].join('\n'),
        }),
        allowedTools: tools.map((t) => t.name),
        tools,
        workspacePath: opts.repoRoot,
        workspaceMode: 'readonly',
      });

      try {
        const loopRes = await runAgentLoop({
          session,
          initialInput: task.payload.prompt,
          toolBus: opts.toolBus,
          toolContext: {
            repoRoot: opts.repoRoot,
            runStore: opts.runStore,
            units: [...opts.effectiveUnits],
            signals: [...opts.signals],
            dependencies: [...opts.dependencies],
            agentId: task.agentId,
            agentName: task.agentName,
            role: task.role,
            isRoot: false,
            router: opts.router,
            coordinator: opts.coordinator,
            onEscalate: (req) => {
              escalated = true;
              escalationReason = req.reason;
            },
            onRequestInvestigation: (req) =>
              dispatchGate.requestInvestigation(task.agentId, req),
            onRequestVerification: (req) =>
              dispatchGate.requestVerification(task.agentId, req),
            autoVerifyStaticConfirmed:
              dispatchCfg.enabled &&
              dispatchCfg.autoVerifyStaticConfirmed &&
              allowDynamicVerification,
            autoVerifyHighValueNeedsConfirmation:
              dispatchCfg.enabled &&
              dispatchCfg.autoVerifyHighValueNeedsConfirmation &&
              allowDynamicVerification,
            defaultVerificationStrategy,
          },
          router: opts.router,
          maxTurns: resolveMaxTurnsForRole(opts.config.budget, task.role, opts.mode),
          control: opts.control,
          maxBudgetUsd: opts.control.limitUsd,
          maxWallClockSec: opts.config.budget.maxWallClockSecPerAgent,
          submitGraceTurns: opts.config.budget.submitGraceTurns,
          retryConfig: () => opts.router.config.retry,
          eventBus: opts.eventBus,
          runId: opts.runId,
        });

        const followUpTasks: StoredTaskSpec[] = [];
        if (!opts.control.reason && escalated && task.payload.escalationKind) {
          const available = dispatchCfg.maxDynamicTasksPerRun == null
            ? Infinity
            : Math.max(0, dispatchCfg.maxDynamicTasksPerRun - opts.control.dynamicTasksDispatched);
          const enqueueEscalation = (child: StoredTaskSpec) => {
            if (followUpTasks.length < available) {
              followUpTasks.push(child);
              return;
            }
            opts.runStore.saveNeedsFollowUp({
              followUpId: child.taskId,
              kind: 'investigation',
              callerAgentId: task.agentId,
              targetRef: task.unitId,
              riskArea: child.agentName,
              hypothesis: escalationReason ?? 'Deep review requested',
              evidenceRefs: [],
              priority: 'high',
              reason: 'budget_limit',
              dedupeKey: child.taskId,
              createdAt: new Date().toISOString(),
            });
          };
          if (available > 0) escalatedUnits += 1;
          if (task.payload.escalationKind === 'triage_to_deep') {
            const reasonText = escalationReason ?? 'Suspected high-value logic/auth/concurrency flaw';
            if (available > 0) opts.eventBus.emit({
              runId: opts.runId,
              type: 'routing:escalated',
              unitId: task.unitId,
              reason: reasonText,
            });
            for (const spec of deepWorkerSpecs) {
              const escId = `${task.unitId}-${spec.name}-esc`;
              enqueueEscalation({
                taskId: escId,
                unitId: task.unitId,
                agentId: escId,
                agentName: `${spec.name}@${task.unitId}-esc`,
                role: 'auditor_deep',
                parentId: task.agentId,
                depth: task.depth + 1,
                priority: 'high',
                taskKind: 'investigation',
                payload: {
                  skills: [...spec.skills],
                  prompt: `${task.payload.prompt}\n\n[Escalated from sast_triage]: ${reasonText}`,
                },
              });
            }
          } else if (task.payload.escalationKind === 'sast_to_deep') {
            const reasonText = escalationReason ?? 'Requires deep SAST/SCA reasoning';
            const escId = `${task.unitId}-sast_sca_auditor-esc`;
            enqueueEscalation({
              taskId: escId,
              unitId: task.unitId,
              agentId: escId,
              agentName: `sast_sca_auditor@${task.unitId}-esc`,
              role: 'auditor_deep',
              parentId: task.agentId,
              depth: task.depth + 1,
              priority: 'high',
              taskKind: 'investigation',
              payload: {
                skills: [...SAST_SCA_SKILLS],
                prompt: `${task.payload.prompt}\n\n[Escalated from sast_triage]: ${reasonText}`,
              },
            });
          }
        }

        opts.control.recordDynamicDispatch(followUpTasks.length);
        return {
          status: loopRes.completed ? 'completed' : opts.control.reason ? 'stopped' : 'failed',
          summary: loopRes.completed ? undefined : (opts.control.reason ?? loopRes.error ?? loopRes.stopReason),
          followUpTasks,
        };
      } finally {
        await session.close();
      }
    });
  } finally {
    try {
      await streaming.sandbox?.teardown();
    } finally {
      await streaming.bootedTarget?.teardown();
    }
  }

  const workerUnits = new Map<string, string>();
  for (const t of opts.runStore.listTasks()) {
    workerUnits.set(t.agentId, t.unitId);
  }

  return {
    escalatedUnits,
    executedTasks: schedulerResult.executed,
    skippedCompletedTasks: schedulerResult.skippedCompleted,
    workerUnits,
    dispatchStats: dispatchGate.getStats(),
  };
}
