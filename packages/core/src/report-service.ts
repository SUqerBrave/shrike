import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CostLedgerEntry } from '@shrike/router';
import type {
  CoverageEntry,
  Finding,
  Precondition,
  RunMetadata,
  ShrikeConfig,
  TargetGitRevision,
} from '@shrike/schema';
import { atomicWriteJson, atomicWriteText, type RunStore } from '@shrike/store';
import type { PatchStageSummary } from './patch-stage';
import { renderMarkdownReport, renderSarifReport } from './report';

export const REPORT_VERSION = 1;

function publicOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  } catch {
    // Malformed URLs and unsupported schemes must not be copied into reports.
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function pick(value: unknown, keys: readonly string[]) {
  const source = record(value);
  return Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]));
}

// Apply the same projection to live configuration and previously stored snapshots.
function projectSnapshot(source: Record<string, unknown>) {
  const providers = Object.fromEntries(Object.entries(record(source.providers)).map(([id, provider]) => [
    id, { ...pick(provider, ['runtime', 'billing', 'policyZone']), baseUrl: publicOrigin(record(provider).baseUrl) },
  ]));
  const modelRoles = Object.fromEntries(Object.entries(record(source.modelRoles)).map(([role, settings]) => [
    role, pick(settings, ['primary', 'effort', 'policyZone']),
  ]));
  const engine = record(source.staticEngine);
  return {
    effective: pick(source.effective, ['mode', 'verifyMode', 'scopeMode', 'failOn', 'formats', 'maxBudgetUsd']),
    modelRoles,
    budget: pick(source.budget, ['maxUsd', 'maxLlmAttemptsPerRun', 'maxConcurrentAgents', 'maxTurnsPerAgent', 'maxTurnsByRole',
      'maxWallClockSecPerAgent', 'submitGraceTurns', 'warnThresholds']),
    staticEngine: {
      ...pick(engine, ['useNativeIndexer', 'maxCallChainDepth']),
      scanners: pick(engine.scanners, ['opengrep', 'astGrep', 'gitleaks', 'trivyFs']),
    },
    sandbox: pick(source.sandbox, ['verifyMode', 'preferredDynamicStrategy', 'timeoutSec', 'backend']),
    reporting: pick(source.reporting, ['defaultFormats', 'defaultFailOn']),
    providers,
  };
}

export function safeRunMetadata(meta: RunMetadata): RunMetadata {
  return meta.configSnapshot ? { ...meta, configSnapshot: projectSnapshot(meta.configSnapshot) } : meta;
}

