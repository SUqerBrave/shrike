import {
  buildAutoBrief,
  collectRepoFileList,
  getChangedFiles,
  normalizeAndCapAuditUnits,
  parseSimpleBriefFile,
  synthesizeFallbackAuditUnits,
} from './audit-inputs';
export { synthesizeFallbackAuditUnits } from './audit-inputs';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ToolBus } from '@shrike/mcp-server';
import type { ModelRouter } from '@shrike/router';
import type { SandboxSession, TargetContainerSession } from '@shrike/sandbox';
import type { AuditBrief, Finding, FindingSeverity, RunMetadata, ShrikeConfig } from '@shrike/schema';
import { runStaticBaseline } from '@shrike/static-engine';
import { RunStore } from '@shrike/store';
import { AgentCoordinator } from './coordinator';
import { ShrikeEventBus } from './events';
import { runPatchAndBlindReviewStage } from './patch-stage';
import {
  REPORT_VERSION,
  captureGitRevision,
  finalizeReports,
  ledgerDelta,
  sanitizeConfigSnapshot,
  writeReports,
} from './report-service';
import { RunControl } from './run-control';
import { attachRunLog } from './run-log';
import { reportExitCode, runExitCode, summarizeRun } from './run-result';
import { runVerifyStage } from './verify-stage';
import { buildInitialWorkerTasks, runWorkerStage } from './worker-stage';

export interface AuditPipelineOptions {
  readonly targetPath: string;
  readonly signal?: AbortSignal;
  readonly control?: RunControl;
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly runId?: string;
  readonly runsDir?: string;
  readonly briefPath?: string;
  readonly entryFilter?: string;
  readonly scopeMode?: 'auto' | 'diff' | 'full';
  readonly diffBase?: string;
  readonly mode?: 'quick' | 'standard' | 'deep';
  readonly verifyMode?: 'auto' | 'dynamic' | 'static-only';
  readonly maxBudgetUsd?: number | null;
  readonly nonInteractive?: boolean;
  readonly failOn?: FindingSeverity;
  readonly formats?: readonly ('md' | 'json' | 'sarif')[];
  readonly toolBus?: ToolBus;
  readonly liveTargetUrl?: string;
  readonly sandboxFactory?: () => Promise<SandboxSession>;
  readonly targetBootRunner?: (opts: { runId: string; bootRoot: string }) => Promise<TargetContainerSession>;
  readonly enablePatch?: boolean;
  readonly forceDeep?: boolean;
  readonly eventBus?: ShrikeEventBus;
}

export interface AuditPipelineResult {
  readonly runId: string;
  readonly runDir: string;
  readonly exitCode: number;
  readonly meta: RunMetadata;
  readonly findings: Finding[];
  readonly unitsAudited: number;
  readonly reportPaths: Record<string, string>;
  readonly routingSummary?: {
    readonly deepUnits: number;
    readonly triageUnits: number;
    readonly escalatedUnits: number;
  };
}

