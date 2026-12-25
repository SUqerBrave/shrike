import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ToolBus } from '@shrike/mcp-server';
import type { ModelRouter } from '@shrike/router';
import {
  DeferredSandboxSession,
  DockerSandboxSession,
  selectVerificationMode,
  type SandboxSession,
} from '@shrike/sandbox';
import type { AuditUnit, Finding, RunMetadata, ShrikeConfig } from '@shrike/schema';
import { RunStore, atomicWriteJson, atomicWriteText } from '@shrike/store';
import { AgentCoordinator } from './coordinator';
import { runPatchAndBlindReviewStage } from './patch-stage';
import { renderMarkdownReport, renderSarifReport } from './report';
import { runDynamicVerificationStage } from './verifier';

export function findLatestRunId(runsRoot: string): string | null {
  const absRoot = resolve(runsRoot);
  if (!existsSync(absRoot)) return null;
  const entries = readdirSync(absRoot)
    .map((name) => {
      const full = join(absRoot, name);
      try {
        const st = statSync(full);
        return st.isDirectory() && existsSync(join(full, 'state', 'sessions.db'))
          ? { name, mtimeMs: st.mtimeMs }
          : null;
      } catch {
        return null;
      }
    })
    .filter((x): x is { name: string; mtimeMs: number } => x !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries[0]?.name ?? null;
}

export interface ResumeAuditOptions {
  readonly runId: string;
  readonly runsDir?: string;
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly verifyMode?: 'auto' | 'dynamic' | 'static-only';
  readonly enablePatch?: boolean;
  readonly sandboxFactory?: () => Promise<SandboxSession>;
  readonly toolBus?: ToolBus;
}

export interface ResumeAuditResult {
  readonly runId: string;
  readonly runDir: string;
  readonly meta: RunMetadata;
  readonly findings: Finding[];
  readonly skippedAgents: number;
  readonly patchSummary?: { approved: string[]; withheld: string[] };
}

export async function resumeAuditRun(opts: ResumeAuditOptions): Promise<ResumeAuditResult> {
  const runsRoot = resolve(opts.runsDir ?? opts.config.reporting.runsDir);
  const runStore = RunStore.openExisting(runsRoot, opts.runId);
  const coordinator = new AgentCoordinator(runStore);
  const toolBus = opts.toolBus ?? new ToolBus();

  try {
    const meta = runStore.getRunMetadata(opts.runId);
    if (!meta) {
      throw new Error(`Run metadata missing for "${opts.runId}"`);
    }

    const absTarget = meta.targets[0]!;
    const liveTargetUrl = meta.targets.find((t) => /^https?:\/\//i.test(t));

    // Restore prior agent graph snapshot and count completed nodes
    const snap = runStore.loadAgentGraphSnapshot();
    let skippedAgents = 0;
    if (snap && Array.isArray(snap.agents)) {
      for (const a of snap.agents) {
        coordinator.register({
          agentId: a.agentId,
          parentId: a.parentId,
          name: a.name,
          role: a.role as 'auditor_deep',
          status: a.status as 'completed',
        });
        if (a.status === 'completed') skippedAgents += 1;
      }
    } else {
      coordinator.register({
        agentId: 'root',
        name: 'Root Audit Coordinator',
        role: 'auditor_deep',
        status: 'running',
      });
    }

    const unitsPath = join(runStore.runDir, 'static', 'call_chains.json');
    const units: AuditUnit[] = existsSync(unitsPath)
      ? (JSON.parse(readFileSync(unitsPath, 'utf8')) as AuditUnit[])
      : [];

    const verifyMode = opts.verifyMode ?? meta.verifyMode;
    const resumedMeta: RunMetadata = {
      ...meta,
      verifyMode,
      status: 'running',
      pauseReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    runStore.saveRunMetadata(resumedMeta);

    // Resume Stage 3.5 for any remaining StaticConfirmed / QueuedForPoC findings
    if (verifyMode !== 'static-only') {
      const pendingPoC = runStore
        .listFindings()
        .some((f) => f.state === 'StaticConfirmed' || f.state === 'QueuedForPoC');
      if (pendingPoC) {
        const factory =
          opts.sandboxFactory ??
          (() =>
            DockerSandboxSession.start({
              runId: opts.runId,
              repoRoot: absTarget,
              workDir: join(runStore.runDir, 'verifications'),
              config: opts.config.sandbox,
            }));
        const deferred = new DeferredSandboxSession(`sb-resume-${opts.runId}`, factory);
        try {
          const selectedMode = selectVerificationMode({
            targetUrl: liveTargetUrl,
            repoRoot: absTarget,
            preferredStrategy: opts.config.sandbox.preferredDynamicStrategy,
            dockerAvailable: Bun.which('docker') !== null,
          });
          await runDynamicVerificationStage({
            runId: opts.runId,
            repoRoot: absTarget,
            config: opts.config,
            router: opts.router,
            runStore,
            coordinator,
            toolBus,
            units,
            sandboxSession: deferred,
            mode: selectedMode,
            targetBaseUrl: liveTargetUrl,
          });
        } finally {
          await deferred.teardown();
        }
      }
    }

    // Resume Stage 4 if requested
    let patchSummary: { approved: string[]; withheld: string[] } | undefined;
    if (opts.enablePatch) {
      patchSummary = await runPatchAndBlindReviewStage({
        runId: opts.runId,
        repoRoot: absTarget,
        config: opts.config,
        router: opts.router,
        runStore,
        coordinator,
        toolBus,
        units,
      });
    }

    const finalFindings = runStore.listFindings();
    const coverage = runStore.listCoverage();
    const preconditions = runStore.listPreconditions();
    const brief = runStore.loadAuditBrief();
    const completedMeta: RunMetadata = {
      ...resumedMeta,
      status: 'completed',
      pauseReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    runStore.saveRunMetadata(completedMeta);
    coordinator.setStatus('root', 'completed', `Resumed and completed (${finalFindings.length} finding(s))`);

    atomicWriteText(
      join(runStore.runDir, 'report.md'),
      renderMarkdownReport({
        meta: completedMeta,
        brief,
        findings: finalFindings,
        coverage,
        preconditions,
      }),
    );
    atomicWriteJson(join(runStore.runDir, 'report.json'), {
      meta: completedMeta,
      costLedger: opts.router.ledger.snapshot(),
      findings: finalFindings,
      coverage,
      preconditions,
      patchSummary,
    });
    atomicWriteJson(
      join(runStore.runDir, 'report.sarif'),
      renderSarifReport({ meta: completedMeta, findings: finalFindings }),
    );

    return {
      runId: opts.runId,
      runDir: runStore.runDir,
      meta: completedMeta,
      findings: finalFindings,
      skippedAgents,
      patchSummary,
    };
  } finally {
    runStore.close();
  }
}
