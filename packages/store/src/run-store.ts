import { Database } from 'bun:sqlite';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  AuditBrief,
  AuditBriefAmendment,
  CoverageEntry,
  CoverageOutcome,
  CoverageRiskArea,
  Finding,
  PatchReview,
  Precondition,
  RunMetadata,
  VerificationResult,
  VerificationTicket,
} from '@shrike/schema';

export function atomicWriteText(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, targetPath);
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

export class RunStore {
  readonly runDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly db: Database;

  constructor(runsRoot: string, runId: string, options?: { readonly: boolean }) {
    this.runDir = resolve(runsRoot, runId);
    this.stateDir = join(this.runDir, 'state');
    this.dbPath = join(this.stateDir, 'sessions.db');
    if (options?.readonly) {
      this.db = new Database(this.dbPath, { readonly: true });
      return;
    }
    mkdirSync(this.stateDir, { recursive: true });
    mkdirSync(join(this.runDir, 'static'), { recursive: true });
    mkdirSync(join(this.runDir, 'findings'), { recursive: true });
    mkdirSync(join(this.runDir, 'verifications'), { recursive: true });
    mkdirSync(join(this.runDir, 'patches'), { recursive: true });
    this.db = new Database(this.dbPath);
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
      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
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
    `);
  }

  static openExisting(runsRoot: string, runId: string): RunStore {
    const runDir = resolve(runsRoot, runId);
    const dbPath = join(runDir, 'state', 'sessions.db');
    if (!existsSync(runDir) || !existsSync(dbPath)) {
      throw new Error(`Run "${runId}" not found at ${runDir}`);
    }
    return new RunStore(runsRoot, runId);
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

  saveAgentGraphSnapshot(snapshot: {
    agents?: Array<{
      agentId: string;
      parentId?: string | null;
      name: string;
      role: string;
      status: string;
      updatedAt: string;
    }>;
    [key: string]: unknown;
  }): void {
    if (Array.isArray(snapshot.agents)) {
      const stmt = this.db.prepare(
        `INSERT INTO agents (agent_id, parent_id, name, role, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name, role = excluded.role, status = excluded.status, updated_at = excluded.updated_at`,
      );
      for (const a of snapshot.agents) {
        stmt.run(a.agentId, a.parentId ?? null, a.name, a.role, a.status, a.updatedAt);
      }
    }
    atomicWriteJson(join(this.stateDir, 'agents.json'), snapshot);
  }

  loadAgentGraphSnapshot(): {
    agents?: Array<{
      agentId: string;
      parentId?: string | null;
      name: string;
      role: string;
      status: string;
      summary?: string;
      updatedAt: string;
    }>;
    [key: string]: unknown;
  } | null {
    const path = join(this.stateDir, 'agents.json');
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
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
    appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, 'utf8');
  }

  listEvents(): Array<Record<string, unknown>> {
    return RunStore.readEvents(this.runDir);
  }

  static readEvents(runDir: string): Array<Record<string, unknown>> {
    const eventsPath = join(runDir, 'state', 'events.jsonl');
    if (!existsSync(eventsPath)) return [];
    const lines = readFileSync(eventsPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const out: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore truncated trailing line
      }
    }
    return out;
  }

  close(): void {
    this.db.close();
  }
}
