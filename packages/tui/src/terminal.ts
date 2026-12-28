import { ANSI, parseKeypress } from './ansi';
import { TuiController } from './controller';
import { renderFrame } from './renderer';
import type { TuiAutoAuditOptions, TuiTab } from './state';

export interface LaunchTuiOptions {
  readonly configPath?: string;
  readonly initialTab?: TuiTab;
  readonly targetPath?: string;
  readonly autoAudit?: TuiAutoAuditOptions;
}

export async function launchTui(opts: LaunchTuiOptions = {}): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      'Shrike TUI requires an interactive TTY. Use non-interactive commands (e.g., "shrike audit -t .", "shrike models list", "shrike doctor").',
    );
    return 1;
  }

  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let controller: TuiController | null = null;

  const draw = () => {
    if (closed || !controller) return;
    const cols = process.stdout.columns || 100;
    const rows = process.stdout.rows || 28;
    controller.setViewport(cols, rows);
    const frame = renderFrame(controller.state, cols, rows);
    process.stdout.write(`${ANSI.syncStart}${ANSI.home}${frame}${ANSI.clearToEnd}${ANSI.syncEnd}`);
  };

  const enterTerminal = () => {
    process.stdout.write(`${ANSI.enterAlt}${ANSI.hideCursor}${ANSI.enableMouse}${ANSI.clearScreen}`);
    process.stdin.setRawMode(true);
    process.stdin.resume();
  };

  const leaveTerminal = () => {
    process.stdin.pause();
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdout.write(`${ANSI.disableMouse}${ANSI.showCursor}${ANSI.exitAlt}`);
  };

  controller = new TuiController({
    configPath: opts.configPath,
    initialTab: opts.initialTab,
    targetPath: opts.targetPath,
    onChange: draw,
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    controller?.dispose();
    leaveTerminal();
  };

  return await new Promise<number>((resolvePromise) => {
    const finish = (code: number) => {
      process.stdin.off('data', onData);
      process.stdout.off('resize', onResize);
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onTerminate);
      const exitCode =
        code === 0 && opts.autoAudit && controller?.state.lastAuditExitCode !== undefined
          ? controller.state.lastAuditExitCode
          : code;
      cleanup();
      resolvePromise(exitCode);
    };

    const onResize = () => {
      if (controller) {
        controller.setViewport(process.stdout.columns || 100, process.stdout.rows || 28);
      }
      draw();
    };
    const onSigint = () => {
      if (!controller?.cancelAudit()) finish(0);
    };

    const onTerminate = () => {
      if (!controller?.cancelAudit()) return finish(143);
      const wait = setInterval(() => {
        if (controller?.state.auditRunning && !closed) return;
        clearInterval(wait);
        if (!closed) finish(143);
      }, 50);
    };

    const onData = (chunk: Buffer) => {
      void (async () => {
        if (!controller) return;
        for (const ev of parseKeypress(chunk)) {
          await controller.handleKey(ev);
          if (controller.state.shouldQuit) {
            finish(0);
            return;
          }
        }
        draw();
      })();
    };

    enterTerminal();
    process.stdin.on('data', onData);
    process.stdout.on('resize', onResize);
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onTerminate);

    timer = setInterval(() => {
      if (controller && (controller.state.auditRunning || controller.state.benchRunning ||
          (controller.state.overlay === 'models' && controller.state.modelHubTab === 'requests'))) {
        controller.advanceTick();
      }
    }, 250);

    draw();

    if (opts.autoAudit && controller) {
      void controller.startAudit(opts.autoAudit.targetPath, opts.autoAudit);
    }
  });
}
