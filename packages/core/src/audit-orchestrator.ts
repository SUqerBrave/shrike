import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { ToolBus } from '@shrike/mcp-server';
import { renderAuditUnitInput, renderAuditorSystemPrompt, type SkillName } from '@shrike/prompts';
import type { ModelRouter } from '@shrike/router';
import {
  DeferredSandboxSession,
  DockerSandboxSession,
  TargetContainerRunner,
  detectTargetBootManifest,
  selectVerificationMode,
  type SandboxSession,
  type TargetContainerSession,
} from '@shrike/sandbox';
import {
  resolveMaxTurnsForRole,
  type AuditBrief,
  type AuditUnit,
  type CodeLocation,
  type Finding,
  type FindingSeverity,
  type RunMetadata,
  type ShrikeConfig,
  type StaticSignal,
} from '@shrike/schema';
import { runStaticBaseline } from '@shrike/static-engine';
import { RunStore, atomicWriteJson, atomicWriteText } from '@shrike/store';
import { runAgentLoop } from './agent-loop';
import { AgentCoordinator } from './coordinator';
import { ShrikeEventBus } from './events';
import { runPatchAndBlindReviewStage } from './patch-stage';
import { renderMarkdownReport, renderSarifReport } from './report';
import { classifyAuditUnitTier } from './routing-tier';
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
  readonly targetBootRunner?: (opts: { runId: string; bootRoot: string }) => Promise<TargetContainerSession>;
  readonly enablePatch?: boolean;
  readonly forceDeep?: boolean;
  readonly eventBus?: ShrikeEventBus;
}

export interface AuditPipelineResult {
  readonly runId: string;
  readonly runDir: string;
  readonly exitCode: number;
  readonly meta: RunMetadata;
  readonly findings: Finding[];
  readonly unitsAudited: number;
  readonly reportPaths: Record<string, string>;
  readonly routingSummary?: {
    readonly deepUnits: number;
    readonly triageUnits: number;
    readonly escalatedUnits: number;
  };
}

