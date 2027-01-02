import { AuditEventView, shortTime } from './audit-events';
import { LoginOverlayController } from './login-controller';
import { ModelHubController } from './model-hub-controller';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BenchmarkRunResultSchema, loadBenchmarkSuite, runBenchmarkSuite } from '@shrike/bench';
import {
  ShrikeEventBus,
  applyPreconditionDecisions,
  continueAgent,
  resumeAuditRun,
  runAuditPipeline,
} from '@shrike/core';
import { nativeStatus } from '@shrike/native';
import {
  CONFIG_PROFILES,
  ModelRouter,
  applyConfigProfile,
  discoverAllProviderModels,
  getDefaultAuthStore,
  getLoginProviderDef,
  hydrateCatalogFromCache,
  loadConfigFromYamlString,
  registerLoggedInProviderInConfig,
  refreshProcessProviderRates,
  resolveCoordinationRoot,
  saveConfig,
  type AuthStore,
  type ConfigProfileName,
} from '@shrike/router';
import {
  ALL_MODEL_ROLES,
  EffortSchema,
  ModelRoleNameSchema,
  validatePolicyZoneIsolation,
  type EffortLevel,
  type ModelRole,
  type ShrikeConfig,
} from '@shrike/schema';
import { RunStore } from '@shrike/store';
import type { KeypressEvent } from './ansi';
import { matchSlashCommands } from './commands';
import { listSessions, loadView, matchingSessions, runRoots, saveView, sessionDirectory, sessionTimeline } from './sessions';
import {
  computeSplitLayout,
  findingDetailLines,
  findingLayout,
  flattenAgentTree,
} from './layout';
import type {
  OverlayKind,
  TranscriptBlockKind,
  TuiAutoAuditOptions,
  TuiBenchRunSummary,
  TuiState,
  TuiTab,
} from './state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const TEMPLATE_PATH = resolve(REPO_ROOT, 'config.example.yml');

function tabToOverlay(tab?: TuiTab): OverlayKind | null {
  switch (tab) {
    case 'models':
      return 'models';
    case 'findings':
      return 'findings';
    case 'bench':
      return 'bench';
    default:
      return null;
  }
}

function loadInitialConfig(explicitPath?: string): {
  config: ShrikeConfig;
  configPath: string;
  dirty: boolean;
} {
  if (explicitPath) {
    const abs = resolve(process.cwd(), explicitPath);
    if (existsSync(abs)) {
      return {
        config: loadConfigFromYamlString(readFileSync(abs, 'utf8')),
        configPath: abs,
        dirty: false,
      };
    }
    return {
      config: loadConfigFromYamlString(readFileSync(TEMPLATE_PATH, 'utf8')),
      configPath: abs,
      dirty: true,
    };
  }

  const candidates = [
    resolve(process.cwd(), '.shrike/config.yml'),
    resolve(homedir(), '.shrike/config.yml'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return {
        config: loadConfigFromYamlString(readFileSync(candidate, 'utf8')),
        configPath: candidate,
        dirty: false,
      };
    }
  }

  return {
    config: loadConfigFromYamlString(readFileSync(TEMPLATE_PATH, 'utf8')),
    configPath: candidates[0]!,
    dirty: true,
  };
}

