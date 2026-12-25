import type { SandboxConfig } from '@shrike/schema';

export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface ProxyEndpoint {
  readonly proxyUrl: string;
  readonly controlUrl: string;
}

export interface SandboxSpec {
  readonly runId: string;
  readonly repoRoot: string;
  readonly workDir: string;
  readonly config: SandboxConfig;
  readonly extraNetwork?: string;
}

export interface SandboxSession {
  readonly id: string;
  readonly kind: 'docker' | 'local_harness' | 'deferred';
  exec(cmd: string, opts?: { workdir?: string; timeoutSec?: number }): Promise<SandboxExecResult>;
  getProxyEndpoint(): Promise<ProxyEndpoint | null>;
  teardown(): Promise<void>;
}

export class SandboxProtocolMismatchError extends Error {
  readonly image: string;
  readonly expected: string;
  readonly actual: string | null;

  constructor(image: string, expected: string, actual: string | null) {
    super(
      `Sandbox image "${image}" protocol mismatch: expected LABEL shrike.sandbox-protocol="${expected}", got "${actual ?? '(missing)'}". Rebuild or pull the matching sandbox image.`,
    );
    this.name = 'SandboxProtocolMismatchError';
    this.image = image;
    this.expected = expected;
    this.actual = actual;
  }
}
