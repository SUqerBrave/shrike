import { join, resolve } from 'node:path';
import { runNativeIndexer } from '@shrike/native';
import type {
  AuditUnit,
  DependencyVulnerability,
  StaticEngineConfig,
  StaticSignal,
} from '@shrike/schema';
import { atomicWriteJson } from '@shrike/store';
import {
  runAstGrep,
  runGitleaks,
  runOpengrep,
  runTrivyFs,
  type ScannerAvailability,
} from './scanners';

export * from './scanners';

export interface StaticBaselineResult {
  readonly targetPath: string;
  readonly units: AuditUnit[];
  readonly signals: StaticSignal[];
  readonly dependencies: DependencyVulnerability[];
  readonly scannerStatus: Record<string, ScannerAvailability>;
}

export async function runStaticBaseline(opts: {
  targetPath: string;
  config?: Partial<StaticEngineConfig>;
  outputDir?: string;
  onProgress?: (detail: string) => void;
}): Promise<StaticBaselineResult> {
  const absTarget = resolve(opts.targetPath);
  const scannersCfg = opts.config?.scanners ?? {
    opengrep: true,
    astGrep: true,
    gitleaks: true,
    trivyFs: true,
  };

  opts.onProgress?.('Running tree-sitter indexer, opengrep, gitleaks, and trivy in parallel...');

  // Run tree-sitter indexer, opengrep, gitleaks, and trivy in parallel
  const [units, opengrepRes, gitleaksRes, trivyRes] = await Promise.all([
    runNativeIndexer({
      root: absTarget,
      ignoreGlobs: opts.config?.ignoreGlobs ?? [],
      maxDepth: opts.config?.maxCallChainDepth ?? 6,
    }).then((res) => {
      opts.onProgress?.(`shrike-indexer: ${res.length} audit unit(s)`);
      return res;
    }),
    runOpengrep(absTarget, scannersCfg.opengrep).then((res) => {
      opts.onProgress?.(`opengrep: ${res.signals.length} signal(s) (${res.status.status})`);
      return res;
    }),
    runGitleaks(absTarget, scannersCfg.gitleaks).then((res) => {
      opts.onProgress?.(`gitleaks: ${res.signals.length} signal(s) (${res.status.status})`);
      return res;
    }),
    runTrivyFs(absTarget, scannersCfg.trivyFs).then((res) => {
      opts.onProgress?.(`trivy: ${res.dependencies.length} dep vuln(s) (${res.status.status})`);
      return res;
    }),
  ]);

  // Two-stage Strix pattern: feed opengrep's scanned scope into ast-grep
  const astGrepRes = await runAstGrep(
    absTarget,
    scannersCfg.astGrep,
    opengrepRes.scannedPaths,
  );
  opts.onProgress?.(`ast-grep: ${astGrepRes.signals.length} signal(s) (${astGrepRes.status.status})`);

  const signals: StaticSignal[] = [
    ...opengrepRes.signals,
    ...astGrepRes.signals,
    ...gitleaksRes.signals,
    ...trivyRes.signals,
  ];
  const dependencies = trivyRes.dependencies;

  const scannerStatus: Record<string, ScannerAvailability> = {
    'shrike-indexer': {
      available: true,
      status: 'ok',
      path: 'native (tree-sitter)',
      signalCount: units.length,
    },
    opengrep: opengrepRes.status,
    'ast-grep': astGrepRes.status,
    gitleaks: gitleaksRes.status,
    trivy: trivyRes.status,
  };

  // Lift indexer risk hints into normalized StaticSignal hypotheses
  let hintIdx = 0;
  for (const unit of units) {
    for (const hint of unit.riskHints) {
      hintIdx += 1;
      signals.push({
        id: `sig-idx-${hintIdx}`,
        scanner: 'shrike-indexer',
        ruleId: hint,
        severity: 'medium',
        message: `Static hypothesis "${hint}" on ${unit.entry.file}:${unit.entry.startLine} (${unit.entry.symbol})`,
        file: unit.entry.file,
        startLine: unit.entry.startLine,
        endLine: unit.entry.endLine,
        snippet: unit.entry.snippet,
      });
    }
  }

  // Enrich AuditUnit.riskHints with external scanner hits on any file in the unit
  const enrichedUnits = units.map((unit) => {
    const unitFiles = new Set([
      unit.entry.file,
      ...unit.middlewares.map((m) => m.file),
      ...unit.callees.map((c) => c.file),
      ...unit.sinks.map((s) => s.file),
    ]);
    const extraHints = new Set<string>(unit.riskHints);
    for (const sig of signals) {
      if (sig.scanner !== 'shrike-indexer' && unitFiles.has(sig.file)) {
        extraHints.add(`${sig.scanner}:${sig.ruleId}`);
      }
    }
    return { ...unit, riskHints: [...extraHints] };
  });

  if (opts.outputDir) {
    atomicWriteJson(join(opts.outputDir, 'call_chains.json'), enrichedUnits);
    atomicWriteJson(join(opts.outputDir, 'signals.json'), signals);
    atomicWriteJson(join(opts.outputDir, 'dependencies.json'), dependencies);
  }

  return {
    targetPath: absTarget,
    units: enrichedUnits,
    signals,
    dependencies,
    scannerStatus,
  };
}
