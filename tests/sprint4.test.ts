import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resumeAuditRun, runPatchAndBlindReviewStage, AgentCoordinator } from '../packages/core/src';
import { ToolBus } from '../packages/mcp-server/src';
import {
  HarnessRuntime,
  ModelRouter,
  buildHarnessLaunchPlan,
  loadConfig,
  type AgentInputMessage,
  type AgentRuntime,
  type AgentSession,
  type AgentTurnEvent,
  type SessionSpec,
} from '../packages/router/src';
import { RunStore } from '../packages/store/src';
import { WorktreeSession } from '../packages/worktree/src';

const REPO_ROOT = resolve(import.meta.dir, '..');
const EXAMPLE_CONFIG = resolve(REPO_ROOT, 'config.example.yml');
const VULN_SHOP = resolve(REPO_ROOT, 'tests/fixtures/vuln-shop');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempGitRepoFromFixture(): Promise<string> {
  const repo = makeTempDir('shrike-s4-git-');
  cpSync(VULN_SHOP, repo, { recursive: true });
  for (const cmd of [
    ['git', 'init'],
    ['git', 'add', '.'],
    ['git', '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-m', 'init'],
  ]) {
    const proc = Bun.spawn(cmd, { cwd: repo, stdout: 'ignore', stderr: 'ignore' });
    await proc.exited;
  }
  return repo;
}

