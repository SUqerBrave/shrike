import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DispatchInvestigationRequest, DispatchReceipt, ToolBus } from '@shrike/mcp-server';
import { VerifierUnavailableError, type ModelRouter } from '@shrike/router';
import {
  ShrikeProxyClient,
  detectProjectRuntime,
  rewriteTargetUrlForSandbox,
  type DeferredSandboxSession,
  type InSandboxBootHint,
  type SandboxSession,
} from '@shrike/sandbox';
import {
  resolveMaxTurnsForRole,
  type AuditUnit,
  type Finding,
  type ShrikeConfig,
  type VerificationMode,
  type VerificationResult,
  type VerificationTicket,
} from '@shrike/schema';
import type { RunStore } from '@shrike/store';
import type { RunControl } from './run-control';
import { runAgentLoop, type AgentLoopResult } from './agent-loop';
import type { AgentCoordinator } from './coordinator';
import type { ShrikeEventBus } from './events';

export function buildVerificationTicket(
  finding: Finding,
  opts: {
    mode: VerificationMode;
    targetBaseUrl?: string;
    maxConcurrency: number;
    timeoutSec: number;
    workDir?: string;
  },
): VerificationTicket {
  const entry = finding.callChain[0]!;
  const [rawMethod, rawPath] = entry.symbol.includes(' ')
    ? entry.symbol.split(' ', 2)
    : ['POST', '/'];
  return {
    ticketId: `vt-${finding.id}`,
    findingId: finding.id,
    category: finding.category,
    verificationMode: opts.mode,
    targetBaseUrl: opts.targetBaseUrl,
    entryHint: {
      method: finding.verificationHint?.entryHint?.method ?? rawMethod ?? 'POST',
      path: finding.verificationHint?.entryHint?.path ?? rawPath ?? '/',
      file: entry.file,
      line: entry.startLine,
    },
    callChainSummary: finding.callChain.map((l) => `${l.file}:${l.startLine} ${l.symbol}`),
    hypothesisAssertion:
      finding.verificationHint?.hypothesisAssertion ?? finding.rootCause,
    expectedInvariant:
      finding.verificationHint?.expectedInvariant ??
      'Security invariant must hold under concurrent and cross-account requests.',
    testAccountsRef: ['user_a', 'user_b'],
    constraints: {
      timeoutSec: opts.timeoutSec,
      maxConcurrency: opts.maxConcurrency,
      readonlyRepoPath: '/workspace/repo',
      workDir: opts.workDir ?? `/workspace/work/vt-${finding.id}`,
    },
  };
}

export function buildAdHocVerificationTicket(opts: {
  ticketId: string;
  targetRef: string;
  hypothesis: string;
  expectedOutcome: string;
  mode: VerificationMode;
  targetBaseUrl?: string;
  maxConcurrency: number;
  timeoutSec: number;
  workDir?: string;
}): VerificationTicket {
  const [filePart, linePart] = opts.targetRef.split(':');
  const parsedLine = linePart ? Number.parseInt(linePart, 10) : 1;
  return {
    ticketId: opts.ticketId,
    findingId: opts.ticketId,
    category: 'business_logic',
    verificationMode: opts.mode,
    targetBaseUrl: opts.targetBaseUrl,
    entryHint: {
      method: 'POST',
      path: opts.targetRef.startsWith('/') ? opts.targetRef : '/',
      file: filePart || opts.targetRef,
      line: Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine : 1,
    },
    callChainSummary: [opts.targetRef],
    hypothesisAssertion: opts.hypothesis,
    expectedInvariant: opts.expectedOutcome,
    testAccountsRef: ['user_a', 'user_b'],
    constraints: {
      timeoutSec: opts.timeoutSec,
      maxConcurrency: opts.maxConcurrency,
      readonlyRepoPath: '/workspace/repo',
      workDir: opts.workDir ?? `/workspace/work/${opts.ticketId}`,
    },
  };
}

