import type { Finding, FindingSeverity, RunMetadata } from '@shrike/schema';
import type { StopReason } from './run-control';
import type { AgentNode } from './coordinator';

export function summarizeRun(nodes: AgentNode[], stop?: StopReason) {
  const workers = nodes.filter(n => n.agentId !== 'root');
  const unfinished = workers.filter(n => n.status !== 'completed');
  const paused = stop === 'operator_pause' || stop === 'budget_exceeded' || unfinished.some(n => n.status === 'stopped' && n.summary === 'budget_exceeded');
  const status: RunMetadata['status'] = stop === 'cancelled' ? 'cancelled' : paused ? 'paused'
    : !unfinished.length ? 'completed'
    : unfinished.length === workers.length ? 'failed' : 'partial';
  return {
    status,
    pauseReason: status === 'paused' ? stop ?? 'budget_exceeded' : undefined,
    workers: { total: workers.length, completed: workers.length - unfinished.length,
      unfinished: unfinished.map(n => n.agentId) },
  };
}

export function runExitCode(status: RunMetadata['status'], thresholdMet: boolean): number {
  if (status === 'cancelled') return 130;
  if (status === 'partial') return 3;
  if (status !== 'completed') return 1;
  return thresholdMet ? 2 : 0;
}

export function reportExitCode(meta: RunMetadata, findings: readonly Finding[], fallback: FindingSeverity) {
  // Older runs did not persist the interactive flag. Fail closed for CI consumers.
  const saved = (meta.configSnapshot?.effective as { failOn?: unknown } | undefined)?.failOn;
  const threshold = meta.failOn ?? (saved === 'medium' || saved === 'high' ? saved : fallback);
  const met = meta.nonInteractive !== false && findings.some(f =>
    f.state !== 'RuledOut' && (f.severity === 'high' || threshold === 'medium'));
  return runExitCode(meta.status, met);
}
