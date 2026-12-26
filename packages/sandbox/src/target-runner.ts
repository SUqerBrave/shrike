import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type TargetBootKind = 'compose' | 'dockerfile';

export interface TargetContainerSession {
  readonly id: string;
  readonly kind: TargetBootKind;
  readonly bootRoot: string;
  readonly hostUrl: string;
  readonly sandboxUrl: string;
  teardown(): Promise<void>;
}

export interface TargetContainerStartOptions {
  readonly runId: string;
  readonly bootRoot: string;
  readonly healthPath?: string;
  readonly timeoutSec?: number;
}

const SKIP_DB_CONTAINER_PORTS = new Set([5432, 3306, 6379, 27017, 11211, 5672, 9200]);

export function detectTargetBootManifest(rootDir: string): TargetBootKind | null {
  const abs = resolve(rootDir);
  if (
    existsSync(join(abs, 'docker-compose.yml')) ||
    existsSync(join(abs, 'docker-compose.yaml')) ||
    existsSync(join(abs, 'compose.yml')) ||
    existsSync(join(abs, 'compose.yaml'))
  ) {
    return 'compose';
  }
  if (existsSync(join(abs, 'Dockerfile'))) {
    return 'dockerfile';
  }
  return null;
}

export function rewriteTargetUrlForSandbox(
  url: string,
  sandboxKind?: 'docker' | 'local_harness' | 'deferred',
): string {
  if (sandboxKind === 'local_harness') return url;
  try {
    const parsed = new URL(url);
    const h = parsed.hostname.toLowerCase();
    if (h === '127.0.0.1' || h === 'localhost' || h === '0.0.0.0' || h === '::1') {
      parsed.hostname = 'host.docker.internal';
      // Drop trailing slash only if original didn't have one and path is '/'
      const out = parsed.toString();
      if (!url.endsWith('/') && out.endsWith('/') && parsed.pathname === '/' && !parsed.search) {
        return out.slice(0, -1);
      }
      return out;
    }
    return url;
  } catch {
    return url;
  }
}

export function parseDockerPortLines(stdout: string): Array<{ containerPort: number; hostPort: number }> {
  const results: Array<{ containerPort: number; hostPort: number }> = [];
  const seen = new Set<number>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.includes('->')) continue;
    const match = line.match(/^(\d+)\/tcp\s*->\s*.+:(\d+)$/);
    if (!match) continue;
    const containerPort = Number(match[1]);
    const hostPort = Number(match[2]);
    if (!Number.isFinite(hostPort) || hostPort <= 0 || seen.has(hostPort)) continue;
    seen.add(hostPort);
    results.push({ containerPort, hostPort });
  }
  return results;
}

