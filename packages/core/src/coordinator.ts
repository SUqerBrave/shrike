import { ModelRoleNameSchema, type ModelRole } from '@shrike/schema';
import type { RunStore, StoredAgent, StoredDispatchMeta } from '@shrike/store';
import type { ShrikeEventBus } from './events';

export type AgentStatus =
  | 'running'
  | 'waiting'
  | 'waiting_children'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface AgentNode {
  agentId: string;
  parentId: string | null;
  depth?: number;
  name: string;
  role: ModelRole;
  status: AgentStatus;
  summary?: string;
  dispatchMeta?: StoredDispatchMeta;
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

  restoreCompleted(agents: StoredAgent[]): void {
    for (const agent of agents) {
      if (agent.status !== 'completed') throw new Error('Expected a completed agent');
      this.nodes.set(agent.agentId, {
        ...agent,
        parentId: agent.parentId ?? null,
        depth: agent.depth,
        status: 'completed',
        role: ModelRoleNameSchema.parse(agent.role),
        dispatchMeta: agent.dispatchMeta,
      });
    }
  }

  register(opts: {
    agentId: string;
    parentId?: string | null;
    depth?: number;
    name: string;
    role: ModelRole;
    status?: AgentStatus;
    dispatchMeta?: StoredDispatchMeta;
  }): AgentNode {
    const parentId = opts.parentId ?? null;
    const parentNode = parentId ? this.nodes.get(parentId) : undefined;
    const computedDepth =
      opts.depth !== undefined
        ? opts.depth
        : parentId === null
          ? 0
          : (parentNode?.depth ?? 0) + 1;
    const node: AgentNode = {
      agentId: opts.agentId,
      parentId,
      depth: computedDepth,
      name: opts.name,
      role: opts.role,
      status: opts.status ?? 'running',
      dispatchMeta: opts.dispatchMeta,
      updatedAt: new Date().toISOString(),
    };
    this.nodes.set(node.agentId, node);
    this.runStore.saveAgent(node);
    this.eventBus?.emit({
      runId: this.runId,
      type: 'agent:registered',
      agentId: node.agentId,
      parentId: node.parentId,
      depth: node.depth,
      name: node.name,
      role: node.role,
      status: node.status,
      dispatchMeta: node.dispatchMeta,
    });
    return node;
  }

  setStatus(agentId: string, status: AgentStatus, summary?: string): void {
    const existing = this.nodes.get(agentId);
    if (!existing) return;
    existing.status = status;
    if (summary !== undefined) existing.summary = summary;
    existing.updatedAt = new Date().toISOString();
    this.runStore.saveAgent(existing);
    this.eventBus?.emit({
      runId: this.runId,
      type: 'agent:status',
      agentId: existing.agentId,
      status: existing.status,
      summary: existing.summary,
      dispatchMeta: existing.dispatchMeta,
    });
  }

  updateDispatchMeta(agentId: string, dispatchMeta: StoredDispatchMeta): void {
    const existing = this.nodes.get(agentId);
    if (!existing) return;
    existing.dispatchMeta = dispatchMeta;
    existing.updatedAt = new Date().toISOString();
    this.runStore.saveAgent(existing);
    this.eventBus?.emit({
      runId: this.runId,
      type: 'agent:status',
      agentId: existing.agentId,
      status: existing.status,
      summary: existing.summary,
      dispatchMeta: existing.dispatchMeta,
    });
  }

  getDepth(agentId: string): number {
    const node = this.nodes.get(agentId);
    if (!node) return 0;
    if (typeof node.depth === 'number') return node.depth;
    let depth = 0;
    let cur: AgentNode | undefined = node;
    const seen = new Set<string>();
    while (cur?.parentId && !seen.has(cur.agentId)) {
      seen.add(cur.agentId);
      depth += 1;
      cur = this.nodes.get(cur.parentId);
    }
    return depth;
  }

  get(agentId: string): AgentNode | undefined {
    return this.nodes.get(agentId);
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
}