export function buildVerifierSystemPrompt(bootHint?: InSandboxBootHint): string {
  const selfBootLines = bootHint
    ? [
        '',
        'In-Sandbox Service Self-Boot (no Dockerfile / external URL — Strix mode):',
        `- Detected stack: ${bootHint.stack}${bootHint.entrypoint ? ` (entry: ${bootHint.entrypoint})` : ''}`,
        `- Writable copy dir: ${bootHint.workAppDir} (NEVER write into read-only /workspace/repo)`,
        `- Suggested port: ${bootHint.suggestedPort}`,
        '- Step A (reuse first): Check if a server is already listening (`curl -fsS http://127.0.0.1:' +
          bootHint.suggestedPort +
          '/health || ss -tln | grep ' +
          bootHint.suggestedPort +
          '`). Reuse it instead of starting a duplicate.',
        '- Step B (start detached): If not running, copy once & start in background using `setsid ... </dev/null >/tmp/target-app.log 2>&1 &`, then poll until listening (inspect /tmp/target-app.log on failure).',
        '  Suggested commands:',
        ...bootHint.suggestedCommands.map((c) => `    ${c}`),
        `- Step C (proxy loopback recording): NO_PROXY includes 127.0.0.1, so force curl through shrike-proxy using \`curl --proxy http://127.0.0.1:48080 --noproxy "" -sS -i http://127.0.0.1:${bootHint.suggestedPort}/...\`. For race_condition, call \`run_race_burst(host="127.0.0.1", port=${bootHint.suggestedPort}, method=..., path=..., headers=..., body=..., concurrency=10-20)\` directly.`,
        '- Step D (fallback for pure libraries): If no HTTP entrypoint exists or cannot boot, write and execute an isolated harness/concurrency test script in /workspace/work calling target functions directly.',
      ]
    : [];

  return [
    'You are an isolated sandbox dynamic verification agent operating inside shrike-sandbox.',
    'Your job is to verify the assigned VerificationTicket against the target service (live/booted or self-started inside this sandbox) using real HTTP traffic recorded by shrike-proxy, then call submit_verification_result.',
    'If during verification you uncover a new bypass chain, secondary attack surface, or unexamined security flaw, call request_investigation to dispatch a follow-up auditor.',
    'Environment:',
    '- Source repo is mounted read-only at /workspace/repo.',
    '- Writable scratch dir is /workspace/work.',
    '- Shared download cache env is pre-initialized ONCE per run at /workspace/work/_shared/env.sh (CARGO_HOME, GOMODCACHE, GOCACHE, PIP_CACHE_DIR, npm_config_cache).',
    '- http_proxy/https_proxy (http://127.0.0.1:48080) is pre-configured for curl, python3, and node inside sandbox_exec.',
    'Procedure:',
    '1. First run `source /workspace/work/_shared/env.sh` to reuse shared download caches, and set a PER-TICKET build dir (`export CARGO_TARGET_DIR=/workspace/work/vt-<findingId>/target`) so concurrent verifiers never contend on Cargo locks or overwrite each other\'s binaries. Inspect /workspace/repo to confirm exact routes, auth headers, and payload schema.',
    '2. If targetBaseUrl is set, send real HTTP verification requests through the proxy via sandbox_exec (curl -sS -i ...) or proxy_replay. If targetBaseUrl is unset, follow the In-Sandbox Service Self-Boot instructions below.',
    '3. For race_condition tickets, use run_race_burst with host, port, structured fields (method, path, headers, body) or valid HTTP/1.1 rawHttpRequest, and concurrency (e.g. 10-20).',
    '4. Call proxy_list_requests to obtain real exchangeIds. NEVER fabricate exchangeIds.',
    '5. Call submit_verification_result with outcome ("verified_reproducible" | "blocked_by_control" | "env_blocked"), modeUsed, real exchangeIds, summaryForFrontier, stateDiffSummary (if observed), and regressionAssertion.',
    '6. Cross-finding chaining & in-place upgrade: if your verification proves this finding chains with another existing finding (use list_findings / get_finding), call update_finding to link chainedFromIds, write attackChainNote, upgrade severity/confidence/cvssScore/cvssVector, and attach real exchangeIds.',
    ...selfBootLines,
  ].join('\n');
}

/**
 * Applies a sanitized VerificationResult from `poc_verifier` back onto the Finding
 * and Coverage ledger WITHOUT passing raw exploit scripts back into frontier LLM context.
 */
