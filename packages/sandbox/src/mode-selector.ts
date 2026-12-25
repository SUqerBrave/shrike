import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { VerificationMode } from '@shrike/schema';

export function selectVerificationMode(opts: {
  targetUrl?: string;
  repoRoot: string;
  preferredStrategy?: readonly VerificationMode[];
  dockerAvailable?: boolean;
}): VerificationMode {
  const strategy = opts.preferredStrategy ?? ['live_target', 'container_boot', 'harness_test'];
  const hasBootManifest =
    existsSync(join(opts.repoRoot, 'docker-compose.yml')) ||
    existsSync(join(opts.repoRoot, 'compose.yml')) ||
    existsSync(join(opts.repoRoot, 'Dockerfile'));

  for (const mode of strategy) {
    if (mode === 'live_target' && opts.targetUrl && /^https?:\/\//i.test(opts.targetUrl)) {
      return 'live_target';
    }
    if (mode === 'container_boot' && hasBootManifest && opts.dockerAvailable !== false) {
      return 'container_boot';
    }
    if (mode === 'harness_test') {
      return 'harness_test';
    }
  }

  return 'harness_test';
}
