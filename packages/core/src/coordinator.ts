import type { ModelRole } from '@shrike/schema';
import type { RunStore } from '@shrike/store';
import type { ShrikeEventBus } from './events';

export type AgentStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'stopped';

export interface AgentNode {
  agentId: string;
  parentId: string | null;
  name: string;
  role: ModelRole;
  status: AgentStatus;
  summary?: string;
  updatedAt: string;
}

export class AgentCoordinator {
  private readonly nodes = new Map<string, AgentNode>();
  private readonly runStore: RunStore;
  private readonly eventBus?: ShrikeEventBus;
  private readonly runId?: string;

  constructor(runStore: RunStore, opts?: { eventBus?: ShrikeEventBus; runId?: string }) {
    this.runStore = runStore;
    this.eventBus = opts?.eventBus;
    this.runId = opts?.runId;
  }

  register(opts: {
    agentId: string;
    parentId?: string | null;
    name: string;
    role: ModelRole;
    status?: AgentStatus;
  }): AgentNode {
    const node: AgentNode = {
      agentId: opts.agentId,
      parentId: opts.parentId ?? null,
      name: opts.name,
      role: opts.role,
      status: opts.status ?? 'running',
      updatedAt: new Date().toISOString(),
    };
    this.nodes.set(node.agentId, node);
    this.persist();
    this.eventBus?.emit({
      runId: this.runId,
      type: 'agent:registered',
      agentId: node.agentId,
      parentId: node.parentId,
      name: node.name,
      role: node.role,
      status: node.status,
    });
    return node;
  }

  setStatus(agentId: string, status: AgentStatus, summary?: string): void {
    const existing = this.nodes.get(agentId);
    if (!existing) return;
    existing.status = status;
    if (summary !== undefined) existing.summary = summary;
    existing.updatedAt = new Date().toISOString();
    this.persist();
    this.eventBus?.emit({
      runId: this.runId,
      type: 'agent:status',
      agentId: existing.agentId,
      status: existing.status,
      summary: existing.summary,
    });
  }

  list(): AgentNode[] {
    return [...this.nodes.values()];
  }

  renderGraph(): string {
    const all = this.list();
    if (all.length === 0) return '(no agents)';
    const lines: string[] = [];
    const render = (parentId: string | null, depth: number) => {
      for (const n of all.filter((x) => x.parentId === parentId)) {
        lines.push(`${'  '.repeat(depth)}- ${n.name} (${n.agentId}) [${n.role}/${n.status}]`);
        render(n.agentId, depth + 1);
      }
    };
    render(null, 0);
    return lines.join('\n');
  }

  private persist(): void {
    this.runStore.saveAgentGraphSnapshot({
      updatedAt: new Date().toISOString(),
      agents: this.list(),
    });
  }
}
