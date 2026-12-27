import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_PROFILES,
  ModelRouter,
  ROLE_METADATA,
  applyConfigProfile,
  discoverAllProviderModels,
  evaluateModelRecommendation,
  getProviderModelCandidates,
  hydrateCatalogFromCache,
  loadConfigFromYamlString,
  resolveCoordinationRoot,
  saveConfig,
  type ConfigProfileName,
  type DiscoveredModel,
} from '@shrike/router';
import {
  ALL_MODEL_ROLES,
  EffortSchema,
  ModelRoleNameSchema,
  PolicyZoneNameSchema,
  validatePolicyZoneIsolation,
  type EffortLevel,
  type ModelRole,
  type PolicyZone,
  type ProviderConfig,
  type ShrikeConfig,
} from '@shrike/schema';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = resolve(__dirname, '../../../../config.example.yml');

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function defaultConfigPath(explicit?: string): string {
  if (explicit) return resolve(process.cwd(), explicit);
  const local = resolve(process.cwd(), '.shrike/config.yml');
  if (existsSync(local)) return local;
  return local;
}

function loadWorkingConfig(configPath: string): { config: ShrikeConfig; fromTemplate: boolean } {
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8');
    return { config: loadConfigFromYamlString(raw), fromTemplate: false };
  }
  const tpl = readFileSync(TEMPLATE_PATH, 'utf8');
  return { config: loadConfigFromYamlString(tpl), fromTemplate: true };
}

function providerStatusLabel(p: ProviderConfig): string {
  if (p.runtime === 'harness_acp' || p.runtime === 'harness_jsonrpc') {
    const cmd = p.command ?? '';
    return cmd && Bun.which(cmd) ? `CLI OK (${cmd})` : `CLI MISSING (${cmd || 'unset'})`;
  }
  if (p.runtime === 'openai_compat') {
    const keyInfo = p.apiKeyEnv
      ? process.env[p.apiKeyEnv]
        ? 'KEY SET'
        : 'KEY unset'
      : 'no-key';
    return `${p.baseUrl ?? 'unset'} [${keyInfo}]`;
  }
  const keyEnv = p.apiKeyEnv ?? '';
  return keyEnv && process.env[keyEnv] ? `ENV SET (${keyEnv})` : `ENV MISSING (${keyEnv || 'unset'})`;
}

function renderDashboard(config: ShrikeConfig, configPath: string, dirty: boolean, print: (s: string) => void): void {
  print('');
  print(`=== Shrike Model & Role Configurator (${configPath}${dirty ? ' *unsaved' : ''}) ===`);
  print('Strict PolicyZone Isolation: ' + String(config.policyZones.strictZoneIsolation));
  print('');
  print('Roles (OMP-style):');
  ALL_MODEL_ROLES.forEach((role, idx) => {
    const rc = config.modelRoles[role]!;
    const fbs = config.retry.fallbackChains[role] ?? [];
    print(
      `  [${idx + 1}] ${role.padEnd(16)} zone=${rc.policyZone.padEnd(19)} effort=${rc.effort.padEnd(6)} primary=${rc.primary}`,
    );
    if (fbs.length > 0) {
      print(`      fallbacks: ${fbs.join(' -> ')}`);
    }
  });
  print('');
  print('Providers:');
  for (const [id, p] of Object.entries(config.providers)) {
    print(
      `  - ${id.padEnd(22)} ${p.policyZone.padEnd(19)} ${p.runtime.padEnd(16)} ${p.billing.padEnd(13)} ${providerStatusLabel(p)}`,
    );
  }
  print('');
  print('Actions: [1-7] Edit role  [p] Edit/Add provider  [k] Apply preset  [t] Test live  [s] Save & exit  [x] Exit');
}

export interface ModelsInteractiveOptions {
  readonly configPath: string;
  readonly ask: (prompt: string) => Promise<string>;
  readonly print: (line: string) => void;
}

