import { join } from 'node:path';
import type { ToolBus } from '@shrike/mcp-server';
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
import type { AuditUnit, ShrikeConfig } from '@shrike/schema';
import type { RunStore } from '@shrike/store';
import type { AgentCoordinator } from './coordinator';
import type { ShrikeEventBus } from './events';
import type { RunControl } from './run-control';
import { cleanupVerificationCaches, runDynamicVerificationStage } from './verifier';

export interface RunVerifyStageOptions {
  readonly runId: string;
  readonly repoRoot: string;
  readonly verifyMode: 'auto' | 'dynamic' | 'static-only';
  readonly auditComplete: boolean;
  readonly config: ShrikeConfig;
  readonly router: ModelRouter;
  readonly runStore: RunStore;
  readonly coordinator: AgentCoordinator;
  readonly toolBus: ToolBus;
  readonly units: readonly AuditUnit[];
  readonly control: RunControl;
  readonly eventBus: ShrikeEventBus;
  readonly liveTargetUrl?: string;
  readonly sandboxFactory?: () => Promise<SandboxSession>;
  readonly targetBootRunner?: (opts: { runId: string; bootRoot: string }) => Promise<TargetContainerSession>;
  readonly sandboxPrefix?: string;
}

export async function runVerifyStage(opts: RunVerifyStageOptions): Promise<void> {
  if (opts.verifyMode === 'static-only') {
    for (const f of opts.runStore.listFindings()) {
      if (f.state === 'StaticConfirmed') {
        opts.runStore.saveFinding({
          ...f,
          state: 'StaticOnlyConfirmed',
          updatedAt: new Date().toISOString(),
        });
      }
    }
    return;
  }

  if (!opts.auditComplete) return;

  const verifyCandidates = opts.runStore
    .listFindings()
    .filter(
      (f) =>
        f.state === 'StaticConfirmed' ||
        f.state === 'QueuedForPoC' ||
        f.state === 'NeedsConfirmation',
    );
  if (verifyCandidates.length === 0) {
    opts.eventBus.emit({
      runId: opts.runId,
      type: 'stage:changed',
      stage: 'verify',
      detail: 'No candidate findings require dynamic verification; skipping target container boot',
    });
    return;
  }

  const factory =
    opts.sandboxFactory ??
    (() =>
      DockerSandboxSession.start({
        runId: opts.runId,
        repoRoot: opts.repoRoot,
        workDir: join(opts.runStore.runDir, 'verifications'),
        config: opts.config.sandbox,
      }));
  const deferredSandbox = new DeferredSandboxSession(`${opts.sandboxPrefix ?? 'sb'}-${opts.runId}`, factory);
  let bootedTarget: TargetContainerSession | null = null;

  try {
    opts.eventBus.emit({
      runId: opts.runId,
      type: 'stage:changed',
      stage: 'verify',
      detail: `Running dynamic PoC verification in sandbox (${verifyCandidates.length} candidate(s))`,
    });
    const selectedMode = selectVerificationMode({
      targetUrl: opts.liveTargetUrl,
      repoRoot: opts.repoRoot,
      preferredStrategy: opts.config.sandbox.preferredDynamicStrategy,
      dockerAvailable: Boolean(opts.targetBootRunner) || Bun.which('docker') !== null,
    });
    let effectiveMode = selectedMode;
    let effectiveTargetUrl = opts.liveTargetUrl;
    const canBootTarget =
      !effectiveTargetUrl &&
      selectedMode === 'container_boot' &&
      (Boolean(opts.targetBootRunner) ||
        (!opts.sandboxFactory && Boolean(detectTargetBootManifest(opts.repoRoot))));
    if (canBootTarget) {
      opts.eventBus.emit({
        runId: opts.runId,
        type: 'stage:changed',
        stage: 'verify',
        detail: `Booting target container from ${opts.repoRoot}`,
      });
      try {
        const bootFn = opts.targetBootRunner ?? TargetContainerRunner.start;
        bootedTarget = await bootFn({
          runId: opts.runId,
          bootRoot: opts.repoRoot,
        });
        effectiveTargetUrl = bootedTarget.sandboxUrl;
        opts.eventBus.emit({
          runId: opts.runId,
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
        opts.eventBus.emit({
          runId: opts.runId,
          type: 'stage:changed',
          stage: 'verify',
          detail: `Target container boot failed (${shortErr}); falling back to in-sandbox harness_test`,
        });
        opts.runStore.recordCoverage({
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
      runId: opts.runId,
      repoRoot: opts.repoRoot,
      config: opts.config,
      router: opts.router,
      runStore: opts.runStore,
      coordinator: opts.coordinator,
      toolBus: opts.toolBus,
      units: [...opts.units],
      control: opts.control,
      sandboxSession: deferredSandbox,
      sandboxFactory: factory,
      concurrency: opts.config.dispatch.maxConcurrentVerifiers,
      mode: effectiveMode,
      targetBaseUrl: effectiveTargetUrl,
      eventBus: opts.eventBus,
    });
  } finally {
    try {
      await deferredSandbox.teardown();
    } finally {
      try {
        await bootedTarget?.teardown();
      } finally {
        cleanupVerificationCaches(join(opts.runStore.runDir, 'verifications'), opts.runId);
      }
    }
  }
}
