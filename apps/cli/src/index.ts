#!/usr/bin/env bun
import { runAuditCommand } from './commands/audit';
import { runAuthCommand, runLoginCommand, runLogoutCommand } from './commands/auth';
import { runBenchCommand } from './commands/bench';
import { runBriefCommand } from './commands/brief';
import { runConfirmCommand } from './commands/confirm';
import { runContinueCommand } from './commands/continue';
import { runDoctor } from './commands/doctor';
import { runInit } from './commands/init';
import { runModelsCommand } from './commands/models';
import { runPatchCommand } from './commands/patch';
import { runResumeCommand } from './commands/resume';
import { runRouterCommand } from './commands/router';
import { runStatsCommand } from './commands/stats';
import { runTuiCommand } from './commands/tui';
import { runWebCommand } from './commands/web';

function printHelp(): void {
  console.log(`Shrike — Defensive White-box AppSec Audit & Dynamic Verification CLI

Usage:
  shrike                                                  # Launch interactive TUI (TTY)
  shrike tui [--tab audit|models|findings|bench|doctor] [--config <path>] [-t <path>]
  shrike init [--force] [-i|--interactive]
  shrike login [provider-id] [--config <path>] [--account <label>] [--base-url <url>] [--key-stdin] [--no-save]
  shrike logout [provider-id] [--all] [--account <label>]
  shrike auth [status|list] [--config <path>] [--json]
  shrike models [interactive|list|discover|set|preset|provider] [--config <path>]
  shrike config [interactive|list|set|preset|provider] [--config <path>]
  shrike doctor [--json]
  shrike router test [--config <path>] [--role <name>] [--live] [--json]
  shrike brief <target-path> [--out <file>] [--config <path>] [--offline]
  shrike audit -t <target-path> [-t <live-url>] [--brief <file>] [--entry <spec>] [--scope auto|diff|full] [--mode quick|standard|deep] [--force-deep] [--verify auto|dynamic|static-only] [--patch] [--no-tui] [-n] [--fail-on high|medium] [--format md,json,sarif]
  shrike bench list|run|import|compare [options]
  shrike confirm <run-id> [--runs-dir <dir>] [--set <id>=protected|unprotected[:evidence]]
  shrike stats [run-id] [--runs-dir <dir>] [--json]
  shrike web [--runs-dir <dir>] [--port 4888] [--host 127.0.0.1]
  shrike resume [run-id] [--max-budget <usd>] [--runs-dir <dir>] [--verify auto|dynamic|static-only] [--patch]
  shrike continue [run-id] <agent-id> [--extra-turns <n>] [--prompt <text>] [--max-budget <usd>] [--runs-dir <dir>]
  shrike patch list <run-id> [--runs-dir <dir>] [--status approved|withheld]
  shrike patch diff <run-id> <finding-id> [--runs-dir <dir>]
  shrike patch apply <run-id> <finding-id> [--runs-dir <dir>] [--repo <path>] [--dry-run]
`);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd) {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      return await runTuiCommand([]);
    }
    printHelp();
    return 0;
  }

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return 0;
  }

  switch (cmd) {
    case 'tui':
      return await runTuiCommand(args.slice(1));
    case 'init':
      return await runInit(args.slice(1));
    case 'login':
      return await runLoginCommand(args.slice(1));
    case 'logout':
      return await runLogoutCommand(args.slice(1));
    case 'auth':
      return await runAuthCommand(args.slice(1));
    case 'models':
    case 'config':
      return await runModelsCommand(args.slice(1));
    case 'doctor':
      return runDoctor(args.slice(1));
    case 'router':
      return await runRouterCommand(args.slice(1));
    case 'brief':
      return await runBriefCommand(args.slice(1));
    case 'audit':
      return await runAuditCommand(args.slice(1));
    case 'bench':
      return await runBenchCommand(args.slice(1));
    case 'confirm':
      return await runConfirmCommand(args.slice(1));
    case 'stats':
      return runStatsCommand(args.slice(1));
    case 'web':
      return await runWebCommand(args.slice(1));
    case 'resume':
      return await runResumeCommand(args.slice(1));
    case 'continue':
      return await runContinueCommand(args.slice(1));
    case 'patch':
      return await runPatchCommand(args.slice(1));
    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      return 1;
  }
}

const code = await main();
process.exit(code);