async function execCapture(
  cmd: string[],
  opts?: { cwd?: string },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd: opts?.cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function waitForHttpPort(
  candidates: Array<{ containerPort: number; hostPort: number }>,
  healthPath: string | undefined,
  timeoutSec: number,
): Promise<string> {
  const ordered = [...candidates].sort((a, b) => {
    const aDb = SKIP_DB_CONTAINER_PORTS.has(a.containerPort) ? 1 : 0;
    const bDb = SKIP_DB_CONTAINER_PORTS.has(b.containerPort) ? 1 : 0;
    if (aDb !== bDb) return aDb - bDb;
    return a.containerPort - b.containerPort;
  });

  const paths = healthPath && healthPath !== '/' ? [healthPath, '/'] : ['/'];
  const deadline = Date.now() + timeoutSec * 1000;
  let lastErr = 'no response';

  while (Date.now() < deadline) {
    for (const c of ordered) {
      if (SKIP_DB_CONTAINER_PORTS.has(c.containerPort) && ordered.length > 1) continue;
      for (const p of paths) {
        const url = `http://127.0.0.1:${c.hostPort}${p.startsWith('/') ? p : `/${p}`}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
          const res = await fetch(url, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
          });
          if (res.status < 500) {
            return `http://127.0.0.1:${c.hostPort}`;
          }
          lastErr = `${url} -> HTTP ${res.status}`;
        } catch (err) {
          lastErr = `${url} -> ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          clearTimeout(timer);
        }
      }
    }
    await Bun.sleep(500);
  }

  throw new Error(`Target container did not become HTTP-ready within ${timeoutSec}s (last: ${lastErr})`);
}

function sanitizeProjectName(runId: string): string {
  const clean = runId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-16);
  const rand = Math.random().toString(36).slice(2, 6);
  return `shriketgt${clean}${rand}`;
}

export class TargetContainerRunner {
  static async start(opts: TargetContainerStartOptions): Promise<TargetContainerSession> {
    const bootRoot = resolve(opts.bootRoot);
    const kind = detectTargetBootManifest(bootRoot);
    if (!kind) {
      throw new Error(`No docker-compose.yml or Dockerfile found in "${bootRoot}"`);
    }
    const timeoutSec = opts.timeoutSec ?? 120;
    const projectName = sanitizeProjectName(opts.runId);

    if (kind === 'compose') {
      const upRes = await execCapture(
        ['docker', 'compose', '-p', projectName, 'up', '-d', '--build'],
        { cwd: bootRoot },
      );
      if (upRes.exitCode !== 0) {
        await execCapture(['docker', 'compose', '-p', projectName, 'down', '-v', '--remove-orphans'], {
          cwd: bootRoot,
        }).catch(() => {});
        throw new Error(
          `docker compose up failed in "${bootRoot}" (exit ${upRes.exitCode}): ${upRes.stderr.trim() || upRes.stdout.trim()}`,
        );
      }

      const teardown = async () => {
        try {
          await execCapture(
            ['docker', 'compose', '-p', projectName, 'down', '-v', '--remove-orphans'],
            { cwd: bootRoot },
          );
        } catch {
          // Best-effort cleanup
        }
      };

      try {
        const psRes = await execCapture(['docker', 'compose', '-p', projectName, 'ps', '-q'], {
          cwd: bootRoot,
        });
        const cids = psRes.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
        const candidates: Array<{ containerPort: number; hostPort: number }> = [];
        for (const cid of cids) {
          const portRes = await execCapture(['docker', 'port', cid]);
          candidates.push(...parseDockerPortLines(portRes.stdout));
        }
        if (candidates.length === 0) {
          throw new Error(
            `docker compose project "${projectName}" started without any published host ports`,
          );
        }
        const hostUrl = await waitForHttpPort(candidates, opts.healthPath, timeoutSec);
        return {
          id: projectName,
          kind: 'compose',
          bootRoot,
          hostUrl,
          sandboxUrl: rewriteTargetUrlForSandbox(hostUrl, 'docker'),
          teardown,
        };
      } catch (err) {
        await teardown();
        throw err;
      }
    }

    // Dockerfile mode
    const imageTag = `${projectName}:tmp`;
    const buildRes = await execCapture(['docker', 'build', '-t', imageTag, bootRoot]);
    if (buildRes.exitCode !== 0) {
      throw new Error(
        `docker build failed in "${bootRoot}" (exit ${buildRes.exitCode}): ${buildRes.stderr.trim() || buildRes.stdout.trim()}`,
      );
    }

    const runRes = await execCapture([
      'docker',
      'run',
      '-d',
      '--init',
      '-P',
      '--name',
      projectName,
      '--label',
      `shrike.target-run=${opts.runId}`,
      imageTag,
    ]);
    if (runRes.exitCode !== 0) {
      await execCapture(['docker', 'rmi', '-f', imageTag]).catch(() => {});
      throw new Error(
        `docker run failed for "${imageTag}" (exit ${runRes.exitCode}): ${runRes.stderr.trim() || runRes.stdout.trim()}`,
      );
    }

    const teardown = async () => {
      try {
        await execCapture(['docker', 'rm', '-f', projectName]);
      } catch {
        // ignore
      }
      try {
        await execCapture(['docker', 'rmi', '-f', imageTag]);
      } catch {
        // ignore
      }
    };

    try {
      const portRes = await execCapture(['docker', 'port', projectName]);
      const candidates = parseDockerPortLines(portRes.stdout);
      if (candidates.length === 0) {
        throw new Error(
          `Target container "${projectName}" exposed no published ports (ensure Dockerfile has EXPOSE)`,
        );
      }
      const hostUrl = await waitForHttpPort(candidates, opts.healthPath, timeoutSec);
      return {
        id: projectName,
        kind: 'dockerfile',
        bootRoot,
        hostUrl,
        sandboxUrl: rewriteTargetUrlForSandbox(hostUrl, 'docker'),
        teardown,
      };
    } catch (err) {
      await teardown();
      throw err;
    }
  }
}
