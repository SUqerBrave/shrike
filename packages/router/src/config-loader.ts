import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  ShrikeConfigSchema,
  validatePolicyZoneIsolation,
  type ShrikeConfig,
} from '@shrike/schema';

export function resolveConfigPath(explicitPath?: string, cwd = process.cwd()): string {
  if (explicitPath) {
    const abs = resolve(cwd, explicitPath);
    if (!existsSync(abs)) {
      throw new Error(`Config file not found: ${abs}`);
    }
    return abs;
  }

  const candidates = [
    resolve(cwd, '.shrike/config.yml'),
    resolve(homedir(), '.shrike/config.yml'),
    resolve(cwd, 'config.example.yml'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `No Shrike config file found. Run "shrike init" or pass --config <path>. Searched: ${candidates.join(', ')}`,
  );
}

export function loadConfigFromYamlString(rawYaml: string): ShrikeConfig {
  const parsed: unknown = Bun.YAML.parse(rawYaml);
  const config = ShrikeConfigSchema.parse(parsed);
  validatePolicyZoneIsolation(config);
  return config;
}

export function loadConfig(explicitPath?: string, cwd = process.cwd()): {
  config: ShrikeConfig;
  path: string;
} {
  const path = resolveConfigPath(explicitPath, cwd);
  const rawYaml = readFileSync(path, 'utf8');
  const config = loadConfigFromYamlString(rawYaml);
  return { config, path };
}
