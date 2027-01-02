import type { ShrikeEvent } from '@shrike/core';
import type { TuiState, TuiAgentItem, TuiAgentLogEntry, TranscriptBlockKind } from './state';

export function shortTime(): string {
  return new Date().toTimeString().slice(0, 8);
}

export class AuditEventView {
  constructor(
    private readonly state: TuiState,
    private readonly notify: () => void,
    private readonly refreshCurrentRunArtifacts: () => void,
    private readonly appendBlock: (kind: TranscriptBlockKind, lines: string[], title?: string) => void,
  ) {}

  private getOrCreateAgent(agentId: string): TuiAgentItem | undefined {
    return this.state.agents.find((a) => a.agentId === agentId);
  }

  private appendAgentLog(agentId: string, kind: TuiAgentLogEntry['kind'], text: string): void {
    const agent = this.getOrCreateAgent(agentId);
    if (!agent) return;
    agent.logs.push({ ts: shortTime(), kind, text });
    if (agent.logs.length > 250) {
      agent.logs.shift();
    }
  }

  private requestStatsFor(modelRef: string) {
    const stats = this.state.requestStats;
    if (!stats.has(modelRef)) {
      stats.set(modelRef, { responses: 0, forbidden: 0, limited: 0, retries: 0 });
    }
    return stats.get(modelRef)!;
  }

