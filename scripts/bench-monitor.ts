import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShrikeEventBus } from '../packages/core/src/events';
import { attachRunLog, sampleChildTreeRssBytes } from '../packages/core/src/run-log';
import { RunStore } from '../packages/store/src';

const root = mkdtempSync(join(tmpdir(), 'shrike-monitor-'));
const events = 2000;
const rounds = 7;
async function measure(id: string, enabled: boolean) {
  const bus = new ShrikeEventBus({ runId: id });
  const store = new RunStore(root, id);
  const samples: Promise<number | undefined>[] = [];
  const detach = attachRunLog(store, bus, id, enabled ? () => {
    const result = sampleChildTreeRssBytes();
    samples.push(result);
    return result;
  } : null);
  try {
    const start = performance.now();
    for (let i = 0; i < events; i++) {
      bus.emit({ type: 'stage:changed', stage: 'report', detail: String(i) });
      if (i % 100 === 99) await Bun.sleep(0);
    }
    await Promise.all(samples);
    return { ms: performance.now() - start, samples: samples.length };
  } finally {
    detach();
    store.close();
  }
}

try {
  await measure('warmup', true);
  const timings = { off: [] as number[], on: [] as number[] };
  let requests = 0;
  for (let i = 0; i < rounds; i++) {
    for (const enabled of [i % 2 === 0, i % 2 !== 0]) {
      const result = await measure(`${i}-${enabled}`, enabled);
      timings[enabled ? 'on' : 'off'].push(result.ms);
      requests += result.samples;
    }
  }
  const median = (values: number[]) => Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!.toFixed(2));
  console.log({ events, rounds, childSamplingOffMs: median(timings.off), childSamplingOnMs: median(timings.on), requests });
} finally {
  rmSync(root, { recursive: true, force: true });
}
