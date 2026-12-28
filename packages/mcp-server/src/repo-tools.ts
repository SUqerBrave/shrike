import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { RegisteredTool } from './tools';

function resolveSafePath(repoRoot: string, relPath: string): string {
  if (!relPath || relPath.startsWith('/') || relPath.includes('..')) {
    throw new Error(`Unsafe relative path rejected: "${relPath}"`);
  }
  const absRoot = resolve(repoRoot);
  const absTarget = resolve(absRoot, relPath);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${sep}`)) {
    throw new Error(`Path escapes repository root: "${relPath}"`);
  }
  return absTarget;
}

function walkRepoFiles(root: string, dir: string, out: string[]): void {
  const skip = new Set(['.git', 'node_modules', 'dist', 'target', '.shrike', '__pycache__', '.venv']);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) walkRepoFiles(root, join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
}

function fallbackTextSearch(
  repoRoot: string,
  query: string,
  isRegex: boolean,
  maxResults: number,
): Array<{ file: string; line: number; text: string }> {
  const absRoot = resolve(repoRoot);
  const files: string[] = [];
  walkRepoFiles(absRoot, absRoot, files);
  const re = isRegex ? new RegExp(query, 'i') : null;
  const lowerQuery = query.toLowerCase();
  const hits: Array<{ file: string; line: number; text: string }> = [];

  for (const file of files) {
    if (hits.length >= maxResults) break;
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      const matched = re ? re.test(text) : text.toLowerCase().includes(lowerQuery);
      if (matched) {
        hits.push({
          file: relative(absRoot, file).replace(/\\/g, '/'),
          line: i + 1,
          text: text.trim().slice(0, 240),
        });
        if (hits.length >= maxResults) break;
      }
    }
  }
  return hits;
}

export function createRepoTools(): Record<string, RegisteredTool> {
  return {
    read_file: {
      definition: {
        name: 'read_file',
        description: 'Read a line-numbered slice of a file inside the target repository.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            startLine: { type: 'integer' },
            endLine: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const path = String(rawArgs.path ?? '');
        const abs = resolveSafePath(ctx.repoRoot, path);
        if (!existsSync(abs)) {
          return { success: false, error: `File not found: ${path}` };
        }
        const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
        const start = Math.max(1, Number(rawArgs.startLine ?? 1));
        const end = Math.min(lines.length, Number(rawArgs.endLine ?? Math.min(lines.length, start + 200)));
        const numbered = lines
          .slice(start - 1, end)
          .map((l, idx) => `${start + idx}: ${l}`)
          .join('\n');
        return {
          success: true,
          path,
          startLine: start,
          endLine: end,
          totalLines: lines.length,
          content: numbered,
        };
      },
    },

    rg_search: {
      definition: {
        name: 'rg_search',
        description: 'Search text or regex inside the target repository.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            isRegex: { type: 'boolean' },
            maxResults: { type: 'integer' },
          },
          required: ['query'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const query = String(rawArgs.query ?? '');
        const isRegex = Boolean(rawArgs.isRegex ?? false);
        const maxResults = Math.min(100, Math.max(1, Number(rawArgs.maxResults ?? 30)));
        if (!query) return { success: false, error: 'query cannot be empty' };

        const rgBin = Bun.which('rg');
        if (rgBin) {
          const args = ['-n', '--no-heading', '--max-count', String(maxResults)];
          if (!isRegex) args.push('-F');
          args.push('-e', query, ctx.repoRoot);
          const proc = Bun.spawn([rgBin, ...args], { stdout: 'pipe', stderr: 'pipe' });
          const stdout = await new Response(proc.stdout).text();
          await proc.exited;
          const matches = stdout
            .split('\n')
            .filter(Boolean)
            .slice(0, maxResults)
            .map((line) => {
              const firstColon = line.indexOf(':');
              const secondColon = line.indexOf(':', firstColon + 1);
              return {
                file: relative(ctx.repoRoot, line.slice(0, firstColon)).replace(/\\/g, '/'),
                line: Number(line.slice(firstColon + 1, secondColon)) || 1,
                text: line.slice(secondColon + 1).trim(),
              };
            });
          return { success: true, engine: 'rg', matches };
        }

        const matches = fallbackTextSearch(ctx.repoRoot, query, isRegex, maxResults);
        return { success: true, engine: 'bun_fallback', matches };
      },
    },

    ast_query: {
      definition: {
        name: 'ast_query',
        description: 'Run a structural ast-grep query if ast-grep is installed.',
        parameters: {
          type: 'object',
          properties: {
            language: { type: 'string' },
            pattern: { type: 'string' },
          },
          required: ['pattern'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const bin = Bun.which('ast-grep') ?? Bun.which('sg');
        if (!bin) {
          return {
            success: false,
            error: 'ast-grep is not installed on this host; use rg_search or get_call_chain instead.',
          };
        }
        const args = ['run', '--json', '--pattern', String(rawArgs.pattern ?? '')];
        if (rawArgs.language) args.push('--lang', String(rawArgs.language));
        args.push(ctx.repoRoot);
        const proc = Bun.spawn([bin, ...args], { stdout: 'pipe', stderr: 'pipe' });
        const stdout = await new Response(proc.stdout).text();
        await proc.exited;
        return { success: true, raw: stdout.slice(0, 8000) };
      },
    },

    get_call_chain: {
      definition: {
        name: 'get_call_chain',
        description: 'Return an indexed AuditUnit call chain by unitId or entry route substring.',
        parameters: {
          type: 'object',
          properties: {
            entrySpec: { type: 'string' },
          },
          required: ['entrySpec'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const needle = String(rawArgs.entrySpec ?? '').trim().toLowerCase();
        const matched = ctx.units.filter(
          (u) =>
            u.unitId.toLowerCase() === needle ||
            u.entry.symbol.toLowerCase().includes(needle) ||
            u.entry.file.toLowerCase().includes(needle),
        );
        return { success: true, count: matched.length, units: matched };
      },
    },

    find_sibling_writers: {
      definition: {
        name: 'find_sibling_writers',
        description: 'Find all write paths touching the same table/resource across the repository.',
        parameters: {
          type: 'object',
          properties: {
            targetTableOrState: { type: 'string' },
            excludeFile: { type: 'string' },
          },
          required: ['targetTableOrState'],
        },
      },
      handler: async (ctx, rawArgs) => {
        const resource = String(rawArgs.targetTableOrState ?? '').trim().toLowerCase();
        const excludeFile = typeof rawArgs.excludeFile === 'string' ? rawArgs.excludeFile : undefined;
        const hits: Array<{ file: string; line: number; symbol: string; operation: string; resource: string }> = [];
        const seen = new Set<string>();

        for (const u of ctx.units) {
          for (const s of u.siblings) {
            if (s.resource.toLowerCase().includes(resource) && s.file !== excludeFile) {
              const key = `${s.file}:${s.line}`;
              if (!seen.has(key)) {
                seen.add(key);
                hits.push(s);
              }
            }
          }
          for (const sink of u.sinks) {
            if (sink.snippet.toLowerCase().includes(resource) && sink.file !== excludeFile) {
              const key = `${sink.file}:${sink.startLine}`;
              if (!seen.has(key)) {
                seen.add(key);
                hits.push({
                  file: sink.file,
                  line: sink.startLine,
                  symbol: sink.symbol,
                  operation: 'WRITE',
                  resource,
                });
              }
            }
          }
        }
        return { success: true, resource, writers: hits };
      },
    },

    list_static_signals: {
      definition: {
        name: 'list_static_signals',
        description: 'List normalized static scanner signals (opengrep, ast-grep, gitleaks, trivy, shrike-indexer) and dependency CVEs.',
        parameters: {
          type: 'object',
          properties: {
            scanner: { type: 'string' },
            fileContains: { type: 'string' },
            limit: { type: 'integer' },
          },
        },
      },
      handler: async (ctx, rawArgs) => {
        const scanner = typeof rawArgs.scanner === 'string' ? rawArgs.scanner.toLowerCase() : undefined;
        const fileContains = typeof rawArgs.fileContains === 'string' ? rawArgs.fileContains.toLowerCase() : undefined;
        const limit = Math.min(200, Math.max(1, Number(rawArgs.limit ?? 50)));
        const filtered = (ctx.signals ?? [])
          .filter((s) => (!scanner || s.scanner.toLowerCase() === scanner) && (!fileContains || s.file.toLowerCase().includes(fileContains)))
          .slice(0, limit);
        return {
          success: true,
          count: filtered.length,
          signals: filtered,
          dependencies: ctx.dependencies ?? [],
        };
      },
    },

    list_files: {
      definition: {
        name: 'list_files',
        description:
          'List repository files (sorted relative paths, skipping build/vendor directories) to inspect project layout without guessing filenames.',
        parameters: {
          type: 'object',
          properties: {
            dir: {
              type: 'string',
              description: 'Optional relative directory path (defaults to "." repository root).',
            },
            maxFiles: {
              type: 'integer',
              minimum: 1,
              maximum: 500,
              description: 'Maximum number of files to return (default 200, max 500).',
            },
          },
        },
      },
      handler: async (ctx, rawArgs) => {
        const rawDir = typeof rawArgs.dir === 'string' ? rawArgs.dir.trim() : '';
        const absRoot = resolve(ctx.repoRoot);
        const absDir =
          rawDir === '' || rawDir === '.' ? absRoot : resolveSafePath(absRoot, rawDir);
        if (!existsSync(absDir)) {
          return { success: false, error: `Directory not found: ${rawDir || '.'}` };
        }
        const rawMax = typeof rawArgs.maxFiles === 'number' ? Math.floor(rawArgs.maxFiles) : 200;
        const maxFiles = Math.max(1, Math.min(500, Number.isFinite(rawMax) ? rawMax : 200));
        const allPaths: string[] = [];
        walkRepoFiles(absRoot, absDir, allPaths);
        const relSorted = allPaths
          .map((p) => relative(absRoot, p).replace(/\\/g, '/'))
          .sort();
        return {
          success: true,
          dir: rawDir || '.',
          total: relSorted.length,
          truncated: relSorted.length > maxFiles,
          files: relSorted.slice(0, maxFiles),
        };
      },
    },
  };
}
