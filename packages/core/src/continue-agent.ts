import { join, resolve } from 'node:path';
import { ToolBus } from '@shrike/mcp-server';
import { renderAuditorSystemPrompt, type SkillName } from '@shrike/prompts';
import type { AgentHistoryEntry, AgentInputMessage, ModelRouter } from '@shrike/router';
import { DockerSandboxSession, ShrikeProxyClient, type SandboxSession } from '@shrike/sandbox';
import type { Finding, ModelRole, RunMetadata, ShrikeConfig } from '@shrike/schema';
import { RunStore } from '@shrike/store';
import { runAgentLoop, type AgentLoopResult } from './agent-loop';
import { AgentCoordinator, type AgentStatus } from './coordinator';
import type { ShrikeEventBus } from './events';
import { finalizeReports, ledgerDelta, safeRunMetadata, writeReports } from './report-service';
import { RunControl } from './run-control';
import { continueRunLog } from './run-log';
import { reportExitCode, summarizeRun } from './run-result';
import { buildVerifierSystemPrompt, ensureSharedSandboxEnv } from './verifier';

export interface ContinueAgentOptions {
  readonly runId: string;
  readonly agentId: string;
  readonly runsDir?: string;
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly extraTurns?: number;
  readonly prompt?: string;
  readonly maxBudgetUsd?: number | null;
  readonly maxWallClockSec?: number | null;
  readonly signal?: AbortSignal;
  readonly control?: RunControl;
  readonly eventBus?: ShrikeEventBus;
  readonly toolBus?: ToolBus;
  readonly skipFinalizeRoot?: boolean;
}

export interface ContinueAgentResult {
  readonly runId: string;
  readonly runDir: string;
  readonly agentId: string;
  readonly previousTurn: number;
  readonly finalTurn: number;
  readonly completed: boolean;
  readonly stopReason: AgentLoopResult['stopReason'];
  readonly error?: string;
  readonly findings: Finding[];
  readonly meta: RunMetadata;
  readonly exitCode: number;
}

