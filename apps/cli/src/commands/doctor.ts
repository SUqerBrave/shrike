import { nativeStatus } from '@shrike/native';
import { resolveConfigPath } from '@shrike/router';

export function runDoctor(args: string[]): number {
  const asJson = args.includes('--json');

  let configPath: string | null = null;
  try {
    configPath = resolveConfigPath();
  } catch {
    configPath = null;
  }

  const native = nativeStatus();
  const scanners = ['opengrep', 'ast-grep', 'sg', 'gitleaks', 'trivy', 'rg'];
  const scannerInfo = Object.fromEntries(
    scanners.map((name) => {
      const path = Bun.which(name);
      return [name, { available: path !== null, path }];
    }),
  );

  const report = {
    runtime: { bun: Bun.version, platform: `${process.platform}-${process.arch}` },
    config: { found: configPath !== null, path: configPath },
    docker: { available: Bun.which('docker') !== null, path: Bun.which('docker') },
    native,
    scanners: scannerInfo,
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }

  console.log(`Shrike Doctor (Bun ${report.runtime.bun}, ${report.runtime.platform})`);
  console.log(`  Config:   ${report.config.found ? report.config.path : 'MISSING (run shrike init)'}`);
  console.log(`  Docker:   ${report.docker.available ? report.docker.path : 'NOT FOUND'}`);
  console.log('  Native Rust binaries:');
  for (const [name, info] of Object.entries(report.native)) {
    console.log(`    - ${name}: ${info.available ? info.path : 'MISSING (run bun run build:rust)'}`);
  }
  console.log('  Static scanners:');
  for (const [name, info] of Object.entries(report.scanners)) {
    console.log(`    - ${name}: ${info.available ? info.path : 'unavailable'}`);
  }
  return 0;
}