export function applyVerificationResult(
  runStore: RunStore,
  finding: Finding,
  result: VerificationResult,
): Finding {
  const now = new Date().toISOString();
  const surface = finding.callChain[0]
    ? `${finding.callChain[0].file}:${finding.callChain[0].symbol}`
    : finding.title;
  const existingCov = runStore
    .listCoverage()
    .find((c) => c.surface.toLowerCase() === surface.toLowerCase() && c.riskArea === finding.category);

  let updated: Finding;
  if (result.outcome === 'verified_reproducible') {
    const summaryParts = [result.summaryForFrontier];
    if (result.regressionAssertion) {
      summaryParts.push(`Regression assertion: ${result.regressionAssertion}`);
    }
    updated = {
      ...finding,
      state: 'DynamicallyVerified',
      confidence: 'high',
      verificationSummary: summaryParts.join(' | '),
      updatedAt: now,
    };
    if (existingCov) {
      runStore.updateCoverage({
        entryId: existingCov.entryId,
        outcome: 'reported',
        evidence: `Dynamically verified (${result.modeUsed}, exchanges=${result.exchangeIds.length}): ${result.summaryForFrontier}`,
        agentName: 'poc_verifier',
      });
    }
  } else if (result.outcome === 'blocked_by_control') {
    const controlDesc = result.controlObserved ?? result.summaryForFrontier;
    updated = {
      ...finding,
      state: 'RuledOut',
      confidence: 'high',
      counterevidenceChecked: `${finding.counterevidenceChecked}\n[动态实测拦截] ${controlDesc}`,
      verificationSummary: result.summaryForFrontier,
      updatedAt: now,
    };
    if (existingCov) {
      runStore.updateCoverage({
        entryId: existingCov.entryId,
        outcome: 'ruled_out',
        evidence: `Blocked dynamically by control (${result.modeUsed}): ${controlDesc}`,
        agentName: 'poc_verifier',
      });
    }
  } else {
    updated = {
      ...finding,
      state: finding.state === 'NeedsConfirmation' ? 'NeedsConfirmation' : 'StaticOnlyConfirmed',
      confidence: finding.state === 'NeedsConfirmation' ? finding.confidence : 'medium',
      verificationSummary: `env_blocked: ${result.summaryForFrontier}`,
      updatedAt: now,
    };
    if (existingCov) {
      runStore.updateCoverage({
        entryId: existingCov.entryId,
        outcome: 'needs_follow_up',
        evidence: `Dynamic verification env_blocked: ${result.summaryForFrontier}`,
        agentName: 'poc_verifier',
      });
    }
  }

  runStore.saveFinding(updated);
  return updated;
}

export interface RunSingleVerificationTaskOptions {
  readonly runId: string;
  readonly repoRoot: string;
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly runStore: RunStore;
  readonly coordinator: AgentCoordinator;
  readonly toolBus: ToolBus;
  readonly units: readonly AuditUnit[];
  readonly sandboxSession: SandboxSession;
  readonly proxyClient?: ShrikeProxyClient;
  readonly mode: VerificationMode;
  readonly targetBaseUrl?: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly finding?: Finding;
  readonly adHoc?: {
    readonly targetRef: string;
    readonly hypothesis: string;
    readonly expectedOutcome: string;
  };
  readonly control?: RunControl;
  readonly eventBus?: ShrikeEventBus;
  readonly onRequestInvestigation?: (req: DispatchInvestigationRequest) => DispatchReceipt;
}

export interface SingleVerificationOutcome {
  readonly status: 'completed' | 'failed' | 'stopped';
  readonly summary?: string;
  readonly verifierUnavailable?: boolean;
  readonly classification?: 'verified' | 'ruled_out' | 'static_only';
  readonly proxyClient?: ShrikeProxyClient;
}

/**
 * Executes a single `poc_verifier` task (either linked to a Finding or an ad-hoc
 * verification hypothesis). Supports reverse investigation dispatch via `onRequestInvestigation`.
 */
const sharedEnvBootstrapCache = new Map<string, Promise<void>>();

/**
 * Once-per-run idempotent sandbox environment bootstrap ("Build Once").
 * Prepares shared cache/target directories and /workspace/work/_shared/env.sh so
 * concurrent poc_verifier agents never waste turns re-configuring toolchains or
 * rebuilding identical dependencies inside separate directories.
 */
