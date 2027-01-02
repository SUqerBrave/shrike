import type { ToolBus, ToolContext } from '@shrike/mcp-server';
import { TurnRecovery, type AgentHistoryEntry, type AgentInputMessage, type AgentSession, type ModelRouter } from '@shrike/router';
import type { Finding, RetryConfig } from '@shrike/schema';
import type { RunControl } from './run-control';
import type { ShrikeEventBus } from './events';

export interface AgentLoopOptions {
  readonly session: AgentSession;
  readonly initialInput: string;
  readonly toolBus: ToolBus;
  readonly toolContext: ToolContext;
  readonly router: ModelRouter;
  readonly maxTurns: number;
  readonly maxBudgetUsd?: number | null;
  readonly maxWallClockSec?: number | null;
  readonly submitGraceTurns?: number;
  readonly maxTransientTurnRetries?: number;
  readonly retryBackoffBaseMs?: number;
  readonly retryBackoffMaxMs?: number;
  readonly retryMaxWaitMs?: number;
  readonly retryConfig?: () => RetryConfig;
  readonly retryRandom?: () => number;
  readonly signal?: AbortSignal;
  readonly control?: RunControl;
  readonly eventBus?: ShrikeEventBus;
  readonly runId?: string;
  readonly initialTurn?: number;
  readonly initialHistory?: readonly AgentHistoryEntry[];
  readonly initialPendingInput?: AgentInputMessage;
  readonly continueInstruction?: string;
}

export interface AgentLoopResult {
  readonly turns: number;
  readonly completed: boolean;
  readonly finalText: string;
  readonly stopReason:
    | 'completed_by_tool'
    | 'done_no_tools'
    | 'max_turns'
    | 'budget_exceeded'
    | 'wall_clock_exceeded'
    | 'aborted'
    | 'error';
  readonly error?: string;
}

const SUBMISSION_TOOLS = new Set([
  'submit_finding',
  'submit_dependency_finding',
  'submit_verification_result',
  'submit_patch_review',
]);

function summarizeToolArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (parts.length >= 3) break;
    let raw: string;
    if (typeof v === 'string') {
      raw = v.replace(/\s+/g, ' ').trim();
    } else if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') {
      raw = String(v);
    } else {
      try {
        raw = JSON.stringify(v);
      } catch {
        raw = String(v);
      }
    }
    if (raw.length > 48) raw = `${raw.slice(0, 47)}…`;
    parts.push(`${k}=${raw}`);
  }
  const joined = parts.join(' ');
  return joined.length > 140 ? `${joined.slice(0, 139)}…` : joined;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentLoopResult> {
  const signal = opts.control?.signal ?? opts.signal;
  let turns = opts.initialTurn ?? 0;
  let finalText = '';
  const pendingInputs: AgentInputMessage[] = [];
  if (opts.initialHistory && opts.initialHistory.length > 0 && opts.session.importHistory) {
    opts.session.importHistory(opts.initialHistory);
  }
  if (opts.initialPendingInput) {
    const instr = opts.continueInstruction?.trim();
    if (instr && opts.initialPendingInput.role === 'tool_result') {
      pendingInputs.push({
        ...opts.initialPendingInput,
        content: `${opts.initialPendingInput.content}\n\n${instr}`,
      });
    } else if (instr && opts.initialPendingInput.role === 'tool_results' && opts.initialPendingInput.results.length > 0) {
      const results = [...opts.initialPendingInput.results];
      const last = results[results.length - 1]!;
      results[results.length - 1] = { ...last, content: `${last.content}\n\n${instr}` };
      pendingInputs.push({ role: 'tool_results', results });
    } else {
      pendingInputs.push(opts.initialPendingInput);
      if (instr) pendingInputs.push({ role: 'user', content: instr });
    }
  } else {
    pendingInputs.push({ role: 'user', content: opts.continueInstruction ?? opts.initialInput });
  }
  let warned80 = false;
  let warned95 = false;
  let warnedTurns = false;
  let warnedFinalTurn = false;
  let warnedWall70 = false;
  let warnedWall88 = false;
  let wallGraceGranted = false;
  let effectiveMaxTurns = opts.maxTurns;
  let graceUsed = 0;
  const maxGrace = opts.submitGraceTurns ?? 2;
  const complete = (stopReason: 'done_no_tools' | 'completed_by_tool'): AgentLoopResult => {
    opts.toolContext.runStore.deleteAgentCheckpoint(opts.toolContext.agentId);
    return { turns, completed: true, finalText, stopReason };
  };
  const persistCheckpoint = (stopReason?: string) => {
    try {
      const history = opts.session.exportHistory?.();
      if (!history?.length && stopReason !== 'quota_wait') return;
      opts.toolContext.runStore.saveAgentCheckpoint({
        agentId: opts.toolContext.agentId,
        turn: turns,
        stopReason,
        history: [...(history ?? [])],
        pendingInput: pendingInputs[0],
      });
    } catch {
      if (stopReason === 'quota_wait') {
        opts.eventBus?.emit({
          runId: opts.runId, type: 'agent:text', agentId: opts.toolContext.agentId,
          text: '额度等待前无法写入检查点。当前会话仍保留在内存中，请保持进程运行。',
        });
      }
    }
  };
  const recordResponse = (session: AgentSession, status: number, headers: Headers) => {
    const readCount = (key: string) => {
      const value = headers.get(`x-ratelimit-${key}-requests`) ?? headers.get(`anthropic-ratelimit-requests-${key}`);
      return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
    };
    opts.eventBus?.emit({
      runId: opts.runId,
      type: 'provider:response',
      providerId: session.providerId,
      modelId: session.modelId,
      status,
      remainingRequests: readCount('remaining'),
      requestLimit: readCount('limit'),
    });
  };
  const loopStartedMs = Date.now();
  const turnWarnThreshold = Math.max(3, Math.ceil(opts.maxTurns * 0.25));
  let lastStreamTextMs = 0;
  let lastStreamReasoningMs = 0;
  const STREAM_THROTTLE_MS = 120;
  const beforeAttempt = opts.control?.tryStartLlmAttempt.bind(opts.control) ?? opts.toolContext.beforeLlmAttempt;
  const toolContext = { ...opts.toolContext, beforeLlmAttempt: beforeAttempt };
  const recovery = new TurnRecovery({
    session: opts.session,
    signal,
    beforeAttempt,
    retryConfig: opts.retryConfig,
    maxTransientTurnRetries: opts.maxTransientTurnRetries,
    retryBackoffBaseMs: opts.retryBackoffBaseMs,
    retryBackoffMaxMs: opts.retryBackoffMaxMs,
    retryMaxWaitMs: opts.retryMaxWaitMs,
    retryRandom: opts.retryRandom,
    deadlineMs: opts.maxWallClockSec && opts.maxWallClockSec > 0
      ? loopStartedMs + opts.maxWallClockSec * 1000
      : undefined,
    onResponse: recordResponse,
    onQuotaWait: ({ group, until }) => {
      persistCheckpoint('quota_wait');
      opts.eventBus?.emit({
        type: 'provider:quota', runId: opts.runId, agentId: opts.toolContext.agentId, group, until,
      });
    },
    onTextDelta: (accumulated) => {
      const now = Date.now();
      if (now - lastStreamTextMs < STREAM_THROTTLE_MS) return;
      lastStreamTextMs = now;
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'agent:text',
        kind: 'text',
        streaming: true,
        agentId: opts.toolContext.agentId,
        text: accumulated.slice(0, 4000),
      });
    },
    onReasoningDelta: (accumulated) => {
      const now = Date.now();
      if (now - lastStreamReasoningMs < STREAM_THROTTLE_MS) return;
      lastStreamReasoningMs = now;
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'agent:text',
        kind: 'reasoning',
        streaming: true,
        agentId: opts.toolContext.agentId,
        text: accumulated.slice(0, 2500),
      });
    },
    onUsage: (session, usage) => {
      const billing = opts.router.config.providers[session.providerId]?.billing ?? 'metered_usd';
      if (billing === 'metered_usd') opts.control?.charge(usage.estimatedUsd ?? 0);
      opts.router.ledger.record({
        providerId: session.providerId,
        modelId: session.modelId,
        role: opts.toolContext.role,
        billing,
        usage,
      });
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'usage:updated',
        agentId: opts.toolContext.agentId,
        role: opts.toolContext.role,
        providerId: session.providerId,
        modelId: session.modelId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        estimatedUsd: usage.estimatedUsd ?? 0,
        totalUsd: opts.control?.spentUsd ?? opts.router.ledger.getTotalUsd(),
      });
    },
    onNotice: (text, retryAttempt) => {
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'agent:text',
        retryAttempt,
        agentId: opts.toolContext.agentId,
        text,
      });
    },
    onModelChanged: () => {
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'agent:turn',
        agentId: opts.toolContext.agentId,
        turn: Math.max(1, turns),
        maxTurns: effectiveMaxTurns,
        providerId: opts.session.providerId,
        modelId: opts.session.modelId,
      });
    },
  });

  const stopped = (): AgentLoopResult => {
    const stopReason = opts.control?.reason === 'budget_exceeded' ? 'budget_exceeded' : 'aborted';
    persistCheckpoint(stopReason);
    return { turns, completed: false, finalText, stopReason };
  };
  while (turns < effectiveMaxTurns) {
    if (signal?.aborted) return stopped();
    if (
      opts.maxWallClockSec &&
      opts.maxWallClockSec > 0 &&
      Date.now() - loopStartedMs >= opts.maxWallClockSec * 1000
    ) {
      if (turns > 0 && !wallGraceGranted && pendingInputs.length > 0) {
        wallGraceGranted = true;
        const notice =
          '[SYSTEM] Wall-clock limit reached. This is your FINAL grace turn — do NOT run new exploration. Immediately call submit_finding / submit_verification_result for confirmed work, then call agent_finish.';
        const next = pendingInputs[0]!;
        if (next.role === 'user') {
          pendingInputs[0] = { ...next, content: `${next.content}\n\n${notice}` };
        } else if (next.role === 'tool_result') {
          pendingInputs[0] = { ...next, content: `${next.content}\n\n${notice}` };
        } else if (next.role === 'tool_results' && next.results.length > 0) {
          const results = [...next.results];
          const last = results[results.length - 1]!;
          results[results.length - 1] = { ...last, content: `${last.content}\n\n${notice}` };
          pendingInputs[0] = { role: 'tool_results', results };
        }
      } else {
        persistCheckpoint('wall_clock_exceeded');
        return {
          turns,
          completed: false,
          finalText,
          stopReason: 'wall_clock_exceeded',
        };
      }
    }

    await recovery.restorePrimary();
    turns += 1;
    opts.eventBus?.emit({
      runId: opts.runId,
      type: 'agent:turn',
      agentId: opts.toolContext.agentId,
      turn: turns,
      maxTurns: effectiveMaxTurns,
      providerId: opts.session.providerId,
      modelId: opts.session.modelId,
    });
    const notices: string[] = [];

    // Budget guard (applies to metered_usd providers); warnings ride inline instead of burning a turn
    if (opts.maxBudgetUsd && opts.maxBudgetUsd > 0) {
      const ratio = (opts.control?.spentUsd ?? opts.router.ledger.getTotalUsd()) / opts.maxBudgetUsd;
      if (ratio >= 1.0) {
        persistCheckpoint('budget_exceeded');
        return {
          turns,
          completed: false,
          finalText,
          stopReason: 'budget_exceeded',
        };
      }
      if (ratio >= 0.95 && !warned95) {
        warned95 = true;
        notices.push('[SYSTEM] Budget usage reached 95%. Wrap up immediately and call agent_finish.');
      } else if (ratio >= 0.8 && !warned80) {
        warned80 = true;
        notices.push('[SYSTEM] Budget usage reached 80%. Finalize current evidence and prepare to close out.');
      }
    }

    // Keep the input available for checkpointing until the runtime accepts the turn.
    const inputToSend = pendingInputs[0]!;
    opts.toolContext.runStore.appendMessage(opts.toolContext.agentId, inputToSend.role, inputToSend);

    const recoveredTurn = await recovery.run(inputToSend);
    if (signal?.aborted) return stopped();
    if (recoveredTurn.wallClockExceeded) {
      persistCheckpoint('wall_clock_exceeded');
      return { turns, completed: false, finalText, stopReason: 'wall_clock_exceeded' };
    }
    if (recoveredTurn.aborted) {
      persistCheckpoint('aborted');
      return {
        turns,
        completed: false,
        finalText,
        stopReason: 'aborted',
        error: recoveredTurn.error ?? 'cancelled',
      };
    }
    const toolCalls = recoveredTurn.toolCalls;
    const turnText = recoveredTurn.text;
    const turnReasoning = recoveredTurn.reasoning?.trim();
    const turnError = recoveredTurn.error;

    if (turnReasoning) {
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'agent:text',
        kind: 'reasoning',
        agentId: opts.toolContext.agentId,
        text: turnReasoning.slice(0, 2500),
      });
    }

    if (turnText) {
      finalText = turnText;
      opts.toolContext.runStore.appendMessage(opts.toolContext.agentId, 'assistant', { text: turnText });
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'agent:text',
        agentId: opts.toolContext.agentId,
        text: turnText.slice(0, 4000),
      });
    }

    if (turnError) {
      persistCheckpoint('error');
      return {
        turns,
        completed: false,
        finalText,
        stopReason: 'error',
        error: turnError,
      };
    }

    pendingInputs.shift();
    if (toolCalls.length === 0) {
      if (pendingInputs.length > 0) continue;
      return complete('done_no_tools');
    }

    let finishedByTool = false;
    let hadFailedSubmission = false;
    const turnResults: Array<{ toolCallId: string; name: string; content: string }> = [];
    for (const call of toolCalls) {
      if (signal?.aborted) return stopped();
      if (call.repairError) {
        if (SUBMISSION_TOOLS.has(call.name)) {
          hadFailedSubmission = true;
        }
        turnResults.push({
          toolCallId: call.id,
          name: call.name,
          content: JSON.stringify({ success: false, error: call.repairError }),
        });
        continue;
      }
      const args = call.parsedArguments ?? {};
      const argsSummary = summarizeToolArgs(args);
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'tool:call',
        agentId: opts.toolContext.agentId,
        toolName: call.name,
        callId: call.id,
        ...(argsSummary ? { argsSummary } : {}),
      });
      const result = await opts.toolBus.invoke(toolContext, call.name, args);
      opts.toolContext.runStore.appendMessage(opts.toolContext.agentId, 'tool_result', {
        toolCallId: call.id,
        name: call.name,
        result,
      });
      const resultSummary =
        typeof result.error === 'string'
          ? result.error.slice(0, 140)
          : typeof result.summary === 'string'
            ? result.summary.slice(0, 140)
            : typeof result.exitCode === 'number'
              ? `exit=${result.exitCode}`
              : undefined;
      opts.eventBus?.emit({
        runId: opts.runId,
        type: 'tool:result',
        agentId: opts.toolContext.agentId,
        toolName: call.name,
        success: result.success === true,
        ...(resultSummary ? { summary: resultSummary } : {}),
      });
      if (
        (call.name === 'submit_finding' || call.name === 'submit_dependency_finding') &&
        result.success === true &&
        result.duplicate !== true
      ) {
        const saved = typeof result.findingId === 'string'
          ? opts.toolContext.runStore.getFinding(result.findingId)
          : result.finding as Finding | undefined;
        if (saved) {
          opts.eventBus?.emit({
            runId: opts.runId,
            type: 'finding:saved',
            agentId: opts.toolContext.agentId,
            findingId: saved.id,
            title: saved.title,
            severity: saved.severity,
            category: saved.category,
            state: saved.state,
          });
        }
      }
      if (SUBMISSION_TOOLS.has(call.name) && result.success !== true) {
        hadFailedSubmission = true;
      }
      if (
        (call.name === 'agent_finish' ||
          call.name === 'finish_audit' ||
          call.name === 'submit_verification_result' ||
          call.name === 'submit_patch_review' ||
          call.name === 'escalate_to_deep') &&
        result.success === true &&
        result.completed === true
      ) {
        finishedByTool = true;
      }
      turnResults.push({
        toolCallId: call.id,
        name: call.name,
        content: JSON.stringify(result),
      });
    }

    if (!finishedByTool && turns >= effectiveMaxTurns && hadFailedSubmission && graceUsed < maxGrace) {
      graceUsed += 1;
      effectiveMaxTurns += 1;
      notices.push(
        `[SYSTEM] Grace turn granted (${graceUsed}/${maxGrace}): fix the validation/Fact Guard error above and re-submit immediately.`,
      );
    }

    const remaining = effectiveMaxTurns - turns;
    if (!finishedByTool && opts.maxTurns > 4) {
      if (remaining === 1 && !warnedFinalTurn) {
        warnedFinalTurn = true;
        notices.push(
          `[SYSTEM] Final turn remaining (${turns}/${effectiveMaxTurns}). Call submit_finding or agent_finish now.`,
        );
      } else if (remaining > 1 && remaining <= turnWarnThreshold && !warnedTurns) {
        warnedTurns = true;
        notices.push(
          `[SYSTEM] ${remaining} turn(s) remaining (${turns}/${effectiveMaxTurns}). Submit validated findings via submit_finding and finish with agent_finish.`,
        );
      }
    }

    if (!finishedByTool && opts.maxWallClockSec && opts.maxWallClockSec > 0) {
      const elapsedSec = (Date.now() - loopStartedMs) / 1000;
      const wallRatio = elapsedSec / opts.maxWallClockSec;
      if (wallRatio >= 0.88 && !warnedWall88) {
        warnedWall88 = true;
        notices.push(
          `[SYSTEM] URGENT: Wall-clock budget reached ${Math.round(wallRatio * 100)}% (${Math.round(elapsedSec)}s/${opts.maxWallClockSec}s). STOP reading new files immediately! Call submit_finding for every confirmed issue right now, then call agent_finish.`,
        );
      } else if (wallRatio >= 0.70 && !warnedWall70) {
        warnedWall70 = true;
        notices.push(
          `[SYSTEM] Wall-clock budget reached ${Math.round(wallRatio * 100)}% (${Math.round(elapsedSec)}s/${opts.maxWallClockSec}s). Begin wrapping up: call submit_finding for confirmed issues now instead of exploring new files.`,
        );
      }
    }

    if (notices.length > 0 && turnResults.length > 0) {
      const lastIdx = turnResults.length - 1;
      const last = turnResults[lastIdx]!;
      turnResults[lastIdx] = {
        ...last,
        content: `${last.content}\n\n${notices.join('\n')}`,
      };
    }

    if (turnResults.length === 1) {
      const only = turnResults[0]!;
      pendingInputs.push({
        role: 'tool_result',
        toolCallId: only.toolCallId,
        name: only.name,
        content: only.content,
      });
    } else if (turnResults.length > 1) {
      pendingInputs.push({
        role: 'tool_results',
        results: turnResults,
      });
    }

    if (finishedByTool) return complete('completed_by_tool');
    persistCheckpoint();
  }

  persistCheckpoint('max_turns');
  return {
    turns,
    completed: false,
    finalText,
    stopReason: 'max_turns',
  };
}
