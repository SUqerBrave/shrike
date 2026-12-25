import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ToolBus } from '@shrike/mcp-server';
import { renderAuditUnitInput, renderAuditorSystemPrompt, type SkillName } from '@shrike/prompts';
import type { ModelRouter } from '@shrike/router';
import {
  DeferredSandboxSession,
  DockerSandboxSession,
  selectVerificationMode,
  type SandboxSession,
} from '@shrike/sandbox';
import {
  type AuditBrief,
  type AuditUnit,
  type Finding,
  type FindingSeverity,
  type RunMetadata,
  type ShrikeConfig,
} from '@shrike/schema';
import { runStaticBaseline } from '@shrike/static-engine';
import { RunStore, atomicWriteJson, atomicWriteText } from '@shrike/store';
import { runAgentLoop } from './agent-loop';
import { AgentCoordinator } from './coordinator';
import { runPatchAndBlindReviewStage } from './patch-stage';
import { renderMarkdownReport, renderSarifReport } from './report';
import { runDynamicVerificationStage } from './verifier';

export interface AuditPipelineOptions {
  readonly targetPath: string;
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly runId?: string;
  readonly runsDir?: string;
  readonly briefPath?: string;
  readonly entryFilter?: string;
  readonly scopeMode?: 'auto' | 'diff' | 'full';
  readonly diffBase?: string;
  readonly mode?: 'quick' | 'standard' | 'deep';
  readonly verifyMode?: 'auto' | 'dynamic' | 'static-only';
  readonly maxBudgetUsd?: number | null;
  readonly nonInteractive?: boolean;
  readonly failOn?: FindingSeverity;
  readonly formats?: readonly ('md' | 'json' | 'sarif')[];
  readonly toolBus?: ToolBus;
  readonly liveTargetUrl?: string;
  readonly sandboxFactory?: () => Promise<SandboxSession>;
  readonly enablePatch?: boolean;
}

export interface AuditPipelineResult {
  readonly runId: string;
  readonly runDir: string;
  readonly exitCode: number;
  readonly meta: RunMetadata;
  readonly findings: Finding[];
  readonly unitsAudited: number;
  readonly reportPaths: Record<string, string>;
}

function parseSimpleBriefFile(path: string, fallbackUnits: readonly AuditUnit[]): AuditBrief {
  const text = readFileSync(path, 'utf8').trim();
  return {
    moduleOverview: text.slice(0, 600) || `Provided AuditBrief for ${fallbackUnits.length} unit(s).`,
    rolesAndPermissions: [],
    trustBoundaries: [],
    knownProtections: [
      {
        category: 'other',
        description: `Loaded from operator-supplied brief file: ${path}`,
        certainty: 'verified',
      },
    ],
    updatedAt: new Date().toISOString(),
  };
}

function buildAutoBrief(targetPath: string, units: readonly AuditUnit[]): { brief: AuditBrief; markdown: string } {
  const sharedResources = [...new Set(units.flatMap((u) => u.siblings.map((s) => s.resource)))];
  const brief: AuditBrief = {
    moduleOverview: `自动测绘目标 \`${targetPath}\`，共识别 ${units.length} 个入口调用链，共享状态资源：[${sharedResources.join(', ') || '未识别'}]。`,
    rolesAndPermissions: [
      {
        role: 'authenticated_user',
        allowedActions: units.map((u) => u.entry.symbol),
        scopeConstraint: '需核实资源归属权（owner/tenant 绑定）',
        certainty: 'inferred',
      },
    ],
    trustBoundaries: [
      {
        source: 'HTTP params / body / query',
        trustLevel: 'untrusted',
        enforcement: '待审计确认',
        certainty: 'inferred',
      },
    ],
    knownProtections: [
      {
        category: 'db_isolation',
        description: '数据库默认事务隔离级别与唯一索引需人工确认。',
        certainty: 'inferred',
      },
    ],
    updatedAt: new Date().toISOString(),
  };
  const markdown = `# AuditBrief\n\n- **模块功能** [inferred]：${brief.moduleOverview}\n`;
  return { brief, markdown };
}

