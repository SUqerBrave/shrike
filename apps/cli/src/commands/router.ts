import { ModelRouter, loadConfig, resolveCoordinationRoot } from '@shrike/router';
import { ModelRoleNameSchema, type ModelRole } from '@shrike/schema';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

export async function runRouterCommand(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub !== 'test') {
    console.error('Usage: shrike router test [--config <path>] [--role <name>] [--live] [--json]');
    return 1;
  }

  const configPath = getFlagValue(args, '--config');
  const roleFlag = getFlagValue(args, '--role');
  const live = args.includes('--live');
  const asJson = args.includes('--json');

  let role: ModelRole | undefined;
  if (roleFlag) {
    const parsed = ModelRoleNameSchema.safeParse(roleFlag);
    if (!parsed.success) {
      console.error(`Unknown role "${roleFlag}". Valid roles: ${ModelRoleNameSchema.options.join(', ')}`);
      return 1;
    }
    role = parsed.data;
  }

  try {
    const { config, path } = loadConfig(configPath);
    const router = new ModelRouter(config, undefined, {
      coordinationKey: resolveCoordinationRoot(path),
    });
    const reports = await router.testRoles({ role, live });

    if (asJson) {
      console.log(JSON.stringify({ configPath: path, strictZoneIsolation: config.policyZones.strictZoneIsolation, reports }, null, 2));
      return reports.every((r) => r.isolationOk) ? 0 : 1;
    }

    console.log(`Router check passed (${path})`);
    console.log(`Strict PolicyZone isolation: ${config.policyZones.strictZoneIsolation}`);
    console.log('');
    for (const r of reports) {
      const status = r.isolationOk ? 'OK' : 'VIOLATION';
      const livePrimary = r.primary.health
        ? ` | health=${r.primary.health.ok ? 'UP' : 'DOWN'} (${r.primary.health.detail ?? ''})`
        : '';
      console.log(
        `[${status}] ${r.role} (zone=${r.policyZone}, effort=${r.effort}) -> ${r.primary.ref} [${r.primary.runtime}/${r.primary.billing}]${livePrimary}`,
      );
      for (const fb of r.fallbacks) {
        const liveFb = fb.health ? ` | health=${fb.health.ok ? 'UP' : 'DOWN'}` : '';
        console.log(`    fallback: ${fb.ref} [${fb.runtime}] zoneOk=${fb.zoneOk}${liveFb}`);
      }
    }
    return 0;
  } catch (err) {
    console.error(`Router validation failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
