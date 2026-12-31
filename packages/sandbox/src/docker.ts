import { resolve } from 'node:path';
import {
  SandboxProtocolMismatchError,
  type ProxyEndpoint,
  type SandboxExecResult,
  type SandboxSession,
  type SandboxSpec,
} from './types';

export function wrapExecWithTimeout(cmd: string, timeoutSec: number): string[] {
  const safeTimeout = Math.max(1, Math.ceil(timeoutSec) + 1);
  const bootstrapped = `[ -f /tmp/shrike-proxy.env ] && . /tmp/shrike-proxy.env; ${cmd}`;
  return ['timeout', '-k', '5', String(safeTimeout), 'sh', '-lc', bootstrapped];
}

export function buildDockerCreateArgs(spec: SandboxSpec): string[] {
  const { config } = spec;
  const image = config.enableBrowser && config.browserImage ? config.browserImage : config.image;
  const args: string[] = [
    'run',
    '-d',
    '--rm',
    '--init',
    '--label',
    `shrike.run-id=${spec.runId}`,
    '--add-host',
    'host.docker.internal:host-gateway',
  ];

  // Log rotation prevents runaway stdout from filling host disk
  const logMaxSize = config.resources.logMaxSize ?? '50m';
  const logMaxFile = config.resources.logMaxFile ?? 3;
  args.push(
    '--log-driver',
    'json-file',
    '--log-opt',
    `max-size=${logMaxSize}`,
    '--log-opt',
    `max-file=${logMaxFile}`,
  );

  // Resource limits
  if (config.resources.memLimit) args.push('--memory', config.resources.memLimit);
  if (config.resources.cpus) args.push('--cpus', String(config.resources.cpus));
  if (config.resources.pidsLimit) args.push('--pids-limit', String(config.resources.pidsLimit));
  if (config.resources.shmSize) args.push('--shm-size', config.resources.shmSize);

  // Read-only target repo mount (Shannon pattern) + writable isolated work dir
  const roFlag = config.mountSourceReadOnly ? 'ro' : 'rw';
  args.push(
    '-v',
    `${resolve(spec.repoRoot)}:/workspace/repo:${roFlag}`,
    '-v',
    `${resolve(spec.workDir)}:/workspace/work:rw`,
  );

  // Host UID/GID mapping on Linux
  if (process.platform === 'linux' && typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    args.push('-e', `SHRIKE_HOST_UID=${process.getuid()}`);
    args.push('-e', `SHRIKE_HOST_GID=${process.getgid()}`);
  }

  if (spec.extraNetwork) {
    args.push('--network', spec.extraNetwork);
  } else if (config.proxy.enabled) {
    args.push('-p', `127.0.0.1::${config.proxy.controlPort}`);
    args.push('-p', `127.0.0.1::${config.proxy.listenPort}`);
  }

  if (!config.proxy.enabled) {
    args.push('-e', 'SHRIKE_DISABLE_PROXY=1');
  }

  args.push(image, 'tail', '-f', '/dev/null');
  return args;
}

export async function verifyImageProtocolLabel(image: string, requiredLabel: string): Promise<void> {
  const proc = Bun.spawn(
    ['docker', 'image', 'inspect', '--format', '{{index .Config.Labels "shrike.sandbox-protocol"}}', image],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`Failed to inspect sandbox image "${image}": ${stderr.trim() || `exit ${code}`}`);
  }
  const actual = stdout.trim() || null;
  if (actual !== requiredLabel) {
    throw new SandboxProtocolMismatchError(image, requiredLabel, actual);
  }
}

export class DockerSandboxSession implements SandboxSession {
  readonly id: string;
  readonly kind = 'docker' as const;
  private readonly containerId: string;
  private readonly controlPort: number;
  private readonly proxyPort: number;
  private readonly proxyEnabled: boolean;
  private readonly defaultTimeoutSec: number;

  private constructor(opts: {
    containerId: string;
    controlPort: number;
    proxyPort: number;
    proxyEnabled: boolean;
    defaultTimeoutSec: number;
  }) {
    this.id = opts.containerId.slice(0, 12);
    this.containerId = opts.containerId;
    this.controlPort = opts.controlPort;
    this.proxyPort = opts.proxyPort;
    this.proxyEnabled = opts.proxyEnabled;
    this.defaultTimeoutSec = opts.defaultTimeoutSec;
  }

  static async start(spec: SandboxSpec): Promise<DockerSandboxSession> {
    const image =
      spec.config.enableBrowser && spec.config.browserImage
        ? spec.config.browserImage
        : spec.config.image;
    await verifyImageProtocolLabel(image, spec.config.requiredProtocolLabel);

    const createArgs = buildDockerCreateArgs(spec);
    const proc = Bun.spawn(['docker', ...createArgs], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(`docker run failed (exit ${code}): ${stderr.trim()}`);
    }
    const containerId = stdout.trim();
    return new DockerSandboxSession({
      containerId,
      controlPort: spec.config.proxy.controlPort,
      proxyPort: spec.config.proxy.listenPort,
      proxyEnabled: spec.config.proxy.enabled,
      defaultTimeoutSec: spec.config.timeoutSec,
    });
  }

  async exec(
    cmd: string,
    opts?: { workdir?: string; timeoutSec?: number },
  ): Promise<SandboxExecResult> {
    const workdir = opts?.workdir ?? '/workspace/work';
    const timeoutSec = opts?.timeoutSec ?? this.defaultTimeoutSec;
    const wrapped = wrapExecWithTimeout(cmd, timeoutSec);
    const proc = Bun.spawn(['docker', 'exec', '-w', workdir, this.containerId, ...wrapped], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      exitCode: code,
      stdout,
      stderr,
      timedOut: code === 124 || code === 137,
    };
  }

  async getProxyEndpoint(): Promise<ProxyEndpoint | null> {
    if (!this.proxyEnabled) return null;
    const inspectPort = async (containerPort: number): Promise<string> => {
      const proc = Bun.spawn(['docker', 'port', this.containerId, `${containerPort}/tcp`], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      const line = stdout.split('\n').map((s) => s.trim()).find(Boolean);
      if (!line) throw new Error(`Exposed port ${containerPort} not mapped on container ${this.id}`);
      return `http://${line}`;
    };
    const [proxyUrl, controlUrl] = await Promise.all([
      inspectPort(this.proxyPort),
      inspectPort(this.controlPort),
    ]);
    return { proxyUrl, controlUrl };
  }

  async teardown(): Promise<void> {
    try {
      const proc = Bun.spawn(['docker', 'rm', '-f', this.containerId], {
        stdout: 'ignore',
        stderr: 'ignore',
      });
      await proc.exited;
    } catch {
      // Best-effort cleanup
    }
  }
}
