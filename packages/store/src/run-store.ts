import { replayEvents } from './event-log';
import { Database } from 'bun:sqlite';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  AuditBrief,
  AuditBriefAmendment,
  AuditUnit,
  CoverageEntry,
  CoverageOutcome,
  CoverageRiskArea,
  DependencyVulnerability,
  Finding,
  PatchReview,
  Precondition,
  RunMetadata,
  StaticSignal,
  VerificationResult,
  VerificationTicket,
} from '@shrike/schema';

export function atomicWriteText(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

export interface AgentCheckpoint {
  readonly agentId: string;
  readonly turn: number;
  readonly stopReason?: string;
  readonly history: unknown[];
  readonly pendingInput?: unknown;
  readonly updatedAt: string;
}

export function atomicWriteJson(targetPath: string, data: unknown): void {
  atomicWriteText(targetPath, `${JSON.stringify(data, null, 2)}\n`);
}

export interface RecordCoverageResult {
  success: boolean;
  entry?: CoverageEntry;
  existingEntryId?: string;
  error?: string;
}

export type StoredTaskPriority = 'high' | 'medium' | 'low';
export type StoredTaskKind = 'initial' | 'investigation' | 'verification';

export interface StoredTaskSource {
  readonly callerAgentId: string;
  readonly evidenceRefs: readonly string[];
  readonly hypothesis?: string;
  readonly recordedAt: string;
}

export interface StoredDispatchMeta {
  readonly dispatchedBy: string;
  readonly taskKind: StoredTaskKind;
  readonly hypothesis?: string;
  readonly targetRef?: string;
  readonly riskArea?: string;
  readonly findingId?: string;
  readonly strategy?: 'live_target' | 'container_boot' | 'harness_test';
  readonly expectedOutcome?: string;
  readonly priority?: StoredTaskPriority;
  readonly dedupeKey?: string;
  readonly sources?: readonly StoredTaskSource[];
}

export interface StoredNeedsFollowUp {
  readonly followUpId: string;
  readonly kind: 'investigation' | 'verification';
  readonly callerAgentId: string;
  readonly targetRef: string;
  readonly riskArea?: string;
  readonly findingId?: string;
  readonly strategy?: 'live_target' | 'container_boot' | 'harness_test';
  readonly expectedOutcome?: string;
  readonly hypothesis: string;
  readonly evidenceRefs: readonly string[];
  readonly priority: StoredTaskPriority;
  readonly reason: 'depth_limit' | 'budget_limit' | 'run_stopped' | 'dispatch_disabled';
  readonly dedupeKey: string;
  readonly createdAt: string;
}

export interface StoredAgent {
  agentId: string;
  parentId?: string | null;
  depth?: number;
  name: string;
  role: string;
  status: string;
  summary?: string;
  dispatchMeta?: StoredDispatchMeta;
  updatedAt: string;
}

export type StoredTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped';

export interface StoredTaskPayload {
  skills: string[];
  prompt: string;
  extraContext?: string;
  escalationKind?: 'triage_to_deep' | 'sast_to_deep';
  investigation?: {
    targetRef: string;
    riskArea: string;
    hypothesis: string;
    evidenceRefs: string[];
  };
  verification?: {
    findingId?: string;
    targetRef: string;
    hypothesis: string;
    strategy: 'live_target' | 'container_boot' | 'harness_test';
    expectedOutcome?: string;
  };
}

export interface StoredTaskSpec {
  taskId: string;
  unitId: string;
  agentId: string;
  agentName: string;
  role: 'auditor_deep' | 'sast_triage' | 'poc_verifier';
  parentId?: string | null;
  depth?: number;
  priority?: StoredTaskPriority;
  taskKind?: StoredTaskKind;
  dedupeKey?: string;
  sources?: StoredTaskSource[];
  dispatchMeta?: StoredDispatchMeta;
  payload: StoredTaskPayload;
}

export interface StoredTaskRecord extends StoredTaskSpec {
  parentId: string | null;
  depth: number;
  priority: StoredTaskPriority;
  taskKind: StoredTaskKind;
  sources: StoredTaskSource[];
  status: StoredTaskStatus;
  attempts: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredAuditPlan {
  selectedUnits: AuditUnit[];
  effectiveUnits: AuditUnit[];
  repoFiles: string[];
  signals: StaticSignal[];
  dependencies: DependencyVulnerability[];
  forceDeep?: boolean;
}

export class RunStore {
  private agentsDirty = false;
  private eventLogStarted = false;
  readonly runDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly db: Database;

  constructor(runsRoot: string, runId: string, options?: { readonly: boolean }) {
    this.runDir = resolve(runsRoot, runId);
    this.stateDir = join(this.runDir, 'state');
    this.dbPath = join(this.stateDir, 'sessions.db');
    if (options?.readonly) {
      // In WAL mode, SQLite fails with SQLITE_CANTOPEN when opening readonly without -shm.
      // Use immutable=1 when no WAL/SHM sidecar files exist on disk.
      const hasWalSidecar = existsSync(`${this.dbPath}-shm`) || existsSync(`${this.dbPath}-wal`);
      const target = hasWalSidecar ? this.dbPath : `file:${this.dbPath}?immutable=1`;
      this.db = new Database(target, { readonly: true });
      this.db.exec('PRAGMA busy_timeout = 5000;');
      return;
    }
    mkdirSync(this.stateDir, { recursive: true });
    mkdirSync(join(this.runDir, 'static'), { recursive: true });
    mkdirSync(join(this.runDir, 'findings'), { recursive: true });
    mkdirSync(join(this.runDir, 'verifications'), { recursive: true });
    mkdirSync(join(this.runDir, 'patches'), { recursive: true });
    this.db = new Database(this.dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS llm_usage (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        attempts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        parent_id TEXT,
        depth INTEGER,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        dispatch_meta_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS coverage_entries (
        entry_id TEXT PRIMARY KEY,
        surface_norm TEXT NOT NULL,
        risk_area TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE(surface_norm, risk_area)
      );
      CREATE TABLE IF NOT EXISTS findings (
        finding_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        severity TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS preconditions (
        precondition_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS verifications (
        ticket_id TEXT PRIMARY KEY,
        finding_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_queue (
        task_id TEXT PRIMARY KEY,
        unit_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        role TEXT NOT NULL,
        parent_id TEXT,
        depth INTEGER NOT NULL DEFAULT 1,
        priority TEXT NOT NULL DEFAULT 'medium',
        task_kind TEXT NOT NULL DEFAULT 'initial',
        dedupe_key TEXT,
        sources_json TEXT,
        dispatch_meta_json TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS needs_follow_up (
        follow_up_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        caller_agent_id TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        reason TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_checkpoints (
        agent_id TEXT PRIMARY KEY,
        turn INTEGER NOT NULL,
        stop_reason TEXT,
        history_json TEXT NOT NULL,
        pending_input_json TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    if (!this.db.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='summary'").get()) {
      const legacy = this.loadAgentGraphSnapshot();
      this.db.transaction(() => {
        this.db.run('ALTER TABLE agents ADD COLUMN summary TEXT');
        for (const a of legacy?.agents ?? []) {
          this.db.query('UPDATE agents SET summary = ? WHERE agent_id = ?').run(a.summary ?? null, a.agentId);
        }
      })();
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='depth'").get()) {
      this.db.run('ALTER TABLE agents ADD COLUMN depth INTEGER');
    }
    if (!this.db.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='dispatch_meta_json'").get()) {
      this.db.run('ALTER TABLE agents ADD COLUMN dispatch_meta_json TEXT');
    }
    const taskCols = new Set(
      (this.db.query("SELECT name FROM pragma_table_info('task_queue')").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const taskMigrations: Array<[string, string]> = [
      ['parent_id', 'ALTER TABLE task_queue ADD COLUMN parent_id TEXT'],
      ['depth', 'ALTER TABLE task_queue ADD COLUMN depth INTEGER NOT NULL DEFAULT 1'],
      ['priority', "ALTER TABLE task_queue ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'"],
      ['task_kind', "ALTER TABLE task_queue ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'initial'"],
      ['dedupe_key', 'ALTER TABLE task_queue ADD COLUMN dedupe_key TEXT'],
      ['sources_json', 'ALTER TABLE task_queue ADD COLUMN sources_json TEXT'],
      ['dispatch_meta_json', 'ALTER TABLE task_queue ADD COLUMN dispatch_meta_json TEXT'],
    ];
    for (const [col, ddl] of taskMigrations) {
      if (!taskCols.has(col)) {
        this.db.run(ddl);
      }
    }
  }

  static openExisting(runsRoot: string, runId: string): RunStore {
    const runDir = resolve(runsRoot, runId);
    const dbPath = join(runDir, 'state', 'sessions.db');
    if (!existsSync(runDir) || !existsSync(dbPath)) {
      throw new Error(`Run "${runId}" not found at ${runDir}`);
    }
    return new RunStore(runsRoot, runId);
  }

  // Each run has its own database. Reserve before sending, including across
  // concurrent checkpoint continuations and process restarts.
  reserveLlmAttempt(limit: number | null): boolean {
    return this.db.query(`
      INSERT INTO llm_usage (id, attempts) VALUES (1, 1)
      ON CONFLICT(id) DO UPDATE SET attempts = attempts + 1
      WHERE ? IS NULL OR attempts < ?
    `).run(limit, limit).changes === 1;
  }

  getLlmAttempts(): number {
    const row = this.db.query('SELECT attempts FROM llm_usage WHERE id = 1').get() as { attempts: number } | null;
    return row?.attempts ?? 0;
  }

  saveRunMetadata(meta: RunMetadata): void {
    const stmt = this.db.prepare(
      `INSERT INTO runs (run_id, payload_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
    );
    stmt.run(meta.runId, JSON.stringify(meta), meta.updatedAt);
    atomicWriteJson(join(this.runDir, 'run.json'), meta);
  }

  getRunMetadata(runId: string): RunMetadata | null {
    const row = this.db
      .prepare('SELECT payload_json FROM runs WHERE run_id = ?')
      .get(runId) as { payload_json: string } | null;
    if (!row) return null;
    return JSON.parse(row.payload_json) as RunMetadata;
  }

  saveAuditBrief(brief: AuditBrief, markdown: string): void {
    atomicWriteJson(join(this.stateDir, 'audit_brief.json'), brief);
    atomicWriteText(join(this.runDir, 'audit_brief.md'), markdown);
  }

  loadAuditBrief(): AuditBrief | null {
    const path = join(this.stateDir, 'audit_brief.json');
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as AuditBrief;
  }

  saveAuditPlan(plan: StoredAuditPlan): void {
    atomicWriteJson(join(this.stateDir, 'audit_plan.json'), plan);
  }

  loadAuditPlan(): StoredAuditPlan | null {
    const path = join(this.stateDir, 'audit_plan.json');
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as StoredAuditPlan;
  }

  private mapTaskRow(r: {
    task_id: string;
    unit_id: string;
    agent_id: string;
    agent_name: string;
    role: 'auditor_deep' | 'sast_triage' | 'poc_verifier';
    parent_id: string | null;
    depth: number | null;
    priority: string | null;
    task_kind: string | null;
    dedupe_key: string | null;
    sources_json: string | null;
    dispatch_meta_json: string | null;
    status: StoredTaskStatus;
    attempts: number;
    payload_json: string;
    error: string | null;
    created_at: string;
    updated_at: string;
  }): StoredTaskRecord {
    const sources = r.sources_json ? (JSON.parse(r.sources_json) as StoredTaskSource[]) : [];
    const dispatchMeta = r.dispatch_meta_json
      ? (JSON.parse(r.dispatch_meta_json) as StoredDispatchMeta)
      : undefined;
    return {
      taskId: r.task_id,
      unitId: r.unit_id,
      agentId: r.agent_id,
      agentName: r.agent_name,
      role: r.role,
      parentId: r.parent_id ?? 'root',
      depth: typeof r.depth === 'number' ? r.depth : 1,
      priority: (r.priority === 'high' || r.priority === 'low' ? r.priority : 'medium'),
      taskKind: (r.task_kind === 'investigation' || r.task_kind === 'verification' ? r.task_kind : 'initial'),
      dedupeKey: r.dedupe_key ?? undefined,
      sources,
      dispatchMeta,
      status: r.status,
      attempts: r.attempts,
      payload: JSON.parse(r.payload_json) as StoredTaskPayload,
      error: r.error ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  enqueueTasks(tasks: readonly StoredTaskSpec[]): void {
    if (tasks.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO task_queue
        (task_id, unit_id, agent_id, agent_name, role, parent_id, depth, priority, task_kind, dedupe_key, sources_json, dispatch_meta_json, status, attempts, payload_json, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)`,
    );
    this.db.transaction(() => {
      for (const t of tasks) {
        const sources = t.sources ?? (t.dispatchMeta?.sources ? [...t.dispatchMeta.sources] : []);
        stmt.run(
          t.taskId,
          t.unitId,
          t.agentId,
          t.agentName,
          t.role,
          t.parentId ?? 'root',
          t.depth ?? 1,
          t.priority ?? 'medium',
          t.taskKind ?? 'initial',
          t.dedupeKey ?? null,
          sources.length > 0 ? JSON.stringify(sources) : null,
          t.dispatchMeta ? JSON.stringify(t.dispatchMeta) : null,
          JSON.stringify(t.payload),
          now,
          now,
        );
      }
    })();
  }

  hasTaskQueue(): boolean {
    const table = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_queue'").get();
    if (!table) return false;
    const row = this.db.query('SELECT COUNT(*) AS n FROM task_queue').get() as { n: number } | null;
    return Boolean(row && row.n > 0);
  }

  listTasks(): StoredTaskRecord[] {
    const table = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_queue'").get();
    if (!table) return [];
    const rows = this.db.query(
      `SELECT task_id, unit_id, agent_id, agent_name, role, parent_id, depth, priority, task_kind, dedupe_key, sources_json, dispatch_meta_json, status, attempts, payload_json, error, created_at, updated_at
       FROM task_queue ORDER BY rowid ASC`,
    ).all() as Array<Parameters<RunStore['mapTaskRow']>[0]>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  findTaskByDedupeKey(dedupeKey: string): StoredTaskRecord | null {
    const table = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_queue'").get();
    if (!table) return null;
    const row = this.db.query(
      `SELECT task_id, unit_id, agent_id, agent_name, role, parent_id, depth, priority, task_kind, dedupe_key, sources_json, dispatch_meta_json, status, attempts, payload_json, error, created_at, updated_at
       FROM task_queue WHERE dedupe_key = ? ORDER BY rowid DESC LIMIT 1`,
    ).get(dedupeKey) as Parameters<RunStore['mapTaskRow']>[0] | null;
    return row ? this.mapTaskRow(row) : null;
  }

  appendTaskSource(taskId: string, source: StoredTaskSource): StoredTaskRecord | null {
    const row = this.db.query(
      `SELECT task_id, unit_id, agent_id, agent_name, role, parent_id, depth, priority, task_kind, dedupe_key, sources_json, dispatch_meta_json, status, attempts, payload_json, error, created_at, updated_at
       FROM task_queue WHERE task_id = ?`,
    ).get(taskId) as Parameters<RunStore['mapTaskRow']>[0] | null;
    if (!row) return null;
    const current = this.mapTaskRow(row);
    const nextSources: StoredTaskSource[] = [...current.sources, source];
    const nextMeta: StoredDispatchMeta | undefined = current.dispatchMeta
      ? { ...current.dispatchMeta, sources: nextSources }
      : undefined;
    const now = new Date().toISOString();
    this.db.query(
      `UPDATE task_queue SET sources_json = ?, dispatch_meta_json = ?, updated_at = ? WHERE task_id = ?`,
    ).run(JSON.stringify(nextSources), nextMeta ? JSON.stringify(nextMeta) : null, now, taskId);
    return {
      ...current,
      sources: nextSources,
      dispatchMeta: nextMeta,
      updatedAt: now,
    };
  }

  saveNeedsFollowUp(item: StoredNeedsFollowUp): void {
    this.db.query(
      `INSERT INTO needs_follow_up (follow_up_id, kind, caller_agent_id, target_ref, reason, dedupe_key, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(follow_up_id) DO UPDATE SET payload_json = excluded.payload_json, reason = excluded.reason`,
    ).run(
      item.followUpId,
      item.kind,
      item.callerAgentId,
      item.targetRef,
      item.reason,
      item.dedupeKey,
      JSON.stringify(item),
      item.createdAt,
    );
    atomicWriteJson(join(this.stateDir, 'needs_follow_up.json'), this.listNeedsFollowUp());
  }

  listNeedsFollowUp(): StoredNeedsFollowUp[] {
    const table = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='needs_follow_up'").get();
    if (!table) return [];
    const rows = this.db.query(
      'SELECT payload_json FROM needs_follow_up ORDER BY rowid ASC',
    ).all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as StoredNeedsFollowUp);
  }

  updateTaskStatus(
    taskId: string,
    status: StoredTaskStatus,
    opts?: { error?: string; incrementAttempt?: boolean },
  ): void {
    const now = new Date().toISOString();
    if (opts?.incrementAttempt) {
      this.db.query(
        `UPDATE task_queue SET status = ?, attempts = attempts + 1, error = ?, updated_at = ? WHERE task_id = ?`,
      ).run(status, opts.error ?? null, now, taskId);
    } else {
      this.db.query(
        `UPDATE task_queue SET status = ?, error = ?, updated_at = ? WHERE task_id = ?`,
      ).run(status, opts?.error ?? null, now, taskId);
    }
  }

  saveAgent(a: StoredAgent): void {
    this.db.query(
      `INSERT INTO agents (agent_id, parent_id, depth, name, role, status, updated_at, summary, dispatch_meta_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET parent_id = excluded.parent_id, depth = excluded.depth, name = excluded.name,
         role = excluded.role, status = excluded.status, updated_at = excluded.updated_at,
         summary = excluded.summary, dispatch_meta_json = COALESCE(excluded.dispatch_meta_json, agents.dispatch_meta_json)`,
    ).run(
      a.agentId,
      a.parentId ?? null,
      a.depth ?? null,
      a.name,
      a.role,
      a.status,
      a.updatedAt,
      a.summary ?? null,
      a.dispatchMeta ? JSON.stringify(a.dispatchMeta) : null,
    );
    this.agentsDirty = true;
  }

  saveAgentGraphSnapshot(snapshot: { agents?: StoredAgent[]; [key: string]: unknown }): void {
    const agents = snapshot.agents;
    if (agents) {
      this.db.transaction(() => {
        this.db.run('DELETE FROM agents');
        for (const agent of agents) this.saveAgent(agent);
      })();
    }
    atomicWriteJson(join(this.stateDir, 'agents.json'), snapshot);
    this.agentsDirty = false;
  }

  loadAgentGraphSnapshot(): { agents?: StoredAgent[]; updatedAt?: string } | null {
    if (this.db.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='summary'").get()) {
      const hasDepth = Boolean(this.db.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='depth'").get());
      const hasDispatchMeta = Boolean(this.db.query("SELECT 1 FROM pragma_table_info('agents') WHERE name='dispatch_meta_json'").get());
      const sql = `SELECT agent_id AS agentId, parent_id AS parentId, ${hasDepth ? 'depth' : 'NULL AS depth'}, name, role, status,
          updated_at AS updatedAt, summary, ${hasDispatchMeta ? 'dispatch_meta_json AS dispatchMetaJson' : 'NULL AS dispatchMetaJson'} FROM agents ORDER BY rowid`;
      const agents = this.db.query(sql).all() as Array<{
        agentId: string;
        parentId: string | null;
        depth: number | null;
        name: string;
        role: string;
        status: string;
        updatedAt: string;
        summary: string | null;
        dispatchMetaJson: string | null;
      }>;
      if (agents.length) return {
        updatedAt: agents.reduce((last, a) => a.updatedAt > last ? a.updatedAt : last, ''),
        agents: agents.map(a => ({
          agentId: a.agentId,
          parentId: a.parentId,
          depth: a.depth ?? undefined,
          name: a.name,
          role: a.role,
          status: a.status,
          updatedAt: a.updatedAt,
          summary: a.summary ?? undefined,
          dispatchMeta: a.dispatchMetaJson ? (JSON.parse(a.dispatchMetaJson) as StoredDispatchMeta) : undefined,
        })),
      };
    }
    const path = join(this.stateDir, 'agents.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }

  flushAgents(): void {
    if (!this.agentsDirty) return;
    atomicWriteJson(join(this.stateDir, 'agents.json'), this.loadAgentGraphSnapshot());
    this.agentsDirty = false;
  }

  appendMessage(agentId: string, role: string, content: unknown): void {
    this.db
      .prepare('INSERT INTO messages (agent_id, role, content_json, created_at) VALUES (?, ?, ?, ?)')
      .run(agentId, role, JSON.stringify(content), new Date().toISOString());
  }

  listMessages(agentId: string): Array<{ role: string; content: unknown; createdAt: string }> {
    const rows = this.db
      .prepare('SELECT role, content_json, created_at FROM messages WHERE agent_id = ? ORDER BY id ASC')
      .all(agentId) as Array<{ role: string; content_json: string; created_at: string }>;
    return rows.map((r) => ({
      role: r.role,
      content: JSON.parse(r.content_json),
      createdAt: r.created_at,
    }));
  }

  saveAgentCheckpoint(checkpoint: Omit<AgentCheckpoint, 'updatedAt'>): void {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_checkpoints (agent_id, turn, stop_reason, history_json, pending_input_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           turn = excluded.turn,
           stop_reason = excluded.stop_reason,
           history_json = excluded.history_json,
           pending_input_json = excluded.pending_input_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        checkpoint.agentId,
        checkpoint.turn,
        checkpoint.stopReason ?? null,
        JSON.stringify(checkpoint.history),
        checkpoint.pendingInput === undefined ? null : JSON.stringify(checkpoint.pendingInput),
        updatedAt,
      );
  }

  loadAgentCheckpoint(agentId: string): AgentCheckpoint | null {
    const row = this.db
      .prepare(
        'SELECT agent_id, turn, stop_reason, history_json, pending_input_json, updated_at FROM agent_checkpoints WHERE agent_id = ?',
      )
      .get(agentId) as {
      agent_id: string;
      turn: number;
      stop_reason: string | null;
      history_json: string;
      pending_input_json: string | null;
      updated_at: string;
    } | null;
    if (!row) return null;
    return {
      agentId: row.agent_id,
      turn: row.turn,
      stopReason: row.stop_reason ?? undefined,
      history: JSON.parse(row.history_json) as unknown[],
      pendingInput: row.pending_input_json ? (JSON.parse(row.pending_input_json) as unknown) : undefined,
      updatedAt: row.updated_at,
    };
  }

  deleteAgentCheckpoint(agentId: string): void {
    this.db.prepare('DELETE FROM agent_checkpoints WHERE agent_id = ?').run(agentId);
  }

  appendAuditBriefAmendment(amendment: AuditBriefAmendment): void {
    const path = join(this.runDir, 'audit_brief_amendments.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(amendment)}\n`, 'utf8');
  }

  listAuditBriefAmendments(): AuditBriefAmendment[] {
    const path = join(this.runDir, 'audit_brief_amendments.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AuditBriefAmendment);
  }

  recordCoverage(input: {
    surface: string;
    riskArea: CoverageRiskArea;
    outcome: CoverageOutcome;
    evidence: string;
    agentName?: string;
    source?: 'agent_reported' | 'machine_observed';
  }): RecordCoverageResult {
    const requiresEvidence =
      input.outcome === 'ruled_out' ||
      input.outcome === 'not_applicable' ||
      input.outcome === 'needs_follow_up';
    if (requiresEvidence && !input.evidence.trim()) {
      return {
        success: false,
        error: `evidence is required when outcome is "${input.outcome}"`,
      };
    }

    const surfaceNorm = input.surface.trim().toLowerCase();
    const existing = this.db
      .prepare('SELECT entry_id FROM coverage_entries WHERE surface_norm = ? AND risk_area = ?')
      .get(surfaceNorm, input.riskArea) as { entry_id: string } | null;

    if (existing) {
      return {
        success: false,
        existingEntryId: existing.entry_id,
        error: `Coverage entry already exists for (${input.surface}, ${input.riskArea}) as "${existing.entry_id}". Use updateCoverage() instead.`,
      };
    }

    const entry: CoverageEntry = {
      entryId: `cov-${crypto.randomUUID().slice(0, 6)}`,
      surface: input.surface.trim(),
      riskArea: input.riskArea,
      outcome: input.outcome,
      evidence: input.evidence.trim(),
      agentName: input.agentName,
      createdAt: new Date().toISOString(),
      history: [],
      source: input.source ?? 'agent_reported',
    };

    this.db
      .prepare(
        'INSERT INTO coverage_entries (entry_id, surface_norm, risk_area, payload_json) VALUES (?, ?, ?, ?)',
      )
      .run(entry.entryId, surfaceNorm, entry.riskArea, JSON.stringify(entry));

    this.flushCoverageJson();
    return { success: true, entry };
  }

  updateCoverage(input: {
    entryId: string;
    outcome: CoverageOutcome;
    evidence: string;
    agentName?: string;
  }): RecordCoverageResult {
    const row = this.db
      .prepare('SELECT payload_json FROM coverage_entries WHERE entry_id = ?')
      .get(input.entryId) as { payload_json: string } | null;
    if (!row) {
      return { success: false, error: `Coverage entry "${input.entryId}" not found` };
    }
    const requiresEvidence =
      input.outcome === 'ruled_out' ||
      input.outcome === 'not_applicable' ||
      input.outcome === 'needs_follow_up';
    if (requiresEvidence && !input.evidence.trim()) {
      return {
        success: false,
        error: `evidence is required when outcome is "${input.outcome}"`,
      };
    }

    const current = JSON.parse(row.payload_json) as CoverageEntry;
    const now = new Date().toISOString();
    const updated: CoverageEntry = {
      ...current,
      outcome: input.outcome,
      evidence: input.evidence.trim(),
      agentName: input.agentName ?? current.agentName,
      updatedAt: now,
      history: [
        ...current.history,
        {
          outcome: current.outcome,
          evidence: current.evidence,
          agentName: current.agentName,
          recordedAt: current.updatedAt ?? current.createdAt,
        },
      ],
    };

    this.db
      .prepare('UPDATE coverage_entries SET payload_json = ? WHERE entry_id = ?')
      .run(JSON.stringify(updated), updated.entryId);

    this.flushCoverageJson();
    return { success: true, entry: updated };
  }

  listCoverage(): CoverageEntry[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM coverage_entries ORDER BY rowid ASC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as CoverageEntry);
  }

  private flushCoverageJson(): void {
    const entries = this.listCoverage();
    atomicWriteJson(join(this.runDir, 'coverage.json'), {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      entries,
    });
  }

  saveFinding(finding: Finding): void {
    this.db
      .prepare(
        `INSERT INTO findings (finding_id, state, severity, payload_json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(finding_id) DO UPDATE SET state = excluded.state, severity = excluded.severity, payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      )
      .run(finding.id, finding.state, finding.severity, JSON.stringify(finding), finding.updatedAt);
    atomicWriteJson(join(this.runDir, 'findings', `${finding.id}.json`), finding);
  }

  getFinding(findingId: string): Finding | null {
    const row = this.db
      .prepare('SELECT payload_json FROM findings WHERE finding_id = ?')
      .get(findingId) as { payload_json: string } | null;
    if (!row) return null;
    return JSON.parse(row.payload_json) as Finding;
  }

  listFindings(): Finding[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM findings ORDER BY finding_id ASC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as Finding);
  }

  savePrecondition(item: Precondition): void {
    this.db
      .prepare(
        `INSERT INTO preconditions (precondition_id, status, payload_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(precondition_id) DO UPDATE SET status = excluded.status, payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      )
      .run(item.id, item.status, JSON.stringify(item), item.updatedAt);
    atomicWriteJson(join(this.stateDir, 'preconditions.json'), this.listPreconditions());
  }

  getPrecondition(preconditionId: string): Precondition | null {
    const row = this.db
      .prepare('SELECT payload_json FROM preconditions WHERE precondition_id = ?')
      .get(preconditionId) as { payload_json: string } | null;
    if (!row) return null;
    return JSON.parse(row.payload_json) as Precondition;
  }

  listPreconditions(): Precondition[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM preconditions ORDER BY precondition_id ASC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as Precondition);
  }

  saveVerificationTicket(ticket: VerificationTicket): void {
    atomicWriteJson(join(this.runDir, 'verifications', ticket.findingId, 'ticket.json'), ticket);
  }

  saveVerificationResult(result: VerificationResult): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO verifications (ticket_id, finding_id, outcome, payload_json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET outcome = excluded.outcome, payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      )
      .run(result.ticketId, result.findingId, result.outcome, JSON.stringify(result), now);
    atomicWriteJson(join(this.runDir, 'verifications', result.findingId, 'result.json'), result);
  }

  listVerifications(): VerificationResult[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM verifications ORDER BY ticket_id ASC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as VerificationResult);
  }

  savePatchArtifact(findingId: string, diff: string, review: PatchReview): void {
    atomicWriteText(join(this.runDir, 'patches', `${findingId}.diff`), diff);
    atomicWriteJson(join(this.runDir, 'patches', `${findingId}.review.json`), review);
  }

  loadPatchDiff(findingId: string): string | null {
    const path = join(this.runDir, 'patches', `${findingId}.diff`);
    if (!existsSync(path)) return null;
    return readFileSync(path, 'utf8');
  }

  loadPatchReview(findingId: string): PatchReview | null {
    const path = join(this.runDir, 'patches', `${findingId}.review.json`);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as PatchReview;
  }

  listPatchReviews(): PatchReview[] {
    const dir = join(this.runDir, 'patches');
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.review.json'))
      .sort();
    return files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as PatchReview);
  }

  appendEvent(event: Record<string, unknown>): void {
    const eventsPath = join(this.stateDir, 'events.jsonl');
    // An interrupted previous writer may have left a partial record.
    const separator = !this.eventLogStarted && existsSync(eventsPath) ? '\n' : '';
    appendFileSync(eventsPath, `${separator}${JSON.stringify(event)}\n`, 'utf8');
    this.eventLogStarted = true;
  }

  listEvents(): Array<Record<string, unknown>> {
    return RunStore.readEvents(this.runDir);
  }

  static readEvents(runDir: string): Array<Record<string, unknown>> {
    return Array.from(replayEvents(runDir));
  }

  close(): void {
    try { this.flushAgents(); } finally { this.db.close(); }
  }
}
