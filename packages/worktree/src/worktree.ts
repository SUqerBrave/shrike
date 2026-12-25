import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export interface PatchEdit {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

export interface WorktreeCheckResult {
  readonly command: string;
  readonly status: 'passed' | 'failed' | 'not_run';
  readonly detail?: string;
}

export interface ExportedDiff {
  readonly diff: string;
  readonly sha256: string;
}

async function execCmd(
  cmd: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function isGitRepo(dir: string): Promise<boolean> {
  const res = await execCmd(['git', 'rev-parse', '--is-inside-work-tree'], dir);
  return res.code === 0 && res.stdout.trim() === 'true';
}

function resolveSafeWorktreePath(worktreeDir: string, relPath: string): string {
  if (!relPath || relPath.startsWith('/') || relPath.includes('..')) {
    throw new Error(`Unsafe relative patch path rejected: "${relPath}"`);
  }
  const absRoot = resolve(worktreeDir);
  const absTarget = resolve(absRoot, relPath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${sep}`)) {
    throw new Error(`Patch path escapes worktree root: "${relPath}"`);
  }
  return absTarget;
}

export function sha256Hex(content: string): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(content);
  return hasher.digest('hex');
}

export class WorktreeSession {
  readonly repoRoot: string;
  readonly worktreeDir: string;
  readonly findingId: string;
  readonly backedByGitWorktree: boolean;
  private cleaned = false;

  private constructor(opts: {
    repoRoot: string;
    worktreeDir: string;
    findingId: string;
    backedByGitWorktree: boolean;
  }) {
    this.repoRoot = opts.repoRoot;
    this.worktreeDir = opts.worktreeDir;
    this.findingId = opts.findingId;
    this.backedByGitWorktree = opts.backedByGitWorktree;
  }

  static async create(opts: {
    repoRoot: string;
    worktreeBaseDir: string;
    findingId: string;
  }): Promise<WorktreeSession> {
    const absRepo = resolve(opts.repoRoot);
    const absBase = resolve(opts.worktreeBaseDir);
    mkdirSync(absBase, { recursive: true });
    const wtDir = join(absBase, `wt-${opts.findingId}-${Date.now()}`);

    const gitAvailable = await isGitRepo(absRepo);
    if (gitAvailable) {
      const addRes = await execCmd(['git', 'worktree', 'add', '--detach', wtDir, 'HEAD'], absRepo);
      if (addRes.code !== 0) {
        throw new Error(`git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
      }
      return new WorktreeSession({
        repoRoot: absRepo,
        worktreeDir: wtDir,
        findingId: opts.findingId,
        backedByGitWorktree: true,
      });
    }

    // Fallback for non-git source directories: copy into isolated temp dir and init baseline git repo
    mkdirSync(wtDir, { recursive: true });
    cpSync(absRepo, wtDir, {
      recursive: true,
      filter: (src) => !src.includes(`${sep}node_modules`) && !src.includes(`${sep}.git`) && !src.includes(`${sep}.shrike`),
    });
    await execCmd(['git', 'init'], wtDir);
    await execCmd(['git', 'add', '.'], wtDir);
    await execCmd(
      ['git', '-c', 'user.name=shrike', '-c', 'user.email=shrike@local', 'commit', '-m', 'baseline', '--allow-empty'],
      wtDir,
    );
    return new WorktreeSession({
      repoRoot: absRepo,
      worktreeDir: wtDir,
      findingId: opts.findingId,
      backedByGitWorktree: false,
    });
  }

  applyEdits(edits: readonly PatchEdit[]): { applied: string[] } {
    if (edits.length === 0) {
      throw new Error('No edits provided');
    }
    // Validate all edits character-for-character before mutating any file
    const resolvedPlans: Array<{ absPath: string; relPath: string; nextContent: string }> = [];
    for (const edit of edits) {
      const absPath = resolveSafeWorktreePath(this.worktreeDir, edit.path);
      if (!existsSync(absPath)) {
        if (edit.before === '') {
          resolvedPlans.push({ absPath, relPath: edit.path, nextContent: edit.after });
          continue;
        }
        throw new Error(`Target file not found in worktree: "${edit.path}"`);
      }
      const current = readFileSync(absPath, 'utf8');
      if (!edit.before) {
        throw new Error(`"before" snippet cannot be empty when editing existing file "${edit.path}"`);
      }
      const firstIdx = current.indexOf(edit.before);
      if (firstIdx < 0) {
        throw new Error(`"before" snippet did not match "${edit.path}" character-for-character`);
      }
      if (current.indexOf(edit.before, firstIdx + 1) >= 0) {
        throw new Error(`"before" snippet matched multiple locations in "${edit.path}"; provide more context`);
      }
      const nextContent =
        current.slice(0, firstIdx) + edit.after + current.slice(firstIdx + edit.before.length);
      resolvedPlans.push({ absPath, relPath: edit.path, nextContent });
    }

    const applied: string[] = [];
    for (const plan of resolvedPlans) {
      mkdirSync(dirname(plan.absPath), { recursive: true });
      writeFileSync(plan.absPath, plan.nextContent, 'utf8');
      applied.push(plan.relPath);
    }
    return { applied };
  }

  async exportDiff(): Promise<ExportedDiff> {
    await execCmd(['git', 'add', '-N', '.'], this.worktreeDir);
    const res = await execCmd(['git', 'diff', '--no-color'], this.worktreeDir);
    if (res.code !== 0) {
      throw new Error(`git diff failed: ${res.stderr.trim()}`);
    }
    const diff = res.stdout;
    return { diff, sha256: sha256Hex(diff) };
  }

  async runChecks(commands?: readonly string[]): Promise<WorktreeCheckResult[]> {
    const cmds = commands && commands.length > 0 ? [...commands] : this.detectDefaultChecks();
    if (cmds.length === 0) {
      return [
        {
          command: '(auto-detect)',
          status: 'not_run',
          detail: 'No repository check scripts detected (package.json / Cargo.toml / pyproject.toml).',
        },
      ];
    }

    const results: WorktreeCheckResult[] = [];
    for (const cmd of cmds) {
      const res = await execCmd(['sh', '-lc', cmd], this.worktreeDir);
      const output = `${res.stdout}\n${res.stderr}`.trim().slice(0, 1000);
      results.push({
        command: cmd,
        status: res.code === 0 ? 'passed' : 'failed',
        detail: output || `exit ${res.code}`,
      });
    }
    return results;
  }

  private detectDefaultChecks(): string[] {
    const cmds: string[] = [];
    const pkgPath = join(this.worktreeDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
        if (pkg.scripts?.typecheck) cmds.push('bun run typecheck');
        if (pkg.scripts?.test) cmds.push('bun test');
      } catch {
        // Ignore invalid package.json
      }
    } else if (existsSync(join(this.worktreeDir, 'Cargo.toml'))) {
      cmds.push('cargo test --offline');
    } else if (existsSync(join(this.worktreeDir, 'pyproject.toml'))) {
      cmds.push('pytest');
    }
    return cmds;
  }

  async cleanup(): Promise<void> {
    if (this.cleaned) return;
    this.cleaned = true;
    try {
      if (this.backedByGitWorktree) {
        await execCmd(['git', 'worktree', 'remove', '--force', this.worktreeDir], this.repoRoot);
      }
    } catch {
      // Fall through to rmSync
    }
    if (existsSync(this.worktreeDir)) {
      rmSync(this.worktreeDir, { recursive: true, force: true });
    }
  }
}

export async function applyDiffToRepo(opts: {
  repoRoot: string;
  diffPath: string;
  dryRun?: boolean;
}): Promise<{ ok: boolean; detail: string }> {
  const absRepo = resolve(opts.repoRoot);
  const absDiff = resolve(opts.diffPath);
  if (!existsSync(absDiff)) {
    return { ok: false, detail: `Diff file not found: ${absDiff}` };
  }

  const check = await execCmd(['git', 'apply', '--check', absDiff], absRepo);
  if (check.code !== 0) {
    return {
      ok: false,
      detail: `git apply --check failed: ${check.stderr.trim() || check.stdout.trim()}`,
    };
  }

  if (opts.dryRun) {
    return { ok: true, detail: `Dry-run check passed for ${absDiff}` };
  }

  const apply = await execCmd(['git', 'apply', absDiff], absRepo);
  if (apply.code !== 0) {
    return {
      ok: false,
      detail: `git apply failed: ${apply.stderr.trim() || apply.stdout.trim()}`,
    };
  }
  return { ok: true, detail: `Applied patch ${absDiff} to ${absRepo}` };
}
