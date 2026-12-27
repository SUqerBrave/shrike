import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BenchmarkRunResultSchema, loadBenchmarkSuite, runBenchmarkSuite } from '@shrike/bench';
import {
  ShrikeEventBus,
  applyPreconditionDecisions,
  runAuditPipeline,
  type ShrikeEvent,
} from '@shrike/core';
import { nativeStatus } from '@shrike/native';
import {
  BUILTIN_LOGIN_PROVIDERS,
  CONFIG_PROFILES,
  ModelRouter,
  applyConfigProfile,
  buildProviderConfigFromLogin,
  discoverAllProviderModels,
  getDefaultAuthStore,
  getLoginProviderDef,
  hydrateCatalogFromCache,
  loadConfigFromYamlString,
  maskSecret,
  registerLoggedInProviderInConfig,
  resolveProviderAuth,
  saveConfig,
  validateApiKeyEndpoint,
  type AuthStore,
  type ConfigProfileName,
  type LoginProviderDef,
} from '@shrike/router';
import {
  ALL_MODEL_ROLES,
  EffortSchema,
  ModelRoleNameSchema,
  PolicyZoneNameSchema,
  validatePolicyZoneIsolation,
  type EffortLevel,
  type ModelRole,
  type ShrikeConfig,
} from '@shrike/schema';
import { RunStore } from '@shrike/store';
import type { KeypressEvent } from './ansi';
import { matchSlashCommands } from './commands';
import { getFilteredModelCandidates } from './renderer';
import type {
  ModelHubTab,
  OverlayKind,
  TranscriptBlockKind,
  TuiBenchRunSummary,
  TuiState,
  TuiTab,
} from './state';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const TEMPLATE_PATH = resolve(REPO_ROOT, 'config.example.yml');

const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];
const MODEL_HUB_TABS: readonly ModelHubTab[] = ['roles', 'providers', 'presets'];

