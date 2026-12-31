import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LoadedSkillDoc {
  readonly path: string;
  readonly content: string;
  readonly links: string[];
}

export function getSkillsRoot(): string {
  // packages/prompts/src/skills-loader.ts -> repoRoot/skills
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../skills');
}

export function extractSkillLinks(relPath: string, content: string): string[] {
  const out = new Set<string>();
  const baseDir = dirname(relPath);
  const re = /\[[^\]]+\]\(([^)#\s]+\.md)\)/g;
  for (const match of content.matchAll(re)) {
    const raw = match[1]!;
    if (/^[a-z]+:\/\//i.test(raw)) continue;
    const normalized = normalize(join(baseDir, raw)).replaceAll('\\', '/');
    if (!normalized.startsWith('..') && !normalized.startsWith('/')) {
      out.add(normalized);
    }
  }
  return [...out];
}

export function loadSkillMarkdown(relPath: string, skillsRoot = getSkillsRoot()): LoadedSkillDoc | null {
  const clean = normalize(relPath).replaceAll('\\', '/');
  if (!clean || clean.startsWith('..') || clean.startsWith('/') || !clean.endsWith('.md')) {
    return null;
  }
  const abs = resolve(skillsRoot, clean);
  if (!abs.startsWith(resolve(skillsRoot))) return null;
  if (!existsSync(abs)) return null;
  const content = readFileSync(abs, 'utf8').trim();
  return {
    path: clean,
    content,
    links: extractSkillLinks(clean, content),
  };
}

export function detectStackSkills(repoFiles: readonly string[]): string[] {
  const matched = new Set<string>();
  const lower = repoFiles.map((f) => f.toLowerCase());
  const hasExt = (ext: string) => lower.some((f) => f.endsWith(ext));
  const hasFile = (name: string) => lower.some((f) => f === name || f.endsWith(`/${name}`));
  const hasSub = (sub: string) => lower.some((f) => f.includes(sub));

  if (hasFile('cargo.toml') || hasExt('.rs')) {
    matched.add('languages/rust.md');
    if (hasSub('axum') || hasSub('handlers/') || hasFile('cargo.toml')) {
      matched.add('frameworks/axum.md');
    }
  }
  if (hasFile('pyproject.toml') || hasFile('requirements.txt') || hasExt('.py')) {
    matched.add('languages/python.md');
    if (hasSub('fastapi') || hasSub('routers/')) matched.add('frameworks/fastapi.md');
    if (hasFile('manage.py') || hasSub('django') || hasFile('settings.py')) matched.add('frameworks/django.md');
  }
  if (hasFile('package.json') || hasExt('.ts') || hasExt('.tsx') || hasExt('.js')) {
    matched.add('languages/javascript.md');
    if (hasSub('express') || hasSub('routes/')) matched.add('frameworks/express.md');
    if (hasFile('next.config.js') || hasFile('next.config.mjs') || hasFile('next.config.ts')) matched.add('frameworks/nextjs.md');
    if (hasFile('nest-cli.json') || hasSub('.controller.ts') || hasSub('nestjs')) matched.add('frameworks/nestjs.md');
  }
  if (hasFile('go.mod') || hasExt('.go')) {
    matched.add('languages/go.md');
  }
  if (hasFile('pom.xml') || hasFile('build.gradle') || hasFile('build.gradle.kts') || hasExt('.java')) {
    if (hasSub('spring') || hasFile('pom.xml')) matched.add('frameworks/spring.md');
  }
  if (hasExt('.graphql') || hasExt('.gql') || hasSub('graphql')) {
    matched.add('protocols/graphql.md');
  }
  if (hasSub('oauth') || hasSub('oidc') || hasSub('jwks')) {
    matched.add('protocols/oauth.md');
  }

  return [...matched];
}

/**
 * Progressively loads only the matched language/framework markdown skills,
 * plus a compact pointer list of linked pattern docs (loaded on demand).
 */
export function renderProgressiveSkills(
  repoFiles: readonly string[],
  opts: { maxSkills?: number; skillsRoot?: string } = {},
): string {
  const maxSkills = opts.maxSkills ?? 4;
  const root = opts.skillsRoot ?? getSkillsRoot();
  const matched = detectStackSkills(repoFiles).slice(0, maxSkills);
  if (matched.length === 0) return '';

  const docs: LoadedSkillDoc[] = [];
  const relatedLinks = new Set<string>();
  for (const path of matched) {
    const doc = loadSkillMarkdown(path, root);
    if (!doc) continue;
    docs.push(doc);
    for (const link of doc.links) {
      if (!matched.includes(link)) relatedLinks.add(link);
    }
  }
  if (docs.length === 0) return '';

  const linkLine =
    relatedLinks.size > 0
      ? `\n关联按需技能（命中对应线索时参考）：${[...relatedLinks].map((l) => `skills/${l}`).join(', ')}`
      : '';
  return `${docs.map((d) => d.content).join('\n\n')}${linkLine}`;
}
