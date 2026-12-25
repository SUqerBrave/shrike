import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelsCommand } from './models';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = resolve(__dirname, '../../../../config.example.yml');

export async function runInit(args: string[]): Promise<number> {
  const force = args.includes('--force');
  const interactive = args.includes('-i') || args.includes('--interactive');
  const targetPath = resolve(process.cwd(), '.shrike/config.yml');

  if (existsSync(targetPath) && !force && !interactive) {
    console.error(`Config already exists at ${targetPath}. Pass --force to overwrite or -i to configure interactively.`);
    return 1;
  }

  if (!existsSync(targetPath) || force) {
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(TEMPLATE_PATH, targetPath);
    console.log(`Initialized Shrike config at ${targetPath}`);
  }

  if (interactive) {
    return await runModelsCommand(['interactive', '--config', targetPath]);
  }

  console.log('Next step: run "shrike models" for interactive role/model setup, then "shrike router test"');
  return 0;
}
