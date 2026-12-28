import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { RunMetadataSchema } from '@shrike/schema';
import { replayEvents } from '@shrike/store';
import type { SessionEntry, TuiState } from './state';

function display(value: unknown): string {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}

const cleanText = z.string().transform(display);
const viewSchema = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  updated: z.number().finite(),
  runId: cleanText.optional(),
  draft: cleanText,
  scrollOffset: z.number().int().nonnegative(),
  transcript: z.array(z.object({
    kind: z.enum(['user', 'assistant', 'tool', 'finding', 'system', 'error']),
    title: cleanText.optional(),
    lines: z.array(cleanText),
    id: z.number().int(),
    ts: cleanText,
  })).max(200),
});

export function sessionDirectory(configPath: string): string {
  const projectPath = configPath === join(homedir(), '.shrike', 'config.yml') ? process.cwd() : configPath;
  const project = createHash('sha256').update(resolve(projectPath)).digest('hex');
  return join(homedir(), '.shrike', 'sessions', project);
}

export function saveView(state: TuiState) {
  const view = viewSchema.parse({
    version: 1,
    id: randomUUID(),
    updated: Date.now(),
    runId: state.currentRunId,
    draft: state.composerText,
    scrollOffset: state.scrollOffset,
    transcript: state.transcript,
  });
  mkdirSync(state.sessionDir, { recursive: true, mode: 0o700 });
  const file = join(state.sessionDir, view.id + '.json');
  writeFileSync(file + '.tmp', JSON.stringify(view), { flag: 'wx', mode: 0o600 });
  renameSync(file + '.tmp', file);
  return view;
}

export function loadView(file: string) {
  return viewSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function runRoots(state: TuiState): Set<string> {
  const configDir = dirname(state.configPath);
  const project = basename(configDir) === '.shrike' ? dirname(configDir) : configDir;
  const roots = new Set([
    resolve(state.config.reporting.runsDir),
    resolve(project, state.config.reporting.runsDir),
    resolve(project, 'runs'),
  ]);
  if (state.runsDir) roots.add(resolve(state.runsDir));
  return roots;
}

export function listSessions(state: TuiState): SessionEntry[] {
  const sessions: SessionEntry[] = [];
  if (existsSync(state.sessionDir)) {
    for (const entry of readdirSync(state.sessionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = join(state.sessionDir, entry.name);
      try {
        const { id, updated, runId } = loadView(file);
        const label = `会话 ${id.slice(0, 8)}  ${new Date(updated).toLocaleString()}  ${runId ?? ''}`;
        sessions.push({ kind: 'view', id, dir: file, label, updated });
      } catch {
        // Ignore incomplete or incompatible snapshots.
      }
    }
  }
  for (const root of runRoots(state)) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      try {
        const meta = RunMetadataSchema.parse(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')));
        const log = join(dir, 'state', 'events.jsonl');
        const updated = existsSync(log) ? statSync(log).mtimeMs : Date.parse(meta.updatedAt);
        const label = display(`${meta.runId}  ${meta.status}  ${meta.mode}  ${meta.targets[0]}`);
        sessions.push({ kind: 'run', id: meta.runId, dir, label, updated });
      } catch {
        // A run may still be creating its metadata.
      }
    }
  }
  return sessions.sort((a, b) => b.updated - a.updated);
}

export function matchingSessions(state: TuiState): SessionEntry[] {
  const query = state.sessionSearch.toLowerCase();
  return state.sessions.filter((session) => session.label.toLowerCase().includes(query) || session.id.toLowerCase().startsWith(query));
}

export function sessionTimeline(session: SessionEntry): string[] {
  let count = 0;
  let omitted = 0;
  const lines: string[] = [];
  let input = 0;
  let output = 0;
  for (const event of replayEvents(session.dir)) {
    count++;
    if (lines.length > 1000) {
      omitted += lines.splice(0, 250).length;
    }
    const time = new Date(String(event.timestamp)).toLocaleTimeString('en-GB');
    if (event.type === 'usage:updated') {
      input += Number(event.inputTokens) || 0;
      output += Number(event.outputTokens) || 0;
    } else if (event.type === 'stage:changed') {
      lines.push(`${time}  ${display(event.stage)}  ${display(event.detail)}`);
    } else if (event.type === 'agent:status') {
      const code = String(event.summary).match(/^HTTP \d{3}/)?.[0] ?? '';
      lines.push(`${time}  ${display(event.status)} ${code}  ${display(event.agentId)}`);
    } else if (event.type === 'agent:turn') {
      lines.push(`${time}  #${display(event.turn)}  ${display(event.modelId)}  ${display(event.agentId)}`);
    } else if (event.type === 'run:completed' || event.type === 'run:failed') {
      lines.push(`${time}  ${event.type}`);
    }
  }
  if (omitted) lines.unshift(`… ${omitted} older entries omitted`);
  return [session.label, `${count} events · tokens ${input} in / ${output} out`, ...lines.reverse()];
}