  applyEvent(ev: ShrikeEvent): void {
    switch (ev.type) {
      case 'run:started': {
        const isPlaceholderRunId = !ev.runId || ev.runId === 'tui';
        const isSameRun = Boolean(
          this.state.currentRunId && (isPlaceholderRunId || this.state.currentRunId === ev.runId),
        );
        this.state.auditRunning = true;
        if (!isPlaceholderRunId) this.state.currentRunId = ev.runId;
        this.state.currentStage = isSameRun ? 'audit' : 'starting';
        this.state.splitAgentView = true;
        this.state.requestStats.clear();
        this.state.quotaWindows.clear();
        this.state.requestOffset = 0;
        if (!isSameRun) {
          this.state.agents = [];
          this.state.selectedAgentId = null;
          this.state.agentListScroll = 0;
          this.state.detailScrollOffset = 0;
          this.state.dagScrollOffset = 0;
          this.state.findings = [];
          this.state.selectedFindingIdx = 0;
          this.state.findingScroll = 0;
          this.state.preconditions = [];
          this.state.selectedPreconditionIdx = 0;
          this.state.findingsError = undefined;
          this.state.patchDiffPreview = '';
          this.state.stats = {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            estimatedUsd: 0,
            startedAtMs: Date.now(),
          };
        } else {
          this.state.findingsError = undefined;
        }
        this.appendBlock(
          'system',
          [`Run ${ev.runId} started on ${ev.targetPath} (${ev.mode}/${ev.verifyMode})`],
        );
        break;
      }
      case 'stage:changed':
        this.state.currentStage = ev.stage;
        this.appendBlock('system', [`[${ev.stage}] ${ev.detail}`]);
        break;
      case 'routing:classified':
        this.appendBlock('system', [
          `route ${ev.unitId} (${ev.entry}) → ${ev.tier.toUpperCase()} (${ev.reasons[0] ?? ''})`,
        ]);
        break;
      case 'routing:escalated':
        this.appendBlock('system', [`escalated ${ev.unitId} → auditor_deep: ${ev.reason}`]);
        break;
      case 'agent:registered': {
        const idx = this.state.agents.findIndex((a) => a.agentId === ev.agentId);
        if (idx >= 0) {
          const prev = this.state.agents[idx]!;
          prev.parentId = ev.parentId;
          prev.depth = ev.depth ?? prev.depth;
          prev.name = ev.name;
          prev.role = ev.role;
          prev.status = ev.status;
          if (ev.dispatchMeta) prev.dispatchMeta = ev.dispatchMeta;
        } else {
          this.state.agents.push({
            agentId: ev.agentId,
            parentId: ev.parentId,
            depth: ev.depth,
            name: ev.name,
            role: ev.role,
            status: ev.status,
            dispatchMeta: ev.dispatchMeta,
            turn: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            toolCalls: 0,
            findingsCount: 0,
            startedAtMs: Date.now(),
            logs: [{ ts: shortTime(), kind: 'status', text: `Registered ${ev.name} [${ev.role}]` }],
          });
        }
        this.notify();
        break;
      }
      case 'agent:status': {
        const target = this.getOrCreateAgent(ev.agentId);
        if (target) {
          target.status = ev.status;
          target.summary = ev.summary;
          if (ev.dispatchMeta) {
            target.dispatchMeta = ev.dispatchMeta;
          }
          if (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'stopped') {
            target.endedAtMs = Date.now();
          }
          this.appendAgentLog(
            ev.agentId,
            ev.status === 'failed' ? 'tool_err' : 'status',
            `status → ${ev.status}${ev.summary ? ` (${ev.summary})` : ''}`,
          );
        }
        if (ev.status === 'failed') {
          this.appendBlock('error', [`Agent ${ev.agentId} failed: ${ev.summary ?? ''}`]);
        } else if (ev.status === 'completed') {
          this.appendBlock('system', [`Agent ${ev.agentId} done${ev.summary ? ` (${ev.summary})` : ''}`]);
        }
        break;
      }
      case 'agent:turn': {
        const target = this.getOrCreateAgent(ev.agentId);
        if (target) {
          target.turn = ev.turn;
          target.maxTurns = ev.maxTurns;
          target.modelRef = `${ev.providerId}/${ev.modelId}`;
          this.appendAgentLog(
            ev.agentId,
            'turn',
            `Turn ${ev.turn}/${ev.maxTurns} (${ev.providerId}/${ev.modelId})`,
          );
        }
        this.notify();
        break;
      }
      case 'provider:quota': {
        const previous = this.state.quotaWindows.get(ev.group) ?? 0;
        if (ev.until > previous) {
          this.state.quotaWindows.set(ev.group, ev.until);
          this.appendBlock('system', [`${ev.group} 额度已用尽，预计 ${new Date(ev.until).toLocaleTimeString()} 自动重试`]);
        }
        this.notify();
        break;
      }
      case 'provider:response': {
        const stats = this.requestStatsFor(`${ev.providerId}/${ev.modelId}`);
        stats.responses++;
        if (ev.status === 403) stats.forbidden++;
        if (ev.status === 429) stats.limited++;
        stats.remainingRequests = ev.remainingRequests;
        stats.requestLimit = ev.requestLimit;
        this.notify();
        break;
      }
      case 'agent:text': {
        if (ev.retryAttempt) {
          const agent = this.getOrCreateAgent(ev.agentId);
          this.requestStatsFor(agent?.modelRef ?? 'unknown').retries++;
        }
        const cleaned = ev.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        if (cleaned) {
          const isReasoning = ev.kind === 'reasoning';
          const logKind = isReasoning ? 'reasoning' : 'text';
          const agent = this.getOrCreateAgent(ev.agentId);
          const lastLog = agent?.logs[agent.logs.length - 1];
          // Update the in-flight streaming entry in place for smooth live rendering.
          if (lastLog && lastLog.kind === logKind && (ev.streaming || cleaned.startsWith(lastLog.text.slice(0, 40)))) {
            lastLog.text = cleaned;
          } else {
            this.appendAgentLog(ev.agentId, logKind, cleaned);
          }
          if (!ev.streaming && !isReasoning && !ev.retryAttempt && !cleaned.startsWith('[retry ')) {
            this.appendBlock('assistant', cleaned.split('\n'), agent?.name ?? ev.agentId);
          }
        }
        this.notify();
        break;
      }
      case 'tool:call': {
        const target = this.getOrCreateAgent(ev.agentId);
        if (target) {
          target.toolCalls += 1;
          target.lastTool = ev.toolName;
        }
        const detail = ev.argsSummary ? `${ev.toolName}(${ev.argsSummary})` : `${ev.toolName}()`;
        this.appendAgentLog(ev.agentId, 'tool_call', detail);
        this.appendBlock('tool', [`${ev.agentId} → ${detail}`]);
        break;
      }
      case 'tool:result':
        this.appendAgentLog(
          ev.agentId,
          ev.success ? 'tool_ok' : 'tool_err',
          `${ev.toolName} ${ev.success ? 'OK' : 'FAIL'}${ev.summary ? `: ${ev.summary}` : ''}`,
        );
        if (!ev.success) {
          this.appendBlock('tool', [`${ev.agentId} ← ${ev.toolName} FAIL: ${ev.summary ?? ''}`]);
        } else {
          this.notify();
        }
        break;
      case 'finding:saved':
        if (ev.agentId) {
          const target = this.getOrCreateAgent(ev.agentId);
          if (target) target.findingsCount += 1;
          this.appendAgentLog(
            ev.agentId,
            'finding',
            `[${ev.severity.toUpperCase()}] ${ev.findingId} ${ev.title} (${ev.state})`,
          );
        }
        this.appendBlock(
          'finding',
          [`category=${ev.category}  state=${ev.state}`],
          `[${ev.severity.toUpperCase()}] ${ev.findingId} ${ev.title}`,
        );
        this.refreshCurrentRunArtifacts();
        break;
      case 'usage:updated':
        this.state.stats.inputTokens += ev.inputTokens;
        this.state.stats.outputTokens += ev.outputTokens;
        this.state.stats.cacheReadTokens += ev.cacheReadTokens;
        this.state.stats.estimatedUsd = ev.totalUsd;
        if (ev.agentId) {
          const target = this.getOrCreateAgent(ev.agentId);
          if (target) {
            target.inputTokens += ev.inputTokens;
            target.outputTokens += ev.outputTokens;
            target.cacheReadTokens += ev.cacheReadTokens;
            target.modelRef = `${ev.providerId}/${ev.modelId}`;
          }
        }
        this.notify();
        break;
      case 'run:completed':
        this.state.auditRunning = false;
        this.state.quotaWindows.clear();
        this.state.currentStage = 'completed';
        this.state.lastAuditExitCode = ev.exitCode;
        this.refreshCurrentRunArtifacts();
        this.appendBlock(
          'assistant',
          [
            `Units audited: ${ev.unitsAudited}  ·  Active findings: ${ev.activeFindings}`,
            ...Object.entries(ev.reportPaths).map(([fmt, p]) => `Report (${fmt}): ${p}`),
          ],
          'Audit Completed',
        );
        break;
      case 'run:failed':
        this.state.auditRunning = false;
        this.state.quotaWindows.clear();
        this.state.currentStage = ev.status ?? 'failed';
        this.state.lastAuditExitCode = ev.exitCode ?? 1;
        this.refreshCurrentRunArtifacts();
        this.appendBlock('error', [`Run ${this.state.currentStage}: ${ev.error}`]);
        break;
      default:
        break;
    }
  }
}
