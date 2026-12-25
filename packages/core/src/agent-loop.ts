import type { ToolBus, ToolContext } from '@shrike/mcp-server';
import type { AgentInputMessage, AgentSession, ModelRouter, ToolCallPayload } from '@shrike/router';

export interface AgentLoopOptions {
  readonly session: AgentSession;
  readonly initialInput: string;
  readonly toolBus: ToolBus;
  readonly toolContext: ToolContext;
  readonly router: ModelRouter;
  readonly maxTurns: number;
  readonly maxBudgetUsd?: number | null;
}

export interface AgentLoopResult {
  readonly turns: number;
  readonly completed: boolean;
  readonly finalText: string;
  readonly stopReason: 'completed_by_tool' | 'done_no_tools' | 'max_turns' | 'budget_exceeded' | 'error';
  readonly error?: string;
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentLoopResult> {
  let turns = 0;
  let finalText = '';
  let pendingInputs: AgentInputMessage[] = [{ role: 'user', content: opts.initialInput }];
  let warned80 = false;
  let warned95 = false;

  const billing = opts.router.config.providers[opts.session.providerId]?.billing ?? 'metered_usd';

  while (turns < opts.maxTurns) {
    turns += 1;

    // Budget guard (applies to metered_usd providers)
    if (opts.maxBudgetUsd && opts.maxBudgetUsd > 0) {
      const ratio = opts.router.ledger.getTotalUsd() / opts.maxBudgetUsd;
      if (ratio >= 1.0) {
        return {
          turns,
          completed: false,
          finalText,
          stopReason: 'budget_exceeded',
        };
      }
      if (ratio >= 0.95 && !warned95) {
        warned95 = true;
        pendingInputs.push({
          role: 'user',
          content: '[SYSTEM] Budget usage reached 95%. Wrap up immediately and call agent_finish.',
        });
      } else if (ratio >= 0.8 && !warned80) {
        warned80 = true;
        pendingInputs.push({
          role: 'user',
          content: '[SYSTEM] Budget usage reached 80%. Finalize current evidence and prepare to close out.',
        });
      }
    }

    if (turns === opts.maxTurns - 2 && opts.maxTurns > 4) {
      pendingInputs.push({
        role: 'user',
        content: `[SYSTEM] Only 3 turns remain (turn ${turns}/${opts.maxTurns}). Close remaining surfaces and call agent_finish.`,
      });
    }

    const inputToSend = pendingInputs.shift()!;
    opts.toolContext.runStore.appendMessage(opts.toolContext.agentId, inputToSend.role, inputToSend);

    const toolCalls: ToolCallPayload[] = [];
    let turnText = '';
    let turnError: string | undefined;

    for await (const ev of opts.session.send(inputToSend)) {
      if (ev.type === 'text_delta') {
        turnText += ev.payload.text;
      } else if (ev.type === 'tool_call') {
        toolCalls.push(ev.payload);
      } else if (ev.type === 'usage') {
        opts.router.ledger.record({
          providerId: opts.session.providerId,
          modelId: opts.session.modelId,
          role: opts.toolContext.role,
          billing,
          usage: ev.payload,
        });
      } else if (ev.type === 'error') {
        turnError = ev.payload.message;
      }
    }

    if (turnText) {
      finalText = turnText;
      opts.toolContext.runStore.appendMessage(opts.toolContext.agentId, 'assistant', { text: turnText });
    }

    if (turnError && toolCalls.length === 0) {
      return {
        turns,
        completed: false,
        finalText,
        stopReason: 'error',
        error: turnError,
      };
    }

    if (toolCalls.length === 0) {
      if (pendingInputs.length > 0) continue;
      return {
        turns,
        completed: true,
        finalText,
        stopReason: 'done_no_tools',
      };
    }

    let finishedByTool = false;
    for (const call of toolCalls) {
      if (call.repairError) {
        pendingInputs.push({
          role: 'tool_result',
          toolCallId: call.id,
          name: call.name,
          content: JSON.stringify({ success: false, error: call.repairError }),
        });
        continue;
      }
      const args = call.parsedArguments ?? {};
      const result = await opts.toolBus.invoke(opts.toolContext, call.name, args);
      opts.toolContext.runStore.appendMessage(opts.toolContext.agentId, 'tool_result', {
        toolCallId: call.id,
        name: call.name,
        result,
      });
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
      pendingInputs.push({
        role: 'tool_result',
        toolCallId: call.id,
        name: call.name,
        content: JSON.stringify(result),
      });
    }

    if (finishedByTool) {
      return {
        turns,
        completed: true,
        finalText,
        stopReason: 'completed_by_tool',
      };
    }
  }

  return {
    turns,
    completed: false,
    finalText,
    stopReason: 'max_turns',
  };
}
