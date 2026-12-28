import { replayEvents, type RunStore } from '@shrike/store';
import { ShrikeEventBus } from './events';

/**
 * Sample aggregate RSS (in bytes) of direct and descendant child processes of `rootPid`.
 * Returns `undefined` if sampling is unavailable or no child processes are active.
 */
export async function sampleChildTreeRssBytes(rootPid: number = process.pid): Promise<number | undefined> {
  if (process.platform === 'win32') return undefined;
  try {
    const proc = Bun.spawn(['ps', '-eo', 'pid=,ppid=,rss='], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) return undefined;
    const children = new Map<number, number[]>();
    const rssByPid = new Map<number, number>();
    for (const line of output.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const rssKiB = Number(parts[2]);
      if (pid === proc.pid || !Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rssKiB)) continue;
      rssByPid.set(pid, rssKiB * 1024);
      const list = children.get(ppid);
      if (list) list.push(pid);
      else children.set(ppid, [pid]);
    }
    const queue = [...(children.get(rootPid) ?? [])];
    if (queue.length === 0) return undefined;
    let totalBytes = 0;
    const seen = new Set<number>();
    while (queue.length > 0) {
      const pid = queue.shift()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      totalBytes += rssByPid.get(pid) ?? 0;
      const next = children.get(pid);
      if (next) queue.push(...next);
    }
    return totalBytes > 0 ? totalBytes : undefined;
  } catch {
    return undefined;
  }
}

export function getControllerPeakRssBytes(): number {
  const maxRssKiB = process.resourceUsage().maxRSS;
  return Number.isFinite(maxRssKiB) && maxRssKiB > 0
    ? maxRssKiB * 1024
    : process.memoryUsage.rss();
}

export function attachRunLog(
  store: RunStore,
  bus: ShrikeEventBus,
  runId: string,
  sampleChildren: (() => Promise<number | undefined>) | null = sampleChildTreeRssBytes,
): () => void {
  // An event never waits for ps. Publish each completed reading on the next event.
  let nextSample = 0;
  let pending = false;
  let reading: number | undefined;
  return bus.addPersistSink(event => {
    if (event.runId !== runId) return;
    const isLifecycle = event.type.startsWith('run:') || event.type === 'stage:changed';
    const sample = isLifecycle || event.type === 'agent:status';
    const terminal = event.type === 'run:completed' || event.type === 'run:failed';
    if (sample && !terminal && sampleChildren && !pending && performance.now() >= nextSample) {
      pending = true;
      nextSample = performance.now() + 1000;
      void sampleChildren().then(bytes => { reading = bytes; }, () => {}).finally(() => { pending = false; });
    }
    store.appendEvent({
      ...event,
      rssBytes: sample ? process.memoryUsage.rss() : undefined,
      peakRssBytes: sample ? getControllerPeakRssBytes() : undefined,
      childRssBytes: reading,
    });
    reading = undefined;
  });
}

export function continueRunLog(store: RunStore, runId: string): ShrikeEventBus {
  let initialSeq = 0;
  for (const event of replayEvents(store.runDir)) {
    if (event.runId === runId && typeof event.seq === 'number' && Number.isSafeInteger(event.seq)) {
      initialSeq = Math.max(initialSeq, event.seq);
    }
  }
  const bus = new ShrikeEventBus({ runId, initialSeq });
  attachRunLog(store, bus, runId);
  return bus;
}
