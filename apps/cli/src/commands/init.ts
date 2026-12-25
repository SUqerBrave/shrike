import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = resolve(__dirname, '../../../../config.example.yml');

export function runInit(args: string[]): number {
  const force = args.includes('--force');
  const targetPath = resolve(process.cwd(), '.shrike/config.yml');

  if (existsSync(targetPath) && !force) {
    console.error(`Config already exists at ${targetPath}. Pass --force to overwrite.`);
    return 1;
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  copyFileSync(TEMPLATE_PATH, targetPath);
  console.log(`Initialized Shrike config at ${targetPath}`);
  console.log('Next step: edit .shrike/config.yml and run "shrike router test"');
  return 0;
}
