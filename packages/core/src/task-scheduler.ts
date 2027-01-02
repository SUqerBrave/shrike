import type {
  RunStore,
  StoredTaskPriority,
  StoredTaskRecord,
  StoredTaskSpec,
} from '@shrike/store';
import type { AgentCoordinator } from './coordinator';
import type { RunControl } from './run-control';

export interface TaskExecutionOutcome {
  readonly status: 'completed' | 'failed' | 'stopped';
  readonly summary?: string;
  readonly followUpTasks?: readonly StoredTaskSpec[];
}

export interface TaskSchedulerOptions {
  readonly runStore: RunStore;
  readonly coordinator: AgentCoordinator;
  readonly control: RunControl;
  readonly maxConcurrent: number;
  readonly maxConcurrentVerifiers?: number;
  readonly blockedUntil?: (role: StoredTaskSpec['role']) => number | undefined;
}

export interface TaskSchedulerResult {
  readonly executed: number;
  readonly skippedCompleted: number;
  readonly totalTasks: number;
}

export interface LiveEnqueueResult {
  readonly status: 'dispatched' | 'queued';
  readonly task: StoredTaskRecord;
}

const PRIORITY_RANK: Readonly<Record<StoredTaskPriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * Persistent dynamic task scheduler backed by RunStore's SQLite `task_queue` table.
 * Supports:
 * - Live enqueueing (`enqueueLive`) during execution with immediate condition wakeup
 * - Priority dequeuing (`high` > `medium` > `low`, FIFO within priority)
 * - Bounded total concurrency + separate `maxConcurrentVerifiers` cap for `poc_verifier`
 * - True `parentId` / `depth` propagation and `waiting_children` parent lifecycle
 * - Cross-process resumption by skipping already-completed tasks
 */
export class TaskScheduler {
  private readonly maxConcurrent: number;
  private readonly maxConcurrentVerifiers: number;

  // Live drain state (active during `drain()`)
  private draining = false;
  private queue: StoredTaskRecord[] = [];
  private processedThisRun = new Set<string>();
  private queuedIds = new Set<string>();
  private inFlight = new Set<string>();
  private inFlightVerifiers = 0;
  private waiters: Array<() => void> = [];
  private activeChildrenByParent = new Map<string, Set<string>>();
  private pendingParentFinal = new Map<
    string,
    { status: 'completed' | 'failed' | 'stopped'; summary?: string }
  >();
  private parentByAgent = new Map<string, string | null>();