export async function continueAgent(opts: ContinueAgentOptions): Promise<ContinueAgentResult> {
  const extraTurns = opts.extraTurns ?? 30;
  if (!Number.isInteger(extraTurns) || extraTurns <= 0) {
    throw new Error('extraTurns must be a positive integer');
  }

  const runsRoot = resolve(opts.runsDir ?? opts.config.reporting.runsDir);
  const runStore = RunStore.openExisting(runsRoot, opts.runId);
  const eventBus = opts.eventBus ?? continueRunLog(runStore, opts.runId);
  const coordinator = new AgentCoordinator(runStore, { eventBus, runId: opts.runId });
  const toolBus = opts.toolBus ?? new ToolBus();
  let detachSpend: (() => void) | undefined;
  let active: RunMetadata | undefined;

  try {
    const stored = runStore.getRunMetadata(opts.runId);
    if (!stored) {
      throw new Error(`Run metadata missing for "${opts.runId}"`);
    }
    const meta = safeRunMetadata(stored);
    const absTarget = meta.targets[0]!;
    const auditPlan = runStore.loadAuditPlan();
    if (!auditPlan) {
      throw new Error(`Audit plan missing for run "${opts.runId}". Cannot continue agent "${opts.agentId}".`);
    }

    const task = runStore.listTasks().find((t) => t.agentId === opts.agentId || t.taskId === opts.agentId);
    if (!task) {
      throw new Error(`Task for agent "${opts.agentId}" not found in run "${opts.runId}".`);
    }

    const checkpoint = runStore.loadAgentCheckpoint(task.agentId);
    if (!checkpoint || (!checkpoint.history.length && !checkpoint.pendingInput)) {
      throw new Error(
        `No conversation checkpoint found for agent "${task.agentId}". ` +
        `This agent either ran before checkpointing was enabled or used a runtime that does not export history. ` +
        `Use "shrike resume ${opts.runId}" to re-run unfinished workers.`,
      );
    }

    const snap = runStore.loadAgentGraphSnapshot();
    const existingAgents = snap?.agents ?? [];
    for (const a of existingAgents) {
      coordinator.register({
        agentId: a.agentId,
        parentId: a.parentId,
        depth: a.depth,
        name: a.name,
        role: a.role as ModelRole,
        status: a.status as AgentStatus,
        dispatchMeta: a.dispatchMeta,
      });
      if (a.summary) coordinator.setStatus(a.agentId, a.status as AgentStatus, a.summary);
    }
    if (!coordinator.get('root')) {
      coordinator.register({
        agentId: 'root',
        name: 'Root Audit Coordinator',
        role: 'auditor_deep',
        status: 'running',
      });
    }

    const existingFindings = runStore.listFindings();
    const unit = auditPlan.effectiveUnits.find((u) => u.unitId === task.unitId);
    const symbolLabel = unit ? `${unit.unitId} (${unit.entry.symbol})` : task.unitId;
    const tools = toolBus.getToolDefinitions(task.role, false);
    const systemPrompt =
      task.role === 'poc_verifier'
        ? buildVerifierSystemPrompt()
        : renderAuditorSystemPrompt({
            skills: task.payload.skills as SkillName[],
            targetContext: [
              `目标单元：${symbolLabel}`,
              ...(task.payload.extraContext ? [task.payload.extraContext] : []),
            ].join('\n'),
          });

    const session = await opts.router.spawnForRole(task.role, {
      signal: opts.control?.signal ?? opts.signal,
      runId: opts.runId,
      agentId: task.agentId,
      systemPrompt,
      allowedTools: tools.map((t) => t.name),
      tools,
      workspacePath: absTarget,
      workspaceMode: 'readonly',
    });

    if (!session.importHistory) {
      await session.close();
      throw new Error(
        `Runtime "${session.providerId}/${session.modelId}" does not support history import for turn-level continuation. ` +
        `Use "shrike resume ${opts.runId}" to re-run the task instead.`,
      );
    }

    const effectiveBudget = opts.control?.limitUsd ?? opts.maxBudgetUsd ?? meta.maxBudgetUsd ?? opts.config.budget.maxUsd;
    const control =
      opts.control ??
      new RunControl({
        limitUsd: effectiveBudget,
        external: opts.signal,
        initialSpentUsd: meta.spentUsd ?? 0,
      });

    const priorCosts = opts.router.ledger.snapshot();
    active = {
      ...meta,
      maxBudgetUsd: effectiveBudget,
      spentUsd: control.spentUsd,
      status: 'running',
      pauseReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    runStore.saveRunMetadata(active);
    detachSpend = control.bindAccounting(meta.spentUsd ?? 0, effectiveBudget, (spentUsd) => {
      if (!active) return;
      active = { ...active, spentUsd, updatedAt: new Date().toISOString() };
      runStore.saveRunMetadata(active);
    }, () => runStore.reserveLlmAttempt(opts.config.budget.maxLlmAttemptsPerRun));

    const existingSummary = existingFindings.length > 0
      ? `\n已提交的 finding（请勿重复提交）：${existingFindings.map((f) => `${f.id} (${f.title})`).join('; ')}`
      : '';
    const userNote = opts.prompt?.trim() ? `\n用户补充指示：${opts.prompt.trim()}` : '';
    const continueInstruction =
      `[SYSTEM] Continuing from turn ${checkpoint.turn} (previous stop reason: ${checkpoint.stopReason ?? 'incomplete'}). ` +
      `You have ${extraTurns} additional turn(s) up to turn ${checkpoint.turn + extraTurns}. ` +
      `Focus on finishing unverified leads, call submit_finding for confirmed issues, and finish with agent_finish.` +
      `${existingSummary}${userNote}`;

    if (!opts.skipFinalizeRoot) {
      coordinator.setStatus('root', 'running', `Continuing ${task.agentId}`);
    }
    coordinator.setStatus(task.agentId, 'running', `Continuing from turn ${checkpoint.turn}`);
    runStore.updateTaskStatus(task.taskId, 'running', { incrementAttempt: true });
    eventBus.emit({
      runId: opts.runId,
      type: 'stage:changed',
      stage: 'audit',
      detail: `Continuing ${task.agentId} from turn ${checkpoint.turn} (+${extraTurns} turns)`,
    });

    let initialHistory = checkpoint.history as readonly AgentHistoryEntry[];
    let initialPendingInput = checkpoint.pendingInput as AgentInputMessage | undefined;
    // Repair legacy/mid-turn-cancelled checkpoints where history ends on assistant tool_calls
    // without a paired pendingInput so OpenAI/Anthropic APIs accept the resumed turn.
    if (!initialPendingInput && initialHistory.length > 0) {
      const last = initialHistory[initialHistory.length - 1] as unknown as Record<string, unknown>;
      const rawCalls = Array.isArray(last.tool_calls)
        ? last.tool_calls
        : Array.isArray(last.toolCalls)
          ? last.toolCalls
          : [];
      if (last.role === 'assistant' && rawCalls.length > 0) {
        const stubResults = rawCalls.map((c, idx) => {
          const call = c as Record<string, unknown>;
          const fn = call.function as Record<string, unknown> | undefined;
          const id = typeof call.id === 'string' && call.id ? call.id : `call_${idx + 1}`;
          const name = typeof fn?.name === 'string' ? fn.name : typeof call.name === 'string' ? call.name : 'tool';
          return {
            toolCallId: id,
            name,
            content: '[SYSTEM] Previous turn was cancelled before this tool result was sent. Re-run if needed.',
          };
        });
        initialPendingInput =
          stubResults.length === 1
            ? { role: 'tool_result', ...stubResults[0]! }
            : { role: 'tool_results', results: stubResults };
      }
    }

    let sandboxSession: SandboxSession | undefined;
    let proxyClient: ShrikeProxyClient | undefined;
    if (task.role === 'poc_verifier') {
      try {
        sandboxSession = await DockerSandboxSession.start({
          runId: opts.runId,
          repoRoot: absTarget,
          workDir: join(runStore.runDir, 'verifications'),
          config: opts.config.sandbox,
        });
        await ensureSharedSandboxEnv(sandboxSession, opts.runId);
        const endpoint = await sandboxSession.getProxyEndpoint();
        if (endpoint) {
          proxyClient = new ShrikeProxyClient(endpoint.controlUrl);
          await proxyClient.waitUntilReady(5000);
        }
      } catch {
        // Proceed without sandbox if Docker is unavailable; tool calls will report clearly.
      }
    }

    let loopRes: AgentLoopResult;
    try {
      loopRes = await runAgentLoop({
        session,
        initialInput: task.payload.prompt,
        initialTurn: checkpoint.turn,
        initialHistory,
        initialPendingInput,
        continueInstruction,
        toolBus,
        toolContext: {
          repoRoot: absTarget,
          runStore,
          units: [...auditPlan.effectiveUnits],
          signals: [...auditPlan.signals],
          dependencies: [...auditPlan.dependencies],
          agentId: task.agentId,
          agentName: task.agentName,
          role: task.role,
          isRoot: false,
          router: opts.router,
          coordinator,
          sandboxSession,
          proxyClient,
        },
        router: opts.router,
        maxTurns: checkpoint.turn + extraTurns,
        control,
        maxBudgetUsd: control.limitUsd,
        maxWallClockSec: opts.maxWallClockSec ?? opts.config.budget.maxWallClockSecPerAgent,
        submitGraceTurns: opts.config.budget.submitGraceTurns,
        retryConfig: () => opts.router.config.retry,
        eventBus,
        runId: opts.runId,
      });
    } finally {
      await session.close();
      await sandboxSession?.teardown();
    }

    const nextAgentStatus = loopRes.completed ? 'completed' : control.reason ? 'stopped' : 'failed';
    const nextSummary = loopRes.completed ? undefined : (control.reason ?? loopRes.error ?? loopRes.stopReason);
    coordinator.setStatus(task.agentId, nextAgentStatus, nextSummary);
    runStore.updateTaskStatus(task.taskId, nextAgentStatus, { error: nextSummary });
    runStore.flushAgents();

    const outcome = summarizeRun(coordinator.list(), control.reason);
    const updatedMeta: RunMetadata = {
      ...active,
      ...outcome,
      llmAttempts: runStore.getLlmAttempts(),
      spentUsd: control.spentUsd,
      updatedAt: new Date().toISOString(),
    };
    if (opts.skipFinalizeRoot) {
      const currentFindings = runStore.listFindings();
      runStore.saveRunMetadata({ ...updatedMeta, status: 'running' });
      const exitCode = reportExitCode(updatedMeta, currentFindings, opts.config.reporting.defaultFailOn);
      return {
        runId: opts.runId,
        runDir: runStore.runDir,
        agentId: task.agentId,
        previousTurn: checkpoint.turn,
        finalTurn: loopRes.turns,
        completed: loopRes.completed,
        stopReason: loopRes.stopReason,
        error: loopRes.error,
        findings: currentFindings,
        meta: updatedMeta,
        exitCode,
      };
    }

    const { findings: finalFindings, meta: enrichedMeta } = writeReports(runStore, updatedMeta, {
      costLedger: ledgerDelta(priorCosts, opts.router.ledger.snapshot()),
    });
    coordinator.setStatus(
      'root',
      outcome.status === 'completed' ? 'completed' : control.reason ? 'stopped' : 'failed',
      outcome.status,
    );
    runStore.flushAgents();
    finalizeReports(runStore, enrichedMeta);
    const exitCode = reportExitCode(enrichedMeta, finalFindings, opts.config.reporting.defaultFailOn);

    return {
      runId: opts.runId,
      runDir: runStore.runDir,
      agentId: task.agentId,
      previousTurn: checkpoint.turn,
      finalTurn: loopRes.turns,
      completed: loopRes.completed,
      stopReason: loopRes.stopReason,
      error: loopRes.error,
      findings: finalFindings,
      meta: enrichedMeta,
      exitCode,
    };
  } finally {
    detachSpend?.();
    runStore.close();
  }
}
