import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import type { AuditBrief, AuditUnit, CodeLocation, StaticSignal } from '@shrike/schema';

export function collectRepoFileList(repoRoot: string, maxFiles = 500): string[] {
  const skip = new Set([
    '.git',
    'node_modules',
    'dist',
    'target',
    'build',
    '.next',
    'vendor',
    'coverage',
    '.shrike',
    '__pycache__',
    '.venv',
  ]);
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        out.push(relative(repoRoot, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(repoRoot);
  return out.sort();
}

const SOURCE_EXT_TO_LANG: Readonly<Record<string, string>> = {
  '.rs': 'rust',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.php': 'php',
  '.rb': 'ruby',
  '.cs': 'csharp',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.c': 'cpp',
  '.h': 'cpp',
  '.hpp': 'cpp',
  '.swift': 'swift',
  '.ex': 'elixir',
  '.exs': 'elixir',
};

const EXCLUDED_SOURCE_PATH_RE =
  /(^|\/)(tests?|__tests__|spec|fixtures?|mocks?|vendor|generated|migrations)\//i;
const EXCLUDED_SOURCE_FILE_RE = /\.(test|spec)\.[^.]+$/i;
const SERVER_MODULE_RE =
  /(server|web|webui|api|http|auth|admin|backend|gateway|service|handler|router|rpc|proxy)/i;
const ENTRY_FILE_RE =
  /(^|\/)(main|server|app|index|routes|router|handler|lib|mod)\.[^.]+$/i;
const HIGH_SIGNAL_FILE_RE =
  /(auth|route|handler|api|server|http|db|store|session|token|admin|payment|order|rpc|ws|websocket|proxy|exec|cmd)/i;

function readSnippetLines(
  repoRoot: string,
  relFile: string,
  maxLines: number,
): { snippet: string; endLine: number } {
  try {
    const raw = readFileSync(join(repoRoot, relFile), 'utf8');
    const lines = raw.split(/\r?\n/);
    const slice = lines.slice(0, maxLines);
    return {
      snippet: slice.join('\n'),
      endLine: Math.max(1, slice.length),
    };
  } catch {
    return { snippet: '', endLine: 1 };
  }
}

export function synthesizeFallbackAuditUnits(
  repoRoot: string,
  repoFiles: readonly string[],
  signals: readonly StaticSignal[],
): AuditUnit[] {
  const signalFiles = new Set(
    signals.filter((s) => s.scanner !== 'shrike-indexer').map((s) => s.file),
  );

  const groups = new Map<string, string[]>();
  for (const relFile of repoFiles) {
    const ext = extname(relFile).toLowerCase();
    if (!SOURCE_EXT_TO_LANG[ext]) continue;
    if (EXCLUDED_SOURCE_PATH_RE.test(relFile) || EXCLUDED_SOURCE_FILE_RE.test(relFile)) continue;

    const parts = relFile.split('/');
    let key: string;
    const workspaceMatch = relFile.match(/^(crates|packages|apps|services|cmd|modules)\/([^/]+)\//);
    if (workspaceMatch) {
      key = `${workspaceMatch[1]}/${workspaceMatch[2]}`;
    } else if (parts.length >= 2) {
      key = parts[0]!;
    } else {
      key = '.';
    }
    const list = groups.get(key) ?? [];
    list.push(relFile);
    groups.set(key, list);
  }

  const sortedGroups = [...groups.entries()].sort(([ak, af], [bk, bf]) => {
    const aSrv = SERVER_MODULE_RE.test(ak) ? 0 : 1;
    const bSrv = SERVER_MODULE_RE.test(bk) ? 0 : 1;
    if (aSrv !== bSrv) return aSrv - bSrv;
    if (bf.length !== af.length) return bf.length - af.length;
    return ak.localeCompare(bk);
  });

  const units: AuditUnit[] = [];
  for (const [groupKey, groupFiles] of sortedGroups.slice(0, 8)) {
    const sortedFiles = [...groupFiles].sort();
    const entryFile = sortedFiles.find((f) => ENTRY_FILE_RE.test(f)) ?? sortedFiles[0]!;

    const langCounts = new Map<string, number>();
    for (const f of sortedFiles) {
      const lang = SOURCE_EXT_TO_LANG[extname(f).toLowerCase()] ?? 'text';
      langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
    }
    const dominantLang =
      [...langCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'text';

    const entryRead = readSnippetLines(repoRoot, entryFile, 60);
    const entry: CodeLocation = {
      file: entryFile,
      startLine: 1,
      endLine: entryRead.endLine,
      symbol: `${groupKey} (${basename(entryFile)})`,
      role: 'entry',
      snippet: entryRead.snippet,
    };

    const candidates = sortedFiles
      .filter((f) => f !== entryFile)
      .sort((a, b) => {
        const aSig = signalFiles.has(a) ? 0 : 1;
        const bSig = signalFiles.has(b) ? 0 : 1;
        if (aSig !== bSig) return aSig - bSig;
        const aHot = HIGH_SIGNAL_FILE_RE.test(a) ? 0 : 1;
        const bHot = HIGH_SIGNAL_FILE_RE.test(b) ? 0 : 1;
        if (aHot !== bHot) return aHot - bHot;
        return a.localeCompare(b);
      })
      .slice(0, 4);

    const callees: CodeLocation[] = candidates.map((file) => {
      const r = readSnippetLines(repoRoot, file, 40);
      return {
        file,
        startLine: 1,
        endLine: r.endLine,
        symbol: basename(file),
        role: 'control',
        snippet: r.snippet,
      };
    });

    const groupFileSet = new Set(sortedFiles);
    const relatedSignalHints = signals
      .filter((s) => s.scanner !== 'shrike-indexer' && groupFileSet.has(s.file))
      .slice(0, 8)
      .map((s) => `${s.scanner}:${s.ruleId}`);

    const isServerModule = SERVER_MODULE_RE.test(groupKey);
    const riskHints = [
      'fallback_module_exploration',
      ...(isServerModule ? ['fallback_server_surface'] : []),
      ...new Set(relatedSignalHints),
    ];

    const slug = groupKey === '.' ? 'root' : groupKey.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
    const suffix = createHash('sha256').update(groupKey).digest('hex').slice(0, 12);
    const unitId = `module-${slug}-${suffix}`;
    units.push({
      unitId,
      title: `Module audit: ${groupKey} (${sortedFiles.length} source files)`,
      language: dominantLang,
      entry,
      middlewares: [],
      callees,
      sinks: [],
      siblings: [],
      riskHints,
    });
  }

  return units;
}

export function parseSimpleBriefFile(path: string, fallbackUnits: readonly AuditUnit[]): AuditBrief {
  const text = readFileSync(path, 'utf8').trim();
  return {
    moduleOverview: text.slice(0, 600) || `Provided AuditBrief for ${fallbackUnits.length} unit(s).`,
    rolesAndPermissions: [],
    trustBoundaries: [],
    knownProtections: [
      {
        category: 'other',
        description: `Loaded from operator-supplied brief file: ${path}`,
        certainty: 'verified',
      },
    ],
    updatedAt: new Date().toISOString(),
  };
}

export function buildAutoBrief(targetPath: string, units: readonly AuditUnit[]): { brief: AuditBrief; markdown: string } {
  const sharedResources = [...new Set(units.flatMap((u) => u.siblings.map((s) => s.resource)))];
  const brief: AuditBrief = {
    moduleOverview: `自动测绘目标 \`${targetPath}\`，共识别 ${units.length} 个入口调用链，共享状态资源：[${sharedResources.join(', ') || '未识别'}]。`,
    rolesAndPermissions: [
      {
        role: 'authenticated_user',
        allowedActions: units.map((u) => u.entry.symbol),
        scopeConstraint: '需核实资源归属权（owner/tenant 绑定）',
        certainty: 'inferred',
      },
    ],
    trustBoundaries: [
      {
        source: 'HTTP params / body / query',
        trustLevel: 'untrusted',
        enforcement: '待审计确认',
        certainty: 'inferred',
      },
    ],
    knownProtections: [
      {
        category: 'db_isolation',
        description: '数据库默认事务隔离级别与唯一索引需人工确认。',
        certainty: 'inferred',
      },
    ],
    updatedAt: new Date().toISOString(),
  };
  const markdown = `# AuditBrief\n\n- **模块功能** [inferred]：${brief.moduleOverview}\n`;
  return { brief, markdown };
}

export async function getChangedFiles(repoRoot: string, diffBase?: string): Promise<Set<string> | null> {
  try {
    const args = diffBase
      ? ['diff', '--name-only', diffBase]
      : ['diff', '--name-only', 'HEAD'];
    const proc = Bun.spawn(['git', ...args], { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' });
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code !== 0) return null;
    const files = stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    return files.length > 0 ? new Set(files) : null;
  } catch {
    return null;
  }
}