export async function runModelsInteractive(opts: ModelsInteractiveOptions): Promise<number> {
  const loaded = loadWorkingConfig(opts.configPath);
  let config = loaded.config;
  let dirty = loaded.fromTemplate;

  if (loaded.fromTemplate) {
    opts.print(`No config found at ${opts.configPath}; loaded defaults from config.example.yml (save with "s").`);
  }

  while (true) {
    renderDashboard(config, opts.configPath, dirty, opts.print);
    const choice = (await opts.ask('> Select action: ')).trim();

    if (choice === 'x' || choice === 'q' || choice === 'exit') {
      opts.print(dirty ? 'Exited without saving changes.' : 'Done.');
      return 0;
    }

    if (choice === 's' || choice === 'save') {
      validatePolicyZoneIsolation(config);
      saveConfig(config, opts.configPath);
      opts.print(`Saved valid config to ${opts.configPath}`);
      return 0;
    }

    if (choice === 't' || choice === 'test') {
      try {
        const router = new ModelRouter(config, undefined, {
          coordinationKey: resolveCoordinationRoot(opts.configPath),
        });
        const reports = await router.testRoles({ live: true });
        for (const r of reports) {
          const health = r.primary.health
            ? `${r.primary.health.ok ? 'UP' : 'DOWN'} (${r.primary.health.detail ?? ''})`
            : 'n/a';
          opts.print(`  [${r.isolationOk ? 'OK' : 'FAIL'}] ${r.role} -> ${r.primary.ref} | ${health}`);
        }
      } catch (err) {
        opts.print(`  Test failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    if (choice === 'k' || choice === 'preset') {
      const names = Object.keys(CONFIG_PROFILES) as ConfigProfileName[];
      opts.print('Presets:');
      names.forEach((n, i) => {
        const p = CONFIG_PROFILES[n];
        opts.print(`  [${i + 1}] ${p.id} — ${p.label}: ${p.description}`);
      });
      const sel = (await opts.ask('  Choose preset [1-4] or name (blank to cancel): ')).trim();
      if (!sel) continue;
      const idx = Number(sel);
      const picked = Number.isInteger(idx) && idx >= 1 && idx <= names.length
        ? names[idx - 1]
        : names.find((n) => n === sel);
      if (!picked) {
        opts.print(`  Invalid preset: ${sel}`);
        continue;
      }
      try {
        config = applyConfigProfile(config, picked);
        dirty = true;
        opts.print(`  Applied preset "${picked}".`);
      } catch (err) {
        opts.print(`  Failed to apply preset: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    if (choice === 'p' || choice === 'provider') {
      const ids = Object.keys(config.providers);
      opts.print('Providers:');
      ids.forEach((id, i) => opts.print(`  [${i + 1}] ${id} (${config.providers[id]!.policyZone}/${config.providers[id]!.runtime})`));
      opts.print('  [n] Add new openai_compat provider');
      const sel = (await opts.ask('  Choose provider number/id or "n" (blank to cancel): ')).trim();
      if (!sel) continue;

      if (sel === 'n') {
        const newId = (await opts.ask('  New provider ID: ')).trim();
        if (!newId || config.providers[newId]) {
          opts.print('  Invalid or duplicate provider ID.');
          continue;
        }
        const zoneRaw = (await opts.ask('  policyZone (sandbox_verifier|fast_utility|defensive_frontier): ')).trim();
        const zoneParsed = PolicyZoneNameSchema.safeParse(zoneRaw || 'sandbox_verifier');
        if (!zoneParsed.success) {
          opts.print('  Invalid policyZone.');
          continue;
        }
        const baseUrl = (await opts.ask('  baseUrl (e.g. http://127.0.0.1:8000/v1): ')).trim();
        const apiKeyEnv = (await opts.ask('  apiKeyEnv (optional, e.g. LOCAL_VLLM_API_KEY): ')).trim();
        const candidate: ShrikeConfig = structuredClone(config);
        candidate.providers[newId] = {
          runtime: 'openai_compat',
          baseUrl: baseUrl || 'http://127.0.0.1:8000/v1',
          apiKeyEnv: apiKeyEnv || undefined,
          policyZone: zoneParsed.data,
          billing: 'self_hosted',
        };
        try {
          validatePolicyZoneIsolation(candidate);
          config = candidate;
          dirty = true;
          opts.print(`  Added provider "${newId}" in zone "${zoneParsed.data}".`);
        } catch (err) {
          opts.print(`  Rejected: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      const idx = Number(sel);
      const pid = Number.isInteger(idx) && idx >= 1 && idx <= ids.length
        ? ids[idx - 1]!
        : ids.find((x) => x === sel);
      if (!pid) {
        opts.print(`  Unknown provider: ${sel}`);
        continue;
      }
      const cur = config.providers[pid]!;
      const next = structuredClone(config);
      const target = next.providers[pid]!;
      if (cur.runtime === 'openai_compat') {
        const url = (await opts.ask(`  baseUrl [${cur.baseUrl ?? ''}]: `)).trim();
        if (url) target.baseUrl = url;
        const env = (await opts.ask(`  apiKeyEnv [${cur.apiKeyEnv ?? ''}]: `)).trim();
        if (env) target.apiKeyEnv = env;
      } else if (cur.runtime === 'direct_api') {
        const env = (await opts.ask(`  apiKeyEnv [${cur.apiKeyEnv ?? ''}]: `)).trim();
        if (env) target.apiKeyEnv = env;
        const url = (await opts.ask(`  baseUrl [${cur.baseUrl ?? ''}]: `)).trim();
        if (url) target.baseUrl = url;
      } else {
        const cmd = (await opts.ask(`  command [${cur.command ?? ''}]: `)).trim();
        if (cmd) target.command = cmd;
      }
      try {
        validatePolicyZoneIsolation(next);
        config = next;
        dirty = true;
        opts.print(`  Updated provider "${pid}".`);
      } catch (err) {
        opts.print(`  Rejected: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    // Role selection by 1..7 or role name
    let role: ModelRole | undefined;
    const roleIdx = Number(choice);
    if (Number.isInteger(roleIdx) && roleIdx >= 1 && roleIdx <= ALL_MODEL_ROLES.length) {
      role = ALL_MODEL_ROLES[roleIdx - 1];
    } else {
      const parsed = ModelRoleNameSchema.safeParse(choice);
      if (parsed.success) role = parsed.data;
    }

    if (!role) {
      opts.print(`Unknown choice "${choice}".`);
      continue;
    }

    const roleCfg = config.modelRoles[role]!;
    const meta = ROLE_METADATA[role];
    const zone: PolicyZone = roleCfg.policyZone;

    const catalog = hydrateCatalogFromCache(config);
    const sourceRank: Record<DiscoveredModel['source'], number> = {
      custom: -1,
      live: 0,
      cache: 1,
      configured: 2,
      preset: 3,
    };
    const presetCandidates: DiscoveredModel[] = [];
    for (const pid of Object.keys(config.providers)) {
      presetCandidates.push(...getProviderModelCandidates(config, pid, catalog));
    }
    presetCandidates.sort((a, b) => {
      const sr = sourceRank[a.source] - sourceRank[b.source];
      if (sr !== 0) return sr;
      const ra = evaluateModelRecommendation(role, a.id, config.providers[a.providerId]).recommended ? 0 : 1;
      const rb = evaluateModelRecommendation(role, b.id, config.providers[b.providerId]).recommended ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return a.ref.localeCompare(b.ref);
    });
    const presetRefs = presetCandidates.map((m) => m.ref);

    opts.print('');
    opts.print(`Editing role: ${role} — ${meta.title}`);
    opts.print(`  Recommended: ${meta.recommendedHint}`);
    opts.print(`  Zone: ${zone} (hard-isolated) | ${meta.description}`);
    opts.print(`  Current primary: ${roleCfg.primary} (effort=${roleCfg.effort})`);
    opts.print('  Available models (live/cached first, all providers):');
    presetCandidates.slice(0, 30).forEach((m, i) => {
      const rec = evaluateModelRecommendation(role, m.id, config.providers[m.providerId]);
      const recTag = rec.tag ? ` ${rec.recommended ? rec.tag : `[${rec.tag}]`}` : '';
      opts.print(`    [${i + 1}] ${m.ref} [${m.source}]${recTag}`);
    });
    if (presetCandidates.length > 30) {
      opts.print(`    ... (${presetCandidates.length - 30} more; type <provider>/<model> directly)`);
    }
    const rawPrimary = (
      await opts.ask('  Choose # or enter <provider>/<model> (blank keeps current): ')
    ).trim();

    let nextPrimary = roleCfg.primary;
    if (rawPrimary) {
      const pIdx = Number(rawPrimary);
      nextPrimary =
        Number.isInteger(pIdx) && pIdx >= 1 && pIdx <= presetRefs.length
          ? presetRefs[pIdx - 1]!
          : rawPrimary;
    }

    const rawEffort = (
      await opts.ask(`  Effort (low|medium|high|xhigh) [${roleCfg.effort}]: `)
    ).trim();
    let nextEffort: EffortLevel = roleCfg.effort;
    if (rawEffort) {
      const effParsed = EffortSchema.safeParse(rawEffort);
      if (!effParsed.success) {
        opts.print(`  Invalid effort "${rawEffort}".`);
        continue;
      }
      nextEffort = effParsed.data;
    }

    const curFbs = config.retry.fallbackChains[role] ?? [];
    const rawFbs = (
      await opts.ask(`  Fallbacks comma-separated (blank keeps current: ${curFbs.join(', ')}): `)
    ).trim();
    const nextFbs = rawFbs
      ? rawFbs.split(',').map((s) => s.trim()).filter(Boolean)
      : curFbs;

    const candidate = structuredClone(config);
    let verifierAdvisory: string | undefined;
    const slash = nextPrimary.indexOf('/');
    if (slash > 0 && slash < nextPrimary.length - 1) {
      const pid = nextPrimary.slice(0, slash);
      const mid = nextPrimary.slice(slash + 1);
      const provider = candidate.providers[pid];
      if (provider && provider.policyZone !== zone) {
        const suffix =
          zone === 'fast_utility'
            ? '_fast'
            : zone === 'sandbox_verifier'
              ? '_sandbox'
              : '_frontier';
        const aliasId = pid.endsWith(suffix) ? pid : `${pid}${suffix}`;
        if (!candidate.providers[aliasId]) {
          candidate.providers[aliasId] = { ...provider, policyZone: zone };
        }
        nextPrimary = `${aliasId}/${mid}`;
      }
      const finalPid = nextPrimary.slice(0, nextPrimary.indexOf('/'));
      const finalProvider = candidate.providers[finalPid];
      if (role === 'poc_verifier' && finalProvider && finalProvider.billing !== 'self_hosted') {
        verifierAdvisory =
          '  提示: 建议使用自部署或无审查模型以保证动态验证质量。';
      }
    }
    candidate.modelRoles[role] = {
      primary: nextPrimary,
      effort: nextEffort,
      policyZone: zone,
    };
    candidate.retry.fallbackChains[role] = nextFbs;

    try {
      validatePolicyZoneIsolation(candidate);
      config = candidate;
      dirty = true;
      opts.print(`  Updated ${role} -> ${nextPrimary} (effort=${nextEffort}).`);
      if (verifierAdvisory) opts.print(verifierAdvisory);
    } catch (err) {
      opts.print(`  PolicyZone violation rejected: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function printModelsHelp(): void {
  console.log(`Usage:
  shrike models [--config <path>]                         # Interactive role/model configurator
  shrike models list [--config <path>] [--json]           # List 7 roles & providers
  shrike models discover [--provider <id>] [--config <path>] [--json] # Fetch live models from provider /models
  shrike models set <role> <provider/model> [--effort <low|medium|high|xhigh>] [--fallbacks <a/b,c/d>] [--config <path>]
  shrike models preset <hybrid-byos|direct-api|max-quality|budget-saver> [--config <path>]
  shrike models provider set <providerId> [--base-url <url>] [--api-key-env <env>] [--command <cmd>] [--config <path>]
`);
}

export async function runModelsCommand(args: string[]): Promise<number> {
  if (args.includes('-h') || args.includes('--help')) {
    printModelsHelp();
    return 0;
  }

  const configPath = defaultConfigPath(getFlagValue(args, '--config'));
  const sub = args[0];

  try {
    if (!sub || sub === 'interactive' || sub.startsWith('--')) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await runModelsInteractive({
          configPath,
          ask: (prompt) => rl.question(prompt),
          print: (line) => console.log(line),
        });
      } finally {
        rl.close();
      }
    }

    if (sub === 'list') {
      const { config, fromTemplate } = loadWorkingConfig(configPath);
      if (args.includes('--json')) {
        console.log(
          JSON.stringify(
            {
              configPath,
              fromTemplate,
              modelRoles: config.modelRoles,
              fallbackChains: config.retry.fallbackChains,
              providers: config.providers,
            },
            null,
            2,
          ),
        );
        return 0;
      }
      renderDashboard(config, configPath, fromTemplate, (s) => console.log(s));
      return 0;
    }

    if (sub === 'discover') {
      const providerId = getFlagValue(args, '--provider');
      const { config } = loadWorkingConfig(configPath);
      if (providerId && !Object.hasOwn(config.providers, providerId)) {
        console.error(`Unknown provider "${providerId}" in ${configPath}`);
        return 1;
      }
      const results = await discoverAllProviderModels(config, { providerId });
      const selected = providerId ? results[providerId] : undefined;
      const exitCode = selected && selected.status !== 'ok' && selected.status !== 'static_only' ? 1 : 0;
      if (args.includes('--json')) {
        console.log(JSON.stringify(results, null, 2));
        return exitCode;
      }
      for (const [pid, res] of Object.entries(results)) {
        console.log(`[${res.status}] ${pid} (${res.latencyMs}ms) — ${res.detail ?? ''}`);
        for (const m of res.models.slice(0, 40)) {
          console.log(`    - ${m.ref} [${m.source}]`);
        }
        if (res.models.length > 40) {
          console.log(`    ... (${res.models.length - 40} more)`);
        }
      }
      return exitCode;
    }

    if (sub === 'preset') {
      const profileName = args[1] as ConfigProfileName | undefined;
      if (!profileName || !(profileName in CONFIG_PROFILES)) {
        console.error(
          `Usage: shrike models preset <${Object.keys(CONFIG_PROFILES).join('|')}> [--config <path>]`,
        );
        return 1;
      }
      const { config } = loadWorkingConfig(configPath);
      const updated = applyConfigProfile(config, profileName);
      saveConfig(updated, configPath);
      console.log(`Applied preset "${profileName}" and saved to ${configPath}`);
      return 0;
    }

    if (sub === 'set') {
      const roleRaw = args[1];
      const modelRef = args[2];
      const roleParsed = ModelRoleNameSchema.safeParse(roleRaw);
      if (!roleParsed.success || !modelRef) {
        console.error(
          `Usage: shrike models set <${ALL_MODEL_ROLES.join('|')}> <provider/model> [--effort <low|medium|high|xhigh>] [--fallbacks <a/b,c/d>] [--config <path>]`,
        );
        return 1;
      }
      const role = roleParsed.data;
      const { config } = loadWorkingConfig(configPath);
      const next = structuredClone(config);
      const prev = next.modelRoles[role]!;
      const effortFlag = getFlagValue(args, '--effort');
      const effort: EffortLevel = effortFlag
        ? EffortSchema.parse(effortFlag)
        : prev.effort;
      const fbsFlag = getFlagValue(args, '--fallbacks');

      next.modelRoles[role] = {
        primary: modelRef,
        effort,
        policyZone: prev.policyZone,
      };
      if (fbsFlag !== undefined) {
        next.retry.fallbackChains[role] = fbsFlag
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }

      validatePolicyZoneIsolation(next);
      saveConfig(next, configPath);
      console.log(`Updated ${role} -> ${modelRef} (effort=${effort}) in ${configPath}`);
      return 0;
    }

    if (sub === 'provider' && args[1] === 'set') {
      const providerId = args[2];
      if (!providerId) {
        console.error(
          'Usage: shrike models provider set <providerId> [--base-url <url>] [--api-key-env <env>] [--command <cmd>] [--config <path>]',
        );
        return 1;
      }
      const { config } = loadWorkingConfig(configPath);
      const next = structuredClone(config);
      const target = next.providers[providerId];
      if (!target) {
        console.error(`Unknown provider "${providerId}". Available: ${Object.keys(next.providers).join(', ')}`);
        return 1;
      }
      const baseUrl = getFlagValue(args, '--base-url');
      const apiKeyEnv = getFlagValue(args, '--api-key-env');
      const command = getFlagValue(args, '--command');
      if (baseUrl) target.baseUrl = baseUrl;
      if (apiKeyEnv) target.apiKeyEnv = apiKeyEnv;
      if (command) target.command = command;

      validatePolicyZoneIsolation(next);
      saveConfig(next, configPath);
      console.log(`Updated provider "${providerId}" in ${configPath}`);
      return 0;
    }

    console.error(`Unknown models subcommand: ${sub}`);
    printModelsHelp();
    return 1;
  } catch (err) {
    console.error(`shrike models failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
