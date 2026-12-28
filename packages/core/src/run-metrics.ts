import { replayEvents } from '@shrike/store';
import type { RunMetadata } from '@shrike/schema';

function nonnegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export interface RunMetricsCompleteness {
  readonly complete: boolean;
  readonly hasStartEvent: boolean;
  readonly hasTerminalEvent: boolean;
  readonly hasUsageEvents: boolean;
  readonly hasChildRssSamples: boolean;
  readonly warnings: string[];
}

export interface RunMetrics {
  readonly runId: string;
  readonly status: RunMetadata['status'];
  readonly events: number;
  readonly invalidLines: number;
  readonly sequenceGaps: number;
  readonly stagesMs: Record<string, number>;
  readonly peakSampledRssBytes: number | null;
  readonly peakControllerRssBytes: number | null;
  readonly peakChildRssBytes: number | null;
  readonly workers: {
    readonly total: number;
    readonly completed: number;
    readonly completionRate: number | null;
  };
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedUsd: number;
  readonly recordedSpentUsd: number | null;
  readonly completeness: RunMetricsCompleteness;
}

// Replay only operational counters. Never expose prompts, paths, tool arguments or provider errors.
export function readRunMetrics(runDir: string, meta: RunMetadata): RunMetrics {
  const durations = new Map<string, number>();
  const workers = new Map<string, string>();
  let stage: string | undefined;
  let since = 0;
  let last = 0;
  let invalidLines = 0;
  let events = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let estimatedUsd = 0;
  let peakSampledRssBytes = 0;
  let peakControllerRssBytes = 0;
  let peakChildRssBytes = 0;
  let sequenceGaps = 0;
  let prevSeq: number | undefined;
  let hasStartEvent = false;
  let hasTerminalEvent = false;
  let hasUsageEvents = false;
  let hasChildRssSamples = false;

  function finishStage(at: number) {
    if (stage) durations.set(stage, (durations.get(stage) ?? 0) + Math.max(0, at - since));
    stage = undefined;
  }

  for (const event of replayEvents(runDir, { onInvalid: () => invalidLines++ })) {
    if (event.runId !== meta.runId) continue;
    events++;
    if (typeof event.seq === 'number') {
      if (prevSeq !== undefined && event.seq !== prevSeq + 1) sequenceGaps++;
      prevSeq = event.seq;
    }
    const time = Date.parse(String(event.timestamp));
    if (Number.isFinite(time)) last = Math.max(time, last);

    const rss = nonnegative(event.rssBytes);
    const peakRss = nonnegative(event.peakRssBytes);
    const childRss = nonnegative(event.childRssBytes);
    peakSampledRssBytes = Math.max(peakSampledRssBytes, rss);
    peakControllerRssBytes = Math.max(peakControllerRssBytes, rss, peakRss);
    if (childRss > 0) {
      hasChildRssSamples = true;
      peakChildRssBytes = Math.max(peakChildRssBytes, childRss);
    }

    if (event.type === 'run:started') {
      hasStartEvent = true;
      finishStage(since);
    } else if (event.type === 'stage:changed' && typeof event.stage === 'string' && event.stage !== stage && last) {
      finishStage(last);
      stage = event.stage;
      since = last;
    } else if (event.type === 'run:completed' || event.type === 'run:failed') {
      hasTerminalEvent = true;
      finishStage(last);
    } else if (event.type === 'usage:updated') {
      hasUsageEvents = true;
      inputTokens += nonnegative(event.inputTokens);
      outputTokens += nonnegative(event.outputTokens);
      estimatedUsd += nonnegative(event.estimatedUsd);
    } else if ((event.type === 'agent:registered' || event.type === 'agent:status')
      && typeof event.agentId === 'string' && event.agentId !== 'root' && typeof event.status === 'string') {
      workers.set(event.agentId, event.status);
    }
  }
  finishStage(last);

  const total = meta.workers?.total ?? workers.size;
  const completed = meta.workers?.completed ?? [...workers.values()].filter(s => s === 'completed').length;
  const recordedSpentUsd = typeof meta.spentUsd === 'number' && Number.isFinite(meta.spentUsd)
    ? meta.spentUsd
    : null;

  const warnings: string[] = [];
  if (events === 0) {
    warnings.push('No matching events found in events.jsonl; durations and usage may be missing');
  }
  if (invalidLines > 0) {
    warnings.push(`Log contains ${invalidLines} invalid or truncated line(s)`);
  }
  if (sequenceGaps > 0) {
    warnings.push(`Event sequence has ${sequenceGaps} gap(s); durations or cost may be undercounted`);
  }
  const expectsTerminal = meta.status === 'completed' || meta.status === 'partial' || meta.status === 'failed';
  if (expectsTerminal && !hasTerminalEvent) {
    warnings.push('Missing terminal run event (run:completed/run:failed); stage durations may be incomplete');
  }
  if (recordedSpentUsd !== null && recordedSpentUsd > estimatedUsd + 1e-6) {
    warnings.push(
      `Logged usage USD (${estimatedUsd.toFixed(6)}) is lower than recorded run spentUsd (${recordedSpentUsd.toFixed(6)})`,
    );
  }
  if (!hasChildRssSamples) {
    warnings.push('Child process RSS was not sampled in this event log');
  }

  const complete =
    events > 0
    && invalidLines === 0
    && sequenceGaps === 0
    && (!expectsTerminal || hasTerminalEvent)
    && !(recordedSpentUsd !== null && recordedSpentUsd > estimatedUsd + 1e-6);

  return {
    runId: meta.runId,
    status: meta.status,
    events,
    invalidLines,
    sequenceGaps,
    stagesMs: Object.fromEntries(durations),
    peakSampledRssBytes: peakSampledRssBytes || null,
    peakControllerRssBytes: peakControllerRssBytes || null,
    peakChildRssBytes: peakChildRssBytes || null,
    workers: { total, completed, completionRate: total ? completed / total : null },
    inputTokens,
    outputTokens,
    estimatedUsd,
    recordedSpentUsd,
    completeness: {
      complete,
      hasStartEvent,
      hasTerminalEvent,
      hasUsageEvents,
      hasChildRssSamples,
      warnings,
    },
  };
}
