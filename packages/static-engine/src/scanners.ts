import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { DependencyVulnerability, StaticSignal } from '@shrike/schema';

export interface ScannerAvailability {
  readonly available: boolean;
  readonly status: 'ok' | 'unavailable' | 'skipped' | 'error';
  readonly path: string | null;
  readonly signalCount: number;
  readonly detail?: string;
}

function relPath(targetPath: string, filePath: string | undefined): string {
  if (!filePath) return 'unknown';
  return relative(targetPath, resolve(targetPath, filePath)).replace(/\\/g, '/') || filePath;
}

function mapSeverity(raw: string | undefined): StaticSignal['severity'] {
  switch ((raw ?? '').toLowerCase()) {
    case 'critical':
      return 'critical';
    case 'error':
    case 'high':
      return 'high';
    case 'warning':
    case 'medium':
      return 'medium';
    case 'low':
      return 'low';
    default:
      return 'info';
  }
}

export function parseOpengrepJson(
  raw: string,
  targetPath: string,
): { signals: StaticSignal[]; scannedPaths: string[] } {
  if (!raw.trim()) return { signals: [], scannedPaths: [] };
  const data = JSON.parse(raw) as {
    paths?: { scanned?: string[] };
    results?: Array<{
      check_id?: string;
      path?: string;
      start?: { line?: number };
      end?: { line?: number };
      extra?: {
        message?: string;
        severity?: string;
        lines?: string;
        metadata?: Record<string, unknown>;
      };
    }>;
  };
  const results = data.results ?? [];
  const signals: StaticSignal[] = results.map((r, i) => ({
    id: `sig-opengrep-${i + 1}`,
    scanner: 'opengrep',
    ruleId: r.check_id ?? 'opengrep-finding',
    severity: mapSeverity(r.extra?.severity),
    message: r.extra?.message ?? 'Opengrep static finding',
    file: relPath(targetPath, r.path),
    startLine: Math.max(1, r.start?.line ?? 1),
    endLine: Math.max(1, r.end?.line ?? r.start?.line ?? 1),
    snippet: r.extra?.lines,
    metadata: r.extra?.metadata,
  }));

  const scannedRaw = data.paths?.scanned ?? [];
  const scannedPaths =
    scannedRaw.length > 0
      ? scannedRaw.map((p) => relPath(targetPath, p))
      : [...new Set(signals.map((s) => s.file).filter((f) => f !== 'unknown'))];
  return { signals, scannedPaths };
}

export function parseAstGrepJsonStream(raw: string, targetPath: string): StaticSignal[] {
  if (!raw.trim()) return [];
  const signals: StaticSignal[] = [];
  const trimmed = raw.trim();

  // Support both JSON array and JSONL stream (`--json=stream`)
  let items: Array<{
    ruleId?: string;
    file?: string;
    text?: string;
    message?: string;
    severity?: string;
    range?: {
      start?: { line?: number };
      end?: { line?: number };
    };
  }> = [];

  if (trimmed.startsWith('[')) {
    items = JSON.parse(trimmed) as typeof items;
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        items.push(JSON.parse(line) as (typeof items)[number]);
      } catch {
        // Ignore non-JSON log lines
      }
    }
  }

  items.forEach((item, i) => {
    const startLine = Math.max(1, (item.range?.start?.line ?? 0) + 1);
    const endLine = Math.max(startLine, (item.range?.end?.line ?? 0) + 1);
    signals.push({
      id: `sig-astgrep-${i + 1}`,
      scanner: 'ast-grep',
      ruleId: item.ruleId ?? 'ast-grep-pattern',
      severity: mapSeverity(item.severity ?? 'medium'),
      message: item.message ?? `Structural match: ${(item.text ?? '').slice(0, 120)}`,
      file: relPath(targetPath, item.file),
      startLine,
      endLine,
      snippet: item.text?.slice(0, 500),
    });
  });

  return signals;
}