export async function ensureSharedSandboxEnv(
  sandboxSession: SandboxSession,
  runId: string,
): Promise<void> {
  const existing = sharedEnvBootstrapCache.get(runId);
  if (existing) return existing;

  const task = (async () => {
    try {
      const cmd = [
        'set -e',
        'SHARED=/workspace/work/_shared',
        'if [ ! -f "$SHARED/.ready" ]; then',
        '  mkdir -p "$SHARED/cargo-home" "$SHARED/go-mod" "$SHARED/go-build" "$SHARED/pip-cache" "$SHARED/npm-cache"',
        '  cat > "$SHARED/env.sh" <<\'EOF\'',
        'export CARGO_HOME=/workspace/work/_shared/cargo-home',
        'export GOMODCACHE=/workspace/work/_shared/go-mod',
        'export GOCACHE=/workspace/work/_shared/go-build',
        'export PIP_CACHE_DIR=/workspace/work/_shared/pip-cache',
        'export npm_config_cache=/workspace/work/_shared/npm-cache',
        'EOF',
        '  touch "$SHARED/.ready"',
        'fi',
      ].join('\n');
      await sandboxSession.exec(cmd, { timeoutSec: 30 });
    } catch {
      // Best-effort: unit-test mock sandboxes or offline containers continue normally.
    }
  })();

  sharedEnvBootstrapCache.set(runId, task);
  return task;
}

export function cleanupVerificationCaches(verificationsDir: string, runId?: string): number {
  if (runId) sharedEnvBootstrapCache.delete(runId);
  if (!existsSync(verificationsDir)) return 0;
  let removed = 0;
  const safeRm = (target: string) => {
    if (!existsSync(target)) return;
    try {
      rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Best-effort cleanup of heavy build caches.
    }
  };
  safeRm(join(verificationsDir, '_shared'));
  try {
    for (const entry of readdirSync(verificationsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('vt-')) continue;
      for (const heavy of ['target', 'node_modules', '.gradle']) {
        safeRm(join(verificationsDir, entry.name, heavy));
      }
    }
  } catch {
    // Best-effort cleanup.
  }
  return removed;
}

