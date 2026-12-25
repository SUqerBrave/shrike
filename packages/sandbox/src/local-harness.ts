import { existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { findNativeBinary } from '@shrike/native';
import { ShrikeProxyClient } from './proxy-client';
import type { ProxyEndpoint, SandboxExecResult, SandboxSession } from './types';

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * LocalHarnessSession: lightweight isolated working-directory session with an optional
 * native Rust `shrike-proxy` sidecar. Used for `harness_test` mode and offline verification tests.
 */
export class LocalHarnessSession implements SandboxSession {
  readonly id: string;
  readonly kind = 'local_harness' as const;
  readonly workDir: string;
  private proxyProc: ReturnType<typeof Bun.spawn> | null = null;
  private endpoint: ProxyEndpoint | null = null;

  private constructor(id: string, workDir: string) {
    this.id = id;
    this.workDir = workDir;
  }

  static async start(opts: {
    id: string;
    workDir: string;
    startProxy?: boolean;
  }): Promise<LocalHarnessSession> {
    if (!existsSync(opts.workDir)) {
      mkdirSync(opts.workDir, { recursive: true });
    }
    const session = new LocalHarnessSession(opts.id, opts.workDir);

    if (opts.startProxy) {
      const bin = findNativeBinary('shrike-proxy');
      if (!bin) {
        throw new Error('shrike-proxy binary not found. Run "cargo build --workspace --offline" first.');
      }
      const proxyPort = await allocateFreePort();
      const controlPort = await allocateFreePort();
      session.proxyProc = Bun.spawn(
        [
          bin,
          '--listen',
          `127.0.0.1:${proxyPort}`,
          '--control',
          `127.0.0.1:${controlPort}`,
        ],
        { stdout: 'ignore', stderr: 'ignore' },
      );
      session.endpoint = {
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        controlUrl: `http://127.0.0.1:${controlPort}`,
      };
      const client = new ShrikeProxyClient(session.endpoint.controlUrl);
      await client.waitUntilReady(5000);
    }

    return session;
  }

  async exec(
    cmd: string,
    opts?: { workdir?: string; timeoutSec?: number },
  ): Promise<SandboxExecResult> {
    const cwd = opts?.workdir ?? this.workDir;
    const timeoutMs = (opts?.timeoutSec ?? 60) * 1000;
    const env: Record<string, string | undefined> = { ...process.env };
    if (this.endpoint) {
      env.http_proxy = this.endpoint.proxyUrl;
      env.https_proxy = this.endpoint.proxyUrl;
      env.NO_PROXY = 'localhost,127.0.0.1';
    }
    const proc = Bun.spawn(['sh', '-lc', cmd], {
      cwd,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode: code, stdout, stderr, timedOut };
    } finally {
      clearTimeout(timer);
    }
  }

  async getProxyEndpoint(): Promise<ProxyEndpoint | null> {
    return this.endpoint;
  }

  async teardown(): Promise<void> {
    if (this.proxyProc) {
      try {
        this.proxyProc.kill();
        await this.proxyProc.exited;
      } catch {
        // Best-effort cleanup
      }
      this.proxyProc = null;
    }
  }
}
