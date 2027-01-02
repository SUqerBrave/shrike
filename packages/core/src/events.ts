import type { FindingCategory, FindingSeverity, FindingState, ModelRole } from '@shrike/schema';
import type { StoredDispatchMeta } from '@shrike/store';
import type { AgentStatus } from './coordinator';

export type AuditStageName = 'static' | 'brief' | 'audit' | 'verify' | 'patch' | 'report';

export interface ShrikeEventBase {
  readonly seq: number;
  readonly timestamp: string;
  readonly runId: string;
}

export type ShrikeEventPayload =
  | {
      readonly type: 'run:started';
      readonly targetPath: string;
      readonly mode: 'quick' | 'standard' | 'deep';
      readonly verifyMode: 'auto' | 'dynamic' | 'static-only';
    }
  | {
      readonly type: 'stage:changed';
      readonly stage: AuditStageName;
      readonly detail: string;
    }
  | {
      readonly type: 'routing:classified';
      readonly unitId: string;
      readonly entry: string;
      readonly tier: 'triage' | 'deep';
      readonly reasons: readonly string[];
    }
  | {
      readonly type: 'routing:escalated';
      readonly unitId: string;
      readonly reason: string;
    }
  | {
      readonly type: 'agent:registered';
      readonly agentId: string;
      readonly parentId: string | null;
      readonly depth?: number;
      readonly name: string;
      readonly role: ModelRole;
      readonly status: AgentStatus;
      readonly dispatchMeta?: StoredDispatchMeta;
    }
  | {
      readonly type: 'agent:status';
      readonly agentId: string;
      readonly status: AgentStatus;
      readonly summary?: string;
      readonly dispatchMeta?: StoredDispatchMeta;
    }
  | {
      readonly type: 'agent:turn';
      readonly agentId: string;
      readonly turn: number;
      readonly maxTurns: number;
      readonly providerId: string;
      readonly modelId: string;
    }
  | {
      readonly type: 'provider:quota';
      readonly group: string;
      readonly until: number;
      readonly agentId: string;
    }
  | {
      readonly type: 'provider:response';
      readonly providerId: string;
      readonly modelId: string;
      readonly status: number;
      readonly remainingRequests?: number;
      readonly requestLimit?: number;
    }
  | {
      readonly type: 'agent:text';
      readonly retryAttempt?: number;
      readonly kind?: 'text' | 'reasoning';
      readonly streaming?: boolean;
      readonly agentId: string;
      readonly text: string;
    }
  | {
      readonly type: 'tool:call';
      readonly agentId: string;
      readonly toolName: string;
      readonly callId: string;
      readonly argsSummary?: string;
    }
  | {
      readonly type: 'tool:result';
      readonly agentId: string;
      readonly toolName: string;
      readonly success: boolean;
      readonly summary?: string;
    }
  | {
      readonly type: 'finding:saved';
      readonly agentId?: string;
      readonly findingId: string;
      readonly title: string;
      readonly severity: FindingSeverity;
      readonly category: FindingCategory;
      readonly state: FindingState;
    }
  | {
      readonly type: 'usage:updated';
      readonly agentId?: string;
      readonly role: ModelRole;
      readonly providerId: string;
      readonly modelId: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cacheReadTokens: number;
      readonly estimatedUsd: number;
      readonly totalUsd: number;
    }
  | {
      readonly type: 'run:completed';
      readonly unitsAudited: number;
      readonly activeFindings: number;
      readonly exitCode: number;
      readonly reportPaths: Readonly<Record<string, string>>;
    }
  | {
      readonly type: 'run:failed';
      readonly status?: 'failed' | 'partial' | 'paused' | 'cancelled';
      readonly exitCode?: number;
      readonly error: string;
    };

export type ShrikeEvent = ShrikeEventBase & ShrikeEventPayload;
export type ShrikeEventListener = (event: ShrikeEvent) => void;

export interface ShrikeEventBusOptions {
  readonly runId?: string;
  readonly maxBuffer?: number;
  readonly initialSeq?: number;
  readonly onPersist?: (event: ShrikeEvent) => void;
}

export class ShrikeEventBus {
  private seq = 0;
  private persistenceErrors = 0;

  get failedWrites(): number {
    return this.persistenceErrors;
  }
  private readonly defaultRunId: string;
  private readonly maxBuffer: number;
  private readonly listeners = new Set<ShrikeEventListener>();
  private readonly buffer: ShrikeEvent[] = [];
  private persistSinks: Array<(event: ShrikeEvent) => void> = [];

  constructor(opts: ShrikeEventBusOptions = {}) {
    this.seq = opts.initialSeq ?? 0;
    this.defaultRunId = opts.runId ?? 'unknown';
    this.maxBuffer = opts.maxBuffer ?? 500;
    if (opts.onPersist) {
      this.persistSinks.push(opts.onPersist);
    }
  }

  addPersistSink(sink: (event: ShrikeEvent) => void): () => void {
    this.persistSinks.push(sink);
    return () => {
      this.persistSinks = this.persistSinks.filter((s) => s !== sink);
    };
  }

  emit(payload: ShrikeEventPayload & { readonly runId?: string }): ShrikeEvent {
    this.seq += 1;
    const { runId, ...rest } = payload;
    const event: ShrikeEvent = {
      ...(rest as ShrikeEventPayload),
      seq: this.seq,
      timestamp: new Date().toISOString(),
      runId: runId ?? this.defaultRunId,
    };
    this.buffer.push(event);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.shift();
    }
    for (const sink of this.persistSinks) {
      try {
        sink(event);
      } catch {
        this.persistenceErrors++;
        if (this.persistenceErrors === 1) console.warn('Event persistence failed. Run history may be incomplete.');
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener errors must never abort the audit loop
      }
    }
    return event;
  }

  subscribe(listener: ShrikeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  history(): readonly ShrikeEvent[] {
    return this.buffer;
  }
}