export function captureGitRevision(targetPath: string): TargetGitRevision | undefined {
  try {
    const rev = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], {
      cwd: targetPath,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (rev.exitCode !== 0) return undefined;
    const commit = rev.stdout.toString('utf8').trim();
    if (!commit) return undefined;

    const branchProc = Bun.spawnSync(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: targetPath,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const rawBranch = branchProc.exitCode === 0 ? branchProc.stdout.toString('utf8').trim() : '';
    const branch = rawBranch && rawBranch !== 'HEAD' ? rawBranch : undefined;

    const statusProc = Bun.spawnSync(['git', 'status', '--porcelain'], {
      cwd: targetPath,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const dirty = statusProc.exitCode === 0 && statusProc.stdout.toString('utf8').trim().length > 0;
    return { commit, ...(branch ? { branch } : {}), dirty };
  } catch {
    return undefined;
  }
}

export function sanitizeConfigSnapshot(
  config: ShrikeConfig,
  effective?: {
    mode?: string;
    verifyMode?: string;
    scopeMode?: string;
    failOn?: string;
    formats?: readonly string[];
    maxBudgetUsd?: number | null;
  },
): Record<string, unknown> {
  return projectSnapshot({ ...config, effective });
}

// A router may be reused across runs. Attribute only the counters added by this invocation.
export function ledgerDelta(before: CostLedgerEntry[], after: CostLedgerEntry[]): CostLedgerEntry[] {
  const key = (e: CostLedgerEntry) => JSON.stringify([e.providerId, e.modelId, e.role]);
  const prior = new Map(before.map(e => [key(e), e]));
  return after.flatMap(e => {
    const prev = prior.get(key(e));
    if (!prev) return [e];
    if (prev.calls === e.calls) return [];
    return [{
      ...e,
      calls: e.calls - prev.calls,
      inputTokens: e.inputTokens - prev.inputTokens,
      outputTokens: e.outputTokens - prev.outputTokens,
      cacheReadTokens: e.cacheReadTokens - prev.cacheReadTokens,
      cacheWriteTokens: e.cacheWriteTokens - prev.cacheWriteTokens,
      estimatedUsd: e.estimatedUsd - prev.estimatedUsd,
      durationMs: e.durationMs - prev.durationMs,
    }];
  });
}

export interface ReportJsonDocument {
  reportVersion: number;
  meta: RunMetadata;
  findings: Finding[];
  coverage: CoverageEntry[];
  preconditions: Precondition[];
  gitRevision?: TargetGitRevision;
  configSnapshot?: Record<string, unknown>;
  costLedger?: CostLedgerEntry[];
  patchSummary?: PatchStageSummary;
}

interface ReportExtras {
  costLedger?: CostLedgerEntry[];
  patchSummary?: PatchStageSummary;
  gitRevision?: TargetGitRevision;
  configSnapshot?: Record<string, unknown>;
}

export function loadReportJson(runDir: string): ReportJsonDocument | null {
  const jsonPath = join(runDir, 'report.json');
  if (!existsSync(jsonPath)) return null;
  const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as Partial<ReportJsonDocument>;
  return {
    reportVersion: typeof raw.reportVersion === 'number' ? raw.reportVersion : 0,
    meta: raw.meta as RunMetadata,
    findings: Array.isArray(raw.findings) ? raw.findings : [],
    coverage: Array.isArray(raw.coverage) ? raw.coverage : [],
    preconditions: Array.isArray(raw.preconditions) ? raw.preconditions : [],
    gitRevision: raw.gitRevision ?? raw.meta?.gitRevision,
    configSnapshot: raw.configSnapshot ?? raw.meta?.configSnapshot,
    costLedger: raw.costLedger,
    patchSummary: raw.patchSummary,
  };
}

export function checkPreviousReport(store: RunStore, runId: string): Partial<ReportJsonDocument> {
  const path = join(store.runDir, 'report.json');
  if (!existsSync(path)) return {};
  const invalid = () => new Error('Invalid or unrelated report.json. Original file preserved. Check the report before retrying.');
  let doc: Partial<ReportJsonDocument>;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw invalid();
  }
  // Older reports may consist solely of cost and patch metadata.
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
      (!doc.meta && !doc.costLedger && !doc.patchSummary) ||
      (doc.meta !== undefined && (doc.meta?.runId !== runId || !Array.isArray(doc.findings))) ||
      (doc.reportVersion !== undefined && doc.reportVersion !== REPORT_VERSION && doc.reportVersion !== 0) ||
      (doc.reportVersion === REPORT_VERSION && (!doc.meta || !Array.isArray(doc.coverage) ||
        !Array.isArray(doc.preconditions) || !Array.isArray(doc.costLedger))) ||
      (doc.costLedger !== undefined && (!Array.isArray(doc.costLedger) ||
        doc.costLedger.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry)))) ||
      (doc.patchSummary !== undefined && (!Array.isArray(doc.patchSummary?.approved) ||
        !Array.isArray(doc.patchSummary?.withheld)))) throw invalid();
  return doc;
}