  constructor(private readonly opts: TaskSchedulerOptions) {
    this.maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrent));
    this.maxConcurrentVerifiers = Math.max(
      1,
      Math.floor(opts.maxConcurrentVerifiers ?? 2),
    );
  }

  private registerInCoordinator(t: StoredTaskSpec, forceWaiting = false): void {
    const parentId = t.parentId ?? 'root';
    const existing = this.opts.coordinator.get(t.agentId);
    if (!existing) {
      this.opts.coordinator.register({
        agentId: t.agentId,
        parentId,
        depth: t.depth,
        name: t.agentName,
        role: t.role,
        status: 'waiting',
        dispatchMeta: t.dispatchMeta,
      });
    } else if (forceWaiting && existing.status !== 'completed') {
      this.opts.coordinator.setStatus(t.agentId, 'waiting');
    }
  }

  private trackParentChild(task: StoredTaskRecord): void {
    const parentId = task.parentId ?? 'root';
    this.parentByAgent.set(task.agentId, parentId);
    if (parentId && parentId !== 'root') {
      let set = this.activeChildrenByParent.get(parentId);
      if (!set) {
        set = new Set<string>();
        this.activeChildrenByParent.set(parentId, set);
      }
      set.add(task.agentId);
    }
  }

  private settleChildAndCheckParent(childAgentId: string): void {
    const parentId = this.parentByAgent.get(childAgentId);
    if (!parentId || parentId === 'root') return;
    const set = this.activeChildrenByParent.get(parentId);
    if (set) {
      set.delete(childAgentId);
      if (set.size === 0) {
        this.activeChildrenByParent.delete(parentId);
      }
    }
    if (!this.hasActiveChildren(parentId)) {
      const pending = this.pendingParentFinal.get(parentId);
      if (pending) {
        this.pendingParentFinal.delete(parentId);
        this.opts.coordinator.setStatus(parentId, pending.status, pending.summary);
        this.settleChildAndCheckParent(parentId);
      }
    }
  }

  private hasActiveChildren(agentId: string): boolean {
    const set = this.activeChildrenByParent.get(agentId);
    return Boolean(set && set.size > 0);
  }

  private insertByPriority(rec: StoredTaskRecord): void {
    const rank = PRIORITY_RANK[rec.priority] ?? 1;
    let insertAt = this.queue.length;
    for (let i = 0; i < this.queue.length; i += 1) {
      const curRank = PRIORITY_RANK[this.queue[i]!.priority] ?? 1;
      if (rank < curRank) {
        insertAt = i;
        break;
      }
    }
    this.queue.splice(insertAt, 0, rec);
    this.queuedIds.add(rec.taskId);
  }

  private quotaTimer?: ReturnType<typeof setTimeout>;

  private wakeWaiters(): void {
    clearTimeout(this.quotaTimer);
    this.quotaTimer = undefined;
    if (this.waiters.length === 0) return;
    const pending = this.waiters;
    this.waiters = [];
    for (const resolve of pending) {
      resolve();
    }
  }

  private waitForSignal(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private takeNextRunnable(): StoredTaskRecord | undefined {
    let wakeAt = Infinity;
    for (let i = 0; i < this.queue.length; i += 1) {
      const candidate = this.queue[i]!;
      if (
        candidate.role === 'poc_verifier' &&
        this.inFlightVerifiers >= this.maxConcurrentVerifiers
      ) {
        continue;
      }
      const until = this.opts.blockedUntil?.(candidate.role);
      if (until && until > Date.now()) {
        wakeAt = Math.min(wakeAt, until);
        continue;
      }
      this.queue.splice(i, 1);
      this.queuedIds.delete(candidate.taskId);
      return candidate;
    }
    if (Number.isFinite(wakeAt) && !this.quotaTimer) {
      this.quotaTimer = setTimeout(() => this.wakeWaiters(), Math.min(2_147_483_647, Math.max(1, wakeAt - Date.now())));
    }
    return undefined;
  }

  /**
   * Returns true if a new task of `role` can start immediately right now.
   */
  canStartImmediately(role: StoredTaskSpec['role']): boolean {
    if (this.opts.control.reason) return false;
    if (!this.draining) return false;
    if ((this.opts.blockedUntil?.(role) ?? 0) > Date.now()) return false;
    if (this.inFlight.size >= this.maxConcurrent) return false;
    if (role === 'poc_verifier' && this.inFlightVerifiers >= this.maxConcurrentVerifiers) {
      return false;
    }
    return true;
  }

  enqueue(tasks: readonly StoredTaskSpec[]): void {
    if (tasks.length === 0) return;
    this.opts.runStore.enqueueTasks(tasks);
    for (const t of tasks) {
      this.registerInCoordinator(t);
    }
  }

  /**
   * Persist and enqueue a task while `drain()` is running (or before `drain()`),
   * waking any idle worker immediately so children can run before their parent finishes.
   */
  enqueueLive(task: StoredTaskSpec): LiveEnqueueResult {
    this.opts.runStore.enqueueTasks([task]);
    this.registerInCoordinator(task);

    const stored =
      this.opts.runStore.listTasks().find((r) => r.taskId === task.taskId) ?? {
        ...task,
        parentId: task.parentId ?? 'root',
        depth: task.depth ?? 1,
        priority: task.priority ?? 'medium',
        taskKind: task.taskKind ?? 'initial',
        sources: task.sources ?? [],
        status: 'pending' as const,
        attempts: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

    const immediate = this.canStartImmediately(stored.role);

    if (
      this.draining &&
      stored.status !== 'completed' &&
      !this.processedThisRun.has(stored.taskId) &&
      !this.inFlight.has(stored.taskId) &&
      !this.queuedIds.has(stored.taskId)
    ) {
      this.trackParentChild(stored);
      this.insertByPriority(stored);
      this.wakeWaiters();
    }

    return {
      status: immediate ? 'dispatched' : 'queued',
      task: stored,
    };
  }

  async drain(
    executor: (task: StoredTaskRecord) => Promise<TaskExecutionOutcome>,
  ): Promise<TaskSchedulerResult> {
    const initial = this.opts.runStore.listTasks();
    const skippedCompleted = initial.filter((t) => t.status === 'completed').length;

    this.draining = true;
    this.queue = [];
    this.processedThisRun = new Set<string>(
      initial.filter((t) => t.status === 'completed').map((t) => t.taskId),
    );
    this.queuedIds = new Set<string>();
    this.inFlight = new Set<string>();
    this.inFlightVerifiers = 0;
    this.waiters = [];
    this.activeChildrenByParent = new Map();
    this.pendingParentFinal = new Map();
    this.parentByAgent = new Map();

    const pendingInitial = initial.filter((t) => t.status !== 'completed');
    for (const t of pendingInitial) {
      this.registerInCoordinator(t, true);
      this.trackParentChild(t);
      this.insertByPriority(t);
    }

    let executed = 0;

    const onAbort = () => {
      this.wakeWaiters();
    };
    this.opts.control.signal.addEventListener('abort', onAbort, { once: true });

    const runOne = async (task: StoredTaskRecord): Promise<void> => {
      if (this.opts.control.reason) {
        this.opts.runStore.updateTaskStatus(task.taskId, 'stopped', {
          error: this.opts.control.reason,
        });
        this.opts.coordinator.setStatus(task.agentId, 'stopped', this.opts.control.reason);
        this.processedThisRun.add(task.taskId);
        this.settleChildAndCheckParent(task.agentId);
        return;
      }

      this.opts.runStore.updateTaskStatus(task.taskId, 'running', { incrementAttempt: true });
      this.opts.coordinator.setStatus(task.agentId, 'running');
      executed += 1;

      let finalStatus: 'completed' | 'failed' | 'stopped' = 'failed';
      let finalSummary: string | undefined;

      try {
        const outcome = await executor(task);
        finalStatus =
          outcome.status === 'completed'
            ? 'completed'
            : this.opts.control.reason
              ? 'stopped'
              : outcome.status;
        finalSummary =
          finalStatus === 'completed'
            ? outcome.summary
            : (this.opts.control.reason ?? outcome.summary);

        if (!this.opts.control.reason && outcome.followUpTasks?.length) {
          for (const followUp of outcome.followUpTasks) {
            this.enqueueLive({
              ...followUp,
              parentId: followUp.parentId ?? task.agentId,
              depth: followUp.depth ?? task.depth + 1,
            });
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        finalStatus = this.opts.control.reason ? 'stopped' : 'failed';
        finalSummary = this.opts.control.reason ?? msg;
      } finally {
        this.opts.runStore.updateTaskStatus(task.taskId, finalStatus, {
          error: finalStatus === 'completed' ? undefined : finalSummary,
        });
        this.processedThisRun.add(task.taskId);

        if (this.hasActiveChildren(task.agentId)) {
          this.pendingParentFinal.set(task.agentId, {
            status: finalStatus,
            summary: finalSummary,
          });
          this.opts.coordinator.setStatus(
            task.agentId,
            'waiting_children',
            'Waiting for dispatched child tasks',
          );
        } else {
          this.opts.coordinator.setStatus(task.agentId, finalStatus, finalSummary);
          this.settleChildAndCheckParent(task.agentId);
        }
      }
    };

    try {
      const workers = Array.from({ length: this.maxConcurrent }, async () => {
        while (true) {
          if (this.opts.control.reason) {
            // Drain any remaining queued tasks as stopped without starting execution
            const task = this.queue.shift();
            if (!task) {
              if (this.inFlight.size === 0) break;
              await this.waitForSignal();
              continue;
            }
            this.queuedIds.delete(task.taskId);
            if (this.processedThisRun.has(task.taskId) || this.inFlight.has(task.taskId)) {
              continue;
            }
            this.opts.runStore.updateTaskStatus(task.taskId, 'stopped', {
              error: this.opts.control.reason,
            });
            this.opts.coordinator.setStatus(task.agentId, 'stopped', this.opts.control.reason);
            this.processedThisRun.add(task.taskId);
            this.settleChildAndCheckParent(task.agentId);
            continue;
          }

          const task = this.takeNextRunnable();
          if (task) {
            if (this.processedThisRun.has(task.taskId) || this.inFlight.has(task.taskId)) {
              continue;
            }
            this.inFlight.add(task.taskId);
            const isVerifier = task.role === 'poc_verifier';
            if (isVerifier) this.inFlightVerifiers += 1;
            try {
              await runOne(task);
            } finally {
              this.inFlight.delete(task.taskId);
              if (isVerifier) this.inFlightVerifiers = Math.max(0, this.inFlightVerifiers - 1);
              this.wakeWaiters();
            }
            continue;
          }

          // No runnable task right now: exit only if nothing is in-flight AND queue is empty
          if (this.inFlight.size === 0 && this.queue.length === 0) {
            break;
          }
          await this.waitForSignal();
        }
      });

      await Promise.all(workers);

      // Finalize any lingering waiting_children parents (defensive safety net)
      for (const [parentId, pending] of [...this.pendingParentFinal.entries()]) {
        this.pendingParentFinal.delete(parentId);
        this.opts.coordinator.setStatus(parentId, pending.status, pending.summary);
      }
    } finally {
      this.draining = false;
      this.opts.control.signal.removeEventListener('abort', onAbort);
      this.wakeWaiters();
    }

    const totalTasks = this.opts.runStore.listTasks().length;
    return { executed, skippedCompleted, totalTasks };
  }
}