async function getChangedFiles(repoRoot: string, diffBase?: string): Promise<Set<string> | null> {
  try {
    const args = diffBase
      ? ['diff', '--name-only', diffBase]
      : ['diff', '--name-only', 'HEAD'];
    const proc = Bun.spawn(['git', ...args], { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' });
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code !== 0) return null;
    const files = stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    return files.length > 0 ? new Set(files) : null;
  } catch {
    return null;
  }
}

export async function runAuditPipeline(opts: AuditPipelineOptions): Promise<AuditPipelineResult> {
  const absTarget = resolve(opts.targetPath);
  const runId = opts.runId ?? `run-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${crypto.randomUUID().slice(0, 4)}`;
  const runsRoot = resolve(opts.runsDir ?? opts.config.reporting.runsDir);
  const runStore = new RunStore(runsRoot, runId);
  const coordinator = new AgentCoordinator(runStore);
  const toolBus = opts.toolBus ?? new ToolBus();

  const mode = opts.mode ?? 'deep';
  const verifyMode = opts.verifyMode ?? opts.config.sandbox.verifyMode;
  const scopeMode = opts.scopeMode ?? 'auto';
  const failOn = opts.failOn ?? opts.config.reporting.defaultFailOn;
  const formats = opts.formats ?? opts.config.reporting.defaultFormats;
  const now = new Date().toISOString();

  const meta: RunMetadata = {
    runId,
    targets: opts.liveTargetUrl ? [absTarget, opts.liveTargetUrl] : [absTarget],
    mode,
    verifyMode,
    scopeMode,
    status: 'running',
    createdAt: now,
    updatedAt: now,
  };
  runStore.saveRunMetadata(meta);

  let deferredSandbox: DeferredSandboxSession | null = null;
  if (verifyMode !== 'static-only') {
    const factory =
      opts.sandboxFactory ??
      (() =>
        DockerSandboxSession.start({
          runId,
          repoRoot: absTarget,
          workDir: join(runStore.runDir, 'verifications'),
          config: opts.config.sandbox,
        }));
    deferredSandbox = new DeferredSandboxSession(`sb-${runId}`, factory);
  }

  try {
    // Stage 0: Deterministic static baseline & cross-file call-chain slicing
    const baseline = await runStaticBaseline({
      targetPath: absTarget,
      config: opts.config.staticEngine,
      outputDir: join(runStore.runDir, 'static'),
    });

    let selectedUnits = baseline.units;
    if (opts.entryFilter) {
      const needle = opts.entryFilter.toLowerCase();
      selectedUnits = selectedUnits.filter(
        (u) =>
          u.unitId.toLowerCase() === needle ||
          u.entry.symbol.toLowerCase().includes(needle) ||
          u.entry.file.toLowerCase().includes(needle) ||
          u.sinks.some((s) => `${s.file}:${s.symbol}`.toLowerCase().includes(needle)),
      );
    } else if (scopeMode === 'diff') {
      const changed = await getChangedFiles(absTarget, opts.diffBase);
      if (changed) {
        selectedUnits = selectedUnits.filter(
          (u) =>
            changed.has(u.entry.file) ||
            u.callees.some((c) => changed.has(c.file)) ||
            u.sinks.some((s) => changed.has(s.file)),
        );
      }
    }

    // Stage 1: AuditBrief
    let brief: AuditBrief;
    if (opts.briefPath && existsSync(resolve(opts.briefPath))) {
      const absBrief = resolve(opts.briefPath);
      brief = parseSimpleBriefFile(absBrief, selectedUnits);
      runStore.saveAuditBrief(brief, readFileSync(absBrief, 'utf8'));
    } else {
      const auto = buildAutoBrief(absTarget, selectedUnits);
      brief = auto.brief;
      runStore.saveAuditBrief(brief, auto.markdown);
    }

    // Register Root coordinator node
    coordinator.register({
      agentId: 'root',
      name: 'Root Audit Coordinator',
      role: 'auditor_deep',
      status: 'running',
    });

    // Stage 2: Parallel specialist deep audit per AuditUnit (including signal-driven SAST/SCA)
    const hasExternalSast = baseline.signals.some(
      (s) => s.scanner === 'opengrep' || s.scanner === 'ast-grep' || s.scanner === 'gitleaks',
    );
    const hasDeps = baseline.dependencies.length > 0;
    const workerSpecs: Array<{ name: string; skills: SkillName[] }> =
      mode === 'quick'
        ? [
            {
              name: 'combined_auditor',
              skills: [
                'business_logic',
                'authnz',
                'race_conditions',
                'counterevidence',
                ...(hasExternalSast ? (['source_aware_sast'] as SkillName[]) : []),
                ...(hasDeps ? (['dependency_cve'] as SkillName[]) : []),
              ],
            },
          ]
        : [
            { name: 'business_logic_auditor', skills: ['business_logic', 'counterevidence'] },
            { name: 'authnz_auditor', skills: ['authnz', 'counterevidence'] },
            { name: 'race_condition_auditor', skills: ['race_conditions', 'counterevidence'] },
            ...(hasExternalSast || hasDeps
              ? [
                  {
                    name: 'sast_sca_auditor',
                    skills: [
                      'source_aware_sast',
                      'injection',
                      'ssrf',
                      'path_traversal',
                      'deserialization',
                      'dependency_cve',
                      'counterevidence',
                    ] as SkillName[],
                  },
                ]
              : []),
          ];

    const workerPromises: Array<Promise<void>> = [];
    for (const unit of selectedUnits) {
      const unitFiles = new Set([
        unit.entry.file,
        ...unit.middlewares.map((m) => m.file),
        ...unit.callees.map((c) => c.file),
        ...unit.sinks.map((s) => s.file),
      ]);
      const relatedSignals = baseline.signals.filter(
        (s) => s.scanner !== 'shrike-indexer' && unitFiles.has(s.file),
      );
      const unitPrompt = renderAuditUnitInput(brief, unit, relatedSignals);
      for (const spec of workerSpecs) {
        const agentId = `${unit.unitId}-${spec.name}`;
        const agentName = `${spec.name}@${unit.unitId}`;
        coordinator.register({
          agentId,
          parentId: 'root',
          name: agentName,
          role: 'auditor_deep',
          status: 'running',
        });

        workerPromises.push(
          (async () => {
            try {
              const session = await opts.router.spawnForRole('auditor_deep', {
                runId,
                agentId,
                systemPrompt: renderAuditorSystemPrompt({
                  skills: spec.skills,
                  targetContext: `目标单元：${unit.unitId} (${unit.entry.symbol})`,
                }),
                allowedTools: toolBus.getToolDefinitions('auditor_deep', false).map((t) => t.name),
                tools: toolBus.getToolDefinitions('auditor_deep', false),
                workspacePath: absTarget,
                workspaceMode: 'readonly',
              });

              const loopRes = await runAgentLoop({
                session,
                initialInput: unitPrompt,
                toolBus,
                toolContext: {
                  repoRoot: absTarget,
                  runStore,
                  units: baseline.units,
                  signals: baseline.signals,
                  dependencies: baseline.dependencies,
                  agentId,
                  agentName,
                  role: 'auditor_deep',
                  isRoot: false,
                  router: opts.router,
                  coordinator,
                },
                router: opts.router,
                maxTurns: opts.config.budget.maxTurnsPerAgent,
                maxBudgetUsd: opts.maxBudgetUsd ?? opts.config.budget.maxUsd,
              });
              await session.close();
              coordinator.setStatus(
                agentId,
                loopRes.completed ? 'completed' : 'failed',
                loopRes.error ?? loopRes.stopReason,
              );
            } catch (err) {
              coordinator.setStatus(
                agentId,
                'failed',
                err instanceof Error ? err.message : String(err),
              );
            }
          })(),
        );
      }
    }

    await Promise.all(workerPromises);

    // Stage 3.5: Dynamic PoC verification (sandbox_verifier / DeepSeek Flash 1214)
    if (verifyMode === 'static-only') {
      for (const f of runStore.listFindings()) {
        if (f.state === 'StaticConfirmed') {
          runStore.saveFinding({
            ...f,
            state: 'StaticOnlyConfirmed',
            updatedAt: new Date().toISOString(),
          });
        }
      }
    } else if (deferredSandbox) {
      const selectedMode = selectVerificationMode({
        targetUrl: opts.liveTargetUrl,
        repoRoot: absTarget,
        preferredStrategy: opts.config.sandbox.preferredDynamicStrategy,
        dockerAvailable: Bun.which('docker') !== null,
      });
      await runDynamicVerificationStage({
        runId,
        repoRoot: absTarget,
        config: opts.config,
        router: opts.router,
        runStore,
        coordinator,
        toolBus,
        units: baseline.units,
        sandboxSession: deferredSandbox,
        mode: selectedMode,
        targetBaseUrl: opts.liveTargetUrl,
      });
    }

    // Stage 4: Isolated Git Worktree patch authoring + independent blind review
    if (opts.enablePatch) {
      await runPatchAndBlindReviewStage({
        runId,
        repoRoot: absTarget,
        config: opts.config,
        router: opts.router,
        runStore,
        coordinator,
        toolBus,
        units: baseline.units,
      });
    }

    const finalFindings = runStore.listFindings();
    const coverage = runStore.listCoverage();
    const preconditions = runStore.listPreconditions();

    const completedMeta: RunMetadata = {
      ...meta,
      status: 'completed',
      updatedAt: new Date().toISOString(),
    };
    runStore.saveRunMetadata(completedMeta);
    coordinator.setStatus('root', 'completed', `Audited ${selectedUnits.length} unit(s), filed ${finalFindings.length} finding(s)`);

    const reportPaths: Record<string, string> = {};
    if (formats.includes('md')) {
      const mdPath = join(runStore.runDir, 'report.md');
      atomicWriteText(
        mdPath,
        renderMarkdownReport({
          meta: completedMeta,
          brief,
          findings: finalFindings,
          coverage,
          preconditions,
        }),
      );
      reportPaths.md = mdPath;
    }
    if (formats.includes('json')) {
      const jsonPath = join(runStore.runDir, 'report.json');
      atomicWriteJson(jsonPath, {
        meta: completedMeta,
        costLedger: opts.router.ledger.snapshot(),
        findings: finalFindings,
        coverage,
        preconditions,
      });
      reportPaths.json = jsonPath;
    }
    if (formats.includes('sarif')) {
      const sarifPath = join(runStore.runDir, 'report.sarif');
      atomicWriteJson(
        sarifPath,
        renderSarifReport({ meta: completedMeta, findings: finalFindings }),
      );
      reportPaths.sarif = sarifPath;
    }

    const activeFindings = finalFindings.filter((f) => f.state !== 'RuledOut');
    const thresholdMet = activeFindings.some((f) =>
      failOn === 'high' ? f.severity === 'high' : f.severity === 'high' || f.severity === 'medium',
    );
    const exitCode = opts.nonInteractive && thresholdMet ? 2 : 0;

    return {
      runId,
      runDir: runStore.runDir,
      exitCode,
      meta: completedMeta,
      findings: finalFindings,
      unitsAudited: selectedUnits.length,
      reportPaths,
    };
  } catch (err) {
    runStore.saveRunMetadata({
      ...meta,
      status: 'failed',
      updatedAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    if (deferredSandbox) {
      await deferredSandbox.teardown();
    }
    runStore.close();
  }
}
