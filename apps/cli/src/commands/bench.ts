import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BenchmarkRunResultSchema,
  adaptXbowBenchmark,
  bindOwaspCatalog,
  buildComparisonReport,
  formatComparisonTerminalTable,
  importSarifToBenchmarkRun,
  loadBenchmarkSuite,
  renderComparisonHtml,
  renderComparisonMarkdown,
  runBenchmarkSuite,
} from '@shrike/bench';
import { ModelRouter, loadConfig, resolveCoordinationRoot } from '@shrike/router';
import { atomicWriteJson, atomicWriteText } from '@shrike/store';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../../..');

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function getPositionalArgs(args: string[], flagsWithValues: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (flagsWithValues.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    out.push(a);
  }
  return out;
}

function printBenchHelp(): void {
  console.log(`Usage:
  shrike bench list [--suite <path|golden>] [--json]
  shrike bench run [--suite <path|golden>] [--label <name>] [--engine static-baseline|full] [--config <path>] [--mode quick|standard|deep] [--verify static-only|auto|dynamic] [--patch] [--filter <pattern>] [--concurrency <n>] [--out <dir>]
  shrike bench import --adapter xbow|owasp-crapi|owasp-juice-shop|sarif --source <path> [--suite <path|golden>] [--live-url <url>] [--label <name>] [--max-cases <n>] [--out <file>]
  shrike bench compare <baseline.json> <candidate.json> [...] [--out <dir>] [--format md,json,html]
`);
}

async function cmdList(args: string[]): Promise<number> {
  const suiteArg = getFlagValue(args, '--suite') ?? 'golden';
  const asJson = args.includes('--json');
  const suite = loadBenchmarkSuite(suiteArg);

  if (asJson) {
    console.log(JSON.stringify(suite, null, 2));
    return 0;
  }

  console.log(`Suite: ${suite.name} (${suite.suiteId}) v${suite.version}`);
  console.log(`Adapter: ${suite.sourceAdapter} | Cases: ${suite.cases.length}`);
  console.log('');
  for (const c of suite.cases) {
    console.log(
      `  ${c.id.padEnd(28)} ${c.expected.padEnd(11)} ${c.category.padEnd(16)} pair=${c.pairId ?? '-'}`,
    );
  }
  return 0;
}

async function cmdRun(args: string[]): Promise<number> {
  const suiteArg = getFlagValue(args, '--suite') ?? 'golden';
  const engine = (getFlagValue(args, '--engine') ?? 'static-baseline') as
    | 'static-baseline'
    | 'full';
  const label = getFlagValue(args, '--label') ?? `${engine}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`;
  const configPath = getFlagValue(args, '--config');
  const mode = (getFlagValue(args, '--mode') ?? 'deep') as 'quick' | 'standard' | 'deep';
  const verifyMode = (getFlagValue(args, '--verify') ?? 'static-only') as
    | 'static-only'
    | 'auto'
    | 'dynamic';
  const enablePatch = args.includes('--patch');
  const filter = getFlagValue(args, '--filter');
  const concurrencyRaw = getFlagValue(args, '--concurrency');
  const concurrency = concurrencyRaw ? Number(concurrencyRaw) : 1;
  const outDir = getFlagValue(args, '--out') ?? join('benchmarks', 'results', label);

  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error('--concurrency must be a positive integer');
    return 1;
  }

  const suite = loadBenchmarkSuite(suiteArg);
  let config;
  let routerFactory;

  if (engine === 'full') {
    const loaded = loadConfig(configPath);
    config = loaded.config;
    const coordinationKey = resolveCoordinationRoot(loaded.path);
    routerFactory = () => new ModelRouter(loaded.config, undefined, { coordinationKey });
  } else if (configPath) {
    config = loadConfig(configPath).config;
  }

  const result = await runBenchmarkSuite({
    suite,
    label,
    engine,
    config,
    routerFactory,
    mode,
    verifyMode,
    enablePatch,
    filter,
    concurrency,
    outDir,
  });

  const m = result.metrics;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  console.log(`Benchmark completed: ${result.label} (${result.suiteId})`);
  console.log(`  Output:      ${resolve(outDir, 'run-result.json')}`);
  console.log(`  TP/FP/TN/FN: ${m.tp}/${m.fp}/${m.tn}/${m.fn} (errors: ${m.errorCount})`);
  console.log(`  TPR (Recall):${pct(m.tpr)} | FPR: ${pct(m.fpr)} | F1: ${pct(m.f1)} | Youden: ${pct(m.youdenIndex)}`);
  console.log(`  Pair Acc:    ${m.pairPassed}/${m.pairTotal} (${pct(m.pairAccuracy)})`);
  console.log(`  Cost/Time:   $${m.costAndLatency.totalUsd.toFixed(4)} | ${m.costAndLatency.avgDurationMs.toFixed(1)} ms/case`);
  return m.errorCount > 0 ? 1 : 0;
}