function collectRepoFileList(repoRoot: string, maxFiles = 500): string[] {
  const skip = new Set([
    '.git',
    'node_modules',
    'dist',
    'target',
    'build',
    '.next',
    'vendor',
    'coverage',
    '.shrike',
    '__pycache__',
    '.venv',
  ]);
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        out.push(relative(repoRoot, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(repoRoot);
  return out.sort();
}

const SOURCE_EXT_TO_LANG: Readonly<Record<string, string>> = {
  '.rs': 'rust',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.php': 'php',
  '.rb': 'ruby',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.c': 'cpp',
  '.h': 'cpp',
  '.hpp': 'cpp',
  '.swift': 'swift',
  '.ex': 'elixir',
  '.exs': 'elixir',
};

const EXCLUDED_SOURCE_PATH_RE =
  /(^|\/)(tests?|__tests__|spec|fixtures?|mocks?|vendor|generated|migrations)\//i;
const EXCLUDED_SOURCE_FILE_RE = /\.(test|spec)\.[^.]+$/i;
const SERVER_MODULE_RE =
  /(server|web|webui|api|http|auth|admin|backend|gateway|service|handler|router|rpc|proxy)/i;
const ENTRY_FILE_RE =
  /(^|\/)(main|server|app|index|routes|router|handler|lib|mod)\.[^.]+$/i;
const HIGH_SIGNAL_FILE_RE =
  /(auth|route|handler|api|server|http|db|store|session|token|admin|payment|order|rpc|ws|websocket|proxy|exec|cmd)/i;

function readSnippetLines(
  repoRoot: string,
  relFile: string,
  maxLines: number,
): { snippet: string; endLine: number } {
  try {
    const raw = readFileSync(join(repoRoot, relFile), 'utf8');
    const lines = raw.split(/\r?\n/);
    const slice = lines.slice(0, maxLines);
    return {
      snippet: slice.join('\n'),
      endLine: Math.max(1, slice.length),
    };
  } catch {
    return { snippet: '', endLine: 1 };
  }
}

export function synthesizeFallbackAuditUnits(
  repoRoot: string,
  repoFiles: readonly string[],
  signals: readonly StaticSignal[],
): AuditUnit[] {
  const signalFiles = new Set(
    signals.filter((s) => s.scanner !== 'shrike-indexer').map((s) => s.file),
  );

  const groups = new Map<string, string[]>();
  for (const relFile of repoFiles) {
    const ext = extname(relFile).toLowerCase();
    if (!SOURCE_EXT_TO_LANG[ext]) continue;
    if (EXCLUDED_SOURCE_PATH_RE.test(relFile) || EXCLUDED_SOURCE_FILE_RE.test(relFile)) continue;

    const parts = relFile.split('/');
    let key: string;
    const workspaceMatch = relFile.match(/^(crates|packages|apps|services|cmd|modules)\/([^/]+)\//);
    if (workspaceMatch) {
      key = `${workspaceMatch[1]}/${workspaceMatch[2]}`;
    } else if (parts.length >= 2) {
      key = parts[0]!;
    } else {
      key = '.';
    }
    const list = groups.get(key) ?? [];
    list.push(relFile);
    groups.set(key, list);
  }

  const sortedGroups = [...groups.entries()].sort(([ak, af], [bk, bf]) => {
    const aSrv = SERVER_MODULE_RE.test(ak) ? 0 : 1;
    const bSrv = SERVER_MODULE_RE.test(bk) ? 0 : 1;
    if (aSrv !== bSrv) return aSrv - bSrv;
    if (bf.length !== af.length) return bf.length - af.length;
    return ak.localeCompare(bk);
  });

  const units: AuditUnit[] = [];
  for (const [groupKey, groupFiles] of sortedGroups.slice(0, 8)) {
    const sortedFiles = [...groupFiles].sort();
    const entryFile = sortedFiles.find((f) => ENTRY_FILE_RE.test(f)) ?? sortedFiles[0]!;

    const langCounts = new Map<string, number>();
    for (const f of sortedFiles) {
      const lang = SOURCE_EXT_TO_LANG[extname(f).toLowerCase()] ?? 'text';
      langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
    }
    const dominantLang =
      [...langCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'text';

    const entryRead = readSnippetLines(repoRoot, entryFile, 60);
    const entry: CodeLocation = {
      file: entryFile,
      startLine: 1,
      endLine: entryRead.endLine,
      symbol: `${groupKey} (${basename(entryFile)})`,
      role: 'entry',
      snippet: entryRead.snippet,
    };

    const candidates = sortedFiles
      .filter((f) => f !== entryFile)
      .sort((a, b) => {
        const aSig = signalFiles.has(a) ? 0 : 1;
        const bSig = signalFiles.has(b) ? 0 : 1;
        if (aSig !== bSig) return aSig - bSig;
        const aHot = HIGH_SIGNAL_FILE_RE.test(a) ? 0 : 1;
        const bHot = HIGH_SIGNAL_FILE_RE.test(b) ? 0 : 1;
        if (aHot !== bHot) return aHot - bHot;
        return a.localeCompare(b);
      })
      .slice(0, 4);

    const callees: CodeLocation[] = candidates.map((file) => {
      const r = readSnippetLines(repoRoot, file, 40);
      return {
        file,
        startLine: 1,
        endLine: r.endLine,
        symbol: basename(file),
        role: 'control',
        snippet: r.snippet,
      };
    });

    const groupFileSet = new Set(sortedFiles);
    const relatedSignalHints = signals
      .filter((s) => s.scanner !== 'shrike-indexer' && groupFileSet.has(s.file))
      .slice(0, 8)
      .map((s) => `${s.scanner}:${s.ruleId}`);

    const isServerModule = SERVER_MODULE_RE.test(groupKey);
    const riskHints = [
      'fallback_module_exploration',
      ...(isServerModule ? ['fallback_server_surface'] : []),
      ...new Set(relatedSignalHints),
    ];

    const slug = groupKey === '.' ? 'root' : groupKey.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
    const suffix = createHash('sha256').update(groupKey).digest('hex').slice(0, 12);
    const unitId = `module-${slug}-${suffix}`;
    units.push({
      unitId,
      title: `Module audit: ${groupKey} (${sortedFiles.length} source files)`,
      language: dominantLang,
      entry,
      middlewares: [],
      callees,
      sinks: [],
      siblings: [],
      riskHints,
    });
  }

  return units;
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
  const eventBus = opts.eventBus ?? new ShrikeEventBus({ runId });
  const detachPersist = eventBus.addPersistSink((ev) => {
    runStore.appendEvent(ev as unknown as Record<string, unknown>);
  });
  const coordinator = new AgentCoordinator(runStore, { eventBus, runId });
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
  let bootedTarget: TargetContainerSession | null = null;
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
    eventBus.emit({
      runId,
      type: 'run:started',
      targetPath: absTarget,
      mode,
      verifyMode,
    });
    eventBus.emit({
      runId,
      type: 'stage:changed',
      stage: 'static',
      detail: 'Running tree-sitter indexer & static baseline',
    });
    // Stage 0: Deterministic static baseline & cross-file call-chain slicing
    const baseline = await runStaticBaseline({
      targetPath: absTarget,
      config: opts.config.staticEngine,
      outputDir: join(runStore.runDir, 'static'),
      onProgress: (detail) =>
        eventBus.emit({
          runId,
          type: 'stage:changed',
          stage: 'static',
          detail,
        }),
    });

    const repoFiles = collectRepoFileList(absTarget);
    let selectedUnits = baseline.units;
    let changedFiles: Set<string> | null = null;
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
      changedFiles = await getChangedFiles(absTarget, opts.diffBase);
      if (changedFiles) {
        selectedUnits = selectedUnits.filter(
          (u) =>
            changedFiles!.has(u.entry.file) ||
            u.callees.some((c) => changedFiles!.has(c.file)) ||
            u.sinks.some((s) => changedFiles!.has(s.file)),
        );
      }
    }

    let effectiveUnits = baseline.units;
    if (selectedUnits.length === 0 && !opts.entryFilter) {
      const candidateFiles =
        scopeMode === 'diff' && changedFiles
          ? repoFiles.filter((f) => changedFiles!.has(f))
          : repoFiles;
      const fallbackUnits = synthesizeFallbackAuditUnits(
        absTarget,
        candidateFiles,
        baseline.signals,
      );
      if (fallbackUnits.length > 0) {
        selectedUnits = fallbackUnits;
        const byId = new Map(baseline.units.map((unit) => [unit.unitId, unit]));
        for (const unit of fallbackUnits) byId.set(unit.unitId, unit);
        effectiveUnits = [...byId.values()];
        eventBus.emit({
          runId,
          type: 'stage:changed',
          stage: 'static',
          detail: `No indexed routes matched the audit scope; synthesized ${fallbackUnits.length} module exploration unit(s) (${fallbackUnits.map((u) => u.unitId).join(', ')})`,
        });
      }
    }

    // Stage 1: AuditBrief
    eventBus.emit({
      runId,
      type: 'stage:changed',
      stage: 'brief',
      detail: `Preparing AuditBrief for ${selectedUnits.length} unit(s)`,
    });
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

    // Stage 2: Tiered routing & parallel specialist audit per AuditUnit
    const hasExternalSast = baseline.signals.some(
      (s) => s.scanner === 'opengrep' || s.scanner === 'ast-grep' || s.scanner === 'gitleaks',
    );
    const hasDeps = baseline.dependencies.length > 0;
    const sastScaSkills: SkillName[] = [
      'source_aware_sast',
      'injection',
      'ssrf',
      'path_traversal',
      'deserialization',
      'dependency_cve',
      'counterevidence',
    ];
    const deepWorkerSpecs: Array<{ name: string; skills: SkillName[] }> =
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
          ];

    let deepUnits = 0;
    let triageUnits = 0;
    let escalatedUnits = 0;
    const createConcurrencyLimiter = (limit: number) => {
      const cap = Math.max(1, Math.floor(limit));
      let active = 0;
      const queue: Array<() => void> = [];
      return async <T>(fn: () => Promise<T>): Promise<T> => {
        if (active >= cap) {
          await new Promise<void>((resolveSlot) => queue.push(resolveSlot));
        }
        active += 1;
        try {
          return await fn();
        } finally {
          active -= 1;
          queue.shift()?.();
        }
      };
    };
    const limitWorker = createConcurrencyLimiter(opts.config.budget.maxConcurrentAgents ?? 5);

    const runSpecialistWorker = async (params: {
      unit: (typeof selectedUnits)[number];
      agentId: string;
      agentName: string;
      role: 'auditor_deep' | 'sast_triage';
      skills: SkillName[];
      prompt: string;
      extraContext?: string;
    }): Promise<{ escalated: boolean; reason?: string }> => {
      coordinator.register({
        agentId: params.agentId,
        parentId: 'root',
        name: params.agentName,
        role: params.role,
        status: 'waiting',
      });
      return await limitWorker(async () => {
        coordinator.setStatus(params.agentId, 'running');
        let escalated = false;
        let escalationReason: string | undefined;
        try {
          const tools = toolBus.getToolDefinitions(params.role, false);
          const session = await opts.router.spawnForRole(params.role, {
            runId,
            agentId: params.agentId,
            systemPrompt: renderAuditorSystemPrompt({
              skills: params.skills,
              targetContext: [
                `目标单元：${params.unit.unitId} (${params.unit.entry.symbol})`,
                ...(params.extraContext ? [params.extraContext] : []),
              ].join('\n'),
            }),
            allowedTools: tools.map((t) => t.name),
            tools,
            workspacePath: absTarget,
            workspaceMode: 'readonly',
          });

          try {
            const loopRes = await runAgentLoop({
            session,
            initialInput: params.prompt,
            toolBus,
            toolContext: {
              repoRoot: absTarget,
              runStore,
              units: effectiveUnits,
              signals: baseline.signals,
              dependencies: baseline.dependencies,
              agentId: params.agentId,
              agentName: params.agentName,
              role: params.role,
              isRoot: false,
              router: opts.router,
              coordinator,
              onEscalate: (req) => {
                escalated = true;
                escalationReason = req.reason;
              },
            },
            router: opts.router,
            maxTurns: resolveMaxTurnsForRole(opts.config.budget, params.role, mode),
            maxBudgetUsd: opts.maxBudgetUsd ?? opts.config.budget.maxUsd,
            maxWallClockSec: opts.config.budget.maxWallClockSecPerAgent,
            submitGraceTurns: opts.config.budget.submitGraceTurns,
            retryConfig: () => opts.router.config.retry,
            eventBus,
            runId,
            });
            coordinator.setStatus(
              params.agentId,
              loopRes.completed ? 'completed' : 'failed',
              loopRes.error ?? loopRes.stopReason,
            );
          } finally {
            await session.close();
          }
        } catch (err) {
          coordinator.setStatus(
            params.agentId,
            'failed',
            err instanceof Error ? err.message : String(err),
          );
        }
        return { escalated, reason: escalationReason };
      });
    };

    const runDeepWorkersForUnit = async (
      unit: (typeof selectedUnits)[number],
      prompt: string,
      suffix = '',
    ): Promise<void> => {
      await Promise.all(
        deepWorkerSpecs.map((spec) =>
          runSpecialistWorker({
            unit,
            agentId: `${unit.unitId}-${spec.name}${suffix}`,
            agentName: `${spec.name}@${unit.unitId}${suffix}`,
            role: 'auditor_deep',
            skills: spec.skills,
            prompt,
          }),
        ),
      );
    };

    eventBus.emit({
      runId,
      type: 'stage:changed',
      stage: 'audit',
      detail: `Auditing ${selectedUnits.length} unit(s) in ${mode} mode`,
    });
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
      const unitPrompt = renderAuditUnitInput(brief, unit, relatedSignals, repoFiles);
      const tierDecision = classifyAuditUnitTier(unit, relatedSignals, {
        forceDeep: opts.forceDeep,
      });
      eventBus.emit({
        runId,
        type: 'routing:classified',
        unitId: unit.unitId,
        entry: unit.entry.symbol,
        tier: tierDecision.tier,
        reasons: tierDecision.reasons,
      });

      if (tierDecision.tier === 'triage') {
        triageUnits += 1;
        workerPromises.push(
          (async () => {
            const res = await runSpecialistWorker({
              unit,
              agentId: `${unit.unitId}-sast_triage`,
              agentName: `sast_triage@${unit.unitId}`,
              role: 'sast_triage',
              skills: sastScaSkills,
              prompt: unitPrompt,
              extraContext:
                '你处于轻量分诊阶段（sast_triage）。若发现任何跨文件业务逻辑漏洞、越权/鉴权缺陷或并发竞态线索，请立即调用 escalate_to_deep 工具升级至 auditor_deep 深审。',
            });
            if (res.escalated) {
              escalatedUnits += 1;
              eventBus.emit({
                runId,
                type: 'routing:escalated',
                unitId: unit.unitId,
                reason: res.reason ?? 'Suspected high-value logic/auth/concurrency flaw',
              });
              await runDeepWorkersForUnit(
                unit,
                `${unitPrompt}\n\n[Escalated from sast_triage]: ${res.reason ?? 'Suspected high-value logic/auth/concurrency flaw'}`,
                '-esc',
              );
            }
          })(),
        );
      } else {
        deepUnits += 1;
        workerPromises.push(runDeepWorkersForUnit(unit, unitPrompt));
        if (mode !== 'quick' && (hasExternalSast || hasDeps)) {
          const sastRole = opts.forceDeep ? 'auditor_deep' : 'sast_triage';
          workerPromises.push(
            (async () => {
              const res = await runSpecialistWorker({
                unit,
                agentId: `${unit.unitId}-sast_sca_auditor`,
                agentName: `sast_sca_auditor@${unit.unitId}`,
                role: sastRole,
                skills: sastScaSkills,
                prompt: unitPrompt,
                extraContext:
                  sastRole === 'sast_triage'
                    ? '负责分诊 SAST/SCA 静态告警与已知模式；若发现需深度跨文件语义推理的隐蔽问题，请调用 escalate_to_deep。'
                    : undefined,
              });
              if (sastRole === 'sast_triage' && res.escalated) {
                escalatedUnits += 1;
                await runSpecialistWorker({
                  unit,
                  agentId: `${unit.unitId}-sast_sca_auditor-esc`,
                  agentName: `sast_sca_auditor@${unit.unitId}-esc`,
                  role: 'auditor_deep',
                  skills: sastScaSkills,
                  prompt: `${unitPrompt}\n\n[Escalated from sast_triage]: ${res.reason ?? 'Requires deep SAST/SCA reasoning'}`,
                });
              }
            })(),
          );
        }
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
      const verifyCandidates = runStore
        .listFindings()
        .filter(
          (f) =>
            f.state === 'StaticConfirmed' ||
            f.state === 'QueuedForPoC' ||
            f.state === 'NeedsConfirmation',
        );
      if (verifyCandidates.length === 0) {
        eventBus.emit({
          runId,
          type: 'stage:changed',
          stage: 'verify',
          detail: 'No candidate findings require dynamic verification; skipping target container boot',
        });
      } else {
        eventBus.emit({
          runId,
          type: 'stage:changed',
          stage: 'verify',
          detail: `Running dynamic PoC verification in sandbox (${verifyCandidates.length} candidate(s))`,
        });
        const selectedMode = selectVerificationMode({
          targetUrl: opts.liveTargetUrl,
          repoRoot: absTarget,
          preferredStrategy: opts.config.sandbox.preferredDynamicStrategy,
          dockerAvailable: Boolean(opts.targetBootRunner) || Bun.which('docker') !== null,
        });
        let effectiveMode = selectedMode;
        let effectiveTargetUrl = opts.liveTargetUrl;
        const canBootTarget =
          !effectiveTargetUrl &&
          selectedMode === 'container_boot' &&
          (Boolean(opts.targetBootRunner) ||
            (!opts.sandboxFactory && Boolean(detectTargetBootManifest(absTarget))));
        if (canBootTarget) {
          eventBus.emit({
            runId,
            type: 'stage:changed',
            stage: 'verify',
            detail: `Booting target container from ${absTarget}`,
          });
          try {
            const bootFn = opts.targetBootRunner ?? TargetContainerRunner.start;
            bootedTarget = await bootFn({
              runId,
              bootRoot: absTarget,
            });
            effectiveTargetUrl = bootedTarget.sandboxUrl;
            eventBus.emit({
              runId,
              type: 'stage:changed',
              stage: 'verify',
              detail: `Target container ready at ${bootedTarget.hostUrl} (sandbox: ${bootedTarget.sandboxUrl})`,
            });
          } catch (bootErr) {
            const rawErr = bootErr instanceof Error ? bootErr.message : String(bootErr);
            const shortErr =
              rawErr
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)
                .slice(-1)[0]
                ?.slice(0, 200) ?? rawErr.slice(0, 200);
            eventBus.emit({
              runId,
              type: 'stage:changed',
              stage: 'verify',
              detail: `Target container boot failed (${shortErr}); falling back to in-sandbox harness_test`,
            });
            runStore.recordCoverage({
              surface: 'target_container:boot',
              riskArea: 'other',
              outcome: 'needs_follow_up',
              evidence: `Target container boot failed; fell back to harness_test: ${shortErr}`,
              agentName: 'runtime',
              source: 'machine_observed',
            });
            effectiveMode = 'harness_test';
            effectiveTargetUrl = undefined;
          }
        }

        await runDynamicVerificationStage({
          runId,
          repoRoot: absTarget,
          config: opts.config,
          router: opts.router,
          runStore,
          coordinator,
          toolBus,
          units: effectiveUnits,
          sandboxSession: deferredSandbox,
          mode: effectiveMode,
          targetBaseUrl: effectiveTargetUrl,
          eventBus,
        });
      }
    }

    // Stage 4: Isolated Git Worktree patch authoring + independent blind review
    if (opts.enablePatch) {
      eventBus.emit({
        runId,
        type: 'stage:changed',
        stage: 'patch',
        detail: 'Authoring & blind-reviewing patches in isolated worktrees',
      });
      await runPatchAndBlindReviewStage({
        runId,
        repoRoot: absTarget,
        config: opts.config,
        router: opts.router,
        runStore,
        coordinator,
        toolBus,
        units: effectiveUnits,
        eventBus,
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
    eventBus.emit({
      runId,
      type: 'run:completed',
      unitsAudited: selectedUnits.length,
      activeFindings: activeFindings.length,
      exitCode,
      reportPaths,
    });

    return {
      runId,
      runDir: runStore.runDir,
      exitCode,
      meta: completedMeta,
      findings: finalFindings,
      unitsAudited: selectedUnits.length,
      reportPaths,
      routingSummary: {
        deepUnits,
        triageUnits,
        escalatedUnits,
      },
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    coordinator.setStatus('root', 'failed', errMsg.slice(0, 140));
    eventBus.emit({
      runId,
      type: 'run:failed',
      error: errMsg,
    });
    runStore.saveRunMetadata({
      ...meta,
      status: 'failed',
      updatedAt: new Date().toISOString(),
    });
    throw err;
  } finally {
    detachPersist();
    if (deferredSandbox) {
      await deferredSandbox.teardown();
    }
    if (bootedTarget) {
      await bootedTarget.teardown();
    }
    runStore.close();
  }
}
