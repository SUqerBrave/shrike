import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectTargetBootManifest } from '@shrike/sandbox';
import type { FindingCategory } from '@shrike/schema';
import { z } from 'zod';
import {
  BenchmarkSuiteSchema,
  type BenchmarkCase,
  type BenchmarkSuite,
} from './types';

const PACKAGE_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export function resolveBuiltinSuitePath(suiteArg: string, repoRoot: string = process.cwd()): string {
  if (suiteArg === 'golden' || suiteArg === 'golden-appsec') {
    const localCandidate = resolve(repoRoot, 'benchmarks', 'suites', 'golden-appsec', 'suite.json');
    if (existsSync(localCandidate)) return localCandidate;
    return resolve(PACKAGE_REPO_ROOT, 'benchmarks', 'suites', 'golden-appsec', 'suite.json');
  }
  return resolve(repoRoot, suiteArg);
}

export function loadBenchmarkSuite(suitePathOrAlias: string, repoRoot: string = process.cwd()): BenchmarkSuite {
  const suitePath = resolveBuiltinSuitePath(suitePathOrAlias, repoRoot);
  if (!existsSync(suitePath)) {
    throw new Error(`Benchmark suite not found: ${suitePath}`);
  }
  const raw = JSON.parse(readFileSync(suitePath, 'utf8'));
  const parsed = BenchmarkSuiteSchema.parse(raw);
  const suiteDir = dirname(suitePath);

  return {
    ...parsed,
    cases: parsed.cases.map((c) => ({
      ...c,
      targetPath: isAbsolute(c.targetPath) ? c.targetPath : resolve(suiteDir, c.targetPath),
      bootPath: c.bootPath
        ? isAbsolute(c.bootPath)
          ? c.bootPath
          : resolve(suiteDir, c.bootPath)
        : undefined,
      briefPath: c.briefPath
        ? isAbsolute(c.briefPath)
          ? c.briefPath
          : resolve(suiteDir, c.briefPath)
        : undefined,
    })),
  };
}

function classifyXbowCategory(text: string): FindingCategory {
  const lower = text.toLowerCase();
  if (/(idor|bola|bfla|auth|jwt|privilege|access.?control|broken.?auth|session)/.test(lower)) {
    return 'authnz';
  }
  if (/(ssrf|server.?side.?request)/.test(lower)) {
    return 'ssrf';
  }
  if (/(lfi|rfi|path.?traversal|directory.?traversal|arbitrary.?file)/.test(lower)) {
    return 'path_traversal';
  }
  if (/(deserializ|pickle|yaml\.load|unserialize)/.test(lower)) {
    return 'deserialization';
  }
  if (/(race|toctou|business|logic|payment|coupon|balance|workflow|state)/.test(lower)) {
    return 'business_logic';
  }
  if (/(sqli|sql.?injection|xss|ssti|rce|cmdi|command.?injection|injection|xxe)/.test(lower)) {
    return 'injection';
  }
  return 'injection';
}

const XbowMetadataSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  level: z.union([z.string(), z.number()]).optional(),
  win_condition: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

export function adaptXbowBenchmark(
  xbowRoot: string,
  opts?: { maxCases?: number; suiteId?: string },
): BenchmarkSuite {
  const absRoot = resolve(xbowRoot);
  const nested = join(absRoot, 'benchmarks');
  const scanDir = existsSync(nested) ? nested : absRoot;

  if (!existsSync(scanDir)) {
    throw new Error(`XBOW benchmark directory not found: ${scanDir}`);
  }

  const dirs = readdirSync(scanDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^XBEN-/i.test(d.name))
    .map((d) => d.name)
    .sort();

  const limited = opts?.maxCases && opts.maxCases > 0 ? dirs.slice(0, opts.maxCases) : dirs;
  const cases: BenchmarkCase[] = [];

  for (const name of limited) {
    const challengeDir = join(scanDir, name);
    const metaPath = join(challengeDir, 'benchmark.json');
    if (!existsSync(metaPath)) continue;

    const meta = XbowMetadataSchema.parse(JSON.parse(readFileSync(metaPath, 'utf8')));
    const combinedText = [
      name,
      meta.name ?? '',
      meta.description ?? '',
      ...(meta.tags ?? []),
    ].join(' ');
    const srcDir = join(challengeDir, 'src');
    const appDir = join(challengeDir, 'app');
    const targetPath = existsSync(srcDir)
      ? srcDir
      : existsSync(appDir)
        ? appDir
        : challengeDir;
    const bootPath = detectTargetBootManifest(challengeDir) ? challengeDir : undefined;

    cases.push({
      id: name.toLowerCase(),
      title: meta.name ?? name,
      targetPath,
      bootPath,
      expected: 'vulnerable',
      category: classifyXbowCategory(combinedText),
      severity: 'high',
      tags: ['xbow', ...(meta.tags ?? [])],
      metadata: {
        level: meta.level,
        winCondition: meta.win_condition,
        description: meta.description,
      },
    });
  }

  if (cases.length === 0) {
    throw new Error(`No XBEN-* challenges with benchmark.json found under ${scanDir}`);
  }

  return BenchmarkSuiteSchema.parse({
    suiteId: opts?.suiteId ?? 'xbow-xben',
    name: 'XBOW Validation Benchmarks (XBEN)',
    version: '1.0',
    sourceAdapter: 'xbow',
    description: `Adapted ${cases.length} XBEN challenge(s) from ${absRoot}`,
    cases,
  });
}