export async function runAuditPipeline(opts: AuditPipelineOptions): Promise<AuditPipelineResult> {
  const absTarget = resolve(opts.targetPath);
  const runId =
    opts.runId ??
    `run-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${crypto.randomUUID().slice(0, 4)}`;
  const runsRoot = resolve(opts.runsDir ?? opts.config.reporting.runsDir);
  const runStore = new RunStore(runsRoot, runId);
  if (runStore.getRunMetadata(runId)) {
    runStore.close();
    throw new Error(`Run "${runId}" already exists. Choose a new run ID.`);
  }
  const eventBus = opts.eventBus ?? new ShrikeEventBus({ runId });
  const detachPersist = attachRunLog(runStore, eventBus, runId);
  const coordinator = new AgentCoordinator(runStore, { eventBus, runId });
  const toolBus = opts.toolBus ?? new ToolBus();

  const effectiveBudget = opts.control?.limitUsd ?? opts.maxBudgetUsd ?? opts.config.budget.maxUsd;
  const control = opts.control ?? new RunControl(effectiveBudget, opts.signal);
  const priorCosts = opts.router.ledger.snapshot();
  const mode = opts.mode ?? 'deep';
  const verifyMode = opts.verifyMode ?? opts.config.sandbox.verifyMode;
  const scopeMode = opts.scopeMode ?? 'auto';
  const failOn = opts.failOn ?? opts.config.reporting.defaultFailOn;
  const formats = opts.formats ?? opts.config.reporting.defaultFormats;
  const gitRevision = captureGitRevision(absTarget);
  const configSnapshot = sanitizeConfigSnapshot(opts.config, {
    mode,
    verifyMode,
    scopeMode,
    failOn,
    formats,
    maxBudgetUsd: effectiveBudget,
  });
  const now = new Date().toISOString();

  const meta: RunMetadata = {
    runId,
    targets: opts.liveTargetUrl ? [absTarget, opts.liveTargetUrl] : [absTarget],
    mode,
    verifyMode,
    scopeMode,
    status: 'running',
    formats: [...formats],
    maxBudgetUsd: effectiveBudget,
    nonInteractive: Boolean(opts.nonInteractive),
    failOn,
    reportVersion: REPORT_VERSION,
    ...(gitRevision ? { gitRevision } : {}),
    configSnapshot,
    spentUsd: control.spentUsd,
    createdAt: now,
    updatedAt: now,
  };
  let detachSpend: (() => void) | undefined;
  try {
    runStore.saveRunMetadata(meta);
    detachSpend = control.bindAccounting(0, effectiveBudget, spentUsd => {
      runStore.saveRunMetadata({ ...meta, spentUsd, updatedAt: new Date().toISOString() });
    }, () => runStore.reserveLlmAttempt(opts.config.budget.maxLlmAttemptsPerRun));
    eventBus.emit({
      runId,
      type: 'run:started',
      targetPath: absTarget,
      mode,
      verifyMode,
    });
    eventBus.emit({
      runId,
      type: 'stage:changed',
      stage: 'static',
      detail: 'Running tree-sitter indexer & static baseline',
    });
    control.signal.throwIfAborted();

    // Stage 0: Deterministic static baseline & cross-file call-chain slicing
    const baseline = await runStaticBaseline({
      targetPath: absTarget,
      config: opts.config.staticEngine,
      outputDir: join(runStore.runDir, 'static'),
      onProgress: (detail) =>
        eventBus.emit({
          runId,
          type: 'stage:changed',
          stage: 'static',
          detail,
        }),
    });

    control.signal.throwIfAborted();
    const repoFiles = collectRepoFileList(absTarget);
    let selectedUnits = baseline.units;
    let changedFiles: Set<string> | null = null;
    if (opts.entryFilter) {
      const needle = opts.entryFilter.toLowerCase();
      selectedUnits = selectedUnits.filter(
        (u) =>
          u.unitId.toLowerCase() === needle ||
          u.entry.symbol.toLowerCase().includes(needle) ||
          u.entry.file.toLowerCase().includes(needle) ||
          u.sinks.some((s) => `${s.file}:${s.symbol}`.toLowerCase().includes(needle)),
      );
    } else if (scopeMode === 'diff') {
      changedFiles = await getChangedFiles(absTarget, opts.diffBase);
      if (changedFiles) {
        selectedUnits = selectedUnits.filter(
          (u) =>
            changedFiles!.has(u.entry.file) ||
            u.callees.some((c) => changedFiles!.has(c.file)) ||
            u.sinks.some((s) => changedFiles!.has(s.file)),
        );
      }
    }

    let effectiveUnits = baseline.units;
    if (selectedUnits.length === 0 && !opts.entryFilter) {
      const candidateFiles =
        scopeMode === 'diff' && changedFiles
          ? repoFiles.filter((f) => changedFiles!.has(f))
          : repoFiles;
      const fallbackUnits = synthesizeFallbackAuditUnits(absTarget, candidateFiles, baseline.signals);
      if (fallbackUnits.length > 0) {
        selectedUnits = fallbackUnits;
        const byId = new Map(baseline.units.map((unit) => [unit.unitId, unit]));
        for (const unit of fallbackUnits) byId.set(unit.unitId, unit);
        effectiveUnits = [...byId.values()];
        eventBus.emit({
          runId,
          type: 'stage:changed',
          stage: 'static',
          detail: `No indexed routes matched the audit scope; synthesized ${fallbackUnits.length} module exploration unit(s) (${fallbackUnits.map((u) => u.unitId).join(', ')})`,
        });
      }
    }

    const normalized = normalizeAndCapAuditUnits(selectedUnits, {
      maxUnits: opts.config.dispatch.maxAuditUnits,
      preserveTestUnits: Boolean(opts.entryFilter),
    });
    if (normalized.grouped || normalized.droppedTestUnits > 0) {
      selectedUnits = normalized.units;
      effectiveUnits = normalized.units;
      const parts: string[] = [];
      if (normalized.grouped) {
        parts.push(
          `Grouped ${normalized.originalCount} route unit(s) into ${normalized.units.length} module/file unit(s) (${opts.config.dispatch.maxAuditUnits == null ? "file batches" : `maxAuditUnits=${opts.config.dispatch.maxAuditUnits}`})`,
        );
      }
      if (normalized.droppedTestUnits > 0) {
        parts.push(`dropped ${normalized.droppedTestUnits} test unit(s)`);
      }
      eventBus.emit({
        runId,
        type: 'stage:changed',
        stage: 'static',
        detail: parts.join('; '),
      });
    } else if (selectedUnits.length > 0) {
      selectedUnits = normalized.units;
      const byId = new Map(effectiveUnits.map((u) => [u.unitId, u]));
      for (const unit of normalized.units) byId.set(unit.unitId, unit);
      effectiveUnits = [...byId.values()];
    }

    // Stage 1: AuditBrief + persist recoverable audit plan
    eventBus.emit({
      runId,
      type: 'stage:changed',
      stage: 'brief',
      detail: `Preparing AuditBrief for ${selectedUnits.length} unit(s)`,
    });
    let brief: AuditBrief;
    if (opts.briefPath && existsSync(resolve(opts.briefPath))) {
      const absBrief = resolve(opts.briefPath);
      brief = parseSimpleBriefFile(absBrief, selectedUnits);
      runStore.saveAuditBrief(brief, readFileSync(absBrief, 'utf8'));
    } else {
      const auto = buildAutoBrief(absTarget, selectedUnits);
      brief = auto.brief;
      runStore.saveAuditBrief(brief, auto.markdown);
    }
    runStore.saveAuditPlan({
      selectedUnits,
      effectiveUnits,
      repoFiles,
      signals: baseline.signals,
      dependencies: baseline.dependencies,
      forceDeep: opts.forceDeep,
    });

    // Register Root coordinator node
    coordinator.register({
      agentId: 'root',
      name: 'Root Audit Coordinator',
      role: 'auditor_deep',
      status: 'running',
    });

    // Stage 2: Tiered routing & persistent task queue execution
    const initialPlan = buildInitialWorkerTasks({
      runId,
      mode,
      brief,
      selectedUnits,
      signals: baseline.signals,
      dependencies: baseline.dependencies,
      repoFiles,
      forceDeep: opts.forceDeep,
      eventBus,
    });

    eventBus.emit({
      runId,
      type: 'stage:changed',
      stage: 'audit',
      detail: `Auditing ${selectedUnits.length} unit(s) in ${mode} mode · ${initialPlan.tasks.length} initial tasks · concurrency ${opts.config.budget.maxConcurrentAgents}`,
    });

    const workerResult = await runWorkerStage({
      runId,
      repoRoot: absTarget,
      mode,
      verifyMode,
      config: opts.config,
      router: opts.router,
      runStore,
      coordinator,
      toolBus,
      control,
      eventBus,
      selectedUnits,
      effectiveUnits,
      signals: baseline.signals,
      dependencies: baseline.dependencies,
      initialTasks: initialPlan.tasks,
      liveTargetUrl: opts.liveTargetUrl,
      sandboxFactory: opts.sandboxFactory,
      targetBootRunner: opts.targetBootRunner,
    });

    runStore.flushAgents();
    const auditOutcome = summarizeRun(coordinator.list(), control.reason);
    const auditComplete = auditOutcome.status === 'completed';
    const incompleteUnits = new Set(
      auditOutcome.workers.unfinished.map((id) => workerResult.workerUnits.get(id)),
    );
    const unitsAudited = selectedUnits.filter((unit) => !incompleteUnits.has(unit.unitId)).length;

    // Stage 3.5: Static-only promotion or dynamic PoC verification
    await runVerifyStage({
      runId,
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
      liveTargetUrl: opts.liveTargetUrl,
      sandboxFactory: opts.sandboxFactory,
      targetBootRunner: opts.targetBootRunner,
    });

    // Stage 4: Isolated Git Worktree patch authoring + independent blind review
    let patchSummary;
    if (opts.enablePatch && summarizeRun(coordinator.list(), control.reason).status === 'completed') {
      eventBus.emit({
        runId,
        type: 'stage:changed',
        stage: 'patch',
        detail: 'Authoring & blind-reviewing patches in isolated worktrees',
      });
      patchSummary = await runPatchAndBlindReviewStage({
        runId,
        repoRoot: absTarget,
        config: opts.config,
        router: opts.router,
        runStore,
        coordinator,
        toolBus,
        units: effectiveUnits,
        control,
        eventBus,
      });
    }

    eventBus.emit({ runId, type: 'stage:changed', stage: 'report', detail: 'Writing reports' });
    const outcome = summarizeRun(coordinator.list(), control.reason);
    const completedMeta: RunMetadata = {
      ...meta,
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
        gitRevision,
        configSnapshot,
      },
      true,
    );
    const { status, workers } = outcome;
    const summary = `${status}: ${workers.completed}/${workers.total} workers completed`;
    coordinator.setStatus(
      'root',
      status === 'completed' ? 'completed' : control.reason ? 'stopped' : 'failed',
      summary,
    );
    runStore.flushAgents();
    finalizeReports(runStore, enrichedMeta);

    const activeFindings = finalFindings.filter((f) => f.state !== 'RuledOut');
    const exitCode = reportExitCode(enrichedMeta, finalFindings, failOn);
    if (status !== 'completed') {
      eventBus.emit({ runId, type: 'run:failed', status, exitCode, error: summary });
    } else {
      eventBus.emit({
        runId,
        type: 'run:completed',
        unitsAudited,
        activeFindings: activeFindings.length,
        exitCode,
        reportPaths,
      });
    }

    return {
      runId,
      runDir: runStore.runDir,
      exitCode,
      meta: enrichedMeta,
      findings: finalFindings,
      unitsAudited,
      reportPaths,
      routingSummary: {
        deepUnits: initialPlan.deepUnits,
        triageUnits: initialPlan.triageUnits,
        escalatedUnits: workerResult.escalatedUnits,
      },
    };
  } catch (err) {
    if (control.reason && err === control.signal.reason) {
      const outcome = summarizeRun(coordinator.list(), control.reason);
      const stoppedMeta: RunMetadata = {
        ...meta,
        ...outcome,
        spentUsd: control.spentUsd,
        updatedAt: new Date().toISOString(),
      };
      runStore.saveRunMetadata(stoppedMeta);
      const exitCode = runExitCode(outcome.status, false);
      eventBus.emit({
        runId,
        type: 'run:failed',
        status: control.reason === 'cancelled' ? 'cancelled' : 'paused',
        exitCode,
        error: control.reason,
      });
      return {
        runId,
        runDir: runStore.runDir,
        meta: stoppedMeta,
        exitCode,
        unitsAudited: 0,
        findings: [],
        reportPaths: {},
      };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    coordinator.setStatus('root', 'failed', errMsg.slice(0, 140));
    eventBus.emit({
      runId,
      type: 'run:failed',
      error: errMsg,
    });
    runStore.saveRunMetadata({
      ...meta,
      status: 'failed',
      spentUsd: control.spentUsd,
      updatedAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    detachSpend?.();
    detachPersist();
    runStore.close();
  }
}
