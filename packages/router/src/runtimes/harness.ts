import type { ProviderConfig } from '@shrike/schema';
import type {
  AgentInputMessage,
  AgentRuntime,
  AgentSession,
  AgentTurnEvent,
  HealthCheckResult,
  SessionSpec,
} from '../types';

export interface HarnessLaunchPlan {
  readonly runtime: 'harness_acp' | 'harness_jsonrpc';
  readonly command: string;
  readonly args: string[];
  readonly readonlyEnforced: boolean;
  readonly disabledBuiltinTools: string[];
}

export function buildHarnessLaunchPlan(
  provider: ProviderConfig,
  spec: SessionSpec,
): HarnessLaunchPlan {
  const command = provider.command ?? (provider.runtime === 'harness_jsonrpc' ? 'codex' : 'claude');
  const readonlyEnforced = spec.workspaceMode === 'readonly';
  const args: string[] = [...(provider.defaultArgs ?? [])];
  const disabledBuiltinTools = readonlyEnforced ? ['Edit', 'Write', 'Bash'] : [];

  if (provider.runtime === 'harness_jsonrpc') {
    args.push('exec', '--sandbox', readonlyEnforced ? 'read-only' : 'workspace-write');
  } else {
    args.push('--model', spec.modelId, '--output-format', 'json');
    if (readonlyEnforced) {
      args.push('--permission-mode', 'plan', '--disallowedTools', disabledBuiltinTools.join(','));
    }
    if (spec.allowedTools.length > 0) {
      args.push('--allowedTools', spec.allowedTools.join(','));
    }
  }

  return {
    runtime: provider.runtime as 'harness_acp' | 'harness_jsonrpc',
    command,
    args,
    readonlyEnforced,
    disabledBuiltinTools,
  };
}

export class HarnessRuntime implements AgentRuntime {
  readonly kind;
  private readonly providers: Readonly<Record<string, ProviderConfig>>;

  constructor(
    providers: Readonly<Record<string, ProviderConfig>>,
    kind: 'harness_acp' | 'harness_jsonrpc',
  ) {
    this.providers = providers;
    this.kind = kind;
  }

  async healthCheck(providerId: string): Promise<HealthCheckResult> {
    const started = performance.now();
    const provider = this.providers[providerId];
    if (!provider) {
      return { ok: false, latencyMs: 0, detail: `Unknown provider "${providerId}"` };
    }
    const cmd = provider.command ?? (this.kind === 'harness_jsonrpc' ? 'codex' : 'claude');
    const resolved = Bun.which(cmd);
    const latencyMs = Math.round(performance.now() - started);
    if (!resolved) {
      return { ok: false, latencyMs, detail: `CLI executable "${cmd}" not found in PATH` };
    }
    return { ok: true, latencyMs, detail: `Found ${resolved}` };
  }

  async spawnSession(spec: SessionSpec & { providerId: string }): Promise<AgentSession> {
    const provider = this.providers[spec.providerId];
    if (!provider) {
      throw new Error(`Unknown provider "${spec.providerId}"`);
    }
    const plan = buildHarnessLaunchPlan(provider, spec);
    if (!Bun.which(plan.command)) {
      throw new Error(`Harness CLI "${plan.command}" not found in PATH`);
    }
    return new HarnessSubprocessSession(spec.providerId, spec, plan);
  }
}

class HarnessSubprocessSession implements AgentSession {
  readonly sessionId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly policyZone;
  readonly signal?: AbortSignal;
  readonly launchPlan: HarnessLaunchPlan;
  private readonly spec: SessionSpec;
  private activeProc: ReturnType<typeof Bun.spawn> | null = null;

  constructor(providerId: string, spec: SessionSpec, launchPlan: HarnessLaunchPlan) {
    this.sessionId = `${spec.agentId}-${Date.now()}`;
    this.providerId = providerId;
    this.modelId = spec.modelId;
    this.policyZone = spec.policyZone;
    this.signal = spec.signal;
    this.spec = spec;
    this.launchPlan = launchPlan;
  }

  async *send(input: AgentInputMessage): AsyncIterable<AgentTurnEvent> {
    const started = Date.now();
    const promptText =
      input.role === 'user'
        ? input.content
        : input.role === 'tool_result'
          ? `[TOOL RESULT for ${input.name} (${input.toolCallId})]:\n${input.content}`
          : input.results
              .map((r) => `[TOOL RESULT for ${r.name} (${r.toolCallId})]:\n${r.content}`)
              .join('\n\n');

    const isCodex = this.launchPlan.runtime === 'harness_jsonrpc';
    const args = isCodex
      ? [...this.launchPlan.args, '-']
      : this.launchPlan.args.includes('-p')
        ? [...this.launchPlan.args, promptText]
        : [...this.launchPlan.args, '-p', promptText];

    try {
      const proc = Bun.spawn([this.launchPlan.command, ...args], {
        cwd: this.spec.workspacePath,
        stdin: isCodex ? 'pipe' : 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (isCodex && proc.stdin) {
        proc.stdin.write(promptText);
        proc.stdin.end();
      }
      this.activeProc = proc;

      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      this.activeProc = null;

      if (code !== 0) {
        yield {
          type: 'error',
          payload: {
            message: `Harness CLI "${this.launchPlan.command}" exited ${code}: ${stderr.trim() || stdout.trim()}`,
            retryable: false,
          },
          timestampMs: Date.now(),
        };
        return;
      }

      // Attempt JSON parsing (Claude Code `--output-format json` emits structured object)
      let text = stdout.trim();
      let inputTokens = 0;
      let outputTokens = 0;
      try {
        const parsed = JSON.parse(text) as {
          result?: string;
          text?: string;
          content?: string;
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        if (typeof parsed.result === 'string') text = parsed.result;
        else if (typeof parsed.text === 'string') text = parsed.text;
        else if (typeof parsed.content === 'string') text = parsed.content;
        inputTokens = parsed.usage?.input_tokens ?? 0;
        outputTokens = parsed.usage?.output_tokens ?? 0;
      } catch {
        // Plain text response from CLI
      }

      if (text) {
        yield {
          type: 'text_delta',
          payload: { text },
          timestampMs: Date.now(),
        };
      }
      yield {
        type: 'usage',
        payload: {
          inputTokens,
          outputTokens,
          durationMs: Date.now() - started,
        },
        timestampMs: Date.now(),
      };
      yield {
        type: 'done',
        payload: { finishReason: 'stop', text },
        timestampMs: Date.now(),
      };
    } catch (err) {
      this.activeProc = null;
      yield {
        type: 'error',
        payload: {
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
        },
        timestampMs: Date.now(),
      };
    }
  }

  async cancel(): Promise<void> {
    if (this.activeProc) {
      try {
        this.activeProc.kill();
      } catch {
        // Best-effort cancel
      }
      this.activeProc = null;
    }
  }

  async close(): Promise<void> {
    await this.cancel();
  }
}