export function parseTrivyFsJson(
  raw: string,
  targetPath: string,
): { signals: StaticSignal[]; dependencies: DependencyVulnerability[] } {
  if (!raw.trim()) return { signals: [], dependencies: [] };
  const data = JSON.parse(raw) as {
    Results?: Array<{
      Target?: string;
      Type?: string;
      Vulnerabilities?: Array<{
        VulnerabilityID?: string;
        PkgName?: string;
        InstalledVersion?: string;
        FixedVersion?: string;
        Severity?: string;
        Title?: string;
        CVSS?: Record<string, { V3Score?: number }>;
      }>;
      Misconfigurations?: Array<{
        ID?: string;
        Title?: string;
        Description?: string;
        Severity?: string;
        CauseMetadata?: { StartLine?: number; EndLine?: number };
      }>;
    }>;
  };

  const signals: StaticSignal[] = [];
  const dependencies: DependencyVulnerability[] = [];

  for (const result of data.Results ?? []) {
    const manifestPath = relPath(targetPath, result.Target);
    const ecosystem = result.Type ?? 'unknown';

    for (const v of result.Vulnerabilities ?? []) {
      const cve = v.VulnerabilityID ?? '';
      if (!cve) continue;
      let advisoryCvss: number | undefined;
      for (const scoreObj of Object.values(v.CVSS ?? {})) {
        if (typeof scoreObj.V3Score === 'number') {
          advisoryCvss = scoreObj.V3Score;
          break;
        }
      }
      const sev = mapSeverity(v.Severity);
      dependencies.push({
        cve,
        packageName: v.PkgName ?? 'unknown',
        ecosystem,
        manifestPath,
        installedVersion: v.InstalledVersion ?? 'unknown',
        fixedVersion: v.FixedVersion || undefined,
        advisoryCvss,
        severity: sev,
        title: v.Title,
      });
      signals.push({
        id: `sig-trivy-vuln-${dependencies.length}`,
        scanner: 'trivy',
        ruleId: cve,
        severity: sev,
        message: `${cve} in ${v.PkgName}@${v.InstalledVersion} (${manifestPath})${v.FixedVersion ? ` -> fixed in ${v.FixedVersion}` : ''}`,
        file: manifestPath,
        startLine: 1,
        endLine: 1,
        metadata: { packageName: v.PkgName, ecosystem, manifestPath, fixedVersion: v.FixedVersion },
      });
    }

    for (const m of result.Misconfigurations ?? []) {
      const startLine = Math.max(1, m.CauseMetadata?.StartLine ?? 1);
      const endLine = Math.max(startLine, m.CauseMetadata?.EndLine ?? startLine);
      signals.push({
        id: `sig-trivy-mis-${signals.length + 1}`,
        scanner: 'trivy',
        ruleId: m.ID ?? 'trivy-misconfig',
        severity: mapSeverity(m.Severity),
        message: m.Title ?? m.Description ?? 'Trivy misconfiguration finding',
        file: manifestPath,
        startLine,
        endLine,
      });
    }
  }

  return { signals, dependencies };
}

export function parseGitleaksJson(raw: string, targetPath: string): StaticSignal[] {
  if (!raw.trim()) return [];
  const items = JSON.parse(raw) as Array<{
    RuleID?: string;
    Description?: string;
    File?: string;
    StartLine?: number;
    EndLine?: number;
  }>;
  return items.map((item, i) => ({
    id: `sig-gitleaks-${i + 1}`,
    scanner: 'gitleaks',
    ruleId: item.RuleID ?? 'secret-detected',
    severity: 'high',
    message: item.Description ?? 'Potential hardcoded secret detected',
    file: relPath(targetPath, item.File),
    startLine: Math.max(1, item.StartLine ?? 1),
    endLine: Math.max(1, item.EndLine ?? item.StartLine ?? 1),
  }));
}