export function writeReports(store: RunStore, meta: RunMetadata, extras: ReportExtras = {}, fresh = false) {
  const findings = store.listFindings();
  const jsonPath = join(store.runDir, 'report.json');
  const previous = checkPreviousReport(store, meta.runId);
  if (fresh && existsSync(jsonPath)) throw new Error('Refusing to overwrite an existing report.json for a new run.');
  const reportVersion = meta.reportVersion ?? (typeof previous.reportVersion === 'number' ? previous.reportVersion : REPORT_VERSION);
  const gitRevision = extras.gitRevision ?? meta.gitRevision ?? previous.gitRevision ?? previous.meta?.gitRevision;
  const snapshot = extras.configSnapshot ?? meta.configSnapshot ?? previous.configSnapshot ?? previous.meta?.configSnapshot;
  const configSnapshot = snapshot && projectSnapshot(snapshot);
  const enrichedMeta: RunMetadata = {
    ...meta,
    llmAttempts: store.getLlmAttempts(),
    reportVersion,
    ...(gitRevision ? { gitRevision } : {}),
    ...(configSnapshot ? { configSnapshot } : {}),
  };

  const data = {
    meta: enrichedMeta,
    findings,
    coverage: store.listCoverage(),
    preconditions: store.listPreconditions(),
  };
  const reportPaths: Record<string, string> = {};
  const formats = enrichedMeta.formats ?? ['md', 'json', 'sarif'];
  if (formats.includes('json')) {
    atomicWriteJson(jsonPath, {
      reportVersion,
      ...data,
      ...(gitRevision ? { gitRevision } : {}),
      ...(configSnapshot ? { configSnapshot } : {}),
      costLedger: [...(previous.costLedger ?? []), ...(extras.costLedger ?? [])],
      patchSummary: extras.patchSummary ?? previous.patchSummary,
    });
    reportPaths.json = jsonPath;
  }
  if (formats.includes('md')) {
    const path = join(store.runDir, 'report.md');
    atomicWriteText(path, renderMarkdownReport({ ...data, brief: store.loadAuditBrief() }));
    reportPaths.md = path;
  }
  if (formats.includes('sarif')) {
    const path = join(store.runDir, 'report.sarif');
    atomicWriteJson(path, renderSarifReport({ meta: enrichedMeta, findings }));
    reportPaths.sarif = path;
  }
  return { findings, reportPaths, meta: enrichedMeta };
}

export interface ReportConsistencyResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  checkedFiles: string[];
}

