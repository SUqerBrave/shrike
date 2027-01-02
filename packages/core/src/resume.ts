import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ToolBus } from '@shrike/mcp-server';
import type { ModelRouter } from '@shrike/router';
import type { SandboxSession, TargetContainerSession } from '@shrike/sandbox';
import type { AuditUnit, Finding, RunMetadata, ShrikeConfig } from '@shrike/schema';
import { RunStore } from '@shrike/store';
import { AgentCoordinator } from './coordinator';
import type { ShrikeEventBus } from './events';
import { runPatchAndBlindReviewStage } from './patch-stage';
import { checkPreviousReport, finalizeReports, ledgerDelta, safeRunMetadata, writeReports } from './report-service';
import { RunControl } from './run-control';
import { continueRunLog } from './run-log';
import { reportExitCode, summarizeRun } from './run-result';
import { runVerifyStage } from './verify-stage';
import { runWorkerStage } from './worker-stage';

export function findLatestRunId(runsRoot: string): string | null {
  const absRoot = resolve(runsRoot);
  if (!existsSync(absRoot)) return null;
  const entries = readdirSync(absRoot)
    .map((name) => {
      const full = join(absRoot, name);
      try {
        const st = statSync(full);
        return st.isDirectory() && existsSync(join(full, 'state', 'sessions.db'))
          ? { name, mtimeMs: st.mtimeMs }
          : null;
      } catch {
        return null;
      }
    })
    .filter((x): x is { name: string; mtimeMs: number } => x !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries[0]?.name ?? null;
}

export interface ResumeAuditOptions {
  readonly runId: string;
  readonly runsDir?: string;
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly verifyMode?: 'auto' | 'dynamic' | 'static-only';
  readonly enablePatch?: boolean;
  readonly maxBudgetUsd?: number | null;
  readonly signal?: AbortSignal;
  readonly control?: RunControl;
  readonly sandboxFactory?: () => Promise<SandboxSession>;
  readonly targetBootRunner?: (opts: { runId: string; bootRoot: string }) => Promise<TargetContainerSession>;
  readonly eventBus?: ShrikeEventBus;
  readonly toolBus?: ToolBus;
}

export interface ResumeAuditResult {
  readonly runId: string;
  readonly runDir: string;
  readonly meta: RunMetadata;
  readonly findings: Finding[];
  readonly skippedAgents: number;
  readonly resumedWorkers: number;
  readonly exitCode: number;
  readonly patchSummary?: { approved: string[]; withheld: string[] };
}

export async function resumeAuditRun(opts: ResumeAuditOptions): Promise<ResumeAuditResult> {
  const runsRoot = resolve(opts.runsDir ?? opts.config.reporting.runsDir);
  const runStore = RunStore.openExisting(runsRoot, opts.runId);
  const eventBus = opts.eventBus ?? continueRunLog(runStore, opts.runId);
  const coordinator = new AgentCoordinator(runStore, { eventBus, runId: opts.runId });
  const toolBus = opts.toolBus ?? new ToolBus();
  let active: RunMetadata | undefined;
  let detachSpend: (() => void) | undefined;

  try {
    const stored = runStore.getRunMetadata(opts.runId);
    if (!stored) {
      throw new Error(`Run metadata missing for "${opts.runId}"`);
    }

    const meta = safeRunMetadata(stored);
    checkPreviousReport(runStore, opts.runId);
    const absTarget = meta.targets[0]!;
    const liveTargetUrl = meta.targets.find((t) => /^https?:\/\//i.test(t));

    const snap = runStore.loadAgentGraphSnapshot();
    const agents = snap?.agents ?? [];
    const hasTaskQueue = runStore.hasTaskQueue();
    const auditPlan = runStore.loadAuditPlan();
    const auditBrief = runStore.loadAuditBrief();
    const canRecoverWorkers = Boolean(hasTaskQueue && auditPlan && auditBrief);

    const legacyIncomplete =
      !agents.some((a) => a.agentId === 'root') ||
      agents.some((a) => a.status !== 'completed') ||
      Boolean(meta.workers?.unfinished.length) ||
      meta.status === 'running' ||
      meta.status === 'failed' ||
      meta.status === 'cancelled' ||
      meta.status === 'partial';

    // Legacy runs have no recoverable task plan. Never infer completion from missing tasks.
    if (!canRecoverWorkers && legacyIncomplete) {
      throw new Error(
        'Incomplete audit checkpoint. Original run preserved. Start a new audit to retry unfinished work.',
      );
    }

    const legacyLimit = (meta.configSnapshot?.effective as { maxBudgetUsd?: unknown } | undefined)?.maxBudgetUsd;
    const savedLimit = meta.maxBudgetUsd ?? (typeof legacyLimit === 'number' && legacyLimit > 0 ? legacyLimit : undefined);
    const effectiveBudget = opts.control?.limitUsd ?? opts.maxBudgetUsd ?? savedLimit ?? opts.config.budget.maxUsd;
    const control =
      opts.control ??
      new RunControl({
        limitUsd: effectiveBudget,
        external: opts.signal,
        initialSpentUsd: meta.spentUsd ?? 0,
      });

    detachSpend = control.bindAccounting(meta.spentUsd ?? 0, effectiveBudget, spentUsd => {
      if (!active) throw new Error('Cannot persist spend outside an active run');
      active = { ...active, spentUsd, updatedAt: new Date().toISOString() };
      runStore.saveRunMetadata(active);
    }, () => runStore.reserveLlmAttempt(opts.config.budget.maxLlmAttemptsPerRun));

    const completedAgents = agents.filter((a) => a.status === 'completed');
    const skippedAgents = completedAgents.length;
    coordinator.restoreCompleted(completedAgents);
    if (!coordinator.get('root')) {
      coordinator.register({
        agentId: 'root',
        name: 'Root Audit Coordinator',
        role: 'auditor_deep',
        status: 'running',
      });
    } else {
      coordinator.setStatus('root', 'running', 'Resuming run');
    }

    const unitsPath = join(runStore.runDir, 'static', 'call_chains.json');
    const fallbackUnits: AuditUnit[] = existsSync(unitsPath)
      ? (JSON.parse(readFileSync(unitsPath, 'utf8')) as AuditUnit[])
      : [];
    const effectiveUnits = auditPlan?.effectiveUnits ?? fallbackUnits;

    const verifyMode = opts.verifyMode ?? meta.verifyMode;
    const resumedMeta: RunMetadata = {
      ...meta,
      maxBudgetUsd: effectiveBudget,
      spentUsd: control.spentUsd,
      verifyMode,
      status: 'running',
      pauseReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    const priorCosts = opts.router.ledger.snapshot();
    active = resumedMeta;
    runStore.saveRunMetadata(resumedMeta);
    eventBus.emit({ runId: opts.runId, type: 'run:started', targetPath: absTarget, mode: meta.mode, verifyMode });

    let resumedWorkers = 0;
    if (canRecoverWorkers && auditPlan) {
      const tasks = runStore.listTasks();
      control.recordDynamicDispatch(tasks.filter(t => t.taskKind !== 'initial').length);
      const pendingTasks = tasks.filter((t) => t.status !== 'completed');
      if (pendingTasks.length > 0) {
        eventBus.emit({
          runId: opts.runId,
          type: 'stage:changed',
          stage: 'audit',
          detail: `Resuming ${pendingTasks.length} unfinished worker task(s)`,
        });
        const stageRes = await runWorkerStage({
          runId: opts.runId,
          repoRoot: absTarget,
          mode: meta.mode,
          verifyMode,
          config: opts.config,
          router: opts.router,
          runStore,
          coordinator,
          toolBus,
          control,
          eventBus,
          selectedUnits: auditPlan.selectedUnits,
          effectiveUnits: auditPlan.effectiveUnits,
          signals: auditPlan.signals,
          dependencies: auditPlan.dependencies,
          liveTargetUrl,
          sandboxFactory: opts.sandboxFactory,
          targetBootRunner: opts.targetBootRunner,
        });
        resumedWorkers = stageRes.executedTasks;
      }
      runStore.flushAgents();
    }

    const auditOutcome = summarizeRun(coordinator.list(), control.reason);
    const auditComplete = auditOutcome.status === 'completed';

    // Resume Stage 3.5 for any remaining StaticConfirmed / QueuedForPoC findings
    await runVerifyStage({
      runId: opts.runId,
      repoRoot: absTarget,
      verifyMode,
      auditComplete,
      config: opts.config,
      router: opts.router,
      runStore,
      coordinator,
      toolBus,
      units: effectiveUnits,
      control,
      eventBus,
      liveTargetUrl,
      sandboxFactory: opts.sandboxFactory,
      targetBootRunner: opts.targetBootRunner,
      sandboxPrefix: 'sb-resume',
    });

    // Resume Stage 4 if requested
    let patchSummary: { approved: string[]; withheld: string[] } | undefined;
    if (opts.enablePatch && summarizeRun(coordinator.list(), control.reason).status === 'completed') {
      eventBus.emit({ runId: opts.runId, type: 'stage:changed', stage: 'patch', detail: 'Continuing patch review' });
      patchSummary = await runPatchAndBlindReviewStage({
        runId: opts.runId,
        repoRoot: absTarget,
        config: opts.config,
        router: opts.router,
        runStore,
        coordinator,
        toolBus,
        units: effectiveUnits,
        eventBus,
        control,
      });
    }

    eventBus.emit({ runId: opts.runId, type: 'stage:changed', stage: 'report', detail: 'Writing reports' });
    const outcome = summarizeRun(coordinator.list(), control.reason);
    const completedMeta: RunMetadata = {
      ...resumedMeta,
      ...outcome,
      spentUsd: control.spentUsd,
      updatedAt: new Date().toISOString(),
    };
    const { findings: finalFindings, reportPaths, meta: enrichedMeta } = writeReports(
      runStore,
      completedMeta,
      {
        costLedger: ledgerDelta(priorCosts, opts.router.ledger.snapshot()),
        patchSummary,
      },
    );
    coordinator.setStatus(
      'root',
      outcome.status === 'completed' ? 'completed' : control.reason ? 'stopped' : 'failed',
      outcome.status,
    );
    runStore.flushAgents();
    finalizeReports(runStore, enrichedMeta);
    const exitCode = reportExitCode(enrichedMeta, finalFindings, opts.config.reporting.defaultFailOn);
    if (outcome.status === 'completed') {
      eventBus.emit({
        runId: opts.runId,
        type: 'run:completed',
        unitsAudited: auditPlan?.selectedUnits.length ?? 0,
        exitCode,
        reportPaths,
        activeFindings: finalFindings.filter((f) => f.state !== 'RuledOut').length,
      });
    } else {
      eventBus.emit({ runId: opts.runId, type: 'run:failed', status: outcome.status, exitCode, error: outcome.status });
    }

    return {
      runId: opts.runId,
      runDir: runStore.runDir,
      meta: enrichedMeta,
      findings: finalFindings,
      skippedAgents,
      resumedWorkers,
      exitCode,
      patchSummary,
    };
  } catch (err) {
    if (active) {
      coordinator.setStatus('root', 'failed', 'Resume failed');
      eventBus.emit({ runId: opts.runId, type: 'run:failed', status: 'failed', exitCode: 1, error: 'Resume failed' });
      runStore.saveRunMetadata({ ...active, status: 'failed', updatedAt: new Date().toISOString() });
    }
    throw err;
  } finally {
    detachSpend?.();
    runStore.close();
  }
}
