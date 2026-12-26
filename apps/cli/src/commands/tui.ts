import { launchTui, type TuiTab } from '@shrike/tui';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

const VALID_TABS = new Set<TuiTab>(['audit', 'models', 'findings', 'bench', 'doctor']);

export async function runTuiCommand(args: string[]): Promise<number> {
  const configPath = getFlagValue(args, '--config');
  const tabRaw = getFlagValue(args, '--tab') as TuiTab | undefined;
  const targetPath = getFlagValue(args, '-t') ?? getFlagValue(args, '--target');

  if (tabRaw && !VALID_TABS.has(tabRaw)) {
    console.error(`Invalid --tab "${tabRaw}". Valid tabs: audit, models, findings, bench, doctor`);
    return 1;
  }

  return await launchTui({
    configPath,
    initialTab: tabRaw,
    targetPath,
  });
}
