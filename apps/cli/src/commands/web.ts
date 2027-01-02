import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '@shrike/router';
import type { Finding, VerificationResult } from '@shrike/schema';
import { RunStore } from '@shrike/store';
import { SHRIKE_WEB_UI_HTML } from './web-ui';

interface RunSummaryItem {
  runId: string;
  status: string;
  mode: string;
  updatedAt: string;
  findingsCount: number;
  highCount: number;
  verifiedCount: number;
}

function listRunSummaries(runsRoot: string): RunSummaryItem[] {
  if (!existsSync(runsRoot)) return [];
  const items: RunSummaryItem[] = [];
  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const runDir = join(runsRoot, entry.name);
    const dbPath = join(runDir, 'state', 'sessions.db');
    if (!existsSync(dbPath)) continue;
    try {
      const store = new RunStore(runsRoot, entry.name, { readonly: true });
      try {
        const meta = store.getRunMetadata(entry.name);
        const findings = store.listFindings();
        const verifications = store.listVerifications();
        items.push({
          runId: entry.name,
          status: meta?.status ?? 'unknown',
          mode: meta?.mode ?? 'deep',
          updatedAt: meta?.updatedAt ?? new Date(statSync(dbPath).mtimeMs).toISOString(),
          findingsCount: findings.length,
          highCount: findings.filter((f) => f.severity === 'high' && f.state !== 'RuledOut').length,
          verifiedCount: verifications.filter((v) => v.outcome === 'verified_reproducible').length,
        });
      } finally {
        store.close();
      }
    } catch {
      // Fallback to report.json / run.json when SQLite is temporarily unreadable.
      try {
        const repPath = join(runDir, 'report.json');
        const rep = existsSync(repPath) ? (JSON.parse(readFileSync(repPath, 'utf8')) as { meta?: { status?: string; mode?: string; updatedAt?: string }; findings?: Finding[] }) : undefined;
        const findings = rep?.findings ?? [];
        items.push({
          runId: entry.name,
          status: rep?.meta?.status ?? 'unknown',
          mode: rep?.meta?.mode ?? 'deep',
          updatedAt: rep?.meta?.updatedAt ?? new Date(statSync(dbPath).mtimeMs).toISOString(),
          findingsCount: findings.length,
          highCount: findings.filter((f) => f.severity === 'high' && f.state !== 'RuledOut').length,
          verifiedCount: findings.filter((f) => f.state === 'DynamicallyVerified').length,
        });
      } catch {}
    }
  }
  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function loadRunPayload(runsRoot: string, runId: string) {
  const runDir = resolve(runsRoot, runId);
  if (!runDir.startsWith(resolve(runsRoot)) || !existsSync(runDir)) return null;

  const repPath = join(runDir, 'report.json');
  const rep = existsSync(repPath)
    ? (JSON.parse(readFileSync(repPath, 'utf8')) as {
        meta?: Record<string, unknown>;
        findings?: Finding[];
        coverage?: unknown[];
        preconditions?: unknown[];
        costLedger?: unknown[];
      })
    : undefined;

  let meta = rep?.meta;
  let findings: Finding[] = rep?.findings ?? [];
  let coverage: unknown[] = rep?.coverage ?? [];
  let preconditions: unknown[] = rep?.preconditions ?? [];
  let agents: unknown[] = [];
  const verificationsByFinding: Record<string, VerificationResult> = {};

  if (existsSync(join(runDir, 'state', 'sessions.db'))) {
    try {
      const store = new RunStore(runsRoot, runId, { readonly: true });
      try {
        meta = (store.getRunMetadata(runId) as unknown as Record<string, unknown>) ?? meta;
        findings = store.listFindings();
        coverage = store.listCoverage();
        preconditions = store.listPreconditions();
        agents = store.loadAgentGraphSnapshot()?.agents ?? [];
        for (const v of store.listVerifications()) {
          verificationsByFinding[v.findingId] = v;
        }
      } finally {
        store.close();
      }
    } catch {
      // Fall through to atomic JSON artifacts below.
    }
  }

  if (Object.keys(verificationsByFinding).length === 0) {
    const verDir = join(runDir, 'verifications');
    if (existsSync(verDir)) {
      for (const entry of readdirSync(verDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const rp = join(verDir, entry.name, 'result.json');
        if (existsSync(rp)) {
          try {
            const v = JSON.parse(readFileSync(rp, 'utf8')) as VerificationResult;
            if (v?.findingId) verificationsByFinding[v.findingId] = v;
          } catch {}
        }
      }
    }
  }

  return {
    meta,
    findings,
    coverage,
    preconditions,
    agents,
    verificationsByFinding,
    costLedger: rep?.costLedger ?? [],
  };
}

export async function runWebCommand(args: string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'runs-dir': { type: 'string' },
        port: { type: 'string' },
        host: { type: 'string' },
      },
    });
    const { config } = loadConfig(values.config);
    const runsRoot = resolve(values['runs-dir'] ?? config.reporting.runsDir);
    const port = Number(values.port ?? 4888);
    const host = values.host ?? '127.0.0.1';
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error('--port must be a valid TCP port (1-65535)');
    }

    const server = Bun.serve({
      hostname: host,
      port,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/' || url.pathname === '/index.html') {
          return new Response(SHRIKE_WEB_UI_HTML, {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (url.pathname === '/api/runs') {
          return Response.json({ runs: listRunSummaries(runsRoot), runsRoot });
        }
        if (url.pathname.startsWith('/api/runs/')) {
          const runId = decodeURIComponent(url.pathname.slice('/api/runs/'.length));
          const payload = loadRunPayload(runsRoot, runId);
          if (!payload) return Response.json({ error: 'Run not found' }, { status: 404 });
          return Response.json(payload);
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      },
    });

    console.log(`Shrike Web Viewer running at http://${host}:${server.port}`);
    console.log(`  Runs dir: ${runsRoot}`);
    console.log(`  Press Ctrl+C to stop.`);

    await new Promise<void>((res) => {
      process.once('SIGINT', () => {
        server.stop();
        res();
      });
      process.once('SIGTERM', () => {
        server.stop();
        res();
      });
    });
    return 0;
  } catch (err) {
    console.error(`shrike web failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