async function cmdImport(args: string[]): Promise<number> {
  const adapter = getFlagValue(args, '--adapter');
  const source = getFlagValue(args, '--source');
  const suiteArg = getFlagValue(args, '--suite') ?? 'golden';
  const liveUrl = getFlagValue(args, '--live-url');
  const label = getFlagValue(args, '--label') ?? 'sarif-import';
  const maxCasesRaw = getFlagValue(args, '--max-cases');
  const maxCases = maxCasesRaw ? Number(maxCasesRaw) : undefined;
  const outPath = getFlagValue(args, '--out');

  if (!adapter || !source) {
    console.error(
      'Usage: shrike bench import --adapter xbow|owasp-crapi|owasp-juice-shop|sarif --source <path> [--out <file>]',
    );
    return 1;
  }

  let payload: unknown;
  let defaultOut: string;

  switch (adapter) {
    case 'xbow': {
      payload = adaptXbowBenchmark(source, { maxCases });
      defaultOut = join('benchmarks', 'results', 'xbow-suite.json');
      break;
    }
    case 'owasp-crapi': {
      const catalog = resolve(REPO_ROOT, 'benchmarks', 'catalogs', 'owasp-crapi.json');
      payload = bindOwaspCatalog(catalog, source, { liveTargetUrl: liveUrl });
      defaultOut = join('benchmarks', 'results', 'owasp-crapi-suite.json');
      break;
    }
    case 'owasp-juice-shop': {
      const catalog = resolve(REPO_ROOT, 'benchmarks', 'catalogs', 'owasp-juice-shop.json');
      payload = bindOwaspCatalog(catalog, source, { liveTargetUrl: liveUrl });
      defaultOut = join('benchmarks', 'results', 'owasp-juice-shop-suite.json');
      break;
    }
    case 'sarif': {
      const suite = loadBenchmarkSuite(suiteArg);
      payload = importSarifToBenchmarkRun({
        suite,
        sarifPath: source,
        label,
      });
      defaultOut = join('benchmarks', 'results', `${label}-run-result.json`);
      break;
    }
    default:
      console.error(`Unknown adapter: ${adapter}`);
      return 1;
  }

  const dest = resolve(outPath ?? defaultOut);
  atomicWriteJson(dest, payload);
  console.log(`Imported (${adapter}) -> ${dest}`);
  return 0;
}

async function cmdCompare(args: string[]): Promise<number> {
  const outDir = getFlagValue(args, '--out') ?? join('benchmarks', 'results', 'comparison');
  const formatRaw = getFlagValue(args, '--format') ?? 'md,json,html';
  const formats = new Set(formatRaw.split(',').map((s) => s.trim()).filter(Boolean));
  const files = getPositionalArgs(args, new Set(['--out', '--format']));

  if (files.length < 2) {
    console.error('Usage: shrike bench compare <baseline.json> <candidate.json> [...] [--out <dir>] [--format md,json,html]');
    return 1;
  }

  const runs = files.map((file) => {
    const abs = resolve(file);
    if (!existsSync(abs)) {
      throw new Error(`Run result file not found: ${abs}`);
    }
    return BenchmarkRunResultSchema.parse(JSON.parse(readFileSync(abs, 'utf8')));
  });

  const report = buildComparisonReport(runs);
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });

  console.log(formatComparisonTerminalTable(report));
  console.log('');

  if (formats.has('json')) {
    const p = join(absOut, 'comparison.json');
    atomicWriteJson(p, report);
    console.log(`  JSON report: ${p}`);
  }
  if (formats.has('md')) {
    const p = join(absOut, 'comparison.md');
    atomicWriteText(p, renderComparisonMarkdown(report));
    console.log(`  MD report:   ${p}`);
  }
  if (formats.has('html')) {
    const p = join(absOut, 'comparison.html');
    atomicWriteText(p, renderComparisonHtml(report));
    console.log(`  HTML report: ${p}`);
  }
  return 0;
}

export async function runBenchCommand(args: string[]): Promise<number> {
  const sub = args[0];
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    printBenchHelp();
    return 0;
  }

  try {
    switch (sub) {
      case 'list':
        return await cmdList(args.slice(1));
      case 'run':
        return await cmdRun(args.slice(1));
      case 'import':
        return await cmdImport(args.slice(1));
      case 'compare':
        return await cmdCompare(args.slice(1));
      default:
        console.error(`Unknown bench subcommand: ${sub}`);
        printBenchHelp();
        return 1;
    }
  } catch (err) {
    console.error(`shrike bench failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