function shortTime(): string {
  return new Date().toTimeString().slice(0, 8);
}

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
  const targetPath = explicitPath
    ? resolve(process.cwd(), explicitPath)
    : resolve(process.cwd(), '.shrike/config.yml');

  if (existsSync(targetPath)) {
    return {
      config: loadConfigFromYamlString(readFileSync(targetPath, 'utf8')),
      configPath: targetPath,
      dirty: false,
    };
  }
  return {
    config: loadConfigFromYamlString(readFileSync(TEMPLATE_PATH, 'utf8')),
    configPath: targetPath,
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
  private readonly eventBus = new ShrikeEventBus({ runId: 'tui' });
  private unsubscribeBus: () => void;
  private nextBlockId = 1;
  private hasDiscoveredOnce = false;
  private ready = false;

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

      configPath: loaded.configPath,
      config: loaded.config,
      configDirty: loaded.dirty,
      modelHubTab: 'roles',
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
      auditMode: 'deep',
      forceDeep: false,
      agents: [],
      findings: [],
      selectedFindingIdx: 0,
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

    this.unsubscribeBus = this.eventBus.subscribe((ev) => this.applyEvent(ev));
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
    const map: Record<string, { source: string; detail: string; expired?: boolean }> = {};
    const store = this.authStore;
    for (const def of BUILTIN_LOGIN_PROVIDERS) {
      const cfg = this.state.config.providers[def.id] ?? buildProviderConfigFromLogin(def);
      const res = resolveProviderAuth(def.id, cfg, store);
      map[def.id] = { source: res.source, detail: res.detail, expired: res.expired };
    }
    for (const [pid, cfg] of Object.entries(this.state.config.providers)) {
      const res = resolveProviderAuth(pid, cfg, store);
      map[pid] = { source: res.source, detail: res.detail, expired: res.expired };
    }
    this.state.authStatusMap = map;
    this.notify();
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

  private applyEvent(ev: ShrikeEvent): void {
    switch (ev.type) {
      case 'run:started':
        this.state.auditRunning = true;
        this.state.currentRunId = ev.runId;
        this.state.currentStage = 'starting';
        this.state.agents = [];
        this.state.findings = [];
        this.state.selectedFindingIdx = 0;
        this.state.stats = {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedUsd: 0,
          startedAtMs: Date.now(),
        };
        this.appendBlock(
          'system',
          [`Run ${ev.runId} started on ${ev.targetPath} (${ev.mode}/${ev.verifyMode})`],
        );
        break;
      case 'stage:changed':
        this.state.currentStage = ev.stage;
        this.appendBlock('system', [`[${ev.stage}] ${ev.detail}`]);
        break;
      case 'routing:classified':
        this.appendBlock('system', [
          `route ${ev.unitId} (${ev.entry}) → ${ev.tier.toUpperCase()} (${ev.reasons[0] ?? ''})`,
        ]);
        break;
      case 'routing:escalated':
        this.appendBlock('system', [`escalated ${ev.unitId} → auditor_deep: ${ev.reason}`]);
        break;
      case 'agent:registered': {
        const idx = this.state.agents.findIndex((a) => a.agentId === ev.agentId);
        const item = {
          agentId: ev.agentId,
          parentId: ev.parentId,
          name: ev.name,
          role: ev.role,
          status: ev.status,
        };
        if (idx >= 0) this.state.agents[idx] = item;
        else this.state.agents.push(item);
        this.notify();
        break;
      }
      case 'agent:status': {
        const target = this.state.agents.find((a) => a.agentId === ev.agentId);
        if (target) {
          target.status = ev.status;
          target.summary = ev.summary;
        }
        if (ev.status === 'failed') {
          this.appendBlock('error', [`Agent ${ev.agentId} failed: ${ev.summary ?? ''}`]);
        } else if (ev.status === 'completed') {
          this.appendBlock('system', [`Agent ${ev.agentId} done${ev.summary ? ` (${ev.summary})` : ''}`]);
        }
        break;
      }
      case 'tool:call':
        this.appendBlock('tool', [`${ev.agentId} → ${ev.toolName}()`]);
        break;
      case 'tool:result':
        if (!ev.success) {
          this.appendBlock('tool', [`${ev.agentId} ← ${ev.toolName} FAIL: ${ev.summary ?? ''}`]);
        }
        break;
      case 'finding:saved':
        this.appendBlock(
          'finding',
          [`category=${ev.category}  state=${ev.state}`],
          `[${ev.severity.toUpperCase()}] ${ev.findingId} ${ev.title}`,
        );
        this.refreshCurrentRunArtifacts();
        break;
      case 'usage:updated':
        this.state.stats.inputTokens += ev.inputTokens;
        this.state.stats.outputTokens += ev.outputTokens;
        this.state.stats.cacheReadTokens += ev.cacheReadTokens;
        this.state.stats.estimatedUsd = ev.totalUsd;
        this.notify();
        break;
      case 'run:completed':
        this.state.auditRunning = false;
        this.state.currentStage = 'completed';
        this.refreshCurrentRunArtifacts();
        this.appendBlock(
          'assistant',
          [
            `Units audited: ${ev.unitsAudited}  ·  Active findings: ${ev.activeFindings}`,
            ...Object.entries(ev.reportPaths).map(([fmt, p]) => `Report (${fmt}): ${p}`),
          ],
          'Audit Completed',
        );
        break;
      case 'run:failed':
        this.state.auditRunning = false;
        this.state.currentStage = 'failed';
        this.appendBlock('error', [`Run failed: ${ev.error}`]);
        break;
      default:
        break;
    }
  }

  private loadLatestRunIfPresent(): void {
    const runsRoot = resolve(process.cwd(), this.state.config.reporting.runsDir);
    if (!existsSync(runsRoot)) return;
    try {
      const dirs = readdirSync(runsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      const latest = dirs.at(-1);
      if (!latest) return;
      this.state.currentRunId = latest;
      this.refreshCurrentRunArtifacts();
    } catch {
      // optional
    }
  }

  private refreshCurrentRunArtifacts(): void {
    if (!this.state.currentRunId) return;
    const runsRoot = resolve(process.cwd(), this.state.config.reporting.runsDir);
    try {
      const store = RunStore.openExisting(runsRoot, this.state.currentRunId);
      this.state.findings = store.listFindings();
      this.state.preconditions = store.listPreconditions();
      this.state.selectedFindingIdx = Math.min(
        this.state.selectedFindingIdx,
        Math.max(0, this.state.findings.length - 1),
      );
      this.state.selectedPreconditionIdx = Math.min(
        this.state.selectedPreconditionIdx,
        Math.max(0, this.state.preconditions.length - 1),
      );
      const selected = this.state.findings[this.state.selectedFindingIdx];
      this.state.patchDiffPreview = selected ? store.loadPatchDiff(selected.id) ?? '' : '';
      store.close();
      this.notify();
    } catch {
      // ignore
    }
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
    this.notify();
  }

  private cycleRoleEffort(): void {
    const role = ALL_MODEL_ROLES[this.state.selectedRoleIdx]!;
    const cur = this.state.config.modelRoles[role]!;
    const nextEffort = EFFORTS[(EFFORTS.indexOf(cur.effort) + 1) % EFFORTS.length]!;
    const next = structuredClone(this.state.config);
    next.modelRoles[role] = { ...cur, effort: nextEffort };
    validatePolicyZoneIsolation(next);
    this.state.config = next;
    this.state.configDirty = true;
    this.state.statusNotice = `${role} effort → ${nextEffort} (press [s] to save)`;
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
      const router = new ModelRouter(this.state.config, undefined, { authStore: this.authStore });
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

  async startAudit(targetArg?: string, extraOpts?: { forceDeep?: boolean }): Promise<void> {
    if (this.state.auditRunning) {
      this.appendBlock('system', ['An audit is already running. Press Ctrl+G to inspect agents.']);
      return;
    }
    const targetPath = resolve(targetArg?.trim() || this.state.targetPath);
    if (!existsSync(targetPath)) {
      this.appendBlock('error', [`Target path not found: ${targetPath}`]);
      return;
    }
    this.state.targetPath = targetPath;
    this.state.overlay = null;
    this.state.forceDeep = extraOpts?.forceDeep ?? this.state.forceDeep;
    try {
      const router = new ModelRouter(this.state.config, undefined, { authStore: this.authStore });
      await runAuditPipeline({
        targetPath,
        config: this.state.config,
        router,
        mode: this.state.auditMode,
        verifyMode: 'static-only',
        forceDeep: this.state.forceDeep,
        eventBus: this.eventBus,
      });
    } catch (err) {
      this.state.auditRunning = false;
      this.state.currentStage = 'failed';
      this.appendBlock('error', [`Audit error: ${err instanceof Error ? err.message : String(err)}`]);
    }
  }

  private async confirmSelectedPrecondition(status: 'protected' | 'unprotected'): Promise<void> {
    const p = this.state.preconditions[this.state.selectedPreconditionIdx];
    if (!p || !this.state.currentRunId) return;
    try {
      const runsRoot = resolve(process.cwd(), this.state.config.reporting.runsDir);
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

  async openLoginOverlay(providerId?: string): Promise<void> {
    this.refreshAuthStatus();
    if (providerId) {
      const idx = Object.keys(this.state.authStatusMap).indexOf(providerId);
      const def = getLoginProviderDef(providerId);
      if (idx >= 0) {
        this.state.loginWizard = {
          step: 'select_provider',
          selectedProviderIdx: idx,
          providerId,
          selectedEndpointIdx: 0,
          baseUrl: def?.defaultBaseUrl ?? '',
          protocol: def?.defaultProtocol ?? 'openai',
          input: '',
        };
        this.state.overlay = 'login';
        if (def) await this.advanceLoginFromProvider(def);
        this.notify();
        return;
      }
      this.appendBlock('error', [
        `Unknown login provider "${providerId}". Available: ${BUILTIN_LOGIN_PROVIDERS.map((p) => p.id).join(', ')}`,
      ]);
      this.notify();
      return;
    }

    this.state.loginWizard = {
      step: 'select_provider',
      selectedProviderIdx: 0,
      selectedEndpointIdx: 0,
      baseUrl: '',
      protocol: 'openai',
      input: '',
    };
    this.state.overlay = 'login';
    this.notify();
  }

  private async advanceLoginFromProvider(def: LoginProviderDef): Promise<void> {
    const wiz = this.state.loginWizard;
    wiz.providerId = def.id;
    wiz.selectedEndpointIdx = 0;
    wiz.input = '';
    wiz.message = undefined;

    if (def.category === 'subscription_cli') {
      const cmd = def.cliCommand ?? def.id;
      const found = Bun.which(cmd);
      if (!found) {
        wiz.message = `CLI "${cmd}" not found in PATH.${def.authUrl ? ` Docs: ${def.authUrl}` : ''}`;
        return;
      }
      const store = this.authStore ?? getDefaultAuthStore();
      store.saveCredential({
        providerId: def.id,
        type: 'cli_harness',
        accountLabel: 'default',
        accessToken: '',
        metadata: { cliPath: found },
      });
      this.state.config = registerLoggedInProviderInConfig(this.state.config, def);
      this.state.configDirty = true;
      this.refreshAuthStatus();
      this.state.statusNotice = `Linked ${def.id} CLI (${found}). Press [s] to save config.`;
      this.appendBlock('system', [`Logged in via BYOS CLI: ${def.id} (${found})`]);
      this.state.overlay = 'models';
      this.state.modelHubTab = 'providers';
      return;
    }

    if (def.endpoints && def.endpoints.length > 1) {
      wiz.step = 'select_endpoint';
      wiz.baseUrl = def.endpoints[0]!.baseUrl;
      wiz.protocol = def.endpoints[0]!.protocol;
      return;
    }

    wiz.step = 'input_key';
    wiz.baseUrl = def.defaultBaseUrl ?? '';
    wiz.protocol = def.defaultProtocol ?? 'openai';
  }

  private async validateAndSaveLogin(def: LoginProviderDef, apiKey: string): Promise<void> {
    const wiz = this.state.loginWizard;
    const baseUrl = wiz.baseUrl.trim();
    const protocol = wiz.protocol;

    wiz.step = 'validating';
    wiz.input = '';
    wiz.message = `Validating ${baseUrl} (${protocol})...`;
    this.notify();

    const validation = await validateApiKeyEndpoint({
      baseUrl,
      protocol,
      apiKey,
      fetchImpl: this.fetchImpl,
    });

    if (this.state.loginWizard !== wiz || this.state.overlay !== 'login' || wiz.step !== 'validating') return;
    if (!validation.ok) {
      wiz.step = 'input_key';
      wiz.message = `Validation failed: ${validation.detail}`;
      this.notify();
      return;
    }

    const store = this.authStore ?? getDefaultAuthStore();
    try {
      const updated = registerLoggedInProviderInConfig(this.state.config, def, {
        baseUrl,
        protocol,
      });
      store.saveCredential({
        providerId: def.id,
        type: 'api_key',
        accountLabel: 'default',
        accessToken: apiKey,
        baseUrl,
        metadata: { protocol, modelsCount: validation.modelsCount },
      });
      this.state.configDirty ||= JSON.stringify(updated.providers) !== JSON.stringify(this.state.config.providers);
      this.state.config = updated;
    } catch (err) {
      wiz.step = 'input_key';
      wiz.message = err instanceof Error ? err.message : String(err);
      this.notify();
      return;
    }

    this.refreshAuthStatus();
    const masked = maskSecret(apiKey);
    const saveHint = this.state.configDirty ? ' (press [s] to save config)' : '';
    this.state.statusNotice = `Logged in "${def.id}" (${masked}) · ${validation.modelsCount} models${saveHint}`;
    this.appendBlock(
      'assistant',
      [
        `Credential stored in ${store.dbPath} (0600) — no secrets written to config.yml`,
        `Key: ${masked}  ·  ${validation.detail}`,
      ],
      `Logged in: ${def.id}`,
    );
    this.state.overlay = 'models';
    this.state.modelHubTab = 'providers';
    this.state.loginWizard.input = '';
    this.state.loginWizard.message = undefined;
    await this.refreshModelCatalog(def.id);
  }

  private openLogoutOverlay(): void {
    const store = this.authStore ?? getDefaultAuthStore();
    this.state.logoutAccounts = store.listCredentials().map(({ providerId, accountLabel }) => ({
      providerId,
      accountLabel,
    }));
    if (!this.state.logoutAccounts.length) {
      this.appendBlock('system', ['没有可退出的本地账号。环境变量提供的密钥需在终端中取消设置。']);
      return;
    }
    this.state.logoutIndex = 0;
    this.state.overlay = 'logout';
    this.notify();
  }

  private logoutProvider(providerId: string, accountLabel?: string): void {
    const store = this.authStore ?? getDefaultAuthStore();
    const removed = store.deleteCredential(providerId, accountLabel);
    this.refreshAuthStatus();
    const label = accountLabel ? `${providerId} / ${accountLabel}` : providerId;
    const msg =
      removed > 0
        ? `Logged out "${label}" (removed ${removed} stored credential(s)).`
        : `No stored credential found for "${label}".`;
    this.state.statusNotice = msg;
    this.appendBlock('system', [msg]);
    this.notify();
  }

  private async handleLoginOverlayKey(key: KeypressEvent): Promise<void> {
    const wiz = this.state.loginWizard;
    if (wiz.step === 'validating') {
      if (key.name === 'escape') {
        this.state.loginWizard = { ...wiz, step: 'input_key', message: 'Validation dismissed.' };
        this.notify();
      }
      return;
    }

    if (wiz.step === 'select_provider') {
      const providerIds = Object.keys(this.state.authStatusMap);
      const def = getLoginProviderDef(providerIds[wiz.selectedProviderIdx] ?? '');
      if (key.name === 'escape') {
        this.state.overlay = null;
      } else if (key.name === 'up') {
        wiz.selectedProviderIdx =
          (wiz.selectedProviderIdx - 1 + providerIds.length) % providerIds.length;
        wiz.message = undefined;
      } else if (key.name === 'down') {
        wiz.selectedProviderIdx = (wiz.selectedProviderIdx + 1) % providerIds.length;
        wiz.message = undefined;
      } else if (key.char === 'x' && def) {
        this.logoutProvider(def.id);
        return;
      } else if (key.name === 'enter' && def) {
        await this.advanceLoginFromProvider(def);
      }
      this.notify();
      return;
    }

    const def = wiz.providerId ? getLoginProviderDef(wiz.providerId) : undefined;
    if (!def) {
      wiz.step = 'select_provider';
      this.notify();
      return;
    }

    if (wiz.step === 'select_endpoint') {
      const eps = def.endpoints ?? [];
      if (key.name === 'escape') {
        wiz.step = 'select_provider';
        wiz.message = undefined;
      } else if (key.name === 'up' && eps.length > 0) {
        wiz.selectedEndpointIdx = (wiz.selectedEndpointIdx - 1 + eps.length) % eps.length;
      } else if (key.name === 'down' && eps.length > 0) {
        wiz.selectedEndpointIdx = (wiz.selectedEndpointIdx + 1) % eps.length;
      } else if (key.name === 'enter' && eps.length > 0) {
        const ep = eps[wiz.selectedEndpointIdx]!;
        wiz.protocol = ep.protocol;
        wiz.message = undefined;
        if (ep.baseUrl) {
          wiz.baseUrl = ep.baseUrl;
          wiz.step = 'input_key';
          wiz.input = '';
        } else {
          wiz.step = 'input_custom_url';
          wiz.input = def.defaultBaseUrl ?? 'https://';
        }
      }
      this.notify();
      return;
    }

    if (wiz.step === 'input_custom_url') {
      if (key.name === 'escape') {
        wiz.step = def.endpoints && def.endpoints.length > 1 ? 'select_endpoint' : 'select_provider';
        wiz.input = '';
        wiz.message = undefined;
      } else if (key.name === 'backspace') {
        wiz.input = wiz.input.slice(0, -1);
      } else if (key.name === 'enter') {
        const url = wiz.input.trim();
        if (!url) {
          wiz.message = 'Base URL is required.';
        } else {
          wiz.baseUrl = url;
          wiz.input = '';
          wiz.message = undefined;
          wiz.step = 'input_key';
        }
      } else if (key.name === 'char' && key.char) {
        wiz.input += key.char;
      }
      this.notify();
      return;
    }

    // input_key
    if (key.name === 'escape') {
      wiz.step = def.endpoints && def.endpoints.length > 1 ? 'select_endpoint' : 'select_provider';
      wiz.input = '';
      wiz.message = undefined;
      this.notify();
      return;
    }
    if (key.name === 'backspace') {
      wiz.input = wiz.input.slice(0, -1);
      this.notify();
      return;
    }
    if (key.name === 'enter') {
      const apiKey = wiz.input.trim();
      if (def.requireApiKey && !apiKey) {
        wiz.message = 'API key is required for this provider.';
        this.notify();
        return;
      }
      await this.validateAndSaveLogin(def, apiKey);
      return;
    }
    if (key.name === 'char' && key.char) {
      wiz.input += key.char;
      this.notify();
    }
  }

  async executeCommand(raw: string): Promise<void> {
    const input = raw.trim();
    if (!input) return;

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

    switch (cmd) {
      case 'quit':
      case 'exit':
      case 'q':
        this.state.shouldQuit = true;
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
            '/login [provider]                       登录订阅或 API Provider（凭据存 ~/.shrike/auth.db）',
            '/logout [provider]                      注销已保存的 Provider 凭据',
            '/models (Ctrl+P)                        打开 Model Hub（Roles / Providers / Presets）',
            '/findings (Ctrl+O)                      打开缺陷与前置条件确认',
            '/bench [run] (Ctrl+B)                   查看或运行 golden-appsec 基线',
            '/agents (Ctrl+G)                        打开实时 Agent 拓扑图',
            '/doctor                                 环境与 PolicyZone 体检',
            '/preset <name>                          一键切换预设',
            '/set <role> <provider/model> [effort]   修改角色模型',
            '/save                                   校验并保存配置',
            '/clear / /quit                          清屏 / 退出',
          ],
          'Commands & Shortcuts',
        );
        break;
      case 'login':
        await this.openLoginOverlay(args[0]);
        break;
      case 'logout':
        if (!args[0]) {
          this.openLogoutOverlay();
        } else {
          this.logoutProvider(args[0]);
        }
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
        const target = args.find((a) => !a.startsWith('-'));
        void this.startAudit(target, { forceDeep });
        break;
      }
      default:
        this.appendBlock('error', [`Unknown command "/${cmd}". Type /help to list commands.`]);
        break;
    }
    this.notify();
  }

  private async handleProviderEditorKey(key: KeypressEvent): Promise<void> {
    const ed = this.state.providerEditor!;
    if (key.name === 'escape') {
      this.state.providerEditor = null;
      this.notify();
      return;
    }
    if (key.name === 'backspace') {
      ed.input = ed.input.slice(0, -1);
      this.notify();
      return;
    }
    if (key.name === 'enter') {
      const val = ed.input.trim();
      if (ed.mode === 'add') {
        if (ed.field === 'id') {
          if (!val || this.state.config.providers[val]) {
            this.state.statusNotice = 'Invalid or duplicate provider ID.';
            this.notify();
            return;
          }
          ed.providerId = val;
          ed.field = 'runtime';
          ed.input = 'openai_compat';
          this.notify();
          return;
        }
        if (ed.field === 'runtime') {
          const rt = val || 'openai_compat';
          if (
            rt !== 'openai_compat' &&
            rt !== 'direct_api_openai' &&
            rt !== 'direct_api_anthropic'
          ) {
            this.state.statusNotice =
              'runtime must be openai_compat | direct_api_openai | direct_api_anthropic';
            this.notify();
            return;
          }
          ed.runtimeChoice = rt;
          ed.field = 'zone';
          ed.input = rt === 'openai_compat' ? 'sandbox_verifier' : 'defensive_frontier';
          this.notify();
          return;
        }
        if (ed.field === 'zone') {
          const zp = PolicyZoneNameSchema.safeParse(val);
          if (!zp.success) {
            this.state.statusNotice = 'zone must be sandbox_verifier | fast_utility | defensive_frontier';
            this.notify();
            return;
          }
          ed.zone = zp.data;
          ed.field = 'baseUrl';
          ed.input =
            ed.runtimeChoice === 'direct_api_anthropic'
              ? 'https://api.anthropic.com'
              : ed.runtimeChoice === 'direct_api_openai'
                ? 'https://api.openai.com/v1'
                : ed.baseUrl;
          this.notify();
          return;
        }
        if (ed.field === 'baseUrl') {
          ed.baseUrl = val || 'http://127.0.0.1:8000/v1';
          ed.field = 'apiKeyEnv';
          ed.input =
            ed.runtimeChoice === 'direct_api_anthropic'
              ? 'ANTHROPIC_API_KEY'
              : ed.runtimeChoice === 'direct_api_openai'
                ? 'OPENAI_API_KEY'
                : ed.apiKeyEnv;
          this.notify();
          return;
        }
        ed.apiKeyEnv = val;
        const next = structuredClone(this.state.config);
        next.providers[ed.providerId] =
          ed.runtimeChoice === 'direct_api_anthropic'
            ? {
                runtime: 'direct_api',
                adapter: 'anthropic',
                baseUrl: ed.baseUrl,
                apiKeyEnv: ed.apiKeyEnv || undefined,
                policyZone: ed.zone,
                billing: 'metered_usd',
                promptCaching: true,
              }
            : ed.runtimeChoice === 'direct_api_openai'
              ? {
                  runtime: 'direct_api',
                  adapter: 'openai',
                  baseUrl: ed.baseUrl,
                  apiKeyEnv: ed.apiKeyEnv || undefined,
                  policyZone: ed.zone,
                  billing: 'metered_usd',
                  promptCaching: true,
                }
              : {
                  runtime: 'openai_compat',
                  baseUrl: ed.baseUrl,
                  apiKeyEnv: ed.apiKeyEnv || undefined,
                  policyZone: ed.zone,
                  billing: 'self_hosted',
                };
        try {
          validatePolicyZoneIsolation(next);
          this.state.config = next;
          this.state.configDirty = true;
          this.state.statusNotice = `Added provider "${ed.providerId}" (press [s] to save)`;
          void this.refreshModelCatalog(ed.providerId);
        } catch (err) {
          this.state.statusNotice = err instanceof Error ? err.message : String(err);
        }
        this.state.providerEditor = null;
        this.notify();
        return;
      }

      // Edit existing provider
      const next = structuredClone(this.state.config);
      const target = next.providers[ed.providerId]!;
      if (ed.field === 'baseUrl') target.baseUrl = val || undefined;
      else if (ed.field === 'apiKeyEnv') target.apiKeyEnv = val || undefined;
      else if (ed.field === 'command') target.command = val || undefined;
      try {
        validatePolicyZoneIsolation(next);
        this.state.config = next;
        this.state.configDirty = true;
        this.state.statusNotice = `Updated ${ed.providerId}.${ed.field} (press [s] to save)`;
        void this.refreshModelCatalog(ed.providerId);
      } catch (err) {
        this.state.statusNotice = err instanceof Error ? err.message : String(err);
      }
      this.state.providerEditor = null;
      this.notify();
      return;
    }

    if (key.name === 'char' && key.char) {
      ed.input += key.char;
      this.notify();
    }
  }

  private async handleModelHubKey(key: KeypressEvent): Promise<void> {
    if (this.state.providerEditor) {
      await this.handleProviderEditorKey(key);
      return;
    }

    if (this.state.modelPickerOpen) {
      const cands = getFilteredModelCandidates(this.state);
      if (key.name === 'escape') {
        this.state.modelPickerOpen = false;
        this.state.modelSearchQuery = '';
      } else if (key.name === 'up' && cands.length > 0) {
        this.state.modelPickerIdx = (this.state.modelPickerIdx - 1 + cands.length) % cands.length;
      } else if (key.name === 'down' && cands.length > 0) {
        this.state.modelPickerIdx = (this.state.modelPickerIdx + 1) % cands.length;
      } else if (key.name === 'pageup' && cands.length > 0) {
        this.state.modelPickerIdx = Math.max(0, this.state.modelPickerIdx - 5);
      } else if (key.name === 'pagedown' && cands.length > 0) {
        this.state.modelPickerIdx = Math.min(cands.length - 1, this.state.modelPickerIdx + 5);
      } else if (key.name === 'backspace') {
        this.state.modelSearchQuery = this.state.modelSearchQuery.slice(0, -1);
        this.state.modelPickerIdx = 0;
      } else if (key.name === 'enter') {
        const picked = cands[this.state.modelPickerIdx]?.ref ?? this.state.modelSearchQuery.trim();
        if (picked) {
          const role = ALL_MODEL_ROLES[this.state.selectedRoleIdx]!;
          const prev = this.state.config.modelRoles[role]!;
          const next = structuredClone(this.state.config);
          let assignedRef = picked;
          let verifierAdvisory: string | undefined;
          const slash = picked.indexOf('/');
          if (slash > 0 && slash < picked.length - 1) {
            const pid = picked.slice(0, slash);
            const mid = picked.slice(slash + 1);
            const provider = next.providers[pid];
            if (provider && provider.policyZone !== prev.policyZone) {
              const suffix =
                prev.policyZone === 'fast_utility'
                  ? '_fast'
                  : prev.policyZone === 'sandbox_verifier'
                    ? '_sandbox'
                    : '_frontier';
              const aliasId = pid.endsWith(suffix) ? pid : `${pid}${suffix}`;
              if (!next.providers[aliasId]) {
                next.providers[aliasId] = { ...provider, policyZone: prev.policyZone };
              }
              assignedRef = `${aliasId}/${mid}`;
            }
            const finalPid = assignedRef.slice(0, assignedRef.indexOf('/'));
            const finalProvider = next.providers[finalPid];
            if (role === 'poc_verifier' && finalProvider && finalProvider.billing !== 'self_hosted') {
              verifierAdvisory =
                `poc_verifier → ${assignedRef}（提示: 建议使用自部署或无审查模型以保证验证质量；按 [s] 保存）`;
            }
          }
          next.modelRoles[role] = { ...prev, primary: assignedRef };
          try {
            validatePolicyZoneIsolation(next);
            this.state.config = next;
            this.state.configDirty = true;
            this.refreshAuthStatus();
            this.state.statusNotice =
              verifierAdvisory ?? `${role} → ${assignedRef} (press [s] to save)`;
            this.state.modelPickerOpen = false;
            this.state.modelSearchQuery = '';
          } catch (err) {
            this.state.statusNotice = `PolicyZone violation: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      } else if (key.name === 'char' && key.char) {
        this.state.modelSearchQuery += key.char;
        this.state.modelPickerIdx = 0;
      }
      this.notify();
      return;
    }

    if (key.name === 'escape') {
      this.state.overlay = null;
      this.notify();
      return;
    }
    if (key.name === 'tab' || key.name === 'right') {
      const idx = (MODEL_HUB_TABS.indexOf(this.state.modelHubTab) + 1) % MODEL_HUB_TABS.length;
      this.state.modelHubTab = MODEL_HUB_TABS[idx]!;
      this.notify();
      return;
    }
    if (key.name === 'left') {
      const idx =
        (MODEL_HUB_TABS.indexOf(this.state.modelHubTab) - 1 + MODEL_HUB_TABS.length) %
        MODEL_HUB_TABS.length;
      this.state.modelHubTab = MODEL_HUB_TABS[idx]!;
      this.notify();
      return;
    }
    if (key.char === 's') {
      this.saveCurrentConfig();
      return;
    }
    if (key.char === 'r') {
      await this.refreshModelCatalog();
      return;
    }
    if (key.char === 't') {
      await this.runLiveRouterTest();
      return;
    }

    if (this.state.modelHubTab === 'roles') {
      if (key.name === 'up') {
        this.state.selectedRoleIdx =
          (this.state.selectedRoleIdx - 1 + ALL_MODEL_ROLES.length) % ALL_MODEL_ROLES.length;
      } else if (key.name === 'down') {
        this.state.selectedRoleIdx = (this.state.selectedRoleIdx + 1) % ALL_MODEL_ROLES.length;
      } else if (key.name === 'enter') {
        this.state.modelPickerOpen = true;
        this.state.modelSearchQuery = '';
        this.state.modelPickerIdx = 0;
      } else if (key.char === 'e') {
        this.cycleRoleEffort();
        return;
      }
    } else if (this.state.modelHubTab === 'providers') {
      const ids = Object.keys(this.state.config.providers);
      if (key.name === 'up' && ids.length > 0) {
        this.state.selectedProviderIdx =
          (this.state.selectedProviderIdx - 1 + ids.length) % ids.length;
      } else if (key.name === 'down' && ids.length > 0) {
        this.state.selectedProviderIdx = (this.state.selectedProviderIdx + 1) % ids.length;
      } else if (key.char === 'l') {
        const pid = ids[this.state.selectedProviderIdx];
        const idx = pid ? BUILTIN_LOGIN_PROVIDERS.findIndex((p) => p.id === pid) : -1;
        if (pid && idx < 0) {
          await this.openLoginOverlay(pid);
          return;
        }
        this.refreshAuthStatus();
        this.state.loginWizard = {
          step: 'select_provider',
          selectedProviderIdx: idx >= 0 ? idx : 0,
          selectedEndpointIdx: 0,
          baseUrl: '',
          protocol: 'openai',
          input: '',
        };
        this.state.overlay = 'login';
      } else if (key.char === 'x' && ids.length > 0) {
        const pid = ids[this.state.selectedProviderIdx]!;
        this.logoutProvider(pid);
        return;
      } else if (key.char === 'a') {
        this.state.providerEditor = {
          mode: 'add',
          providerId: '',
          field: 'id',
          runtimeChoice: 'openai_compat',
          zone: 'sandbox_verifier',
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKeyEnv: 'LOCAL_VLLM_API_KEY',
          command: '',
          input: '',
        };
      } else if (key.name === 'enter' && ids.length > 0) {
        const pid = ids[this.state.selectedProviderIdx]!;
        const p = this.state.config.providers[pid]!;
        const field =
          p.runtime === 'openai_compat'
            ? 'baseUrl'
            : p.runtime === 'direct_api'
              ? 'apiKeyEnv'
              : 'command';
        const curVal =
          field === 'baseUrl' ? p.baseUrl ?? '' : field === 'apiKeyEnv' ? p.apiKeyEnv ?? '' : p.command ?? '';
        this.state.providerEditor = {
          mode: 'edit',
          providerId: pid,
          field,
          runtimeChoice:
            p.runtime === 'openai_compat'
              ? 'openai_compat'
              : p.adapter === 'anthropic'
                ? 'direct_api_anthropic'
                : 'direct_api_openai',
          zone: p.policyZone,
          baseUrl: p.baseUrl ?? '',
          apiKeyEnv: p.apiKeyEnv ?? '',
          command: p.command ?? '',
          input: curVal,
        };
      }
    } else if (this.state.modelHubTab === 'presets') {
      const names = Object.keys(CONFIG_PROFILES) as ConfigProfileName[];
      if (key.name === 'up') {
        this.state.presetPickerIdx = (this.state.presetPickerIdx - 1 + names.length) % names.length;
      } else if (key.name === 'down') {
        this.state.presetPickerIdx = (this.state.presetPickerIdx + 1) % names.length;
      } else if (key.name === 'enter') {
        const picked = names[this.state.presetPickerIdx]!;
        this.state.config = applyConfigProfile(this.state.config, picked);
        this.state.configDirty = true;
        this.state.statusNotice = `Applied preset "${picked}" (press [s] to save)`;
      }
    }
    this.notify();
  }

  async handleKey(key: KeypressEvent): Promise<void> {
    // Global exit shortcuts (OMP behavior: Ctrl+C clears composer first)
    if (key.name === 'ctrl-d') {
      this.state.shouldQuit = true;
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
      } else {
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
      this.state.overlay = this.state.overlay === 'agents' ? null : 'agents';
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
    if (this.state.overlay === 'models') {
      await this.handleModelHubKey(key);
      return;
    }
    if (this.state.overlay === 'login') {
      await this.handleLoginOverlayKey(key);
      return;
    }
    if (this.state.overlay === 'logout') {
      const { logoutAccounts, logoutIndex } = this.state;
      if (key.name === 'escape') {
        this.state.overlay = null;
      } else if (key.name === 'up' || key.name === 'down') {
        const delta = key.name === 'up' ? -1 : 1;
        this.state.logoutIndex = (logoutIndex + delta + logoutAccounts.length) % logoutAccounts.length;
      } else if (key.name === 'enter') {
        const account = logoutAccounts[logoutIndex]!;
        this.state.overlay = null;
        this.logoutProvider(account.providerId, account.accountLabel);
        return;
      }
      this.notify();
      return;
    }
    if (this.state.overlay === 'findings') {
      if (key.name === 'escape') this.state.overlay = null;
      else if (key.name === 'up' && this.state.findings.length > 0) {
        this.state.selectedFindingIdx =
          (this.state.selectedFindingIdx - 1 + this.state.findings.length) %
          this.state.findings.length;
        this.refreshCurrentRunArtifacts();
      } else if (key.name === 'down' && this.state.findings.length > 0) {
        this.state.selectedFindingIdx =
          (this.state.selectedFindingIdx + 1) % this.state.findings.length;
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
    this.unsubscribeBus();
  }
}
