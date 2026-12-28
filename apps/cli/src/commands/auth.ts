import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_LOGIN_PROVIDERS,
  buildProviderConfigFromLogin,
  discoverAllProviderModels,
  getDefaultAuthStore,
  getLoginProviderDef,
  loadConfigFromYamlString,
  maskSecret,
  registerLoggedInProviderInConfig,
  resolveProviderAuth,
  saveConfig,
  validateApiKeyEndpoint,
  type LoginProviderDef,
} from '@shrike/router';
import type { ShrikeConfig } from '@shrike/schema';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = resolve(__dirname, '../../../../config.example.yml');

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function defaultConfigPath(explicit?: string): string {
  return explicit ? resolve(process.cwd(), explicit) : resolve(process.cwd(), '.shrike/config.yml');
}

function loadWorkingConfig(configPath: string): ShrikeConfig {
  if (existsSync(configPath)) {
    return loadConfigFromYamlString(readFileSync(configPath, 'utf8'));
  }
  return loadConfigFromYamlString(readFileSync(TEMPLATE_PATH, 'utf8'));
}

async function readSecretFromTty(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(prompt)).trim();
    } finally {
      rl.close();
    }
  }

  return await new Promise<string>((resolveSecret, rejectSecret) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    let buf = '';

    const cleanup = () => {
      stdin.off('data', onData);
      try {
        stdin.setRawMode(Boolean(prevRaw));
      } catch {
        // ignore
      }
      stdin.pause();
    };

    const onData = (chunk: Buffer | string) => {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolveSecret(buf.trim());
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          rejectSecret(new Error('Cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          buf += ch;
          process.stdout.write('•');
        }
      }
    };

    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function readStdinAll(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function tryReadGhToken(): string | null {
  if (!Bun.which('gh')) return null;
  try {
    const proc = Bun.spawnSync(['gh', 'auth', 'token'], {
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (proc.exitCode === 0) {
      const tok = proc.stdout.toString('utf8').trim();
      return tok || null;
    }
  } catch {
    // ignore
  }
  return null;
}

function authBadge(source: string, expired?: boolean): string {
  if (expired) return '[expired]';
  switch (source) {
    case 'api_key':
      return '[logged in]';
    case 'oauth':
      return '[oauth]';
    case 'env':
      return '[env]';
    case 'cli_harness':
      return '[cli]';
    default:
      return '[ ]';
  }
}

function collectStatusRows(configPath: string): Array<{
  providerId: string;
  name: string;
  category: string;
  policyZone: string;
  source: string;
  expired: boolean;
  detail: string;
  baseUrl?: string;
  accountLabel?: string;
}> {
  const authStore = getDefaultAuthStore();
  let config: ShrikeConfig | null = null;
  try {
    config = loadWorkingConfig(configPath);
  } catch {
    config = null;
  }

  const seen = new Set<string>();
  const rows: Array<{
    providerId: string;
    name: string;
    category: string;
    policyZone: string;
    source: string;
    expired: boolean;
    detail: string;
    baseUrl?: string;
    accountLabel?: string;
  }> = [];

  for (const def of BUILTIN_LOGIN_PROVIDERS) {
    seen.add(def.id);
    const cfg = config?.providers[def.id] ?? buildProviderConfigFromLogin(def);
    const resolved = resolveProviderAuth(def.id, cfg, authStore);
    rows.push({
      providerId: def.id,
      name: def.name,
      category: def.category,
      policyZone: cfg.policyZone,
      source: resolved.source,
      expired: Boolean(resolved.expired),
      detail: resolved.detail,
      baseUrl: resolved.baseUrl ?? cfg.baseUrl,
      accountLabel: resolved.accountLabel,
    });
  }

  if (config) {
    for (const [pid, p] of Object.entries(config.providers)) {
      if (seen.has(pid)) continue;
      const resolved = resolveProviderAuth(pid, p, authStore);
      rows.push({
        providerId: pid,
        name: pid,
        category: 'custom',
        policyZone: p.policyZone,
        source: resolved.source,
        expired: Boolean(resolved.expired),
        detail: resolved.detail,
        baseUrl: resolved.baseUrl ?? p.baseUrl,
        accountLabel: resolved.accountLabel,
      });
    }
  }

  return rows;
}

function printAuthHelp(): void {
  console.log(`Usage:
  shrike login [provider-id] [--config <path>] [--account <label>] [--base-url <url>] [--key-stdin] [--no-save]
  shrike logout [provider-id] [--all] [--account <label>]
  shrike auth [status|list] [--config <path>] [--json]

Built-in providers:
${BUILTIN_LOGIN_PROVIDERS.map((p) => `  - ${p.id.padEnd(20)} ${p.name} (${p.category})`).join('\n')}
`);
}

export async function runLoginCommand(args: string[]): Promise<number> {
  if (args.includes('-h') || args.includes('--help')) {
    printAuthHelp();
    return 0;
  }

  const configPath = defaultConfigPath(getFlagValue(args, '--config'));
  const accountLabel = getFlagValue(args, '--account') ?? 'default';
  const explicitBaseUrl = getFlagValue(args, '--base-url');
  const keyStdin = args.includes('--key-stdin');
  const noSave = args.includes('--no-save');
  const positionalProvider = args.find(
    (a, idx) =>
      !a.startsWith('-') &&
      args[idx - 1] !== '--config' &&
      args[idx - 1] !== '--account' &&
      args[idx - 1] !== '--base-url',
  );

  const authStore = getDefaultAuthStore();
  let def: LoginProviderDef | undefined;

  const rl =
    !keyStdin && process.stdin.isTTY
      ? createInterface({ input: process.stdin, output: process.stdout })
      : null;

  try {
    if (positionalProvider) {
      def = getLoginProviderDef(positionalProvider);
      if (!def) {
        console.error(
          `Unknown login provider "${positionalProvider}". Available: ${BUILTIN_LOGIN_PROVIDERS.map((p) => p.id).join(', ')}`,
        );
        return 1;
      }
    } else {
      if (!rl) {
        console.error('Non-interactive login requires a provider ID: shrike login <provider-id>');
        return 1;
      }
      console.log('Select a provider to log in:');
      BUILTIN_LOGIN_PROVIDERS.forEach((p, idx) => {
        const cfg = buildProviderConfigFromLogin(p);
        const resolved = resolveProviderAuth(p.id, cfg, authStore);
        console.log(
          `  [${String(idx + 1).padStart(2)}] ${authBadge(resolved.source, resolved.expired).padEnd(11)} ${p.id.padEnd(19)} ${p.name}`,
        );
      });
      const sel = (await rl.question('\n> Choose provider [# or id]: ')).trim();
      if (!sel) {
        console.log('Cancelled.');
        return 0;
      }
      const num = Number(sel);
      def =
        Number.isInteger(num) && num >= 1 && num <= BUILTIN_LOGIN_PROVIDERS.length
          ? BUILTIN_LOGIN_PROVIDERS[num - 1]
          : getLoginProviderDef(sel);
      if (!def) {
        console.error(`Invalid provider selection: ${sel}`);
        return 1;
      }
    }

    console.log(`\nLogging in to ${def.name} (${def.id})...`);
    console.log(`  PolicyZone: ${def.defaultPolicyZone} · Billing: ${def.defaultBilling}`);

    // BYOS official local CLI subscription flow
    if (def.category === 'subscription_cli') {
      const cmd = def.cliCommand ?? def.id;
      const found = Bun.which(cmd);
      if (!found) {
        console.error(`CLI executable "${cmd}" was not found in PATH.`);
        if (def.authUrl) console.error(`Install docs: ${def.authUrl}`);
        return 1;
      }
      console.log(`  Detected ${cmd} at ${found}`);
      if (rl && def.cliLoginArgs && def.cliLoginArgs.length > 0) {
        const answer = (
          await rl.question(`  Run "${cmd} ${def.cliLoginArgs.join(' ')}" now? [y/N]: `)
        )
          .trim()
          .toLowerCase();
        if (answer === 'y' || answer === 'yes') {
          rl.close();
          const res = Bun.spawnSync([cmd, ...def.cliLoginArgs], {
            stdio: ['inherit', 'inherit', 'inherit'],
          });
          if (res.exitCode !== 0) {
            console.error(`${cmd} login exited with code ${res.exitCode}.`);
            return res.exitCode ?? 1;
          }
        }
      }
      authStore.saveCredential({
        providerId: def.id,
        type: 'cli_harness',
        accountLabel,
        accessToken: '',
        metadata: { cliPath: found },
      });
      if (!noSave) {
        const cfg = loadWorkingConfig(configPath);
        const updated = registerLoggedInProviderInConfig(cfg, def);
        saveConfig(updated, configPath);
        console.log(`Saved provider "${def.id}" to ${configPath} (no secrets stored in YAML).`);
      }
      console.log(`Recorded ${def.id} CLI auth in ${authStore.dbPath}.`);
      return 0;
    }

    // API / Token Plan / Self-hosted endpoint selection
    let baseUrl = explicitBaseUrl ?? def.defaultBaseUrl ?? '';
    let protocol: 'openai' | 'anthropic' = def.defaultProtocol ?? 'openai';

    if (!explicitBaseUrl && def.endpoints && def.endpoints.length > 0 && rl) {
      console.log('\nSelect endpoint / protocol:');
      def.endpoints.forEach((ep, idx) => {
        console.log(
          `  [${idx + 1}] ${ep.label}${ep.baseUrl ? ` — ${ep.baseUrl}` : ''}`,
        );
      });
      const epSel = (await rl.question(`> Endpoint [1-${def.endpoints.length}] (default 1): `)).trim();
      const epIdx = epSel ? Number(epSel) - 1 : 0;
      const chosen = def.endpoints[epIdx >= 0 && epIdx < def.endpoints.length ? epIdx : 0]!;
      protocol = chosen.protocol;
      if (chosen.baseUrl) {
        baseUrl = chosen.baseUrl;
      } else {
        const customUrl = (await rl.question('> Custom Base URL: ')).trim();
        if (!customUrl) {
          console.error('Base URL is required.');
          return 1;
        }
        baseUrl = customUrl;
      }
    }

    if (def.authUrl) {
      console.log(`  API key page: ${def.authUrl}`);
    }

    // Close readline before switching stdin to raw masked password input
    rl?.close();

    let apiKey = '';
    if (keyStdin) {
      apiKey = await readStdinAll();
    } else if (def.id === 'github_models') {
      const ghTok = tryReadGhToken();
      if (ghTok && process.stdin.isTTY) {
        const confirmRl = createInterface({ input: process.stdin, output: process.stdout });
        const useGh = (
          await confirmRl.question('Detected logged-in "gh" CLI. Reuse `gh auth token`? [Y/n]: ')
        )
          .trim()
          .toLowerCase();
        confirmRl.close();
        if (useGh !== 'n' && useGh !== 'no') {
          apiKey = ghTok;
        }
      }
    }

    if (!apiKey && !keyStdin) {
      const promptText = def.requireApiKey
        ? `Enter API key for ${def.id} (masked): `
        : `Enter API key for ${def.id} (optional, Enter to skip): `;
      apiKey = await readSecretFromTty(promptText);
    }

    if (def.requireApiKey && !apiKey) {
      console.error('API key is required for this provider.');
      return 1;
    }

    console.log(`Validating ${baseUrl} (${protocol})...`);
    const validation = await validateApiKeyEndpoint({
      baseUrl,
      protocol,
      apiKey,
      providerId: def.id,
    });

    if (!validation.ok) {
      console.error(`Validation failed: ${validation.detail}`);
      let forceSave = false;
      if (def.category === 'self_hosted' && process.stdin.isTTY) {
        const confirmRl = createInterface({ input: process.stdin, output: process.stdout });
        const ans = (
          await confirmRl.question('Save self-hosted endpoint anyway while offline? [y/N]: ')
        )
          .trim()
          .toLowerCase();
        confirmRl.close();
        forceSave = ans === 'y' || ans === 'yes';
      }
      if (!forceSave) {
        return 1;
      }
    } else {
      console.log(`  OK: ${validation.detail}`);
    }

    const cfg = noSave ? undefined : loadWorkingConfig(configPath);
    const updated = cfg ? registerLoggedInProviderInConfig(cfg, def, { baseUrl, protocol }) : undefined;
    authStore.saveCredential({
      providerId: def.id,
      type: 'api_key',
      accountLabel,
      accessToken: apiKey,
      baseUrl,
      metadata: { protocol, modelsCount: validation.modelsCount },
    });
    console.log(
      `Stored credential for "${def.id}" (${maskSecret(apiKey)}, account="${accountLabel}") in ${authStore.dbPath} (0600).`,
    );

    if (updated && cfg) {
      if (!existsSync(configPath) || JSON.stringify(cfg.providers) !== JSON.stringify(updated.providers)) {
        saveConfig(updated, configPath);
        console.log(`Updated ${configPath} (provider metadata only — zero secrets written to YAML).`);
      }

      const discovered = await discoverAllProviderModels(updated, {
        providerId: def.id,
        authStore,
      });
      const entry = discovered[def.id];
      if (entry && entry.models.length > 0) {
        console.log(
          `Discovered ${entry.models.length} model(s): ${entry.models.slice(0, 8).map((m) => m.id).join(', ')}${entry.models.length > 8 ? ' ...' : ''}`,
        );
      }
    }

    return 0;
  } catch (err) {
    console.error(`Login failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    try {
      rl?.close();
    } catch {
      // ignore if already closed
    }
  }
}

export async function runLogoutCommand(args: string[]): Promise<number> {
  if (args.includes('-h') || args.includes('--help')) {
    printAuthHelp();
    return 0;
  }

  const authStore = getDefaultAuthStore();
  if (args.includes('--all')) {
    const count = authStore.clearAll();
    console.log(`Removed ${count} stored credential(s) from ${authStore.dbPath}.`);
    return 0;
  }

  const accountLabel = getFlagValue(args, '--account');
  const providerId = args.find((a, idx) => !a.startsWith('-') && args[idx - 1] !== '--account');
  if (!providerId) {
    const creds = authStore.listCredentials();
    if (creds.length === 0) {
      console.log('No stored credentials found.');
      return 0;
    }
    console.log('Stored credentials:');
    for (const c of creds) {
      console.log(`  - ${c.providerId} (account=${c.accountLabel}, type=${c.type})`);
    }
    console.log('Usage: shrike logout <provider-id> [--account <label>] | shrike logout --all');
    return 1;
  }

  const count = authStore.deleteCredential(providerId, accountLabel);
  console.log(
    count > 0
      ? `Logged out "${providerId}" (removed ${count} credential(s) from ${authStore.dbPath}).`
      : `No stored credential found for "${providerId}"${accountLabel ? ` (account=${accountLabel})` : ''}.`,
  );
  return 0;
}

export async function runAuthCommand(args: string[]): Promise<number> {
  if (args.includes('-h') || args.includes('--help')) {
    printAuthHelp();
    return 0;
  }

  const sub = args[0];
  if (sub === 'login') {
    return await runLoginCommand(args.slice(1));
  }
  if (sub === 'logout') {
    return await runLogoutCommand(args.slice(1));
  }

  const configPath = defaultConfigPath(getFlagValue(args, '--config'));
  const rows = collectStatusRows(configPath);

  if (args.includes('--json')) {
    console.log(
      JSON.stringify(
        {
          authDbPath: getDefaultAuthStore().dbPath,
          providers: rows,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.log(`Auth Store: ${getDefaultAuthStore().dbPath}`);
  console.log(`Config:     ${configPath}\n`);
  console.log(
    `${'Provider'.padEnd(20)} ${'Category'.padEnd(18)} ${'Source'.padEnd(12)} ${'Zone'.padEnd(19)} Detail`,
  );
  console.log('-'.repeat(96));
  for (const r of rows) {
    const src = r.expired ? 'oauth(exp)' : r.source;
    console.log(
      `${r.providerId.padEnd(20)} ${r.category.padEnd(18)} ${src.padEnd(12)} ${r.policyZone.padEnd(19)} ${r.detail}`,
    );
  }
  console.log('\nTip: run `shrike login` or `/login` inside TUI to sign in to a provider.');
  return 0;
}