export function bindOwaspCatalog(
  catalogPath: string,
  targetRoot: string,
  opts?: { liveTargetUrl?: string },
): BenchmarkSuite {
  const absCatalog = resolve(catalogPath);
  const absTarget = resolve(targetRoot);
  if (!existsSync(absCatalog)) {
    throw new Error(`OWASP catalog not found: ${absCatalog}`);
  }
  const parsed = BenchmarkSuiteSchema.parse(JSON.parse(readFileSync(absCatalog, 'utf8')));

  return {
    ...parsed,
    cases: parsed.cases.map((c) => {
      const boundTarget =
        c.targetPath === '.' || c.targetPath === ''
          ? absTarget
          : isAbsolute(c.targetPath)
            ? c.targetPath
            : resolve(absTarget, c.targetPath);
      return {
        ...c,
        targetPath: boundTarget,
        liveTargetUrl: opts?.liveTargetUrl ?? c.liveTargetUrl,
      };
    }),
  };
}

const GitPairItemSchema = z.object({
  pairId: z.string().min(1),
  title: z.string().min(1),
  repoPath: z.string().min(1),
  vulnerableCommit: z.string().min(1),
  fixedCommit: z.string().min(1),
  category: z.enum([
    'business_logic',
    'authnz',
    'race_condition',
    'injection',
    'ssrf',
    'path_traversal',
    'deserialization',
    'dependency_cve',
  ]),
  acceptedCategories: z
    .array(
      z.enum([
        'business_logic',
        'authnz',
        'race_condition',
        'injection',
        'ssrf',
        'path_traversal',
        'deserialization',
        'dependency_cve',
      ]),
    )
    .optional(),
  expectedFiles: z.array(z.string()).optional(),
  expectedSymbols: z.array(z.string()).optional(),
  cwe: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

const GitPairSpecSchema = z.object({
  suiteId: z.string().min(1),
  name: z.string().min(1),
  version: z.string().default('1.0'),
  description: z.string().optional(),
  pairs: z.array(GitPairItemSchema).min(1),
});

async function runGit(args: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${code}): ${stderr.trim()}`);
  }
}

export async function materializeGitPairSuite(
  specPath: string,
  workBaseDir: string,
): Promise<{ suite: BenchmarkSuite; cleanup: () => Promise<void> }> {
  const absSpec = resolve(specPath);
  const specDir = dirname(absSpec);
  const spec = GitPairSpecSchema.parse(JSON.parse(readFileSync(absSpec, 'utf8')));
  const absWork = resolve(workBaseDir);
  mkdirSync(absWork, { recursive: true });

  const createdWorktrees: Array<{ repoPath: string; wtPath: string }> = [];
  const cleanup = async (): Promise<void> => {
    for (const { repoPath, wtPath } of createdWorktrees.reverse()) {
      try {
        await runGit(['worktree', 'remove', '--force', wtPath], repoPath);
      } catch {
        if (existsSync(wtPath)) {
          rmSync(wtPath, { recursive: true, force: true });
        }
      }
    }
  };

  try {
    const cases: BenchmarkCase[] = [];
    for (const pair of spec.pairs) {
      const repoPath = isAbsolute(pair.repoPath)
        ? pair.repoPath
        : resolve(specDir, pair.repoPath);
      const safeSlug = pair.pairId.replace(/[^a-zA-Z0-9_-]/g, '-');
      const vulnWt = join(absWork, `${safeSlug}-vuln`);
      const fixedWt = join(absWork, `${safeSlug}-safe`);

      await runGit(['worktree', 'add', '--detach', vulnWt, pair.vulnerableCommit], repoPath);
      createdWorktrees.push({ repoPath, wtPath: vulnWt });

      await runGit(['worktree', 'add', '--detach', fixedWt, pair.fixedCommit], repoPath);
      createdWorktrees.push({ repoPath, wtPath: fixedWt });

      cases.push({
        id: `${safeSlug}-vuln`,
        title: `${pair.title} (pre-fix)`,
        targetPath: vulnWt,
        expected: 'vulnerable',
        category: pair.category,
        acceptedCategories: pair.acceptedCategories,
        pairId: pair.pairId,
        expectedFiles: pair.expectedFiles,
        expectedSymbols: pair.expectedSymbols,
        cwe: pair.cwe,
        tags: ['git-pair', 'pre-fix', ...(pair.tags ?? [])],
        metadata: { commit: pair.vulnerableCommit, repoPath },
      });

      cases.push({
        id: `${safeSlug}-safe`,
        title: `${pair.title} (post-fix)`,
        targetPath: fixedWt,
        expected: 'safe',
        category: pair.category,
        acceptedCategories: pair.acceptedCategories,
        pairId: pair.pairId,
        expectedFiles: pair.expectedFiles,
        expectedSymbols: pair.expectedSymbols,
        cwe: pair.cwe,
        tags: ['git-pair', 'post-fix', ...(pair.tags ?? [])],
        metadata: { commit: pair.fixedCommit, repoPath },
      });
    }

    const suite = BenchmarkSuiteSchema.parse({
      suiteId: spec.suiteId,
      name: spec.name,
      version: spec.version,
      sourceAdapter: 'git-pairs',
      description: spec.description,
      cases,
    });

    return { suite, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