function scanBenchResults(baseDir: string): TuiBenchRunSummary[] {
  const out: TuiBenchRunSummary[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'audit-runs') walk(full, depth + 1);
      } else if (e.isFile() && e.name === 'run-result.json') {
        try {
          const parsed = BenchmarkRunResultSchema.parse(JSON.parse(readFileSync(full, 'utf8')));
          const m = parsed.metrics;
          out.push({
            label: parsed.label,
            suiteId: parsed.suiteId,
            tpr: m.tpr,
            fpr: m.fpr,
            f1: m.f1,
            pairAcc: `${m.pairPassed}/${m.pairTotal}`,
            avgMs: m.costAndLatency.avgDurationMs,
            totalTokens: m.costAndLatency.totalInputTokens + m.costAndLatency.totalOutputTokens,
            path: full,
          });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(baseDir, 0);
  return out.slice(-12);
}

export interface TuiControllerOptions {
  readonly configPath?: string;
  readonly initialTab?: TuiTab;
  readonly targetPath?: string;
  readonly onChange?: () => void;
  readonly sessionDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly cachePath?: string;
  readonly authStore?: AuthStore;
}

export class TuiController {
  readonly state: TuiState;
  private readonly onChange?: () => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly cachePath?: string;
  private readonly authStore?: AuthStore;
  private readonly loginOverlay: LoginOverlayController;
  private readonly modelHub: ModelHubController;
  private readonly eventBus = new ShrikeEventBus({ runId: 'tui' });
  private unsubscribeBus: () => void;
  private nextBlockId = 1;
  private hasDiscoveredOnce = false;
  private ready = false;
  private activeAudit?: AbortController;

  constructor(opts: TuiControllerOptions = {}) {
    const loaded = loadInitialConfig(opts.configPath);
    this.onChange = opts.onChange;
    this.fetchImpl = opts.fetchImpl;
    this.cachePath = opts.cachePath;
    this.authStore = opts.authStore;
    try {
      const store = this.authStore ?? getDefaultAuthStore();
      const creds = store.listCredentials();
      for (const cred of creds) {
        const def = getLoginProviderDef(cred.providerId);
        if (!def || loaded.config.providers[def.id]) continue;
        const protocol =
          cred.metadata?.protocol === 'anthropic' || cred.metadata?.protocol === 'openai'
            ? cred.metadata.protocol
            : undefined;
        loaded.config = registerLoggedInProviderInConfig(loaded.config, def, {
          baseUrl: cred.baseUrl,
          protocol,
        });
        loaded.dirty = true;
      }
    } catch {
      // Non-fatal in read-only or sandboxed environments
    }
    this.state = {
      composerText: '',
      autocompleteIdx: 0,
      transcript: [],
      scrollOffset: 0,
      statusNotice: '',

      overlay: tabToOverlay(opts.initialTab),
      sessions: [],
      sessionDir: opts.sessionDir ?? sessionDirectory(loaded.configPath),
      sessionSearch: '',
      sessionIndex: 0,
      sessionOffset: 0,

      configPath: loaded.configPath,
      config: loaded.config,
      configDirty: loaded.dirty,
      modelHubTab: 'roles',
      requestStats: new Map(),
      quotaWindows: new Map(),
      requestOffset: 0,
      selectedRequestSettingIdx: 0,
      selectedRoleIdx: 0,
      modelPickerOpen: false,
      modelSearchQuery: '',
      modelPickerIdx: 0,
      selectedProviderIdx: 0,
      providerEditor: null,
      presetPickerIdx: 0,
      discoveredCatalog: hydrateCatalogFromCache(loaded.config, opts.cachePath),
      discoveringModels: false,
      loginWizard: {
        step: 'select_provider',
        selectedProviderIdx: 0,
        selectedEndpointIdx: 0,
        baseUrl: '',
        protocol: 'openai',
        input: '',
      },
      authStatusMap: {},
      logoutAccounts: [],
      logoutIndex: 0,

      auditRunning: false,
      currentStage: 'idle',
      targetPath: opts.targetPath ?? process.cwd(),
      runsDir: undefined,
      lastAuditExitCode: undefined,
      auditMode: 'deep',
      forceDeep: false,
      splitAgentView: false,
      focusedPane: 'composer',
      selectedAgentId: null,
      agentListScroll: 0,
      detailScrollOffset: 0,
      dagScrollOffset: 0,
      viewportCols: 100,
      viewportRows: 28,
      agents: [],
      findings: [],
      selectedFindingIdx: 0,
      findingScroll: 0,
      preconditions: [],
      selectedPreconditionIdx: 0,
      patchDiffPreview: '',
      stats: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        estimatedUsd: 0,
      },

      benchRunning: false,
      benchCases: [],
      benchRuns: [],
      doctorLines: [],

      tick: 0,
      shouldQuit: false,
    };

    this.loginOverlay = new LoginOverlayController({
      state: this.state,
      authStore: this.authStore,
      fetchImpl: this.fetchImpl,
      notify: () => this.notify(),
      appendBlock: (kind, lines, title) => this.appendBlock(kind, lines, title),
      refreshModelCatalog: (providerId) => this.refreshModelCatalog(providerId),
    });
    this.modelHub = new ModelHubController({
      state: this.state,
      notify: () => this.notify(),
      refreshAuthStatus: () => this.refreshAuthStatus(),
      saveCurrentConfig: () => this.saveCurrentConfig(),
      refreshModelCatalog: (providerId) => this.refreshModelCatalog(providerId),
      runLiveRouterTest: () => this.runLiveRouterTest(),
      openLoginOverlay: (providerId) => this.openLoginOverlay(providerId),
      logoutProvider: (providerId, accountLabel) => this.logoutProvider(providerId, accountLabel),
    });

    const view = new AuditEventView(
      this.state, () => this.notify(), () => this.refreshCurrentRunArtifacts(),
      (kind, lines, title) => this.appendBlock(kind, lines, title),
    );
    this.unsubscribeBus = this.eventBus.subscribe(ev => view.applyEvent(ev));
    this.appendBlock(
      'system',
      [
        loaded.dirty
          ? 'Using default config template (press Ctrl+P -> s or /save to write .shrike/config.yml).'
          : `Loaded config: ${loaded.configPath}`,
      ],
    );
    this.refreshAuthStatus();
    this.refreshBenchView();
    this.refreshDoctorView();
    this.loadLatestRunIfPresent();
    if (opts.initialTab === 'doctor') {
      this.appendBlock('assistant', this.state.doctorLines, 'Doctor Report');
    }
    this.ready = true;
  }

  refreshAuthStatus(): void {
    this.loginOverlay.refreshAuthStatus();
  }

  private notify(): void {
    if (this.ready) this.onChange?.();
  }

  private appendBlock(kind: TranscriptBlockKind, lines: string[], title?: string): void {
    this.state.transcript.push({
      id: this.nextBlockId++,
      ts: shortTime(),
      kind,
      title,
      lines,
    });
    if (this.state.transcript.length > 200) {
      this.state.transcript.shift();
    }
    this.state.scrollOffset = 0;
    this.notify();
  }

  setViewport(cols: number, rows: number): void {
    this.state.viewportCols = Math.max(80, cols);
    this.state.viewportRows = Math.max(20, rows);
  }

  private ensureAgentSelectionVisible(): void {
    const flat = flattenAgentTree(this.state.agents);
    const items: Array<string | null> = [null, ...flat.map((x) => x.agent.agentId)];
    const selIdx = Math.max(0, items.indexOf(this.state.selectedAgentId));
    const chromeH = (this.state.auditRunning || this.state.benchRunning ? 1 : 0) + 4;
    const layout = computeSplitLayout(this.state.viewportCols, this.state.viewportRows, chromeH);
    const maxScroll = Math.max(0, items.length - layout.innerH);
    if (selIdx < this.state.agentListScroll) {
      this.state.agentListScroll = selIdx;
    } else if (selIdx >= this.state.agentListScroll + layout.innerH) {
      this.state.agentListScroll = selIdx - layout.innerH + 1;
    }
    this.state.agentListScroll = Math.max(0, Math.min(this.state.agentListScroll, maxScroll));
  }

  private loadLatestRunIfPresent(): void {
    let latest: { root: string; id: string; modified: number } | undefined;
    for (const root of runRoots(this.state)) {
      if (!existsSync(root)) continue;
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const dir = join(root, entry.name);
          const db = join(dir, 'state', 'sessions.db');
          if (!existsSync(db)) continue;
          const meta = join(dir, 'run.json');
          const modified = statSync(existsSync(meta) ? meta : db).mtimeMs;
          if (!latest || modified > latest.modified) latest = { root, id: entry.name, modified };
        }
      } catch {
        // Other configured run directories may still be readable.
      }
    }
    if (!latest) return;
    this.state.currentRunId = latest.id;
    this.state.runsDir = latest.root;
    this.refreshCurrentRunArtifacts();
  }

  private refreshCurrentRunArtifacts(): void {
    const state = this.state;
    if (!state.currentRunId) return;
    const root = resolve(state.runsDir ?? state.config.reporting.runsDir);
    let store: RunStore | undefined;
    try {
      store = new RunStore(root, state.currentRunId, { readonly: true });
      const selectedId = state.findings[state.selectedFindingIdx]?.id;
      const findings = store.listFindings();
      const preconditions = store.listPreconditions();
      const verificationsByFinding: Record<string, NonNullable<TuiState['verificationsByFinding']>[string]> = {};
      try {
        for (const v of store.listVerifications()) {
          verificationsByFinding[v.findingId] = v;
        }
      } catch {
        // Older runs or in-flight writes may not have readable verification rows yet.
      }
      const index = Math.max(0, findings.findIndex(f => f.id === selectedId));
      const selected = findings[index];
      const diff = selected ? store.loadPatchDiff(selected.id) : null;
      state.findings = findings;
      state.verificationsByFinding = verificationsByFinding;
      state.preconditions = preconditions;
      state.selectedFindingIdx = index;
      state.selectedPreconditionIdx = Math.min(state.selectedPreconditionIdx, Math.max(0, preconditions.length - 1));
      state.patchDiffPreview = diff ?? '';
      state.findingsError = undefined;
    } catch (err) {
      // Fallback to atomic JSON artifacts on disk when SQLite is temporarily busy/unreadable.
      try {
        const runDir = join(root, state.currentRunId);
        const findingsDir = join(runDir, 'findings');
        if (existsSync(findingsDir)) {
          const files = readdirSync(findingsDir).filter((f) => f.endsWith('.json')).sort();
          const findings = files.map((f) => JSON.parse(readFileSync(join(findingsDir, f), 'utf8')) as TuiState['findings'][number]);
          const verificationsByFinding: Record<string, NonNullable<TuiState['verificationsByFinding']>[string]> = {};
          const verDir = join(runDir, 'verifications');
          if (existsSync(verDir)) {
            for (const sub of readdirSync(verDir)) {
              const resPath = join(verDir, sub, 'result.json');
              if (existsSync(resPath)) {
                try {
                  const v = JSON.parse(readFileSync(resPath, 'utf8')) as NonNullable<TuiState['verificationsByFinding']>[string];
                  if (v?.findingId) verificationsByFinding[v.findingId] = v;
                } catch {}
              }
            }
          }
          state.findings = findings;
          state.verificationsByFinding = verificationsByFinding;
          state.selectedFindingIdx = Math.min(state.selectedFindingIdx, Math.max(0, findings.length - 1));
          state.findingsError = undefined;
          return;
        }
      } catch {
        // Fall through to report the original SQLite error.
      }
      state.findingsError = err instanceof Error ? err.message : String(err);
    } finally {
      store?.close();
    }
    this.notify();
  }

  refreshDoctorView(): void {
    const lines: string[] = [];
    lines.push(`Runtime: Bun ${Bun.version} (${process.platform}-${process.arch})`);
    lines.push(
      `Config:  ${this.state.configPath} (${existsSync(this.state.configPath) ? 'EXISTS' : 'TEMPLATE/UNSAVED'})`,
    );
    lines.push(`Docker:  ${Bun.which('docker') ?? 'unavailable'}`);
    lines.push('Native Rust binaries:');
    const ns = nativeStatus();
    for (const [name, info] of Object.entries(ns)) {
      lines.push(`  - ${name.padEnd(16)} ${info.available ? info.path : 'MISSING'}`);
    }
    lines.push('External scanners:');
    for (const bin of ['opengrep', 'ast-grep', 'sg', 'gitleaks', 'trivy', 'rg']) {
      lines.push(`  - ${bin.padEnd(12)} ${Bun.which(bin) ?? 'unavailable'}`);
    }
    try {
      validatePolicyZoneIsolation(this.state.config);
      lines.push('PolicyZone check: OK (all 7 roles strictly isolated)');
    } catch (err) {
      lines.push(`PolicyZone check: FAILED — ${err instanceof Error ? err.message : String(err)}`);
    }
    this.state.doctorLines = lines;
    this.notify();
  }

  refreshBenchView(): void {
    try {
      const suite = loadBenchmarkSuite('golden');
      this.state.benchCases = suite.cases.map(
        (c) => `${c.id.padEnd(28)} ${c.expected.padEnd(11)} ${c.category.padEnd(16)} pair=${c.pairId ?? '-'}`,
      );
    } catch {
      this.state.benchCases = [];
    }
    this.state.benchRuns = [
      ...scanBenchResults(resolve(process.cwd(), 'benchmarks', 'results')),
      ...(process.cwd() !== REPO_ROOT
        ? scanBenchResults(resolve(REPO_ROOT, 'benchmarks', 'results'))
        : []),
    ];
    this.notify();
  }

  advanceTick(): void {
    this.state.tick += 1;
    if (this.state.overlay === 'models' && this.state.modelHubTab === 'requests' && this.state.tick % 4 === 0) {
      refreshProcessProviderRates(resolveCoordinationRoot(this.state.configPath));
    }
    this.notify();
  }



  private saveCurrentConfig(): void {
    try {
      validatePolicyZoneIsolation(this.state.config);
      saveConfig(this.state.config, this.state.configPath);
      this.state.configDirty = false;
      this.state.statusNotice = `Saved to ${this.state.configPath}`;
      this.appendBlock('system', [`Saved config to ${this.state.configPath}`]);
      this.refreshDoctorView();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.statusNotice = `Save failed: ${msg}`;
      this.appendBlock('error', [`Config save failed: ${msg}`]);
    }
    this.notify();
  }

  async refreshModelCatalog(providerId?: string): Promise<void> {
    if (this.state.discoveringModels) return;
    this.state.discoveringModels = true;
    this.hasDiscoveredOnce = true;
    this.state.statusNotice = providerId
      ? `Fetching live models from ${providerId}...`
      : 'Fetching live models from configured providers...';
    this.notify();
    try {
      const results = await discoverAllProviderModels(this.state.config, {
        providerId,
        fetchImpl: this.fetchImpl,
        cachePath: this.cachePath,
        authStore: this.authStore,
      });
      this.state.discoveredCatalog = {
        ...this.state.discoveredCatalog,
        ...results,
      };
      const liveTotal = Object.values(results).reduce(
        (acc, r) => acc + r.models.filter((m) => m.source === 'live').length,
        0,
      );
      const okProviders = Object.values(results).filter((r) => r.status === 'ok').length;
      this.state.statusNotice = `Discovered ${liveTotal} live model(s) across ${okProviders} provider(s).`;
    } catch (err) {
      this.state.statusNotice = `Model discovery failed: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.state.discoveringModels = false;
      this.notify();
    }
  }

  private async runLiveRouterTest(): Promise<void> {
    this.state.statusNotice = 'Testing router connectivity & PolicyZone...';
    this.notify();
    try {
      const router = new ModelRouter(this.state.config, undefined, {
        authStore: this.authStore,
        getConfig: () => this.state.config,
        coordinationKey: resolveCoordinationRoot(this.state.configPath),
      });
      const reports = await router.testRoles({ live: true });
      const okCount = reports.filter((r) => r.isolationOk && r.primary.health?.ok).length;
      this.state.statusNotice = `Router test: ${okCount}/${reports.length} role endpoints healthy.`;
      this.appendBlock(
        'assistant',
        reports.map(
          (r) =>
            `[${r.primary.health?.ok ? 'UP' : 'DOWN'}] ${r.role.padEnd(16)} → ${r.primary.ref} (${r.primary.health?.detail ?? 'n/a'})`,
        ),
        'Router Health Check',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.statusNotice = `Router test failed: ${msg}`;
      this.appendBlock('error', [`Router test failed: ${msg}`]);
    }
    this.notify();
  }

  async runBenchStatic(): Promise<void> {
    if (this.state.benchRunning) return;
    this.state.benchRunning = true;
    this.state.statusNotice = 'Running golden-appsec static-baseline...';
    this.notify();
    try {
      const suite = loadBenchmarkSuite('golden');
      const outDir = resolve(REPO_ROOT, 'benchmarks', 'results', 'tui-static-baseline');
      const res = await runBenchmarkSuite({
        suite,
        label: 'tui-static-baseline',
        engine: 'static-baseline',
        outDir,
      });
      this.refreshBenchView();
      const summary = `TP=${res.metrics.tp} FP=${res.metrics.fp} TN=${res.metrics.tn} FN=${res.metrics.fn} (${res.metrics.pairPassed}/${res.metrics.pairTotal} pairs)`;
      this.state.statusNotice = `Bench done: ${summary}`;
      this.appendBlock('assistant', [summary], 'Benchmark Completed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.statusNotice = `Bench failed: ${msg}`;
      this.appendBlock('error', [`Bench failed: ${msg}`]);
    } finally {
      this.state.benchRunning = false;
      this.notify();
    }
  }

  cancelAudit(): boolean {
    if (!this.activeAudit) return false;
    this.activeAudit.abort();
    this.state.quotaWindows.clear();
    this.state.statusNotice = 'Cancelling audit…';
    this.notify();
    return true;
  }

  async startAudit(targetArg?: string, extraOpts?: Partial<TuiAutoAuditOptions>): Promise<void> {
    if (this.state.auditRunning) {
      this.appendBlock('system', ['An audit is already running. Click an agent or press Ctrl+G to inspect.']);
      return;
    }
    const targetPath = resolve(targetArg?.trim() || extraOpts?.targetPath || this.state.targetPath);
    if (!existsSync(targetPath)) {
      this.state.lastAuditExitCode = 1;
      this.appendBlock('error', [`Target path not found: ${targetPath}`]);
      return;
    }
    this.state.targetPath = targetPath;
    this.state.overlay = null;
    this.state.auditMode = extraOpts?.mode ?? this.state.auditMode;
    this.state.forceDeep = extraOpts?.forceDeep ?? this.state.forceDeep;
    this.state.runsDir = extraOpts?.runsDir;
    this.state.lastAuditExitCode = undefined;
    const controller = new AbortController();
    this.activeAudit = controller;
    this.state.auditRunning = true;
    this.state.splitAgentView = true;
    this.state.focusedPane = 'agents';
    this.state.selectedAgentId = null;
    this.state.agentListScroll = 0;
    this.state.detailScrollOffset = 0;
    this.state.dagScrollOffset = 0;
    this.state.currentStage = 'starting';
    this.notify();

    try {
      const router = new ModelRouter(this.state.config, undefined, {
        authStore: this.authStore,
        getConfig: () => this.state.config,
        coordinationKey: resolveCoordinationRoot(this.state.configPath),
      });
      const res = await runAuditPipeline({
        signal: controller.signal,
        targetPath,
        config: this.state.config,
        router,
        runId: extraOpts?.runId,
        runsDir: extraOpts?.runsDir,
        briefPath: extraOpts?.briefPath,
        entryFilter: extraOpts?.entryFilter,
        scopeMode: extraOpts?.scopeMode,
        diffBase: extraOpts?.diffBase,
        mode: extraOpts?.mode ?? this.state.auditMode,
        verifyMode: extraOpts?.verifyMode ?? this.state.config.sandbox.verifyMode,
        maxBudgetUsd: extraOpts?.maxBudgetUsd,
        failOn: extraOpts?.failOn,
        formats: extraOpts?.formats,
        liveTargetUrl: extraOpts?.liveTargetUrl,
        enablePatch: extraOpts?.enablePatch,
        forceDeep: this.state.forceDeep,
        eventBus: this.eventBus,
      });
      this.state.lastAuditExitCode = res.exitCode;
    } catch (err) {
      const alreadyFailed = this.state.currentStage === 'failed';
      this.state.auditRunning = false;
      this.state.currentStage = 'failed';
      this.state.lastAuditExitCode = 1;
      if (!alreadyFailed) {
        this.appendBlock('error', [`Audit error: ${err instanceof Error ? err.message : String(err)}`]);
      }
    } finally {
      if (this.activeAudit === controller) this.activeAudit = undefined;
    }
  }

  private async continueSelectedAgent(args: string[]): Promise<void> {
    if (this.state.auditRunning) {
      const msg = '当前审计仍在运行中，请等待结束或先 /cancel 后再执行 /continue。';
      this.state.statusNotice = msg;
      this.appendBlock('system', [msg]);
      this.notify();
      return;
    }
    const runId = this.state.currentRunId;
    const agentId = this.state.selectedAgentId;
    if (!runId) {
      const msg = '没有可续跑的 Run ID，请先完成或加载一次审计。';
      this.state.statusNotice = msg;
      this.appendBlock('system', [msg]);
      this.notify();
      return;
    }

    let checkpointTargets: string[] = [];
    let needsResumeRun = false;
    const runsRoot = resolve(process.cwd(), this.state.runsDir ?? this.state.config.reporting.runsDir);
    if (!agentId || agentId === 'root') {
      const failed = this.state.agents
        .filter((a) => a.agentId !== 'root' && a.status === 'failed')
        .map((a) => a.agentId);
      const stopped = failed.length > 0
        ? []
        : this.state.agents
            .filter((a) => a.agentId !== 'root' && a.status === 'stopped')
            .map((a) => a.agentId);
      const candidates = failed.length > 0 ? failed : stopped;
      if (candidates.length === 0) {
        // Fallback: resume the run directly if there are unfinished tasks in the store.
        needsResumeRun = true;
      } else {
        const store = RunStore.openExisting(runsRoot, runId);
        try {
          checkpointTargets = candidates.filter((id) => {
            const cp = store.loadAgentCheckpoint(id);
            return Boolean(cp && (cp.history.length > 0 || cp.pendingInput));
          });
        } finally {
          store.close();
        }
        needsResumeRun = checkpointTargets.length < candidates.length;
      }
    } else {
      const store = RunStore.openExisting(runsRoot, runId);
      try {
        const cp = store.loadAgentCheckpoint(agentId);
        if (cp && (cp.history.length > 0 || cp.pendingInput)) {
          checkpointTargets = [agentId];
        } else {
          needsResumeRun = true;
        }
      } finally {
        store.close();
      }
    }

    let extraTurns = 30;
    let promptArgs = args;
    if (args.length > 0 && /^\d+$/.test(args[0]!)) {
      const parsed = Number(args[0]);
      if (parsed > 0) {
        extraTurns = parsed;
        promptArgs = args.slice(1);
      }
    }
    const prompt = promptArgs.join(' ').trim() || undefined;
    const controller = new AbortController();
    this.activeAudit = controller;
    this.state.auditRunning = true;
    this.state.quotaWindows.clear();
    this.state.currentStage = 'audit';
    if (!this.state.stats.startedAtMs) {
      this.state.stats.startedAtMs = Date.now();
    }
    this.notify();

    let completedCount = 0;
    let failedCount = 0;
    const summaryLines: string[] = [];

    try {
      const router = new ModelRouter(this.state.config, undefined, {
        authStore: this.authStore,
        getConfig: () => this.state.config,
        coordinationKey: resolveCoordinationRoot(this.state.configPath),
      });

      const concurrency = Math.max(1, Math.min(this.state.config.budget.maxConcurrentAgents, checkpointTargets.length));
      if (checkpointTargets.length > 0) {
        let nextIdx = 0;
        let finishedCount = 0;
        const runWorker = async () => {
          while (!controller.signal.aborted) {
            const idx = nextIdx++;
            if (idx >= checkpointTargets.length) break;
            const targetAgentId = checkpointTargets[idx]!;
            this.state.statusNotice =
              checkpointTargets.length === 1
                ? `Continuing ${targetAgentId} (+${extraTurns} turns)...`
                : `Continuing ${finishedCount}/${checkpointTargets.length} done (${concurrency}x): ${targetAgentId}...`;
            this.notify();
            try {
              const res = await continueAgent({
                runId,
                agentId: targetAgentId,
                runsDir: runsRoot,
                config: this.state.config,
                router,
                extraTurns,
                prompt,
                signal: controller.signal,
                eventBus: this.eventBus,
                skipFinalizeRoot: checkpointTargets.length > 1 || needsResumeRun,
              });
              this.state.lastAuditExitCode = res.exitCode;
              if (res.completed) completedCount += 1;
              else failedCount += 1;
              summaryLines.push(
                `${res.completed ? '✓' : '✗'} ${res.agentId}: turn ${res.previousTurn} → ${res.finalTurn} (${res.stopReason})${res.error ? ` · ${res.error}` : ''}`,
              );
            } catch (err) {
              failedCount += 1;
              const msg = err instanceof Error ? err.message : String(err);
              summaryLines.push(`✗ ${targetAgentId}: ${msg}`);
            } finally {
              finishedCount += 1;
              if (checkpointTargets.length > 1) {
                this.state.statusNotice = `Continuing ${finishedCount}/${checkpointTargets.length} done (${concurrency}x)...`;
                this.notify();
              }
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
      }

      if (needsResumeRun && !controller.signal.aborted) {
        this.state.statusNotice = `Resuming unfinished tasks in ${runId}...`;
        this.notify();
        try {
          const resumed = await resumeAuditRun({
            runId,
            runsDir: runsRoot,
            config: this.state.config,
            router,
            signal: controller.signal,
            eventBus: this.eventBus,
          });
          this.state.lastAuditExitCode = resumed.exitCode;
          if (resumed.meta.status === 'completed') completedCount += resumed.resumedWorkers;
          else failedCount += 1;
          summaryLines.push(
            `${resumed.meta.status === 'completed' ? '✓' : '✗'} resume ${runId}: ${resumed.meta.status} (resumed ${resumed.resumedWorkers}, skipped ${resumed.skippedAgents}, findings ${resumed.findings.length})`,
          );
        } catch (err) {
          failedCount += 1;
          const msg = err instanceof Error ? err.message : String(err);
          summaryLines.push(`✗ resume ${runId}: ${msg}`);
        }
      }

      this.state.auditRunning = false;
      this.state.currentStage = failedCount === 0 && !controller.signal.aborted ? 'completed' : 'failed';
      this.refreshCurrentRunArtifacts();
      const totalLabel = checkpointTargets.length + (needsResumeRun ? 1 : 0);
      this.appendBlock(
        failedCount === 0 && !controller.signal.aborted ? 'assistant' : 'error',
        summaryLines,
        totalLabel === 1 ? 'Continue Result' : `Continue Summary (${completedCount} completed)`,
      );
      this.state.statusNotice =
        summaryLines.length === 1
          ? summaryLines[0] ?? 'Continue finished.'
          : `Continue finished (${completedCount} completed${failedCount > 0 ? `, ${failedCount} failed` : ''}).`;
    } catch (err) {
      this.state.auditRunning = false;
      this.state.currentStage = 'failed';
      this.state.lastAuditExitCode = 1;
      const msg = err instanceof Error ? err.message : String(err);
      this.appendBlock('error', [`Continue failed: ${msg}`]);
      this.state.statusNotice = `Continue failed: ${msg}`;
    } finally {
      if (this.activeAudit === controller) this.activeAudit = undefined;
      this.notify();
    }
  }

  private showTokenStats(): void {
    const { inputTokens, outputTokens, cacheReadTokens, estimatedUsd } = this.state.stats;
    const total = inputTokens + outputTokens;
    const cachePct = inputTokens > 0 ? ((cacheReadTokens / inputTokens) * 100).toFixed(1) : '0.0';
    const fmt = (n: number) =>
      n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n);
    const lines: string[] = [
      `Run: ${this.state.currentRunId ?? '(live / none)'}`,
      `Total: ${fmt(total)} tokens (in ${fmt(inputTokens)} / out ${fmt(outputTokens)} / cache ${fmt(cacheReadTokens)}, ${cachePct}% hit)`,
      `Estimated cost: $${estimatedUsd.toFixed(4)}`,
    ];

    const byRole = new Map<string, { inTok: number; outTok: number; cacheTok: number; count: number }>();
    for (const a of this.state.agents) {
      if (a.inputTokens + a.outputTokens === 0) continue;
      const cur = byRole.get(a.role) ?? { inTok: 0, outTok: 0, cacheTok: 0, count: 0 };
      cur.inTok += a.inputTokens;
      cur.outTok += a.outputTokens;
      cur.cacheTok += a.cacheReadTokens;
      cur.count += 1;
      byRole.set(a.role, cur);
    }
    if (byRole.size > 0) {
      lines.push('', 'By role:');
      for (const [role, s] of [...byRole.entries()].sort((x, y) => (y[1].inTok + y[1].outTok) - (x[1].inTok + x[1].outTok))) {
        const pct = s.inTok > 0 ? `${((s.cacheTok / s.inTok) * 100).toFixed(0)}%c` : '0%c';
        lines.push(`  ${role.padEnd(16)} ${String(s.count).padStart(2)} agents · in ${fmt(s.inTok)} · out ${fmt(s.outTok)} · ${pct}`);
      }
    }

    const topAgents = [...this.state.agents]
      .filter((a) => a.inputTokens + a.outputTokens > 0)
      .sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens))
      .slice(0, 8);
    if (topAgents.length > 0) {
      lines.push('', 'Top agents by tokens:');
      for (const a of topAgents) {
        const pct = a.inputTokens > 0 ? `${((a.cacheReadTokens / a.inputTokens) * 100).toFixed(0)}%c` : '0%c';
        lines.push(`  ${a.name.slice(0, 38).padEnd(38)} in ${fmt(a.inputTokens).padStart(7)} · out ${fmt(a.outputTokens).padStart(6)} · ${pct}`);
      }
    }

    this.state.selectedAgentId = null;
    this.state.statusNotice = `Tokens: ${fmt(total)} (in ${fmt(inputTokens)} / out ${fmt(outputTokens)}, ${cachePct}%c) · $${estimatedUsd.toFixed(4)}`;
    this.appendBlock('assistant', lines, 'Token Usage & Cost');
    this.notify();
  }

  private async confirmSelectedPrecondition(status: 'protected' | 'unprotected'): Promise<void> {
    const p = this.state.preconditions[this.state.selectedPreconditionIdx];
    if (!p || !this.state.currentRunId) return;
    try {
      const runsRoot = resolve(process.cwd(), this.state.runsDir ?? this.state.config.reporting.runsDir);
      const store = RunStore.openExisting(runsRoot, this.state.currentRunId);
      applyPreconditionDecisions(store, this.state.currentRunId, [
        { id: p.id, status, evidence: `Confirmed via TUI (${shortTime()})` },
      ]);
      store.close();
      this.refreshCurrentRunArtifacts();
      this.state.statusNotice = `Marked ${p.id} as ${status}.`;
      this.appendBlock('system', [`Precondition ${p.id} → ${status}`]);
    } catch (err) {
      this.state.statusNotice = `Confirm failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.notify();
  }

  async openLoginOverlay(providerId?: string, accountLabel?: string): Promise<void> {
    await this.loginOverlay.openLoginOverlay(providerId, accountLabel);
  }

  private openLogoutOverlay(): void {
    this.loginOverlay.openLogoutOverlay();
  }

  private logoutProvider(providerId: string, accountLabel?: string): void {
    this.loginOverlay.logoutProvider(providerId, accountLabel);
  }

  private pauseView(): void {
    if (this.state.pausedView) return;
    try {
      this.state.pausedView = saveView(this.state);
      this.state.composerText = '';
      this.state.autocompleteIdx = 0;
      this.notify();
    } catch (err) {
      this.appendBlock('error', [`会话保存失败：${String(err)}`]);
    }
  }

  private returnToLiveView(): void {
    const paused = this.state.pausedView;
    if (!paused) return;
    this.state.composerText = paused.draft;
    this.state.pausedView = undefined;
    this.state.overlay = null;
    this.notify();
  }

  private openSession(entry: TuiState['sessions'][number]): void {
    this.state.sessionOffset = 0;
    try {
      if (entry.kind === 'run') {
        if (this.state.auditRunning || this.state.benchRunning) {
          this.state.sessionLines = sessionTimeline(entry);
          return;
        }
        const runsRoot = dirname(entry.dir);
        this.state.currentRunId = entry.id;
        this.state.runsDir = runsRoot;
        this.state.splitAgentView = true;
        this.state.selectedAgentId = 'root';
        this.state.focusedPane = 'composer';
        this.state.pausedView = undefined;
        this.state.overlay = null;
        let runStatus = 'failed';
        if (existsSync(join(entry.dir, 'state', 'sessions.db'))) {
          const store = RunStore.openExisting(runsRoot, entry.id);
          try {
            runStatus = store.getRunMetadata(entry.id)?.status ?? runStatus;
            const snap = store.loadAgentGraphSnapshot();
            this.state.agents = (snap?.agents ?? []).map((a) => ({
              agentId: a.agentId,
              parentId: a.parentId ?? null,
              name: a.name,
              role: a.role as TuiState['agents'][number]['role'],
              status: a.status as TuiState['agents'][number]['status'],
              summary: a.summary,
              turn: store.loadAgentCheckpoint(a.agentId)?.turn ?? 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              toolCalls: 0,
              findingsCount: 0,
              startedAtMs: Date.now(),
              logs: [],
            }));
          } finally {
            store.close();
          }
          // Hydrate token & cost totals from persisted events.jsonl (usage:updated) and report.json costLedger
          const agentMap = new Map(this.state.agents.map((a) => [a.agentId, a]));
          let totalIn = 0;
          let totalOut = 0;
          let totalCache = 0;
          let totalUsd = 0;
          try {
            for (const ev of RunStore.readEvents(entry.dir)) {
              if (ev.type === 'usage:updated' || ev.type === 'agent:usage') {
                const iTok = Number(ev.inputTokens) || 0;
                const oTok = Number(ev.outputTokens) || 0;
                const cTok = Number(ev.cacheReadTokens) || 0;
                const usd = Number(ev.estimatedUsd) || 0;
                totalIn += iTok;
                totalOut += oTok;
                totalCache += cTok;
                totalUsd += usd;
                const target = typeof ev.agentId === 'string' ? agentMap.get(ev.agentId) : undefined;
                if (target) {
                  target.inputTokens += iTok;
                  target.outputTokens += oTok;
                  target.cacheReadTokens += cTok;
                }
              }
            }
          } catch {
            // Best-effort hydration for historical views.
          }
          try {
            const reportPath = join(entry.dir, 'report.json');
            if (existsSync(reportPath)) {
              const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
                costLedger?: Array<{
                  inputTokens?: number;
                  outputTokens?: number;
                  cacheReadTokens?: number;
                  estimatedUsd?: number;
                }>;
              };
              if (Array.isArray(report.costLedger) && report.costLedger.length > 0) {
                let lIn = 0;
                let lOut = 0;
                let lCache = 0;
                let lUsd = 0;
                for (const row of report.costLedger) {
                  lIn += Number(row.inputTokens) || 0;
                  lOut += Number(row.outputTokens) || 0;
                  lCache += Number(row.cacheReadTokens) || 0;
                  lUsd += Number(row.estimatedUsd) || 0;
                }
                if (lIn + lOut >= totalIn + totalOut) {
                  totalIn = lIn;
                  totalOut = lOut;
                  totalCache = lCache;
                  totalUsd = Math.max(totalUsd, lUsd);
                }
              }
            }
          } catch {
            // Best-effort fallback to events.jsonl totals.
          }
          this.state.stats.inputTokens = totalIn;
          this.state.stats.outputTokens = totalOut;
          this.state.stats.cacheReadTokens = totalCache;
          this.state.stats.estimatedUsd = totalUsd;
        }
        this.state.currentStage = runStatus;
        this.refreshCurrentRunArtifacts();
        const notice = `已恢复会话 ${entry.id} (${runStatus})，输入 /continue 可继续执行未完成任务。`;
        this.state.statusNotice = notice;
        this.appendBlock('system', [notice]);
        return;
      }
      if (entry.id === this.state.pausedView?.id) {
        this.returnToLiveView();
        return;
      }
      const view = loadView(entry.dir);
      if (this.state.auditRunning || this.state.benchRunning) {
        this.state.sessionLines = [entry.label, ...view.transcript.flatMap(block => block.lines)];
        return;
      }
      if (!this.state.pausedView && this.state.composerText) saveView(this.state);
      this.state.transcript = view.transcript;
      this.nextBlockId = Math.max(0, ...view.transcript.map(block => block.id)) + 1;
      this.state.composerText = view.draft;
      this.state.autocompleteIdx = 0;
      this.state.scrollOffset = view.scrollOffset;
      this.state.splitAgentView = false;
      this.state.focusedPane = 'composer';
      this.state.pausedView = undefined;
      this.state.overlay = null;
    } catch (err) {
      this.state.sessionLines = [`会话切换失败：${String(err)}`];
    }
  }

  private showSessions(query: string, direct: boolean): void {
    try {
      this.state.sessions = listSessions(this.state);
      this.state.sessionSearch = query;
      this.state.sessionIndex = 0;
      this.state.sessionLines = undefined;
      this.state.overlay = 'sessions';
      const matches = matchingSessions(this.state);
      if (direct && query && matches.length === 1 && matches[0]!.id.startsWith(query)) {
        this.openSession(matches[0]!);
      }
    } catch (err) {
      this.appendBlock('error', [`读取历史会话失败：${String(err)}`]);
    }
    this.notify();
  }

  async executeCommand(raw: string): Promise<void> {
    const input = raw.trim();
    if (!input) return;
    if (input === '/cancel') {
      if (!this.cancelAudit()) {
        this.state.statusNotice = 'No active audit.';
        this.appendBlock('system', ['No active audit.']);
        this.notify();
      }
      return;
    }
    if (input === '/pause') return this.pauseView();
    if (input === '/resume' && this.state.pausedView) return this.returnToLiveView();
    if (/^\/(resume|sessions)(?:\s|$)/.test(input)) {
      return this.showSessions(input.replace(/^\/\w+\s*/, ''), input.startsWith('/resume'));
    }

    this.appendBlock('user', [input]);

    if (!input.startsWith('/')) {
      this.appendBlock('assistant', [
        'Shrike 是一个防御性白盒审计工作台。你可以直接输入斜杠命令：',
        '  /audit [path] [--deep]   开始审计当前或指定仓库',
        '  /models (Ctrl+P)         管理 7 角色模型、Provider 与预设',
        '  /findings (Ctrl+O)       查看缺陷、Patch Diff 与确认前置条件',
        '  /bench (Ctrl+B)          运行或查看 golden-appsec 评测对比',
        '  /doctor                  体检 Bun / Rust 引擎 / 扫描器 / PolicyZone',
      ]);
      return;
    }

    const parts = input.slice(1).trim().split(/\s+/);
    const cmd = (parts[0] ?? '').toLowerCase();
    const args = parts.slice(1);
    this.state.statusNotice = '';

    switch (cmd) {
      case 'quit':
      case 'exit':
      case 'q':
        if (!this.cancelAudit()) this.state.shouldQuit = true;
        break;
      case 'clear':
        this.state.transcript = [];
        this.state.scrollOffset = 0;
        break;
      case 'help':
        this.appendBlock(
          'assistant',
          [
            '/audit [path] [--deep]                  启动白盒审计',
            '/login [provider] [account]             登录或添加多账号 Provider 凭据（额度用尽自动轮换）',
            '/logout [provider]                      选择账号退出，指定 Provider 时退出其全部账号',
            '/models (Ctrl+P)                        打开 Model Hub',
            '/requests                               查看统计并调整 Provider 限流、重试与恢复策略',
            '/cancel                                 取消当前审计并保留已记录的结果',
            '/pause (Ctrl+Z)                         保存并暂停会话视图，后台任务继续',
            '/resume [ID]                            恢复会话视图或选择历史记录',
            '/continue [turns] [提示]                从断点续跑选中的失败子 Agent（默认 +30 轮）',
            '/stats                                  查看 Token 用量与预估成本明细',
            '/sessions [搜索词]                      浏览已保存的会话与运行日志',
            '/findings (Ctrl+O)                      打开缺陷与前置条件确认',
            '/bench [run] (Ctrl+B)                   查看或运行 golden-appsec 基线',
            '/agents (Ctrl+G)                        打开实时 Agent 拓扑图',
            '/dashboard (别名 /dag)                  打开全屏任务进度与模块流 DAG 仪表盘',
            '/doctor                                 环境与 PolicyZone 体检',
            '/preset <name>                          一键切换预设',
            '/set <role> <provider/model> [effort]   修改角色模型',
            '/save                                   校验并保存配置',
            '/clear / /quit                          清屏 / 退出',
          ],
          'Commands & Shortcuts',
        );
        break;
      case 'login': {
        const accountLabel = args[1] === '--account' ? args[2] : args[1];
        await this.openLoginOverlay(args[0], accountLabel);
        break;
      }
      case 'continue':
        await this.continueSelectedAgent(args);
        break;
      case 'stats':
      case 'cost':
        this.showTokenStats();
        break;
      case 'logout':
        if (!args[0]) {
          this.openLogoutOverlay();
        } else {
          this.logoutProvider(args[0]);
        }
        break;
      case 'requests':
        this.state.overlay = 'models';
        this.state.modelHubTab = 'requests';
        this.state.modelPickerOpen = false;
        this.state.providerEditor = null;
        break;
      case 'models':
      case 'config':
        this.refreshAuthStatus();
        this.state.overlay = 'models';
        this.state.statusNotice = '';
        if (!this.hasDiscoveredOnce) {
          void this.refreshModelCatalog();
        }
        break;
      case 'discover':
        this.state.overlay = 'models';
        await this.refreshModelCatalog(args[0]);
        break;
      case 'findings':
        this.refreshCurrentRunArtifacts();
        this.state.overlay = 'findings';
        this.state.statusNotice = '';
        break;
      case 'agents':
        this.state.overlay = 'agents';
        break;
      case 'dashboard':
      case 'dag':
        this.refreshCurrentRunArtifacts();
        this.state.dagScrollOffset = 0;
        this.state.overlay = 'dashboard';
        break;
      case 'bench':
        this.refreshBenchView();
        this.state.overlay = 'bench';
        if (args[0] === 'run') {
          await this.runBenchStatic();
        }
        break;
      case 'doctor':
        this.refreshDoctorView();
        this.appendBlock('assistant', this.state.doctorLines, 'Doctor Report');
        break;
      case 'brief': {
        const p = resolve(args[0] || this.state.targetPath);
        this.appendBlock('system', [`Generating brief hint for ${p} — run "shrike brief ${p} --offline" for full Markdown file.`]);
        break;
      }
      case 'save':
        this.saveCurrentConfig();
        break;
      case 'preset': {
        const name = args[0] as ConfigProfileName | undefined;
        if (!name || !(name in CONFIG_PROFILES)) {
          this.appendBlock('error', [`Usage: /preset <${Object.keys(CONFIG_PROFILES).join('|')}>`]);
          break;
        }
        try {
          this.state.config = applyConfigProfile(this.state.config, name);
          this.state.configDirty = true;
          this.state.statusNotice = `Applied preset "${name}" (use /save to persist)`;
          this.appendBlock('system', [this.state.statusNotice]);
        } catch (err) {
          this.appendBlock('error', [err instanceof Error ? err.message : String(err)]);
        }
        break;
      }
      case 'set': {
        const roleParsed = ModelRoleNameSchema.safeParse(args[0]);
        const ref = args[1];
        if (!roleParsed.success || !ref) {
          this.appendBlock('error', [`Usage: /set <${ALL_MODEL_ROLES.join('|')}> <provider/model> [effort]`]);
          break;
        }
        const role: ModelRole = roleParsed.data;
        const prev = this.state.config.modelRoles[role]!;
        let nextEffort: EffortLevel = prev.effort;
        if (args[2]) {
          const eff = EffortSchema.safeParse(args[2]);
          if (!eff.success) {
            this.appendBlock('error', [`Invalid effort "${args[2]}".`]);
            break;
          }
          nextEffort = eff.data;
        }
        const next = structuredClone(this.state.config);
        next.modelRoles[role] = {
          primary: ref,
          effort: nextEffort,
          policyZone: prev.policyZone,
        };
        try {
          validatePolicyZoneIsolation(next);
          this.state.config = next;
          this.state.configDirty = true;
          this.state.statusNotice = `Updated ${role} → ${ref} (${nextEffort})`;
          this.appendBlock('system', [this.state.statusNotice]);
        } catch (err) {
          const msg = `PolicyZone violation: ${err instanceof Error ? err.message : String(err)}`;
          this.state.statusNotice = msg;
          this.appendBlock('error', [msg]);
        }
        break;
      }
      case 'audit': {
        const forceDeep = args.includes('--force-deep') || args.includes('--deep');
        const enablePatch = args.includes('--patch');
        const getArg = (flag: string) => {
          const i = args.indexOf(flag);
          return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
        };
        const verifyRaw = getArg('--verify') as 'auto' | 'dynamic' | 'static-only' | undefined;
        const modeRaw = getArg('--mode') as 'quick' | 'standard' | 'deep' | undefined;
        const runsDirArg = getArg('--runs-dir');
        const valueFlags = new Set(['--verify', '--mode', '--runs-dir']);
        const positionals: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (valueFlags.has(a)) {
            i += 1;
            continue;
          }
          if (!a.startsWith('-')) positionals.push(a);
        }
        const liveTargetUrl = positionals.find((p) => /^https?:\/\//i.test(p));
        const target = positionals.find((p) => !/^https?:\/\//i.test(p));
        void this.startAudit(target, {
          forceDeep,
          enablePatch,
          verifyMode: verifyRaw,
          mode: modeRaw,
          runsDir: runsDirArg,
          liveTargetUrl,
        });
        break;
      }
      default:
        this.state.statusNotice = `Unknown command "/${cmd}"`;
        this.appendBlock('error', [`Unknown command "/${cmd}". Type /help to list commands.`]);
        break;
    }
    this.notify();
  }



  private handleSessionKey(key: KeypressEvent): void {
    const state = this.state;
    const delta = key.name === 'down' ? 1 : key.name === 'up' ? -1 : 0;
    if (state.sessionLines) {
      const page = Math.max(8, state.viewportRows - 6);
      const last = Math.max(0, state.sessionLines.length - page);
      const step = key.name === 'pageup' ? -page : key.name === 'pagedown' ? page : delta;
      state.sessionOffset = Math.max(0, Math.min(last, state.sessionOffset + step));
      if (key.name === 'escape') state.sessionLines = undefined;
    } else if (key.name === 'escape') {
      state.overlay = null;
    } else if (key.name === 'backspace' || key.name === 'char') {
      state.sessionSearch = key.name === 'backspace' ? state.sessionSearch.slice(0, -1) : state.sessionSearch + (key.char ?? '');
      state.sessionIndex = 0;
    } else {
      const sessions = matchingSessions(state);
      state.sessionIndex = Math.max(0, Math.min(sessions.length - 1, state.sessionIndex + delta));
      const selected = sessions[state.sessionIndex];
      if (key.name === 'enter' && selected) this.openSession(selected);
    }
    this.notify();
  }

  async handleKey(key: KeypressEvent): Promise<void> {
    if (key.name === 'ctrl-z') {
      if (this.state.pausedView) this.returnToLiveView();
      else if (!this.state.overlay) this.pauseView();
      return;
    }
    if (this.state.pausedView && key.name !== 'ctrl-d') {
      if (this.state.overlay === 'sessions') {
        if (key.name === 'ctrl-c') this.state.overlay = null;
        else this.handleSessionKey(key);
        this.notify();
        return;
      }
      const state = this.state;
      if (key.name === 'escape' || (key.name === 'enter' && !state.composerText)) {
        this.returnToLiveView();
      } else if (key.name === 'enter') {
        const command = state.composerText.trim();
        state.composerText = '';
        if (/^\/(resume|sessions)(?:\s|$)/.test(command) || command === '/quit') {
          await this.executeCommand(command);
        } else state.composerText = command;
      } else if (key.name === 'pageup' || key.name === 'pagedown') {
        const view = this.state.pausedView;
        view.scrollOffset = Math.max(0, view.scrollOffset + (key.name === 'pageup' ? 6 : -6));
      } else if (key.name === 'char') state.composerText += key.char ?? '';
      else if (key.name === 'backspace') state.composerText = state.composerText.slice(0, -1);
      else if (key.name === 'ctrl-c') state.composerText = '';
      this.notify();
      return;
    }
    // Global exit shortcuts (OMP behavior: Ctrl+C clears composer first)
    if (key.name === 'ctrl-d') {
      if (!this.cancelAudit()) this.state.shouldQuit = true;
      this.notify();
      return;
    }
    if (key.name === 'ctrl-c') {
      if (this.state.overlay) {
        this.state.overlay = null;
        this.state.modelPickerOpen = false;
        this.state.providerEditor = null;
      } else if (this.state.composerText.length > 0) {
        this.state.composerText = '';
        this.state.autocompleteIdx = 0;
      } else if (!this.cancelAudit()) {
        this.state.shouldQuit = true;
      }
      this.notify();
      return;
    }

    // Global floating overlay toggles (OMP style)
    if (key.name === 'ctrl-p') {
      this.state.overlay = this.state.overlay === 'models' ? null : 'models';
      this.state.modelPickerOpen = false;
      this.state.providerEditor = null;
      this.state.statusNotice = '';
      if (this.state.overlay === 'models' && !this.hasDiscoveredOnce) {
        void this.refreshModelCatalog();
      }
      this.notify();
      return;
    }
    if (key.name === 'ctrl-o') {
      this.refreshCurrentRunArtifacts();
      this.state.overlay = this.state.overlay === 'findings' ? null : 'findings';
      this.state.statusNotice = '';
      this.notify();
      return;
    }
    if (key.name === 'ctrl-b') {
      this.refreshBenchView();
      this.state.overlay = this.state.overlay === 'bench' ? null : 'bench';
      this.notify();
      return;
    }
    if (key.name === 'ctrl-g') {
      if (this.state.overlay === null && this.state.agents.length > 0) {
        this.state.splitAgentView = !this.state.splitAgentView;
        this.state.focusedPane = this.state.splitAgentView ? 'agents' : 'composer';
      } else {
        this.state.overlay = this.state.overlay === 'agents' ? null : 'agents';
      }
      this.notify();
      return;
    }
    if (key.name === 'ctrl-l') {
      this.state.transcript = [];
      this.state.scrollOffset = 0;
      this.notify();
      return;
    }

    // Active floating overlay intercepts keys
    if (this.state.overlay === 'sessions') {
      this.handleSessionKey(key);
      return;
    }
    if (this.state.overlay === 'models') {
      await this.modelHub.handleModelHubKey(key);
      return;
    }
    if (this.state.overlay === 'login') {
      await this.loginOverlay.handleLoginOverlayKey(key);
      return;
    }
    if (this.state.overlay === 'logout') {
      this.loginOverlay.handleLogoutKey(key);
      return;
    }
    if (this.state.overlay === 'findings') {
      const { viewportCols, viewportRows } = this.state;
      const { width, listWidth, count, page, detailWidth } = findingLayout(this.state, viewportCols, viewportRows - 4);
      const lastScroll = () => Math.max(0, findingDetailLines(this.state, detailWidth, page).length - page);
      const scrollDetail = (delta: number) => {
        const last = lastScroll();
        const top = Math.min(last, this.state.findingScroll);
        this.state.findingScroll = Math.max(0, Math.min(last, top + delta));
      };
      const moveSelection = (delta: number) => {
        if (!this.state.findings.length) return;
        const total = this.state.findings.length;
        this.state.selectedFindingIdx = (this.state.selectedFindingIdx + total + delta) % total;
        this.state.findingScroll = 0;
        this.refreshCurrentRunArtifacts();
      };

      if (key.name === 'mouse' && key.mouse) {
        const m = key.mouse;
        const boxLeft = Math.max(1, Math.floor((viewportCols - width) / 2) + 1);
        const inLeftList = listWidth > 0 && m.col >= boxLeft && m.col < boxLeft + listWidth;
        if (m.button === 'wheel_up' || m.button === 'wheel_down') {
          if (inLeftList) moveSelection(m.button === 'wheel_up' ? -1 : 1);
          else scrollDetail(m.button === 'wheel_up' ? -3 : 3);
        } else if (m.button === 'left' && !m.release && inLeftList) {
          const total = this.state.findings.length;
          const start = Math.max(0, Math.min(this.state.selectedFindingIdx - Math.floor(count / 2), total - count));
          const maxH = viewportRows - 4;
          const boxHeight = Math.min(maxH, Math.max(listWidth ? Math.max(count, page) : count + page, 1) + 4 + Number(this.state.preconditions.length > 0) + Number(Boolean(this.state.statusNotice)) + Number(Boolean(this.state.findingsError)));
          const boxTop = Math.max(1, Math.floor((viewportRows - boxHeight) / 2) + 1);
          const listStartRow = boxTop + 3 + Number(Boolean(this.state.findingsError));
          const clickedOffset = m.row - listStartRow;
          if (clickedOffset >= 0 && clickedOffset < count && start + clickedOffset < total) {
            this.state.selectedFindingIdx = start + clickedOffset;
            this.state.findingScroll = 0;
            this.refreshCurrentRunArtifacts();
          }
        }
      } else if (key.name === 'escape') this.state.overlay = null;
      else if (key.name === 'pageup' || key.name === 'pagedown') {
        scrollDetail(key.name === 'pageup' ? -page : page);
      } else if (key.char === 'j') {
        scrollDetail(3);
      } else if (key.char === 'k') {
        scrollDetail(-3);
      } else if (key.char === 'g') {
        this.state.findingScroll = 0;
      } else if (key.char === 'G') {
        this.state.findingScroll = lastScroll();
      } else if (key.name === 'tab' && this.state.preconditions.length) {
        this.state.selectedPreconditionIdx = (this.state.selectedPreconditionIdx + 1) % this.state.preconditions.length;
      } else if (key.name === 'up' || key.name === 'down') {
        moveSelection(key.name === 'up' ? -1 : 1);
      } else if (key.char === 'r') {
        this.refreshCurrentRunArtifacts();
      } else if (key.char === 'p') {
        await this.confirmSelectedPrecondition('protected');
        return;
      } else if (key.char === 'u') {
        await this.confirmSelectedPrecondition('unprotected');
        return;
      }
      this.notify();
      return;
    }
    if (this.state.overlay === 'bench') {
      if (key.name === 'escape') this.state.overlay = null;
      else if (key.char === 'r') {
        await this.runBenchStatic();
        return;
      }
      this.notify();
      return;
    }
    if (this.state.overlay === 'agents') {
      if (key.name === 'escape') {
        this.state.overlay = null;
        this.notify();
      }
      return;
    }
    if (this.state.overlay === 'dashboard') {
      if (key.name === 'mouse' && key.mouse) {
        if (key.mouse.button === 'wheel_up') {
          this.state.dagScrollOffset = Math.max(0, this.state.dagScrollOffset - 3);
          this.notify();
        } else if (key.mouse.button === 'wheel_down') {
          this.state.dagScrollOffset += 3;
          this.notify();
        }
        return;
      }
      if (key.name === 'escape' || (key.name === 'char' && key.char === 'q')) {
        this.state.overlay = null;
      } else if (key.name === 'up' || key.char === 'k') {
        this.state.dagScrollOffset = Math.max(0, this.state.dagScrollOffset - 1);
      } else if (key.name === 'down' || key.char === 'j') {
        this.state.dagScrollOffset += 1;
      } else if (key.name === 'pageup') {
        this.state.dagScrollOffset = Math.max(0, this.state.dagScrollOffset - 6);
      } else if (key.name === 'pagedown') {
        this.state.dagScrollOffset += 6;
      } else if (key.name === 'char' && key.char === 'g') {
        this.state.dagScrollOffset = 0;
      }
      this.notify();
      return;
    }

    // Mouse support for split subagent tree & inspector
    if (key.name === 'mouse' && key.mouse) {
      if (this.state.overlay !== null || !this.state.splitAgentView) return;
      const m = key.mouse;
      const chromeH = (this.state.auditRunning || this.state.benchRunning ? 1 : 0) + 4;
      const layout = computeSplitLayout(this.state.viewportCols, this.state.viewportRows, chromeH);

      if (m.button === 'wheel_up' || m.button === 'wheel_down') {
        const delta = m.button === 'wheel_up' ? 3 : -3;
        if (m.col <= layout.leftW) {
          const totalRows = 1 + flattenAgentTree(this.state.agents).length;
          const maxListScroll = Math.max(0, totalRows - layout.innerH);
          this.state.agentListScroll = Math.max(
            0,
            Math.min(this.state.agentListScroll - delta, maxListScroll),
          );
        } else if (this.state.selectedAgentId === null) {
          this.state.scrollOffset = Math.max(0, this.state.scrollOffset + delta);
        } else {
          this.state.detailScrollOffset = Math.max(0, this.state.detailScrollOffset + delta);
        }
        this.notify();
        return;
      }

      if (m.button === 'left' && !m.release) {
        if (
          m.row >= layout.listStartRow &&
          m.row < layout.listStartRow + layout.innerH &&
          m.col <= layout.leftW
        ) {
          const clickedRow = m.row - layout.listStartRow + this.state.agentListScroll;
          const flat = flattenAgentTree(this.state.agents);
          const items: Array<string | null> = [null, ...flat.map((x) => x.agent.agentId)];
          if (clickedRow >= 0 && clickedRow < items.length) {
            this.state.selectedAgentId = items[clickedRow] ?? null;
            this.state.detailScrollOffset = 0;
            if (this.state.selectedAgentId === null) this.state.dagScrollOffset = 0;
            this.state.focusedPane = 'agents';
            this.notify();
          }
        } else if (m.row >= 1 && m.row <= layout.mainH && m.col > layout.leftW) {
          this.state.focusedPane = 'detail';
          this.notify();
        } else if (m.row >= layout.composerTopRow) {
          this.state.focusedPane = 'composer';
          this.notify();
        }
      }
      return;
    }

    // Split subagent pane keyboard navigation
    if (this.state.splitAgentView) {
      const composerMatches =
        this.state.focusedPane === 'composer' ? matchSlashCommands(this.state.composerText) : [];
      if (key.name === 'tab' && !(this.state.focusedPane === 'composer' && composerMatches.length > 0)) {
        const order = ['agents', 'detail', 'composer'] as const;
        const nextIdx = (order.indexOf(this.state.focusedPane) + 1) % order.length;
        this.state.focusedPane = order[nextIdx]!;
        this.notify();
        return;
      }

      if (this.state.focusedPane === 'agents') {
        const flat = flattenAgentTree(this.state.agents);
        const items: Array<string | null> = [null, ...flat.map((x) => x.agent.agentId)];
        const curIdx = Math.max(0, items.indexOf(this.state.selectedAgentId));
        if (key.name === 'up' || key.char === 'k') {
          const nextIdx = (curIdx - 1 + items.length) % items.length;
          this.state.selectedAgentId = items[nextIdx] ?? null;
          this.state.detailScrollOffset = 0;
          this.ensureAgentSelectionVisible();
          this.notify();
          return;
        }
        if (key.name === 'down' || key.char === 'j') {
          const nextIdx = (curIdx + 1) % items.length;
          this.state.selectedAgentId = items[nextIdx] ?? null;
          this.state.detailScrollOffset = 0;
          this.ensureAgentSelectionVisible();
          this.notify();
          return;
        }
        if (key.name === 'enter' || key.name === 'right') {
          this.state.focusedPane = 'detail';
          this.notify();
          return;
        }
        if (key.name === 'pageup') {
          if (this.state.selectedAgentId === null) this.state.scrollOffset += 6;
          else this.state.detailScrollOffset += 6;
          this.notify();
          return;
        }
        if (key.name === 'pagedown') {
          if (this.state.selectedAgentId === null) {
            this.state.scrollOffset = Math.max(0, this.state.scrollOffset - 6);
          } else {
            this.state.detailScrollOffset = Math.max(0, this.state.detailScrollOffset - 6);
          }
          this.notify();
          return;
        }
        if (key.name === 'escape') {
          this.state.focusedPane = 'composer';
          this.notify();
          return;
        }
        if (key.name === 'char' && key.char === '/') {
          this.state.focusedPane = 'composer';
          this.state.composerText = '/';
          this.state.autocompleteIdx = 0;
          this.notify();
          return;
        }
        return;
      }

      if (this.state.focusedPane === 'detail') {
        const scrollBy = (delta: number) => {
          if (this.state.selectedAgentId === null) {
            this.state.scrollOffset = Math.max(0, this.state.scrollOffset + delta);
          } else {
            this.state.detailScrollOffset = Math.max(0, this.state.detailScrollOffset + delta);
          }
        };
        if (key.name === 'up' || key.char === 'k') {
          scrollBy(1);
          this.notify();
          return;
        }
        if (key.name === 'down' || key.char === 'j') {
          scrollBy(-1);
          this.notify();
          return;
        }
        if (key.name === 'pageup') {
          scrollBy(6);
          this.notify();
          return;
        }
        if (key.name === 'pagedown') {
          scrollBy(-6);
          this.notify();
          return;
        }
        if (key.name === 'left' || key.name === 'escape') {
          this.state.focusedPane = 'agents';
          this.notify();
          return;
        }
        if (key.name === 'char' && key.char === '/') {
          this.state.focusedPane = 'composer';
          this.state.composerText = '/';
          this.state.autocompleteIdx = 0;
          this.notify();
          return;
        }
        return;
      }
    }

    // Always-focused composer mode
    const matches = matchSlashCommands(this.state.composerText);
    if (key.name === 'pageup') {
      this.state.scrollOffset += 6;
      this.notify();
      return;
    }
    if (key.name === 'pagedown') {
      this.state.scrollOffset = Math.max(0, this.state.scrollOffset - 6);
      this.notify();
      return;
    }
    if (key.name === 'escape') {
      if (this.state.composerText.length > 0) {
        this.state.composerText = '';
        this.state.autocompleteIdx = 0;
        this.notify();
      } else if (this.state.splitAgentView) {
        this.state.focusedPane = 'agents';
        this.notify();
      }
      return;
    }
    if (matches.length > 0) {
      if (key.name === 'up') {
        this.state.autocompleteIdx =
          (this.state.autocompleteIdx - 1 + matches.length) % matches.length;
        this.notify();
        return;
      }
      if (key.name === 'down') {
        this.state.autocompleteIdx = (this.state.autocompleteIdx + 1) % matches.length;
        this.notify();
        return;
      }
      if (key.name === 'tab') {
        const picked = matches[this.state.autocompleteIdx] ?? matches[0]!;
        this.state.composerText = picked.args ? `${picked.name} ` : picked.name;
        this.state.autocompleteIdx = 0;
        this.notify();
        return;
      }
    }
    if (key.name === 'backspace') {
      this.state.composerText = this.state.composerText.slice(0, -1);
      this.state.autocompleteIdx = 0;
      this.notify();
      return;
    }
    if (key.name === 'enter') {
      let cmdText = this.state.composerText.trim();
      if (
        matches.length > 0 &&
        !cmdText.includes(' ') &&
        !matches.some((m) => m.name === cmdText)
      ) {
        cmdText = (matches[this.state.autocompleteIdx] ?? matches[0]!).name;
      }
      this.state.composerText = '';
      this.state.autocompleteIdx = 0;
      await this.executeCommand(cmdText);
      return;
    }
    if (key.name === 'char' && key.char) {
      this.state.composerText += key.char;
      this.state.autocompleteIdx = 0;
      this.notify();
    }
  }

  dispose(): void {
    this.activeAudit?.abort();
    this.unsubscribeBus();
  }
}