export function verifyReportConsistency(runDir: string, store?: RunStore): ReportConsistencyResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const checkedFiles: string[] = [];

  const runJsonPath = join(runDir, 'run.json');
  let runJsonMeta: RunMetadata | null = null;
  if (!existsSync(runJsonPath)) {
    errors.push('Missing run.json');
  } else {
    checkedFiles.push('run.json');
    try {
      runJsonMeta = JSON.parse(readFileSync(runJsonPath, 'utf8')) as RunMetadata;
    } catch (err) {
      errors.push(`Invalid run.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let dbMeta: RunMetadata | null = null;
  let storedFindings: Finding[] | undefined;
  let dbFindingsCount: number | null = null;
  let dbActiveFindingsCount: number | null = null;
  if (store && runJsonMeta?.runId) {
    dbMeta = store.getRunMetadata(runJsonMeta.runId);
    const dbFindings = storedFindings = store.listFindings();
    dbFindingsCount = dbFindings.length;
    dbActiveFindingsCount = dbFindings.filter((f) => f.state !== 'RuledOut').length;
    if (!dbMeta) {
      errors.push(`SQLite missing metadata for run "${runJsonMeta.runId}"`);
    } else {
      if (!isDeepStrictEqual(dbMeta, runJsonMeta)) errors.push('Run metadata differs between SQLite and run.json');
      if (dbMeta.status !== runJsonMeta.status) {
        errors.push(`Status mismatch: SQLite="${dbMeta.status}" vs run.json="${runJsonMeta.status}"`);
      }
      if (dbMeta.workers?.completed !== runJsonMeta.workers?.completed || dbMeta.workers?.total !== runJsonMeta.workers?.total) {
        errors.push(`Worker counts mismatch between SQLite and run.json`);
      }
    }
  }

  const meta = dbMeta ?? runJsonMeta;
  if (!meta) {
    return { ok: false, errors, warnings, checkedFiles };
  }

  const formats = meta.formats ?? ['md', 'json', 'sarif'];
  let jsonFindingsCount: number | null = null;
  let jsonActiveFindingsCount: number | null = null;

  if (formats.includes('json')) {
    const jsonPath = join(runDir, 'report.json');
    if (!existsSync(jsonPath)) {
      errors.push('Missing expected report.json');
    } else {
      checkedFiles.push('report.json');
      try {
        const doc = JSON.parse(readFileSync(jsonPath, 'utf8')) as Partial<ReportJsonDocument>;
        if (typeof doc.reportVersion !== 'number') {
          warnings.push('Legacy report.json missing reportVersion');
        }
        if (!doc.meta || doc.meta.runId !== meta.runId) {
          errors.push(`report.json runId mismatch: expected "${meta.runId}", got "${doc.meta?.runId}"`);
        }
        if (doc.meta && doc.meta.status !== meta.status) {
          errors.push(`report.json status mismatch: expected "${meta.status}", got "${doc.meta.status}"`);
        }
        if (store && storedFindings) {
          if (!isDeepStrictEqual(doc.meta, meta)) errors.push('report.json metadata differs from SQLite');
          if (!isDeepStrictEqual(doc.findings, storedFindings)) errors.push('report.json findings differ from SQLite');
          if (!isDeepStrictEqual(doc.coverage, store.listCoverage())) errors.push('report.json coverage differs from SQLite');
          if (!isDeepStrictEqual(doc.preconditions, store.listPreconditions())) errors.push('report.json preconditions differ from SQLite');
          if (meta.reportVersion !== undefined && (doc.reportVersion !== meta.reportVersion ||
              !isDeepStrictEqual(doc.gitRevision, meta.gitRevision) ||
              !isDeepStrictEqual(doc.configSnapshot, meta.configSnapshot))) {
            errors.push('report.json provenance differs from SQLite');
          }
        }
        if (!Array.isArray(doc.findings)) {
          errors.push('report.json missing findings array');
        } else {
          jsonFindingsCount = doc.findings.length;
          jsonActiveFindingsCount = doc.findings.filter((f) => f.state !== 'RuledOut').length;
          if (dbFindingsCount !== null && jsonFindingsCount !== dbFindingsCount) {
            errors.push(`Findings count mismatch: SQLite=${dbFindingsCount} vs report.json=${jsonFindingsCount}`);
          }
        }
      } catch (err) {
        errors.push(`Invalid report.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (formats.includes('sarif')) {
    const sarifPath = join(runDir, 'report.sarif');
    if (!existsSync(sarifPath)) {
      errors.push('Missing expected report.sarif');
    } else {
      checkedFiles.push('report.sarif');
      try {
        const sarif = JSON.parse(readFileSync(sarifPath, 'utf8')) as {
          runs?: Array<{ results?: unknown[]; properties?: { runId?: string; status?: string } }>;
        };
        if (storedFindings && meta.reportVersion === REPORT_VERSION) {
          const expected = renderSarifReport({ meta, findings: storedFindings });
          if (!isDeepStrictEqual(sarif, JSON.parse(JSON.stringify(expected)))) errors.push('report.sarif content differs from SQLite');
        }
        const run0 = sarif.runs?.[0];
        if (!run0) {
          errors.push('report.sarif missing runs[0]');
        } else {
          if (run0.properties?.runId !== meta.runId) {
            errors.push(`report.sarif runId mismatch: expected "${meta.runId}", got "${run0.properties?.runId}"`);
          }
          if (run0.properties?.status !== meta.status) {
            errors.push(`report.sarif status mismatch: expected "${meta.status}", got "${run0.properties?.status}"`);
          }
          const sarifCount = Array.isArray(run0.results) ? run0.results.length : -1;
          const expectedActive = dbActiveFindingsCount ?? jsonActiveFindingsCount;
          if (expectedActive !== null && sarifCount !== expectedActive) {
            errors.push(`Active findings mismatch: expected ${expectedActive} vs report.sarif=${sarifCount}`);
          }
        }
      } catch (err) {
        errors.push(`Invalid report.sarif: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (formats.includes('md')) {
    const mdPath = join(runDir, 'report.md');
    if (!existsSync(mdPath)) {
      errors.push('Missing expected report.md');
    } else {
      checkedFiles.push('report.md');
      try {
        const md = readFileSync(mdPath, 'utf8');
        if (store && storedFindings && meta.reportVersion === REPORT_VERSION) {
          const expected = renderMarkdownReport({
            meta, findings: storedFindings, brief: store.loadAuditBrief(),
            coverage: store.listCoverage(), preconditions: store.listPreconditions(),
          });
          if (md !== expected) errors.push('report.md content differs from SQLite');
        }
        if (!md.includes(meta.runId)) {
          errors.push(`report.md does not reference runId "${meta.runId}"`);
        }
        if (!md.includes(`\`${meta.status}\``)) {
          errors.push(`report.md status does not match "${meta.status}"`);
        }
      } catch (err) {
        errors.push(`Unreadable report.md: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, checkedFiles };
}

export function finalizeReports(store: RunStore, meta: RunMetadata): void {
  store.saveRunMetadata(meta);
  const check = verifyReportConsistency(store.runDir, store);
  if (!check.ok) {
    store.saveRunMetadata({ ...meta, status: 'failed', updatedAt: new Date().toISOString() });
    throw new Error(`Report consistency check failed: ${check.errors.join('; ')}`);
  }
}
