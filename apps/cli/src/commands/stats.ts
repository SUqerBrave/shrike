import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { findLatestRunId, readRunMetrics } from '@shrike/core';
import { loadConfig } from '@shrike/router';
import { RunStore } from '@shrike/store';

export function runStatsCommand(args: string[]): number {
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: { 'runs-dir': { type: 'string' }, config: { type: 'string' }, json: { type: 'boolean' } },
    });
    const root = resolve(values['runs-dir'] ?? loadConfig(values.config).config.reporting.runsDir);
    const id = positionals[0] ?? findLatestRunId(root);
    if (!id || id === '.' || id === '..' || basename(id) !== id || positionals.length > 1) {
      throw new Error('Expected one local run ID');
    }
    const store = new RunStore(root, id, { readonly: true });
    try {
      const meta = store.getRunMetadata(id);
      if (!meta) throw new Error('Missing run metadata');
      const stats = readRunMetrics(store.runDir, meta);
      if (values.json) console.log(JSON.stringify(stats, null, 2));
      else {
        console.log(JSON.stringify(id), stats.status, `· workers ${stats.workers.completed}/${stats.workers.total}`);
        const spentSuffix = stats.recordedSpentUsd !== null
          ? ` (recorded ${stats.recordedSpentUsd.toFixed(6)})`
          : '';
        console.log(`Tokens ${stats.inputTokens} in / ${stats.outputTokens} out · estimated USD ${stats.estimatedUsd.toFixed(6)}${spentSuffix}`);
        console.log(`Controller peak RSS (bytes) ${stats.peakControllerRssBytes ?? 'n/a'} · sampled ${stats.peakSampledRssBytes ?? 'n/a'} · child peak ${stats.peakChildRssBytes ?? 'n/a'}`);
        console.log(`Events ${stats.events} · invalid lines ${stats.invalidLines} · sequence gaps ${stats.sequenceGaps} · complete ${stats.completeness.complete ? 'yes' : 'no'}`);
        for (const warning of stats.completeness.warnings) console.log(`Warning: ${warning}`);
        for (const [stage, ms] of Object.entries(stats.stagesMs)) console.log(JSON.stringify(stage), ms, 'ms');
      }
      return 0;
    } finally {
      store.close();
    }
  } catch (error) {
    console.error('shrike stats failed', error instanceof Error ? error.message : String(error));
    return 1;
  }
}
