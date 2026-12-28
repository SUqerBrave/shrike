/**
 * Phase 4 Benchmark: Static Staged Audit vs Follow-up Dispatch (Dynamic Investigation & Streaming Verification)
 *
 * Compares both execution strategies under identical target repo, concurrency,
 * simulated latency/token cost, and budget constraints:
 *   - Effective findings & PoC verification coverage
 *   - Duplicate task ratio (semantic dedupe merge savings)
 *   - Time-to-First-Verification (TTV)
 *   - Cost per effective verified conclusion
 *
 * Usage:
 *   bun run bench:dispatch
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentCoordinator,
  RunControl,
  runVerifyStage,
  runWorkerStage,
  ShrikeEventBus,
} from '../packages/core/src';
import { ToolBus } from '../packages/mcp-server/src';
import {
  ModelRouter,
  type AgentInputMessage,
  type AgentRuntime,
  type AgentSession,
  type AgentTurnEvent,
  type SessionSpec,
} from '../packages/router/src';
import type { SandboxSession } from '../packages/sandbox/src';
import { ShrikeConfigSchema, type AuditUnit, type ShrikeConfig } from '../packages/schema/src';
import { RunStore, type StoredTaskSpec } from '../packages/store/src';

interface ScriptedTurn {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

function createScriptedRuntime(
  kind: 'direct_api' | 'openai_compat',
  scriptFor: (spec: SessionSpec) => Promise<ScriptedTurn[]> | ScriptedTurn[],
): AgentRuntime {
  return {
    kind,
    healthCheck: async () => ({ ok: true, latencyMs: 1 }),
    spawnSession: async (spec: SessionSpec): Promise<AgentSession> => {
      const turns = await scriptFor(spec);
      let turnIdx = 0;
      const providerId =
        (spec as SessionSpec & { providerId?: string }).providerId ?? 'bench_provider';
      return {
        sessionId: `bench-${spec.agentId}`,
        providerId,
        modelId: spec.modelId,
        policyZone: spec.policyZone,
        signal: spec.signal,
        async *send(_input: AgentInputMessage): AsyncIterable<AgentTurnEvent> {
          const turn = turns[turnIdx] ?? { text: 'done' };
          turnIdx += 1;
          const now = Date.now();
          const toolCalls = (turn.toolCalls ?? []).map((tc) => ({
            id: tc.id,
            name: tc.name,
            argumentsRaw: JSON.stringify(tc.arguments),
            parsedArguments: tc.arguments,
          }));
          if (turn.text) {
            yield { type: 'text_delta', payload: { text: turn.text }, timestampMs: now };
          }
          for (const tc of toolCalls) {
            yield { type: 'tool_call', payload: tc, timestampMs: now };
          }
          yield {
            type: 'usage',
            payload: { inputTokens: 120, outputTokens: 60, durationMs: 5, estimatedUsd: 0.002 },
            timestampMs: now,
          };
          yield {
            type: 'done',
            payload: { finishReason: toolCalls.length ? 'tool_calls' : 'stop', text: turn.text ?? '' },
            timestampMs: now,
          };
        },
        cancel: async () => {},
        close: async () => {},
      };
    },
  };
}

function makeBenchConfig(dispatchEnabled: boolean): ShrikeConfig {
  return ShrikeConfigSchema.parse({
    version: 1,
    providers: {
      bench_frontier: {
        runtime: 'direct_api',
        adapter: 'anthropic',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        policyZone: 'defensive_frontier',
        billing: 'metered_usd',
      },
      bench_verifier: {
        runtime: 'openai_compat',
        baseUrl: 'http://127.0.0.1:8000/v1',
        policyZone: 'sandbox_verifier',
        billing: 'self_hosted',
      },
      bench_utility: {
        runtime: 'openai_compat',
        baseUrl: 'http://127.0.0.1:8000/v1',
        policyZone: 'fast_utility',
        billing: 'self_hosted',
      },
    },
    policyZones: {
      strictZoneIsolation: true,
      defensive_frontier: { allowCloudProviders: true, allowRawExploitPayloads: false },
      sandbox_verifier: { allowCloudProviders: true, onAllUnavailable: 'downgrade_static_only' },
      fast_utility: { allowCloudProviders: true, allowRawExploitPayloads: false },
    },
    modelRoles: {
      brief_architect: { primary: 'bench_frontier/m-brief', effort: 'medium', policyZone: 'defensive_frontier' },
      sast_triage: { primary: 'bench_utility/m-triage', effort: 'low', policyZone: 'fast_utility' },
      auditor_deep: { primary: 'bench_frontier/m-deep', effort: 'high', policyZone: 'defensive_frontier' },
      poc_verifier: { primary: 'bench_verifier/m-poc', effort: 'medium', policyZone: 'sandbox_verifier' },
      patch_author: { primary: 'bench_frontier/m-patch', effort: 'high', policyZone: 'defensive_frontier' },
      patch_reviewer: { primary: 'bench_frontier/m-review', effort: 'high', policyZone: 'defensive_frontier' },
      smol: { primary: 'bench_utility/m-smol', effort: 'low', policyZone: 'fast_utility' },
    },
    retry: { maxAttemptsPerModel: 1, backoffBaseMs: 1, backoffMaxMs: 5, fallbackChains: {} },
    sandbox: { image: 'shrike-sandbox:bench', verifyMode: 'dynamic' },
    budget: { maxConcurrentAgents: 4, maxTurnsPerAgent: 10 },
    dispatch: {
      enabled: dispatchEnabled,
      maxDelegationDepth: 3,
      maxDynamicTasksPerRun: 24,
      maxConcurrentVerifiers: 2,
      autoVerifyStaticConfirmed: dispatchEnabled,
    },
  });
}

function makeBenchRepo(): { root: string; repoRoot: string; runsDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'shrike-bench-dispatch-'));
  const repoRoot = join(root, 'repo');
  const runsDir = join(root, 'runs');
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(
    join(repoRoot, 'src', 'app.ts'),
    [
      'export function adminRoute(req: any) {',
      '  if (req.headers["x-admin-bypass"] === "true") return true;',
      '  return req.user?.role === "admin";',
      '}',
      'export function secondaryBypass(token: string) {',
      '  return token.startsWith("internal_");',
      '}',
      'export function billingExport(req: any) {',
      '  return { ok: true, tenant: req.query.tenant };',
      '}',
    ].join('\n'),
    'utf8',
  );
  return { root, repoRoot, runsDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface BenchMetrics {
  readonly mode: string;
  readonly totalWallMs: number;
  readonly timeToFirstVerificationMs: number;
  readonly findingsTotal: number;
  readonly verifiedFindings: number;
  readonly executedTasks: number;
  readonly duplicateRequestsMerged: number;
  readonly totalDispatchRequests: number;
  readonly duplicateRatio: number;
  readonly simulatedCostUsd: number;
  readonly costPerVerifiedUsd: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runScenario(dispatchEnabled: boolean): Promise<BenchMetrics> {
  const env = makeBenchRepo();
  const config = makeBenchConfig(dispatchEnabled);
  const runId = dispatchEnabled ? 'bench-dynamic' : 'bench-static';
  const runStore = new RunStore(env.runsDir, runId);

  try {
    const eventBus = new ShrikeEventBus({ runId });
    const coordinator = new AgentCoordinator(runStore, { eventBus, runId });
    coordinator.register({ agentId: 'root', name: 'Root', role: 'auditor_deep', status: 'running' });
    const control = new RunControl();
    const toolBus = new ToolBus();

    const units: AuditUnit[] = [
      {
        unitId: 'u-admin',
        title: 'POST /admin',
        entry: { file: 'src/app.ts', startLine: 1, endLine: 4, symbol: 'POST /admin', role: 'entry', snippet: 'export function adminRoute(req: any) {' },
        middlewares: [],
        callees: [],
        sinks: [],
        siblings: [],
        riskHints: ['authnz'],
        language: 'typescript',
      },
      {
        unitId: 'u-billing',
        title: 'GET /billing',
        entry: { file: 'src/app.ts', startLine: 8, endLine: 10, symbol: 'GET /billing', role: 'entry', snippet: 'export function billingExport(req: any) {' },
        middlewares: [],
        callees: [],
        sinks: [],
        siblings: [],
        riskHints: ['business_logic'],
        language: 'typescript',
      },
    ];

    const startedAt = performance.now();
    let firstVerificationAt: number | null = null;
    let simulatedCostUsd = 0;

    const frontierRuntime = createScriptedRuntime('direct_api', async (spec) => {
      simulatedCostUsd += 0.06;
      if (spec.agentId === 'u-admin-auditor') {
        await sleep(40);
        return [
          {
            text: 'Found admin bypass header',
            toolCalls: [
              {
                id: 'tc-a1',
                name: 'submit_finding',
                arguments: {
                  title: 'Header x-admin-bypass grants admin access',
                  severity: 'high',
                  category: 'authnz',
                  callChain: [
                    {
                      file: 'src/app.ts',
                      startLine: 1,
                      endLine: 4,
                      symbol: 'POST /admin',
                      role: 'entry',
                      snippet:
                        'export function adminRoute(req: any) {\n  if (req.headers["x-admin-bypass"] === "true") return true;\n  return req.user?.role === "admin";\n}',
                    },
                  ],
                  rootCause: 'x-admin-bypass header bypasses admin check',
                  counterevidenceChecked: 'Checked route handler directly',
                  preconditionsToVerify: [],
                  businessImpact: 'Unauthorized admin access',
                  remediationAdvice: 'Remove bypass header',
                },
              },
            ],
          },
          {
            text: 'Proposing shared lead on secondaryBypass',
            toolCalls: [
              {
                id: 'tc-a2',
                name: 'request_investigation',
                arguments: {
                  targetRef: 'src/app.ts:5',
                  riskArea: 'authnz',
                  hypothesis: 'secondaryBypass accepts internal_ token prefix',
                  evidenceRefs: ['src/app.ts:5-7'],
                  priority: 'high',
                },
              },
              { id: 'tc-af', name: 'agent_finish', arguments: { summary: 'Done u-admin' } },
            ],
          },
        ];
      }
      if (spec.agentId === 'u-billing-auditor') {
        await sleep(160);
        return [
          {
            text: 'Spotted same secondaryBypass lead from billing caller',
            toolCalls: [
              {
                id: 'tc-b1',
                name: 'request_investigation',
                arguments: {
                  targetRef: 'src/app.ts:5',
                  riskArea: 'authnz',
                  hypothesis: 'secondaryBypass accepts internal_ token prefix',
                  evidenceRefs: ['src/app.ts:8-10'],
                  priority: 'medium',
                },
              },
              { id: 'tc-bf', name: 'agent_finish', arguments: { summary: 'Done u-billing' } },
            ],
          },
        ];
      }
      await sleep(30);
      return [
        {
          text: 'Confirmed secondaryBypass vulnerability',
          toolCalls: [
            {
              id: 'tc-i1',
              name: 'submit_finding',
              arguments: {
                title: 'Hardcoded internal_ token prefix bypasses auth',
                severity: 'high',
                category: 'authnz',
                callChain: [
                  {
                    file: 'src/app.ts',
                    startLine: 5,
                    endLine: 7,
                    symbol: 'secondaryBypass',
                    role: 'control',
                    snippet:
                      'export function secondaryBypass(token: string) {\n  return token.startsWith("internal_");\n}',
                  },
                ],
                rootCause: 'internal_ prefix accepted without token validation',
                counterevidenceChecked: 'Checked token helper',
                preconditionsToVerify: [],
                businessImpact: 'Auth bypass across internal endpoints',
                remediationAdvice: 'Remove hardcoded internal_ prefix bypass',
              },
            },
          ],
        },
        {
          text: 'Finished dynamic investigation',
          toolCalls: [{ id: 'tc-if', name: 'agent_finish', arguments: { summary: 'Done inv' } }],
        },
      ];
    });

    const verifierRuntime = createScriptedRuntime('openai_compat', async (spec) => {
      simulatedCostUsd += 0.005;
      await sleep(25);
      if (firstVerificationAt === null) {
        firstVerificationAt = performance.now() - startedAt;
      }
      const match = spec.agentId.match(/vuln-\d+/);
      const findingId = match ? match[0] : 'vuln-0001';
      const ticketId = `vt-${findingId}`;
      return [
        {
          text: 'Verified dynamically in sandbox',
          toolCalls: [
            {
              id: 'tc-v1',
              name: 'submit_verification_result',
              arguments: {
                ticketId,
                findingId,
                outcome: 'verified_reproducible',
                modeUsed: 'harness_test',
                exchangeIds: [],
                summaryForFrontier: `Verified ${spec.agentId}`,
              },
            },
          ],
        },
        {
          text: 'Done verification',
          toolCalls: [{ id: 'tc-vf', name: 'agent_finish', arguments: { summary: 'Verified' } }],
        },
      ];
    });

    const router = new ModelRouter(
      config,
      {
        'direct_api:anthropic': frontierRuntime,
        openai_compat: verifierRuntime,
      },
      { slotBroker: false },
    );

    const mockSandboxFactory = async (): Promise<SandboxSession> => ({
      id: `sb-${runId}`,
      kind: 'local_harness',
      exec: async () => ({ exitCode: 0, stdout: 'OK', stderr: '', timedOut: false }),
      getProxyEndpoint: async () => null,
      teardown: async () => {},
    });

    const initialTasks: StoredTaskSpec[] = [
      {
        taskId: 'u-admin-auditor',
        unitId: 'u-admin',
        agentId: 'u-admin-auditor',
        agentName: 'authnz_auditor@u-admin',
        role: 'auditor_deep',
        parentId: 'root',
        depth: 1,
        payload: { skills: ['authnz'], prompt: 'Audit u-admin' },
      },
      {
        taskId: 'u-billing-auditor',
        unitId: 'u-billing',
        agentId: 'u-billing-auditor',
        agentName: 'business_logic_auditor@u-billing',
        role: 'auditor_deep',
        parentId: 'root',
        depth: 1,
        payload: { skills: ['business_logic'], prompt: 'Audit u-billing' },
      },
    ];

    const workerRes = await runWorkerStage({
      runId,
      repoRoot: env.repoRoot,
      mode: 'quick',
      verifyMode: 'dynamic',
      config,
      router,
      runStore,
      coordinator,
      toolBus,
      control,
      eventBus,
      selectedUnits: units,
      effectiveUnits: units,
      signals: [],
      dependencies: [],
      initialTasks,
      sandboxFactory: mockSandboxFactory,
    });

    await runVerifyStage({
      runId,
      repoRoot: env.repoRoot,
      verifyMode: 'dynamic',
      auditComplete: true,
      config,
      router,
      runStore,
      coordinator,
      toolBus,
      units,
      control,
      eventBus,
      sandboxFactory: mockSandboxFactory,
    });

    const totalWallMs = performance.now() - startedAt;
    const findings = runStore.listFindings();
    const verifiedFindings = findings.filter((f) => f.state === 'DynamicallyVerified').length;
    const totalReq = workerRes.dispatchStats.totalRequests;
    const merged = workerRes.dispatchStats.merged + workerRes.dispatchStats.alreadyCovered;

    return {
      mode: dispatchEnabled ? 'dynamic_dispatch' : 'static_staged',
      totalWallMs: Number(totalWallMs.toFixed(1)),
      timeToFirstVerificationMs: Number((firstVerificationAt ?? totalWallMs).toFixed(1)),
      findingsTotal: findings.length,
      verifiedFindings,
      executedTasks: workerRes.executedTasks + (dispatchEnabled ? 0 : verifiedFindings),
      duplicateRequestsMerged: merged,
      totalDispatchRequests: totalReq,
      duplicateRatio: totalReq > 0 ? Number((merged / totalReq).toFixed(3)) : 0,
      simulatedCostUsd: Number(simulatedCostUsd.toFixed(4)),
      costPerVerifiedUsd:
        verifiedFindings > 0 ? Number((simulatedCostUsd / verifiedFindings).toFixed(4)) : 0,
    };
  } finally {
    runStore.close();
    env.cleanup();
  }
}

async function main() {
  const staticMetrics = await runScenario(false);
  const dynamicMetrics = await runScenario(true);

  const ttvImprovementPct =
    staticMetrics.timeToFirstVerificationMs > 0
      ? (
          ((staticMetrics.timeToFirstVerificationMs - dynamicMetrics.timeToFirstVerificationMs) /
            staticMetrics.timeToFirstVerificationMs) *
          100
        ).toFixed(1)
      : '0.0';

  console.log('\n=== Shrike Follow-up Dispatch Benchmark (Static Staged vs Dynamic Dispatch) ===');
  console.table([staticMetrics, dynamicMetrics]);
  console.log(
    `TTV reduction: ${ttvImprovementPct}% (${staticMetrics.timeToFirstVerificationMs}ms -> ${dynamicMetrics.timeToFirstVerificationMs}ms)`,
  );
  console.log(
    `Verified coverage: ${staticMetrics.verifiedFindings} -> ${dynamicMetrics.verifiedFindings} findings; ` +
      `Cost/verified: $${staticMetrics.costPerVerifiedUsd} -> $${dynamicMetrics.costPerVerifiedUsd}; ` +
      `Dedupe merged/covered: ${dynamicMetrics.duplicateRequestsMerged}/${dynamicMetrics.totalDispatchRequests}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
