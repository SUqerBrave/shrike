import type { ProxyEndpoint, SandboxExecResult, SandboxSession } from './types';

/**
 * DeferredSandboxSession (Strix pattern): starts bring-up in the background during
 * Stage 0-2 static analysis and blocks only when the first dynamic verification tool runs.
 * If no dynamic verification is needed, `teardown()` cancels/cleans up cleanly.
 */
export class DeferredSandboxSession implements SandboxSession {
  readonly id: string;
  readonly kind = 'deferred' as const;
  private readonly bringUp: Promise<SandboxSession>;
  private resolved: SandboxSession | null = null;
  private cancelled = false;
  private started = true;

  constructor(id: string, factory: () => Promise<SandboxSession>) {
    this.id = id;
    this.bringUp = factory().then((session) => {
      this.resolved = session;
      return session;
    });
    // Prevent unhandled rejection if caller never resolves (e.g. static-only early exit)
    this.bringUp.catch(() => {});
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isResolved(): boolean {
    return this.resolved !== null;
  }

  get resolvedKind(): 'docker' | 'local_harness' | undefined {
    if (!this.resolved) return undefined;
    if (this.resolved.kind === 'docker' || this.resolved.kind === 'local_harness') {
      return this.resolved.kind;
    }
    return undefined;
  }

  async resolve(): Promise<SandboxSession> {
    if (this.cancelled) {
      throw new Error(`DeferredSandboxSession "${this.id}" was already torn down`);
    }
    if (this.resolved) return this.resolved;
    const session = await this.bringUp;
    if (this.cancelled) {
      await session.teardown();
      throw new Error(`DeferredSandboxSession "${this.id}" was torn down while starting`);
    }
    return session;
  }

  async exec(
    cmd: string,
    opts?: { workdir?: string; timeoutSec?: number },
  ): Promise<SandboxExecResult> {
    const session = await this.resolve();
    return session.exec(cmd, opts);
  }

  async getProxyEndpoint(): Promise<ProxyEndpoint | null> {
    const session = await this.resolve();
    return session.getProxyEndpoint();
  }

  async teardown(): Promise<void> {
    this.cancelled = true;
    try {
      const session = this.resolved ?? (await this.bringUp);
      await session.teardown();
    } catch {
      // Best-effort cleanup if bring-up itself failed
    }
  }
}