function createMockRuntime(
  kind: AgentRuntime['kind'],
  script: (input: AgentInputMessage, turn: number, spec: SessionSpec) => AgentTurnEvent[],
): AgentRuntime {
  return {
    kind,
    async healthCheck() {
      return { ok: true, latencyMs: 1, detail: 'mock' };
    },
    async spawnSession(spec: SessionSpec): Promise<AgentSession> {
      let turn = 0;
      return {
        sessionId: `mock-${spec.agentId}`,
        providerId: 'mock',
        modelId: spec.modelId,
        policyZone: spec.policyZone,
        async *send(input: AgentInputMessage) {
          turn += 1;
          for (const ev of script(input, turn, spec)) {
            yield ev;
          }
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe('WorktreeSession isolation & exact edits', () => {
  test('isolates edits in git worktree, rejects mismatched before, exports SHA-256 diff, and cleans up', async () => {
    const repo = await makeTempGitRepoFromFixture();
    const wtBase = makeTempDir('shrike-s4-wtbase-');
    const origContent = readFileSync(join(repo, 'dao/order.ts'), 'utf8');

    const wt = await WorktreeSession.create({
      repoRoot: repo,
      worktreeBaseDir: wtBase,
      findingId: 'vuln-0001',
    });

    expect(wt.backedByGitWorktree).toBe(true);
    expect(() =>
      wt.applyEdits([
        { path: 'dao/order.ts', before: 'DOES NOT EXIST', after: 'nope' },
      ]),
    ).toThrow(/did not match/);

    wt.applyEdits([
      {
        path: 'dao/order.ts',
        before: "return db.query('UPDATE coupons SET used = true WHERE id = $1', [couponId]);",
        after: "return db.query('UPDATE coupons SET used = true WHERE id = $1 AND used = false', [couponId]);",
      },
    ]);

    // Original repo working tree MUST stay untouched
    expect(readFileSync(join(repo, 'dao/order.ts'), 'utf8')).toBe(origContent);

    const { diff, sha256 } = await wt.exportDiff();
    expect(diff).toContain('AND used = false');
    expect(sha256.length).toBe(64);

    const wtDir = wt.worktreeDir;
    await wt.cleanup();
    expect(existsSync(wtDir)).toBe(false);
  });
});

describe('Stage 4: Patch authoring, independent blind review, SHA-256 guard & CLI apply', () => {
  test('approves vuln-0001 after rejecting bad SHA-256, withholds vuln-0002, and applies approved patch via CLI', async () => {
    const repo = await makeTempGitRepoFromFixture();
    const runsDir = makeTempDir('shrike-s4-runs-');
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const store = new RunStore(runsDir, 's4-patch-run');
    const now = new Date().toISOString();

    store.saveRunMetadata({
      runId: 's4-patch-run',
      targets: [repo],
      mode: 'deep',
      verifyMode: 'static-only',
      scopeMode: 'full',
      status: 'completed',
      createdAt: now,
      updatedAt: now,
    });
    store.saveFinding({
      id: 'vuln-0001',
      title: 'Coupon TOCTOU race',
      severity: 'high',
      category: 'race_condition',
      state: 'DynamicallyVerified',
      confidence: 'high',
      callChain: [
        {
          file: 'dao/order.ts',
          startLine: 5,
          endLine: 7,
          symbol: 'markCouponUsed',
          role: 'sink',
          snippet: "return db.query('UPDATE coupons SET used = true WHERE id = $1', [couponId]);",
        },
      ],
      rootCause: 'Missing WHERE used = false condition.',
      counterevidenceChecked: 'No lock found.',
      preconditionsToVerify: [],
      businessImpact: 'Double coupon use.',
      remediationAdvice: 'Add AND used = false.',
      createdAt: now,
      updatedAt: now,
    });
    store.saveFinding({
      id: 'vuln-0002',
      title: 'Refund toggle guard',
      severity: 'medium',
      category: 'race_condition',
      state: 'StaticOnlyConfirmed',
      confidence: 'medium',
      callChain: [
        {
          file: 'services/refund.ts',
          startLine: 2,
          endLine: 4,
          symbol: 'restoreCoupon',
          role: 'sink',
          snippet: "return db.query('UPDATE coupons SET used = false WHERE id = $1', [couponId]);",
        },
      ],
      rootCause: 'Missing state guard.',
      counterevidenceChecked: 'Unchecked.',
      preconditionsToVerify: [],
      businessImpact: 'Invalid restore.',
      remediationAdvice: 'Add AND used = true.',
      createdAt: now,
      updatedAt: now,
    });

    const mockPatchAndReview = createMockRuntime('harness_jsonrpc', (input, turn, spec) => {
      const ts = Date.now();
      if (spec.role === 'patch_author') {
        if (turn === 1) {
          const isV1 = spec.agentId.endsWith('vuln-0001');
          return [
            {
              type: 'tool_call',
              payload: {
                id: `edit-${spec.agentId}`,
                name: 'worktree_apply_patch',
                argumentsRaw: '{}',
                parsedArguments: {
                  findingId: isV1 ? 'vuln-0001' : 'vuln-0002',
                  files: [
                    isV1
                      ? {
                          path: 'dao/order.ts',
                          before: "return db.query('UPDATE coupons SET used = true WHERE id = $1', [couponId]);",
                          after: "return db.query('UPDATE coupons SET used = true WHERE id = $1 AND used = false', [couponId]);",
                        }
                      : {
                          path: 'services/refund.ts',
                          before: "return db.query('UPDATE coupons SET used = false WHERE id = $1', [couponId]);",
                          after: "return db.query('UPDATE coupons SET used = false WHERE id = $1 AND used = true', [couponId]);",
                        },
                  ],
                },
              },
              timestampMs: ts,
            },
            { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: ts },
          ];
        }
        return [
          {
            type: 'tool_call',
            payload: {
              id: `fin-${spec.agentId}`,
              name: 'agent_finish',
              argumentsRaw: '{}',
              parsedArguments: { summary: 'Applied patch in isolated worktree.' },
            },
            timestampMs: ts,
          },
          { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: ts },
        ];
      }

      // Independent blind reviewer
      const isV1 = spec.agentId.endsWith('vuln-0001');
      if (turn === 1 && isV1) {
        // Test SHA-256 mismatch rejection first
        return [
          {
            type: 'tool_call',
            payload: {
              id: 'rev-bad-sha',
              name: 'submit_patch_review',
              argumentsRaw: '{}',
              parsedArguments: {
                findingId: 'vuln-0001',
                diffSha256: 'deadbeef',
                decision: 'approve',
                reason: 'Trying stale hash',
                scope: 'markCouponUsed',
              },
            },
            timestampMs: ts,
          },
          { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: ts },
        ];
      }

      // Extract real SHA-256 from initial prompt text
      if (turn === 2 && isV1) {
        expect(input.role).toBe('tool_result');
        if (input.role === 'tool_result') {
          expect(input.content).toContain('diffSha256 mismatch');
        }
      }
      if (isV1) {
        const reviewDiff = store.loadPatchDiff('vuln-0001');
        expect(reviewDiff).toBeNull(); // not saved until review completes
      }
      const shaMatch =
        spec.agentId.endsWith('vuln-0001')
          ? input.role === 'tool_result'
            ? ((JSON.parse(input.content) as { error?: string }).error?.match(/expected "([0-9a-f]{64})"/)?.[1] ?? '')
            : ''
          : input.role === 'user'
            ? (input.content.match(/Diff SHA-256: ([0-9a-f]{64})/)?.[1] ?? '')
            : '';

      return [
        {
          type: 'tool_call',
          payload: {
            id: `rev-ok-${spec.agentId}`,
            name: 'submit_patch_review',
            argumentsRaw: '{}',
            parsedArguments: {
              findingId: isV1 ? 'vuln-0001' : 'vuln-0002',
              diffSha256: shaMatch,
              decision: isV1 ? 'approve' : 'withhold',
              reason: isV1
                ? 'Atomic WHERE used = false closes double redemption without breaking valid callers.'
                : 'Sibling caller refund compatibility unconfirmed.',
              scope: isV1 ? 'dao/order.ts:markCouponUsed' : 'services/refund.ts:restoreCoupon',
            },
          },
          timestampMs: ts,
        },
        { type: 'done', payload: { finishReason: 'tool_calls', text: '' }, timestampMs: ts },
      ];
    });

    const router = new ModelRouter(config, {
      harness_acp: mockPatchAndReview,
      harness_jsonrpc: mockPatchAndReview,
      'direct_api:anthropic': mockPatchAndReview,
      'direct_api:openai': mockPatchAndReview,
    });

    const coordinator = new AgentCoordinator(store);
    const summary = await runPatchAndBlindReviewStage({
      runId: 's4-patch-run',
      repoRoot: repo,
      config,
      router,
      runStore: store,
      coordinator,
      toolBus: new ToolBus(),
      units: [],
    });

    expect(summary.approved).toEqual(['vuln-0001']);
    expect(summary.withheld).toEqual(['vuln-0002']);
    expect(store.getFinding('vuln-0001')?.state).toBe('PatchApproved');
    expect(store.getFinding('vuln-0002')?.state).toBe('PatchWithheld');
    store.close();

    // CLI: shrike patch list
    const listProc = Bun.spawn(
      ['bun', 'run', resolve(REPO_ROOT, 'apps/cli/src/index.ts'), 'patch', 'list', 's4-patch-run', '--runs-dir', runsDir],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const listOut = await new Response(listProc.stdout).text();
    expect(await listProc.exited).toBe(0);
    expect(listOut).toContain('[APPROVE] vuln-0001');
    expect(listOut).toContain('[WITHHOLD] vuln-0002');

    // CLI: refuse to apply withheld patch
    const badApply = Bun.spawn(
      ['bun', 'run', resolve(REPO_ROOT, 'apps/cli/src/index.ts'), 'patch', 'apply', 's4-patch-run', 'vuln-0002', '--runs-dir', runsDir],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    expect(await badApply.exited).toBe(1);

    // CLI: dry-run & real apply for approved patch
    const dryApply = Bun.spawn(
      ['bun', 'run', resolve(REPO_ROOT, 'apps/cli/src/index.ts'), 'patch', 'apply', 's4-patch-run', 'vuln-0001', '--runs-dir', runsDir, '--dry-run'],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    expect(await dryApply.exited).toBe(0);

    const realApply = Bun.spawn(
      ['bun', 'run', resolve(REPO_ROOT, 'apps/cli/src/index.ts'), 'patch', 'apply', 's4-patch-run', 'vuln-0001', '--runs-dir', runsDir],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    expect(await realApply.exited).toBe(0);
    expect(readFileSync(join(repo, 'dao/order.ts'), 'utf8')).toContain('AND used = false');
  });
});

describe('Resume & BYOS Harness subprocess transport', () => {
  test('resumeAuditRun restores paused run, skips completed agents, and completes cleanly', async () => {
    const repo = await makeTempGitRepoFromFixture();
    const runsDir = makeTempDir('shrike-s4-res-');
    const { config } = loadConfig(EXAMPLE_CONFIG);
    const store = new RunStore(runsDir, 'paused-run-1');
    const now = new Date().toISOString();

    store.saveRunMetadata({
      runId: 'paused-run-1',
      targets: [repo],
      mode: 'deep',
      verifyMode: 'static-only',
      scopeMode: 'full',
      status: 'paused',
      pauseReason: 'budget_exceeded',
      createdAt: now,
      updatedAt: now,
    });
    store.saveAgentGraphSnapshot({
      agents: [
        { agentId: 'root', parentId: null, name: 'Root', role: 'auditor_deep', status: 'completed', updatedAt: now },
        { agentId: 'w1', parentId: 'root', name: 'Worker 1', role: 'auditor_deep', status: 'completed', updatedAt: now },
      ],
    });
    store.saveFinding({
      id: 'vuln-0001',
      title: 'Saved finding before pause',
      severity: 'high',
      category: 'race_condition',
      state: 'StaticConfirmed',
      confidence: 'medium',
      callChain: [
        {
          file: 'dao/order.ts',
          startLine: 5,
          endLine: 7,
          symbol: 'markCouponUsed',
          role: 'sink',
          snippet: "return db.query('UPDATE coupons SET used = true WHERE id = $1', [couponId]);",
        },
      ],
      rootCause: 'No atomic condition.',
      counterevidenceChecked: 'Verified.',
      preconditionsToVerify: [],
      businessImpact: 'Double spend.',
      remediationAdvice: 'Add WHERE used = false.',
      createdAt: now,
      updatedAt: now,
    });
    store.close();

    const router = new ModelRouter(config);
    const res = await resumeAuditRun({
      runId: 'paused-run-1',
      runsDir,
      config,
      router,
      verifyMode: 'static-only',
      enablePatch: false,
    });

    expect(res.skippedAgents).toBe(2);
    expect(res.meta.status).toBe('completed');
    expect(res.meta.pauseReason).toBeUndefined();
    expect(res.findings.length).toBe(1);
    expect(existsSync(join(res.runDir, 'report.md'))).toBe(true);
  });

  test('HarnessRuntime spawns real subprocess with readonly flags and parses JSON output', async () => {
    const binDir = makeTempDir('shrike-s4-bin-');
    const mockCli = join(binDir, 'mock-claude');
    writeFileSync(
      mockCli,
      `#!/usr/bin/env bun
const args = process.argv.slice(2);
console.log(JSON.stringify({
  result: "OK:" + args.join(" "),
  usage: { input_tokens: 12, output_tokens: 34 }
}));
`,
    );
    chmodSync(mockCli, 0o755);

    const provider = {
      runtime: 'harness_acp' as const,
      command: mockCli,
      policyZone: 'defensive_frontier' as const,
      billing: 'subscription' as const,
    };

    const plan = buildHarnessLaunchPlan(provider, {
      runId: 'r1',
      agentId: 'a1',
      role: 'auditor_deep',
      policyZone: 'defensive_frontier',
      effort: 'high',
      modelId: 'claude-opus-4.5',
      systemPrompt: 'sys',
      allowedTools: ['read_file', 'submit_finding'],
      workspacePath: binDir,
      workspaceMode: 'readonly',
    });
    expect(plan.readonlyEnforced).toBe(true);
    expect(plan.args).toContain('--disallowedTools');
    expect(plan.args).toContain('Edit,Write,Bash');

    const rt = new HarnessRuntime({ mock_claude: provider }, 'harness_acp');
    const session = await rt.spawnSession({
      providerId: 'mock_claude',
      runId: 'r1',
      agentId: 'a1',
      role: 'auditor_deep',
      policyZone: 'defensive_frontier',
      effort: 'high',
      modelId: 'claude-opus-4.5',
      systemPrompt: 'sys',
      allowedTools: ['read_file'],
      workspacePath: binDir,
      workspaceMode: 'readonly',
    });

    const events = [];
    for await (const ev of session.send({ role: 'user', content: 'audit please' })) {
      events.push(ev);
    }
    const textEv = events.find((e) => e.type === 'text_delta');
    expect(textEv && textEv.type === 'text_delta' ? textEv.payload.text : '').toContain('--permission-mode plan');
    const usageEv = events.find((e) => e.type === 'usage');
    expect(usageEv && usageEv.type === 'usage' ? usageEv.payload.outputTokens : 0).toBe(34);
  });
});