function hasOpengrepRules(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((entry) => {
      if (entry.name.startsWith('.')) return false;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return hasOpengrepRules(path);
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) return false;
      try {
        const config = Bun.YAML.parse(readFileSync(path, 'utf8')) as { rules?: unknown };
        return Array.isArray(config?.rules) && config.rules.some((rule) => typeof rule?.id === 'string');
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export function resolveOpengrepRules(
  override = process.env.SHRIKE_OPENGREP_RULES,
  userDir = join(homedir(), '.shrike', 'opengrep-rules'),
  systemDir = '/opt/opengrep-rules',
): string {
  return override?.trim() || [userDir, systemDir].find(hasOpengrepRules) || 'auto';
}

const OPENGREP_NON_RULE_DIRS = new Set(['stats', 'scripts', 'problem-based-packs', 'ai']);

export function resolveOpengrepConfigs(rulesDir: string): string[] {
  if (rulesDir === 'auto') return ['auto'];
  try {
    const entries = readdirSync(rulesDir, { withFileTypes: true });
    // Full opengrep-rules / semgrep-rules clones contain non-rule YAML files at root/.github/stats.
    // Pass only valid rule subdirectories as --config arguments so opengrep skips them cleanly.
    const hasRepoNoise = entries.some(
      (e) => e.name === '.github' || e.name === 'stats' || e.name === '.pre-commit-config.yaml',
    );
    if (!hasRepoNoise) return [rulesDir];
    const subdirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !OPENGREP_NON_RULE_DIRS.has(e.name))
      .map((e) => join(rulesDir, e.name))
      .filter(hasOpengrepRules);
    return subdirs.length > 0 ? subdirs : [rulesDir];
  } catch {
    return [rulesDir];
  }
}

export async function runOpengrep(
  targetPath: string,
  enabled: boolean,
): Promise<{ signals: StaticSignal[]; scannedPaths: string[]; status: ScannerAvailability }> {
  if (!enabled) {
    return {
      signals: [],
      scannedPaths: [],
      status: { available: false, status: 'skipped', path: null, signalCount: 0, detail: 'disabled by config' },
    };
  }
  const bin = Bun.which('opengrep');
  if (!bin) {
    return {
      signals: [],
      scannedPaths: [],
      status: { available: false, status: 'unavailable', path: null, signalCount: 0, detail: 'not installed' },
    };
  }
  const rulesDir = resolveOpengrepRules();
  const configArgs = resolveOpengrepConfigs(rulesDir).flatMap((cfg) => ['--config', cfg]);
  const proc = Bun.spawn(
    [bin, 'scan', ...configArgs, '--taint-intrafile', '--json', targetPath],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 && code !== 1) {
    return {
      signals: [],
      scannedPaths: [],
      status: { available: true, status: 'error', path: bin, signalCount: 0, detail: stderr.trim() || `exit ${code}` },
    };
  }
  try {
    const parsed = parseOpengrepJson(stdout, targetPath);
    return {
      ...parsed,
      status: { available: true, status: 'ok', path: bin, signalCount: parsed.signals.length },
    };
  } catch (err) {
    return {
      signals: [],
      scannedPaths: [],
      status: { available: true, status: 'error', path: bin, signalCount: 0, detail: String(err) },
    };
  }
}

export async function runAstGrep(
  targetPath: string,
  enabled: boolean,
  scopedPaths?: readonly string[],
): Promise<{ signals: StaticSignal[]; status: ScannerAvailability }> {
  if (!enabled) {
    return {
      signals: [],
      status: { available: false, status: 'skipped', path: null, signalCount: 0, detail: 'disabled by config' },
    };
  }
  const bin = Bun.which('ast-grep') ?? Bun.which('sg');
  if (!bin) {
    return {
      signals: [],
      status: { available: false, status: 'unavailable', path: null, signalCount: 0, detail: 'not installed' },
    };
  }
  // Strix pattern: scope ast-grep to opengrep-scanned files when available
  const targets =
    scopedPaths && scopedPaths.length > 0
      ? scopedPaths.slice(0, 400).map((p) => resolve(targetPath, p))
      : [targetPath];

  const signals: StaticSignal[] = [];
  const highRiskPatterns = ['eval($$$ARGS)', 'new Function($$$ARGS)', 'child_process.exec($$$ARGS)'];
  for (const pattern of highRiskPatterns) {
    const proc = Bun.spawn([bin, 'run', '--pattern', pattern, '--json=stream', ...targets], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    try {
      const hits = parseAstGrepJsonStream(stdout, targetPath);
      for (const h of hits) {
        signals.push({
          ...h,
          id: `sig-astgrep-${signals.length + 1}`,
          ruleId: `ast-grep:${pattern}`,
        });
      }
    } catch {
      // Continue across patterns
    }
  }
  return {
    signals,
    status: { available: true, status: 'ok', path: bin, signalCount: signals.length },
  };
}

export async function runGitleaks(
  targetPath: string,
  enabled: boolean,
): Promise<{ signals: StaticSignal[]; status: ScannerAvailability }> {
  if (!enabled) {
    return {
      signals: [],
      status: { available: false, status: 'skipped', path: null, signalCount: 0, detail: 'disabled by config' },
    };
  }
  const bin = Bun.which('gitleaks');
  if (!bin) {
    return {
      signals: [],
      status: { available: false, status: 'unavailable', path: null, signalCount: 0, detail: 'not installed' },
    };
  }
  const proc = Bun.spawn(
    [bin, 'detect', '--no-git', '--source', targetPath, '--report-format', 'json', '--report-path', '-'],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 && code !== 1) {
    return {
      signals: [],
      status: { available: true, status: 'error', path: bin, signalCount: 0, detail: stderr.trim() || `exit ${code}` },
    };
  }
  try {
    const signals = parseGitleaksJson(stdout, targetPath);
    return {
      signals,
      status: { available: true, status: 'ok', path: bin, signalCount: signals.length },
    };
  } catch (err) {
    return {
      signals: [],
      status: { available: true, status: 'error', path: bin, signalCount: 0, detail: String(err) },
    };
  }
}

export async function runTrivyFs(
  targetPath: string,
  enabled: boolean,
): Promise<{
  signals: StaticSignal[];
  dependencies: DependencyVulnerability[];
  status: ScannerAvailability;
}> {
  if (!enabled) {
    return {
      signals: [],
      dependencies: [],
      status: { available: false, status: 'skipped', path: null, signalCount: 0, detail: 'disabled by config' },
    };
  }
  const bin = Bun.which('trivy');
  if (!bin) {
    return {
      signals: [],
      dependencies: [],
      status: { available: false, status: 'unavailable', path: null, signalCount: 0, detail: 'not installed' },
    };
  }
  const proc = Bun.spawn(
    [bin, 'fs', '--scanners', 'vuln,misconfig', '--offline-scan', '--format', 'json', targetPath],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    return {
      signals: [],
      dependencies: [],
      status: { available: true, status: 'error', path: bin, signalCount: 0, detail: stderr.trim() || `exit ${code}` },
    };
  }
  try {
    const parsed = parseTrivyFsJson(stdout, targetPath);
    return {
      ...parsed,
      status: { available: true, status: 'ok', path: bin, signalCount: parsed.signals.length },
    };
  } catch (err) {
    return {
      signals: [],
      dependencies: [],
      status: { available: true, status: 'error', path: bin, signalCount: 0, detail: String(err) },
    };
  }
}
