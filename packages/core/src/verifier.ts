import { ToolBus } from '@shrike/mcp-server';
import { VerifierUnavailableError, type ModelRouter } from '@shrike/router';
import {
  ShrikeProxyClient,
  rewriteTargetUrlForSandbox,
  type DeferredSandboxSession,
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
import { runAgentLoop } from './agent-loop';
import type { AgentCoordinator } from './coordinator';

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
  mode: VerificationMode;
  targetBaseUrl?: string;
}): Promise<{ verified: number; ruledOut: number; staticOnly: number }> {
  const includeNeedsConfirm = opts.mode === 'live_target' || opts.mode === 'container_boot';
  const candidates = opts.runStore
    .listFindings()
    .filter(
      (f) =>
        f.state === 'StaticConfirmed' ||
        f.state === 'QueuedForPoC' ||
        (includeNeedsConfirm && f.state === 'NeedsConfirmation'),
    );

  let verified = 0;
  let ruledOut = 0;
  let staticOnly = 0;

  if (candidates.length === 0) {
    return { verified, ruledOut, staticOnly };
  }

  let proxyClient: ShrikeProxyClient | undefined;
  let verifierUnavailable = false;
  let effectiveBaseUrl = opts.targetBaseUrl;
  let resolvedSandboxKind: 'docker' | 'local_harness' | undefined;

  for (const finding of candidates) {
    const preTicket = buildVerificationTicket(finding, {
      mode: opts.mode,
      targetBaseUrl: effectiveBaseUrl,
      maxConcurrency: opts.config.sandbox.raceBurst.maxConcurrency,
      timeoutSec: opts.config.sandbox.timeoutSec,
    });
    opts.runStore.saveVerificationTicket(preTicket);

    if (verifierUnavailable) {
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

    try {
      if (!proxyClient) {
        const endpoint = await opts.sandboxSession.getProxyEndpoint();
        if (endpoint) {
          proxyClient = new ShrikeProxyClient(endpoint.controlUrl);
          await proxyClient.waitUntilReady(5000);
        }
        const maybeDeferred = opts.sandboxSession as Partial<DeferredSandboxSession>;
        resolvedSandboxKind =
          maybeDeferred.resolvedKind ??
          (opts.sandboxSession.kind === 'docker' || opts.sandboxSession.kind === 'local_harness'
            ? opts.sandboxSession.kind
            : undefined);
        if (opts.targetBaseUrl && resolvedSandboxKind === 'docker') {
          effectiveBaseUrl = rewriteTargetUrlForSandbox(opts.targetBaseUrl, 'docker');
        }
      }

      const ticket =
        effectiveBaseUrl !== preTicket.targetBaseUrl
          ? buildVerificationTicket(finding, {
              mode: opts.mode,
              targetBaseUrl: effectiveBaseUrl,
              maxConcurrency: opts.config.sandbox.raceBurst.maxConcurrency,
              timeoutSec: opts.config.sandbox.timeoutSec,
            })
          : preTicket;
      if (ticket !== preTicket) {
        opts.runStore.saveVerificationTicket(ticket);
      }

      const session = await opts.router.spawnForRole('poc_verifier', {
        runId: opts.runId,
        agentId,
        systemPrompt: [
          'You are an isolated sandbox dynamic verification agent operating inside shrike-sandbox.',
          'Your job is to verify the assigned VerificationTicket against the live/booted target service using real HTTP traffic recorded by shrike-proxy, then call submit_verification_result.',
          'Environment:',
          '- Source repo is mounted read-only at /workspace/repo.',
          '- Writable scratch dir is /workspace/work.',
          '- http_proxy/https_proxy (http://127.0.0.1:48080) is pre-configured for curl, python3, and node inside sandbox_exec.',
          'Procedure:',
          '1. Inspect /workspace/repo (e.g. via sandbox_exec ls/cat) if needed to confirm exact routes, auth headers, payload schema, and any state/health endpoints.',
          '2. Send real HTTP verification requests through the proxy via sandbox_exec (curl -sS -i ...) or proxy_replay.',
          '3. For race_condition tickets, use run_race_burst with host, port, a valid HTTP/1.1 rawHttpRequest (headers ending in \\r\\n\\r\\n with Content-Length matching the body), and concurrency (e.g. 10-20).',
          '4. Call proxy_list_requests to obtain real exchangeIds. NEVER fabricate exchangeIds.',
          '5. Call submit_verification_result with outcome ("verified_reproducible" | "blocked_by_control" | "env_blocked"), modeUsed, real exchangeIds, summaryForFrontier, stateDiffSummary (if observed), and regressionAssertion.',
        ].join('\n'),
        allowedTools: opts.toolBus.getToolDefinitions('poc_verifier', false).map((t) => t.name),
        tools: opts.toolBus.getToolDefinitions('poc_verifier', false),
        workspacePath: opts.repoRoot,
        workspaceMode: 'readonly',
      });

      const loopRes = await runAgentLoop({
        session,
        initialInput: `Verify this ticket strictly inside the sandbox and call submit_verification_result:\n\n${JSON.stringify(ticket, null, 2)}`,
        toolBus: opts.toolBus,
        toolContext: {
          repoRoot: opts.repoRoot,
          runStore: opts.runStore,
          units: opts.units,
          agentId,
          agentName,
          role: 'poc_verifier',
          isRoot: false,
          router: opts.router,
          coordinator: opts.coordinator,
          sandboxSession: opts.sandboxSession,
          proxyClient,
          maxRaceConcurrency: opts.config.sandbox.raceBurst.maxConcurrency,
          verificationTicket: ticket,
        },
        router: opts.router,
        maxTurns: resolveMaxTurnsForRole(opts.config.budget, 'poc_verifier'),
        maxBudgetUsd: null,
        maxWallClockSec: opts.config.budget.maxWallClockSecPerAgent,
        submitGraceTurns: opts.config.budget.submitGraceTurns,
      });
      await session.close();

      const recorded = opts.runStore
        .listVerifications()
        .find((v) => v.ticketId === ticket.ticketId);
      if (recorded) {
        const updated = applyVerificationResult(opts.runStore, finding, recorded);
        if (updated.state === 'DynamicallyVerified') verified += 1;
        else if (updated.state === 'RuledOut') ruledOut += 1;
        else staticOnly += 1;
        opts.coordinator.setStatus(agentId, 'completed', recorded.outcome);
      } else {
        opts.runStore.saveFinding({
          ...finding,
          state: finding.state === 'NeedsConfirmation' ? 'NeedsConfirmation' : 'StaticOnlyConfirmed',
          confidence: finding.state === 'NeedsConfirmation' ? finding.confidence : 'medium',
          verificationSummary: `verifier_incomplete: ${loopRes.stopReason}`,
          updatedAt: new Date().toISOString(),
        });
        staticOnly += 1;
        opts.coordinator.setStatus(agentId, 'failed', 'no verification result submitted');
      }
    } catch (err) {
      if (err instanceof VerifierUnavailableError) {
        verifierUnavailable = true;
        opts.runStore.saveFinding({
          ...finding,
          state: 'StaticOnlyConfirmed',
          confidence: 'medium',
          verificationSummary: `verifier_unavailable: ${err.message}`,
          updatedAt: new Date().toISOString(),
        });
        opts.runStore.recordCoverage({
          surface: `${finding.callChain[0]?.file ?? finding.id}:dynamic_verification`,
          riskArea: finding.category,
          outcome: 'needs_follow_up',
          evidence: `sandbox_verifier unavailable (${err.triedModels.join(', ')}); strictZoneIsolation prevented cloud fallback`,
          agentName: 'runtime',
          source: 'machine_observed',
        });
        staticOnly += 1;
        opts.coordinator.setStatus(agentId, 'failed', 'VerifierUnavailableError');
      } else {
        opts.runStore.saveFinding({
          ...finding,
          state: 'StaticOnlyConfirmed',
          confidence: 'medium',
          verificationSummary: `verifier_error: ${err instanceof Error ? err.message : String(err)}`,
          updatedAt: new Date().toISOString(),
        });
        staticOnly += 1;
        opts.coordinator.setStatus(agentId, 'failed', err instanceof Error ? err.message : String(err));
      }
    }
  }

  return { verified, ruledOut, staticOnly };
}