export async function runSingleVerificationTask(
  opts: RunSingleVerificationTaskOptions,
): Promise<SingleVerificationOutcome> {
  let proxyClient = opts.proxyClient;
  let effectiveBaseUrl = opts.targetBaseUrl;

  await ensureSharedSandboxEnv(opts.sandboxSession, opts.runId);

  const buildTicket = (baseUrl?: string): VerificationTicket =>
    opts.finding
      ? buildVerificationTicket(opts.finding, {
          mode: opts.mode,
          targetBaseUrl: baseUrl,
          maxConcurrency: opts.config.sandbox.raceBurst.maxConcurrency,
          timeoutSec: opts.config.sandbox.timeoutSec,
        })
      : buildAdHocVerificationTicket({
          ticketId: `vt-${opts.agentId}`,
          targetRef: opts.adHoc?.targetRef ?? 'unknown',
          hypothesis: opts.adHoc?.hypothesis ?? '',
          expectedOutcome: opts.adHoc?.expectedOutcome ?? '',
          mode: opts.mode,
          targetBaseUrl: baseUrl,
          maxConcurrency: opts.config.sandbox.raceBurst.maxConcurrency,
          timeoutSec: opts.config.sandbox.timeoutSec,
        });

  const preTicket = buildTicket(effectiveBaseUrl);
  opts.runStore.saveVerificationTicket(preTicket);

  try {
    if (!proxyClient) {
      const endpoint = await opts.sandboxSession.getProxyEndpoint();
      if (endpoint) {
        proxyClient = new ShrikeProxyClient(endpoint.controlUrl);
        await proxyClient.waitUntilReady(5000);
      }
      const maybeDeferred = opts.sandboxSession as Partial<DeferredSandboxSession>;
      const resolvedSandboxKind =
        maybeDeferred.resolvedKind ??
        (opts.sandboxSession.kind === 'docker' || opts.sandboxSession.kind === 'local_harness'
          ? opts.sandboxSession.kind
          : undefined);
      if (opts.targetBaseUrl && resolvedSandboxKind === 'docker') {
        effectiveBaseUrl = rewriteTargetUrlForSandbox(opts.targetBaseUrl, 'docker');
      }
    }

    const ticket =
      effectiveBaseUrl !== preTicket.targetBaseUrl ? buildTicket(effectiveBaseUrl) : preTicket;
    if (ticket !== preTicket) {
      opts.runStore.saveVerificationTicket(ticket);
    }

    const bootHint: InSandboxBootHint | undefined = !ticket.targetBaseUrl
      ? detectProjectRuntime(opts.repoRoot)
      : undefined;

    const tools = opts.toolBus.getToolDefinitions('poc_verifier', false);
    const session = await opts.router.spawnForRole('poc_verifier', {
      signal: opts.control?.signal,
      runId: opts.runId,
      agentId: opts.agentId,
      systemPrompt: buildVerifierSystemPrompt(bootHint),
      allowedTools: tools.map((t) => t.name),
      tools,
      workspacePath: opts.repoRoot,
      workspaceMode: 'readonly',
    });

    let loopRes: AgentLoopResult;
    try {
      loopRes = await runAgentLoop({
        session,
        initialInput: `Verify this ticket strictly inside the sandbox and call submit_verification_result:\n\n${JSON.stringify(ticket, null, 2)}`,
        toolBus: opts.toolBus,
        toolContext: {
          repoRoot: opts.repoRoot,
          runStore: opts.runStore,
          units: opts.units,
          agentId: opts.agentId,
          agentName: opts.agentName,
          role: 'poc_verifier',
          isRoot: false,
          router: opts.router,
          coordinator: opts.coordinator,
          sandboxSession: opts.sandboxSession,
          proxyClient,
          maxRaceConcurrency: opts.config.sandbox.raceBurst.maxConcurrency,
          verificationTicket: ticket,
          onRequestInvestigation: opts.onRequestInvestigation,
        },
        router: opts.router,
        maxTurns: resolveMaxTurnsForRole(opts.config.budget, 'poc_verifier'),
        control: opts.control,
        maxBudgetUsd: opts.control?.limitUsd ?? opts.config.budget.maxUsd,
        maxWallClockSec: opts.config.budget.maxWallClockSecPerAgent,
        submitGraceTurns: opts.config.budget.submitGraceTurns,
        retryConfig: () => opts.router.config.retry,
        eventBus: opts.eventBus,
        runId: opts.runId,
      });
    } finally {
      await session.close();
    }

    if (opts.control?.reason) {
      return { status: 'stopped', summary: opts.control.reason, proxyClient };
    }

    const recorded = opts.runStore
      .listVerifications()
      .find((v) => v.ticketId === ticket.ticketId);
    if (recorded) {
      if (opts.finding) {
        const updated = applyVerificationResult(opts.runStore, opts.finding, recorded);
        const classification =
          updated.state === 'DynamicallyVerified'
            ? 'verified'
            : updated.state === 'RuledOut'
              ? 'ruled_out'
              : 'static_only';
        return {
          status: 'completed',
          summary: recorded.outcome,
          classification,
          proxyClient,
        };
      }
      return {
        status: 'completed',
        summary: recorded.outcome,
        classification:
          recorded.outcome === 'verified_reproducible'
            ? 'verified'
            : recorded.outcome === 'blocked_by_control'
              ? 'ruled_out'
              : 'static_only',
        proxyClient,
      };
    }

    if (opts.finding) {
      opts.runStore.saveFinding({
        ...opts.finding,
        state:
          opts.finding.state === 'NeedsConfirmation' ? 'NeedsConfirmation' : 'StaticOnlyConfirmed',
        confidence:
          opts.finding.state === 'NeedsConfirmation' ? opts.finding.confidence : 'medium',
        verificationSummary: `verifier_incomplete: ${loopRes.stopReason}`,
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      status: 'failed',
      summary: loopRes.error ?? 'no verification result submitted',
      classification: 'static_only',
      proxyClient,
    };
  } catch (err) {
    if (err instanceof VerifierUnavailableError) {
      if (opts.finding) {
        opts.runStore.saveFinding({
          ...opts.finding,
          state: 'StaticOnlyConfirmed',
          confidence: 'medium',
          verificationSummary: `verifier_unavailable: ${err.message}`,
          updatedAt: new Date().toISOString(),
        });
        opts.runStore.recordCoverage({
          surface: `${opts.finding.callChain[0]?.file ?? opts.finding.id}:dynamic_verification`,
          riskArea: opts.finding.category,
          outcome: 'needs_follow_up',
          evidence: `sandbox_verifier unavailable (${err.triedModels.join(', ')}); strictZoneIsolation prevented cloud fallback`,
          agentName: 'runtime',
          source: 'machine_observed',
        });
      }
      return {
        status: 'failed',
        summary: 'VerifierUnavailableError',
        verifierUnavailable: true,
        classification: 'static_only',
        proxyClient,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (opts.finding) {
      opts.runStore.saveFinding({
        ...opts.finding,
        state: 'StaticOnlyConfirmed',
        confidence: 'medium',
        verificationSummary: `verifier_error: ${msg}`,
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      status: 'failed',
      summary: msg,
      classification: 'static_only',
      proxyClient,
    };
  }
}

export async function runDynamicVerificationStage(opts: {
  runId: string;
  repoRoot: string;
  config: ShrikeConfig;
  router: ModelRouter;
  runStore: RunStore;
  coordinator: AgentCoordinator;
  toolBus: ToolBus;
  units: readonly AuditUnit[];
  sandboxSession: SandboxSession;
  sandboxFactory?: () => Promise<SandboxSession>;
  concurrency?: number;
  mode: VerificationMode;
  targetBaseUrl?: string;
  control?: RunControl;
  eventBus?: ShrikeEventBus;
}): Promise<{ verified: number; ruledOut: number; staticOnly: number }> {
  const candidates = opts.runStore
    .listFindings()
    .filter(
      (f) =>
        f.state === 'StaticConfirmed' ||
        f.state === 'QueuedForPoC' ||
        f.state === 'NeedsConfirmation',
    );

  let verified = 0;
  let ruledOut = 0;
  let staticOnly = 0;

  if (candidates.length === 0) {
    return { verified, ruledOut, staticOnly };
  }

  const requestedConcurrency = opts.concurrency ?? opts.config.dispatch.maxConcurrentVerifiers;
  // Use multiple concurrent slots only when we have a sandboxFactory to isolate ports & proxies per slot.
  const workerCount = opts.sandboxFactory
    ? Math.max(1, Math.min(requestedConcurrency, opts.config.budget.maxConcurrentAgents, candidates.length))
    : 1;
  let nextIdx = 0;
  let verifierUnavailable = false;
  const extraSandboxes: SandboxSession[] = [];

  const runSlot = async (slotIndex: number) => {
    let slotSandbox: SandboxSession = opts.sandboxSession;
    let slotProxy: ShrikeProxyClient | undefined;
    if (slotIndex > 0 && opts.sandboxFactory) {
      try {
        slotSandbox = await opts.sandboxFactory();
        extraSandboxes.push(slotSandbox);
      } catch {
        // Fallback to skipping extra slot if Docker cannot launch another container.
        return;
      }
    }

    while (!opts.control?.reason) {
      const idx = nextIdx++;
      if (idx >= candidates.length) break;
      const finding = candidates[idx]!;

      if (verifierUnavailable) {
        const preTicket = buildVerificationTicket(finding, {
          mode: opts.mode,
          targetBaseUrl: opts.targetBaseUrl,
          maxConcurrency: opts.config.sandbox.raceBurst.maxConcurrency,
          timeoutSec: opts.config.sandbox.timeoutSec,
        });
        opts.runStore.saveVerificationTicket(preTicket);
        opts.runStore.saveFinding({
          ...finding,
          state: 'StaticOnlyConfirmed',
          confidence: 'medium',
          verificationSummary: 'verifier_unavailable: downgraded to static-only (no cross-zone fallback)',
          updatedAt: new Date().toISOString(),
        });
        staticOnly += 1;
        continue;
      }

      const agentId = `verify-${finding.id}`;
      const agentName = `poc_verifier@${finding.id}`;
      opts.coordinator.register({
        agentId,
        parentId: 'root',
        name: agentName,
        role: 'poc_verifier',
        status: 'running',
      });

      const outcome = await runSingleVerificationTask({
        runId: opts.runId,
        repoRoot: opts.repoRoot,
        config: opts.config,
        router: opts.router,
        runStore: opts.runStore,
        coordinator: opts.coordinator,
        toolBus: opts.toolBus,
        units: opts.units,
        sandboxSession: slotSandbox,
        proxyClient: slotProxy,
        mode: opts.mode,
        targetBaseUrl: opts.targetBaseUrl,
        agentId,
        agentName,
        finding,
        control: opts.control,
        eventBus: opts.eventBus,
      });

      slotProxy = outcome.proxyClient ?? slotProxy;
      if (outcome.verifierUnavailable) verifierUnavailable = true;
      if (outcome.classification === 'verified') verified += 1;
      else if (outcome.classification === 'ruled_out') ruledOut += 1;
      else if (outcome.classification === 'static_only') staticOnly += 1;

      opts.coordinator.setStatus(agentId, outcome.status, outcome.summary);
      if (outcome.status === 'stopped') break;
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, (_, slot) => runSlot(slot)));
  } finally {
    await Promise.all(extraSandboxes.map((s) => s.teardown().catch(() => {})));
  }

  return { verified, ruledOut, staticOnly };
}
