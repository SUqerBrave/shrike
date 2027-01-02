import { displayWidth, padRight, stripAnsi, style, truncateWidth } from './ansi';
import { SPINNER } from './layout';
import type { TuiAgentItem, TuiState } from './state';

const PIPELINE_STAGES = ['static', 'brief', 'audit', 'verify', 'report'] as const;
const EXT_SLUGS = new Set(['ts', 'tsx', 'mts', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'py', 'go', 'java', 'kt', 'rb', 'php', 'cs']);

type StageVisualState = 'done' | 'active' | 'fail' | 'pending';

interface DagBranch {
  readonly kind: 'group' | 'agent';
  readonly key: string;
  readonly label: string;
  readonly members: readonly TuiAgentItem[];
  readonly order: number;
  readonly priority: number;
}

function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatUsdCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function dagStatusIcon(status: TuiAgentItem['status'], tick: number): string {
  if (status === 'running') return style.cyan(SPINNER[tick % SPINNER.length]!);
  if (status === 'completed') return style.green('✓');
  if (status === 'failed') return style.red('✗');
  if (status === 'waiting_children') return style.yellow('◷');
  return style.dim('◌');
}

function formatProgressBar(
  completed: number,
  running: number,
  failed: number,
  total: number,
  barW: number,
): string {
  const safeW = Math.max(6, barW);
  if (total <= 0) return style.dim('░'.repeat(safeW));
  let doneCols = Math.round((completed / total) * safeW);
  let runCols = running > 0 ? Math.max(1, Math.round((running / total) * safeW)) : 0;
  let failCols = failed > 0 ? Math.max(1, Math.round((failed / total) * safeW)) : 0;
  if (doneCols + runCols + failCols > safeW) {
    const overflow = doneCols + runCols + failCols - safeW;
    if (doneCols >= overflow) doneCols -= overflow;
    else {
      const rem = overflow - doneCols;
      doneCols = 0;
      if (runCols >= rem) runCols -= rem;
      else {
        failCols = Math.max(0, failCols - (rem - runCols));
        runCols = 0;
      }
    }
  }
  const restCols = Math.max(0, safeW - doneCols - runCols - failCols);
  return (
    style.green('█'.repeat(doneCols)) +
    style.cyan('▓'.repeat(runCols)) +
    style.red('▒'.repeat(failCols)) +
    style.dim('░'.repeat(restCols))
  );
}

function formatTurnBar(turn: number, maxTurns: number, barW = 8): string {
  const safeMax = Math.max(1, maxTurns);
  const clamped = Math.max(0, Math.min(turn, safeMax));
  const filled = Math.round((clamped / safeMax) * barW);
  const color = clamped / safeMax >= 0.9 ? style.yellow : style.cyan;
  return `${color('━'.repeat(filled))}${style.dim('─'.repeat(Math.max(0, barW - filled)))}`;
}

export function formatUnitLabel(unitKey: string): string {
  let clean = unitKey.trim();
  clean = clean.replace(/^(group|module)-/, '');
  clean = clean.replace(/-[0-9a-f]{8,12}$/i, '');
  if (!clean) return unitKey;

  const parts = clean.split('-').filter(Boolean);
  if (parts.length === 0) return unitKey;

  // Handle sharded file suffixes like routes-tasks-ts-1 -> routes/tasks.ts#1
  let shard = '';
  if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1]!) && EXT_SLUGS.has(parts[parts.length - 2]!.toLowerCase())) {
    shard = `#${parts.pop()!}`;
  }

  const last = parts[parts.length - 1]!.toLowerCase();
  if (parts.length >= 2 && EXT_SLUGS.has(last)) {
    const stem = parts[parts.length - 2]!;
    const dirParts = parts.slice(0, -2);
    const srcApiIdx = dirParts.lastIndexOf('api');
    const srcIdx = dirParts.lastIndexOf('src');
    const cutIdx = srcApiIdx >= 0 ? srcApiIdx + 1 : srcIdx >= 0 ? srcIdx + 1 : Math.max(0, dirParts.length - 1);
    const shortDir = dirParts.slice(cutIdx).join('/');
    return shortDir ? `${shortDir}/${stem}.${last}${shard}` : `${stem}.${last}${shard}`;
  }

  return (parts.length <= 2 ? parts.join('/') : parts.slice(-2).join('/')) + shard;
}

function shortenText(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned;
}

function subtreePriority(statuses: readonly TuiAgentItem['status'][]): number {
  if (statuses.some((s) => s === 'running')) return 0;
  if (statuses.some((s) => s === 'waiting_children' || s === 'failed')) return 1;
  if (statuses.some((s) => s === 'waiting' || s === 'stopped')) return 2;
  return 3;
}

function aggregateStatus(statuses: readonly TuiAgentItem['status'][]): TuiAgentItem['status'] {
  if (statuses.some((s) => s === 'running')) return 'running';
  if (statuses.some((s) => s === 'waiting_children')) return 'waiting_children';
  if (statuses.some((s) => s === 'failed')) return 'failed';
  if (statuses.length > 0 && statuses.every((s) => s === 'completed')) return 'completed';
  return 'waiting';
}

function buildCompactGlyphStrip(agents: readonly TuiAgentItem[], tick: number, maxGlyphs = 10): string {
  if (agents.length === 0) return '';
  const prioritized = [...agents].sort(
    (a, b) => subtreePriority([a.status]) - subtreePriority([b.status]),
  );
  const shown = prioritized.slice(0, maxGlyphs);
  const glyphs = shown.map((a) => dagStatusIcon(a.status, tick)).join('');
  const extra = agents.length > maxGlyphs ? style.dim(`+${agents.length - maxGlyphs}`) : '';
  return `${style.border('[')}${glyphs}${style.border(']')}${extra}`;
}

function countVerifiedPoCs(state: TuiState, verifiers: readonly TuiAgentItem[]): number {
  const fromMap = Object.values(state.verificationsByFinding ?? {}).filter(
    (v) => v.outcome === 'verified_reproducible',
  ).length;
  if (fromMap > 0) return fromMap;
  return verifiers.filter((v) => v.summary?.includes('verified_reproducible')).length;
}

function stageBorderColor(st: StageVisualState): (s: string) => string {
  if (st === 'done') return style.green;
  if (st === 'active') return style.cyan;
  if (st === 'fail') return style.red;
  return style.dim;
}

function buildStageBox(
  title: string,
  line1: string,
  line2: string,
  st: StageVisualState,
  boxW: number,
  tick: number,
): [string, string, string, string] {
  const innerW = Math.max(4, boxW - 2);
  const color = stageBorderColor(st);
  const icon =
    st === 'done'
      ? style.green('✓')
      : st === 'active'
        ? style.cyan(SPINNER[tick % SPINNER.length]!)
        : st === 'fail'
          ? style.red('✗')
          : style.dim('◌');
  const titleText = ` ${title} `;
  const titleCol = displayWidth(titleText);
  const titleStyled = st === 'pending' ? style.dim(titleText) : st === 'done' ? style.green(titleText) : st === 'fail' ? style.red(titleText) : style.bold(style.cyan(titleText));
  const remTop = Math.max(0, innerW - titleCol);
  const top = `${color('╭')}${titleStyled}${color('─'.repeat(remTop))}${color('╮')}`;
  const mid1 = `${color('│')}${padRight(truncateWidth(` ${icon} ${line1}`, innerW), innerW)}${color('│')}`;
  const mid2 = `${color('│')}${padRight(truncateWidth(` ${line2}`, innerW), innerW)}${color('│')}`;
  const bot = `${color('╰')}${color('─'.repeat(innerW))}${color('╯')}`;
  return [top, mid1, mid2, bot];
}

function buildCompactPipelineStrip(state: TuiState): string {
  const stage = state.currentStage;
  const isTerminalFail = stage === 'failed' || stage === 'cancelled';
  const mappedStage = stage === 'starting' ? 'static' : stage;
  const currentIdx = PIPELINE_STAGES.indexOf(mappedStage as (typeof PIPELINE_STAGES)[number]);
  const allDone = stage === 'completed';

  const parts: string[] = [];
  PIPELINE_STAGES.forEach((s, idx) => {
    let chip: string;
    if (allDone || (currentIdx >= 0 && idx < currentIdx)) {
      chip = style.green(`[✓ ${s}]`);
    } else if (isTerminalFail && (idx === currentIdx || (currentIdx < 0 && s === 'audit'))) {
      chip = style.red(`[✗ ${s}]`);
    } else if (!allDone && !isTerminalFail && (idx === currentIdx || (currentIdx < 0 && s === 'audit'))) {
      chip = style.cyan(`[${SPINNER[state.tick % SPINNER.length]!} ${s}]`);
    } else {
      chip = style.dim(`[◌ ${s}]`);
    }
    parts.push(chip);
  });
  return ` ${parts.join(style.border('──▶'))}`;
}

function buildHorizontalPipelineHeader(
  state: TuiState,
  workers: readonly TuiAgentItem[],
  auditors: readonly TuiAgentItem[],
  verifiers: readonly TuiAgentItem[],
  branchCount: number,
  width: number,
): string[] {
  const stage = state.currentStage;
  const isTerminalFail = stage === 'failed' || stage === 'cancelled';
  const allDone = stage === 'completed';
  const stageIdx = PIPELINE_STAGES.indexOf((stage === 'starting' ? 'static' : stage) as (typeof PIPELINE_STAGES)[number]);

  const audDone = auditors.filter((a) => a.status === 'completed').length;
  const audRun = auditors.filter((a) => a.status === 'running').length;
  const audFail = auditors.filter((a) => a.status === 'failed').length;
  const audPct = auditors.length > 0 ? Math.round((audDone / auditors.length) * 100) : 0;

  const verDone = verifiers.filter((a) => a.status === 'completed').length;
  const verRun = verifiers.filter((a) => a.status === 'running').length;
  const verFail = verifiers.filter((a) => a.status === 'failed').length;
  const verQueued = Math.max(0, verifiers.length - verDone - verRun - verFail);
  const verPct = verifiers.length > 0 ? Math.round((verDone / verifiers.length) * 100) : 0;

  const activeFindings = state.findings.filter((f) => f.state !== 'RuledOut').length;

  const staticSt: StageVisualState =
    allDone || stageIdx > 0 || workers.length > 0
      ? 'done'
      : isTerminalFail && stageIdx <= 0
        ? 'fail'
        : 'active';
  const briefSt: StageVisualState =
    allDone || stageIdx > 1 || workers.length > 0
      ? 'done'
      : isTerminalFail && stageIdx === 1
        ? 'fail'
        : stageIdx === 1
          ? 'active'
          : 'pending';
  const auditSt: StageVisualState =
    allDone ||
    (auditors.length === 0 && verifiers.length > 0) ||
    (auditors.length > 0 && audDone === auditors.length && audRun === 0 && audFail === 0)
      ? 'done'
      : audFail > 0 && audRun === 0 && isTerminalFail
        ? 'fail'
        : audRun > 0 || stageIdx === 2
          ? 'active'
          : stageIdx > 2
            ? 'done'
            : 'pending';
  const verifySt: StageVisualState =
    allDone || (verifiers.length > 0 && verDone === verifiers.length && verRun === 0 && verFail === 0)
      ? 'done'
      : verFail > 0 && verRun === 0 && isTerminalFail
        ? 'fail'
        : verRun > 0 || stageIdx === 3
          ? 'active'
          : verifiers.length > 0
            ? 'pending'
            : stageIdx > 3
              ? 'done'
              : 'pending';
  const reportSt: StageVisualState =
    allDone
      ? 'done'
      : isTerminalFail && stageIdx >= 4
        ? 'fail'
        : stageIdx === 4
          ? 'active'
          : 'pending';

  const gapArrow = '──▶';
  const boxW = Math.min(48, Math.floor((width - 2 - 4 * 3) / 5));
  const miniBarW = Math.max(6, Math.min(18, boxW - 10));

  const boxes = [
    buildStageBox(
      '1. Static',
      `${branchCount} modules`,
      staticSt === 'done' ? style.dim('indexed') : style.cyan('scanning…'),
      staticSt,
      boxW,
      state.tick,
    ),
    buildStageBox(
      '2. Brief',
      `${workers.length} tasks`,
      briefSt === 'done' ? style.dim('ready') : briefSt === 'active' ? style.cyan('preparing…') : style.dim('pending'),
      briefSt,
      boxW,
      state.tick,
    ),
    buildStageBox(
      '3. Audit',
      auditors.length === 0 && verifiers.length > 0
        ? 'completed'
        : `${audDone}/${auditors.length} done`,
      auditors.length === 0 && verifiers.length > 0
        ? `${formatProgressBar(1, 0, 0, 1, miniBarW)} 100%`
        : `${formatProgressBar(audDone, audRun, audFail, auditors.length, miniBarW)} ${audPct}%`,
      auditSt,
      boxW,
      state.tick,
    ),
    buildStageBox(
      '4. Verify',
      verifiers.length > 0
        ? `${verDone}✓ ${verRun} run ${verQueued}◌`
        : 'pending',
      verifiers.length > 0
        ? `${formatProgressBar(verDone, verRun, verFail, verifiers.length, miniBarW)} ${verPct}%`
        : style.dim('idle'),
      verifySt,
      boxW,
      state.tick,
    ),
    buildStageBox(
      '5. Report',
      `findings ▲${activeFindings}`,
      reportSt === 'done'
        ? style.green('completed')
        : reportSt === 'active'
          ? style.cyan('writing…')
          : reportSt === 'fail'
            ? style.red(stage)
            : style.dim('pending'),
      reportSt,
      boxW,
      state.tick,
    ),
  ];

  const arrowColors = [
    staticSt === 'done' ? style.green : style.dim,
    briefSt === 'done' ? style.green : style.dim,
    auditSt === 'done' ? style.green : auditSt === 'active' ? style.cyan : style.dim,
    verifySt === 'done' ? style.green : verifySt === 'active' ? style.cyan : style.dim,
  ];

  const rows: string[] = [];
  for (let r = 0; r < 4; r += 1) {
    let line = ' ';
    for (let b = 0; b < 5; b += 1) {
      line += boxes[b]![r]!;
      if (b < 4) {
        line += r === 1 ? arrowColors[b]!(gapArrow) : '   ';
      }
    }
    rows.push(line);
  }
  return rows;
}

function buildCombinedKpiLine(
  state: TuiState,
  workers: readonly TuiAgentItem[],
  verifiers: readonly TuiAgentItem[],
  width: number,
  includeProgress: boolean,
): string {
  const parts: string[] = [];

  if (includeProgress) {
    const total = workers.length;
    const completed = workers.filter((a) => a.status === 'completed').length;
    const running = workers.filter((a) => a.status === 'running').length;
    const failed = workers.filter((a) => a.status === 'failed').length;
    const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
    const barW = Math.max(10, Math.min(20, Math.floor(width * 0.16)));
    parts.push(`${formatProgressBar(completed, running, failed, total, barW)} ${style.bold(`${pct}%`)} ${style.dim(`(${completed}/${total})`)}`);
    if (running > 0) parts.push(style.cyan(`${running} run`));
    if (failed > 0) parts.push(style.red(`${failed} fail`));
  }

  const active = state.findings.filter((f) => f.state !== 'RuledOut');
  const highCount = active.filter((f) => f.severity === 'high').length;
  const medCount = active.filter((f) => f.severity === 'medium').length;
  const verifiedCount = countVerifiedPoCs(state, verifiers);

  parts.push(
    active.length > 0
      ? `${style.dim('Findings')} ${style.yellow(`▲${active.length}`)} ${style.dim(`(${highCount}H/${medCount}M)`)}`
      : `${style.dim('Findings ▲0')}`,
  );
  parts.push(verifiedCount > 0 ? style.green(`✓ ${verifiedCount} PoC`) : style.dim('✓ 0 PoC'));

  const totalIn = state.stats.inputTokens;
  const cachePct =
    totalIn > 0 ? `${((state.stats.cacheReadTokens / totalIn) * 100).toFixed(0)}%c` : '';
  const cost = formatUsdCompact(state.stats.estimatedUsd);
  const tokStr = [
    `tok ${formatTokensCompact(totalIn)}+${formatTokensCompact(state.stats.outputTokens)}`,
    ...(cachePct ? [cachePct] : []),
    ...(cost ? [style.yellow(cost)] : []),
  ].join(' ');
  parts.push(tokStr);

  return ` ${parts.join(style.dim('  ·  '))}`;
}

function buildCompactProgressLine(workers: readonly TuiAgentItem[], width: number): string {
  const total = workers.length;
  const completed = workers.filter((a) => a.status === 'completed').length;
  const running = workers.filter((a) => a.status === 'running').length;
  const failed = workers.filter((a) => a.status === 'failed').length;
  const waitingChildren = workers.filter((a) => a.status === 'waiting_children').length;
  const queued = Math.max(0, total - completed - running - failed - waitingChildren);
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const barW = Math.max(10, Math.min(22, Math.floor(width * 0.22)));
  const stats = [style.bold(`${pct}%`), style.dim(`(${completed}/${total})`)];
  if (running > 0) stats.push(style.cyan(`${running} run`));
  if (completed > 0) stats.push(style.green(`${completed} done`));
  if (waitingChildren > 0) stats.push(style.yellow(`${waitingChildren} wait`));
  if (failed > 0) stats.push(style.red(`${failed} fail`));
  if (queued > 0) stats.push(style.dim(`${queued} queue`));
  return ` ${formatProgressBar(completed, running, failed, total, barW)} ${stats.join(style.dim(' · '))}`;
}

function buildActiveWorkerLines(
  runningAgents: readonly TuiAgentItem[],
  colW: number,
  maxRows: number,
  tick: number,
): string[] {
  const head = `${style.bold(style.cyan('● ACTIVE WORKERS'))} ${style.dim(`(${runningAgents.length} running)`)}`;
  const lines: string[] = [head, style.border('─'.repeat(Math.max(4, colW)))];
  if (maxRows <= 2) return lines.slice(0, maxRows);

  if (runningAgents.length === 0) {
    lines.push(style.dim('  All workers idle / completed'));
    return lines;
  }

  const avail = maxRows - lines.length;
  const cardRows = avail >= runningAgents.length * 3 ? 3 : 2;
  const maxCards = Math.max(1, Math.floor(avail / cardRows));
  const shown = runningAgents.slice(0, maxCards);
  const nameMax = Math.max(12, Math.min(28, colW - 24));

  for (const agent of shown) {
    const shortName = shortenText(agent.name, nameMax);
    const bar = agent.maxTurns ? ` ${formatTurnBar(agent.turn, agent.maxTurns, 7)}` : '';
    const turnStr = agent.turn > 0 ? style.dim(` t${agent.turn}${agent.maxTurns ? `/${agent.maxTurns}` : ''}`) : '';
    const tokStr =
      agent.inputTokens + agent.outputTokens > 0
        ? style.dim(` ${formatTokensCompact(agent.inputTokens + agent.outputTokens)}`)
        : '';
    lines.push(`${dagStatusIcon('running', tick)} ${style.bold(shortName)}${bar}${turnStr}${tokStr}`);

    let detailText = '';
    if (agent.lastTool) {
      detailText = style.cyan(`  ⚙ ${shortenText(agent.lastTool, Math.max(14, colW - 5))}`);
    } else {
      const latestLog = [...agent.logs].reverse().find((l) => l.kind === 'text' || l.kind === 'reasoning' || l.kind === 'tool_call');
      if (latestLog) {
        const prefix = latestLog.kind === 'tool_call' ? '⚙ ' : latestLog.kind === 'reasoning' ? '◇ ' : '· ';
        detailText = style.dim(`  ${prefix}${shortenText(latestLog.text, Math.max(14, colW - 5))}`);
      } else if (agent.summary) {
        detailText = style.dim(`  ${shortenText(agent.summary, Math.max(14, colW - 4))}`);
      } else {
        detailText = style.dim(`  [${agent.role}] running…`);
      }
    }
    lines.push(detailText);
    if (cardRows === 3 && lines.length < maxRows) lines.push('');
  }

  const remaining = runningAgents.length - shown.length;
  if (remaining > 0 && lines.length < maxRows) {
    lines.push(style.dim(`  … +${remaining} more running`));
  }
  return lines.slice(0, maxRows);
}

export function buildMiniProgressStrip(state: TuiState, width: number): string {
  const safeW = Math.max(20, width);
  const workers = state.agents.filter((a) => a.agentId !== 'root');
  const verifiers = workers.filter((a) => a.role === 'poc_verifier');
  const total = workers.length;
  const completed = workers.filter((a) => a.status === 'completed').length;
  const running = workers.filter((a) => a.status === 'running').length;
  const failed = workers.filter((a) => a.status === 'failed').length;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

  const activeFindings = state.findings.filter((f) => f.state !== 'RuledOut').length;
  const verifiedCount = countVerifiedPoCs(state, verifiers);
  const barW = safeW >= 120 ? 12 : 8;
  const parts: string[] = [];
  if (safeW >= 108) {
    parts.push(buildCompactPipelineStrip(state).trim());
  }
  parts.push(`${formatProgressBar(completed, running, failed, total, barW)} ${style.bold(`${pct}%`)} ${style.dim(`(${completed}/${total})`)}`);
  if (running > 0) parts.push(style.cyan(`${running} run`));
  if (failed > 0) parts.push(style.red(`${failed} fail`));
  if (activeFindings > 0) parts.push(style.yellow(`▲${activeFindings}`));
  if (verifiedCount > 0) parts.push(style.green(`✓${verifiedCount} PoC`));
  return truncateWidth(` ${parts.join(style.dim('  ·  '))}`, safeW);
}

export function buildDashboardRows(
  state: TuiState,
  width: number,
  height: number,
  liveFeedLines: readonly string[],
): string[] {
  const safeW = Math.max(16, width);
  const safeH = Math.max(6, height);
  const workers = state.agents.filter((a) => a.agentId !== 'root');
  const auditors = workers.filter((a) => a.role !== 'poc_verifier');
  const verifiers = workers.filter((a) => a.role === 'poc_verifier');

  // Build parent -> children adjacency list
  const byId = new Map<string, TuiAgentItem>();
  for (const agent of state.agents) byId.set(agent.agentId, agent);
  const childrenMap = new Map<string, TuiAgentItem[]>();
  const topAgents: TuiAgentItem[] = [];

  for (const agent of state.agents) {
    if (agent.agentId === 'root') continue;
    const pid = agent.parentId;
    if (pid === 'root' || !pid || !byId.has(pid)) {
      topAgents.push(agent);
    } else {
      const list = childrenMap.get(pid) ?? [];
      list.push(agent);
      childrenMap.set(pid, list);
    }
  }

  const collectSubtreeAgents = (agent: TuiAgentItem, out: TuiAgentItem[], seen: Set<string>): void => {
    if (seen.has(agent.agentId)) return;
    seen.add(agent.agentId);
    out.push(agent);
    for (const child of childrenMap.get(agent.agentId) ?? []) {
      collectSubtreeAgents(child, out, seen);
    }
  };

  // Group direct root children by unit key after '@' when >= 2 share a unit
  const groupedTop = new Map<string, { members: TuiAgentItem[]; order: number }>();
  const ungrouped: Array<{ agent: TuiAgentItem; order: number }> = [];
  topAgents.forEach((agent, order) => {
    const atIdx = agent.name.indexOf('@');
    if (atIdx > 0 && atIdx < agent.name.length - 1) {
      const unitKey = agent.name.slice(atIdx + 1);
      const existing = groupedTop.get(unitKey);
      if (existing) existing.members.push(agent);
      else groupedTop.set(unitKey, { members: [agent], order });
    } else {
      ungrouped.push({ agent, order });
    }
  });

  const branches: DagBranch[] = [];
  for (const [unitKey, { members, order }] of groupedTop) {
    if (members.length >= 2) {
      const sub: TuiAgentItem[] = [];
      const seen = new Set<string>();
      for (const m of members) collectSubtreeAgents(m, sub, seen);
      branches.push({
        kind: 'group',
        key: unitKey,
        label: formatUnitLabel(unitKey),
        members,
        order,
        priority: subtreePriority(sub.map((a) => a.status)),
      });
    } else {
      const single = members[0]!;
      const sub: TuiAgentItem[] = [];
      collectSubtreeAgents(single, sub, new Set<string>());
      branches.push({
        kind: 'agent',
        key: single.agentId,
        label: single.name,
        members: [single],
        order,
        priority: subtreePriority(sub.map((a) => a.status)),
      });
    }
  }
  for (const { agent, order } of ungrouped) {
    const sub: TuiAgentItem[] = [];
    collectSubtreeAgents(agent, sub, new Set<string>());
    branches.push({
      kind: 'agent',
      key: agent.agentId,
      label: agent.name,
      members: [agent],
      order,
      priority: subtreePriority(sub.map((a) => a.status)),
    });
  }
  branches.sort((a, b) => a.priority - b.priority || a.order - b.order);

  // Band 1: Header (Horizontal 5-stage DAG on wide terminals, compact strip on narrow)
  const wideHeader = safeW >= 104 && safeH >= 20;
  const headerLines = wideHeader
    ? [
        ...buildHorizontalPipelineHeader(state, workers, auditors, verifiers, branches.length, safeW),
        buildCombinedKpiLine(state, workers, verifiers, safeW, true),
        style.border('─'.repeat(Math.max(4, safeW))),
      ]
    : [
        buildCompactPipelineStrip(state),
        buildCompactProgressLine(workers, safeW),
        buildCombinedKpiLine(state, workers, verifiers, safeW, false),
        style.border('─'.repeat(Math.max(4, safeW))),
      ];

  const bodyH = Math.max(2, safeH - headerLines.length);
  const smallTree = workers.length <= 12;

  const buildModuleFlowLines = (colW: number): string[] => {
    const lines: string[] = [];
    const labelW = Math.max(14, Math.min(24, Math.floor(colW * 0.28)));

    const renderExpandedChild = (
      agent: TuiAgentItem,
      prefix: string,
      isLast: boolean,
      displayName: string,
    ): void => {
      const mergedCount = agent.dispatchMeta?.sources?.length ?? 0;
      const shouldShow =
        agent.status === 'running' ||
        agent.status === 'failed' ||
        agent.status === 'waiting_children' ||
        (mergedCount > 1 && smallTree);

      const childCandidates = (childrenMap.get(agent.agentId) ?? []).filter((c) => {
        const sub: TuiAgentItem[] = [];
        collectSubtreeAgents(c, sub, new Set<string>());
        return sub.some(
          (x) =>
            x.status === 'running' ||
            x.status === 'failed' ||
            x.status === 'waiting_children' ||
            ((x.dispatchMeta?.sources?.length ?? 0) > 1 && smallTree),
        );
      });

      if (!shouldShow && childCandidates.length === 0) return;

      const connColor =
        agent.status === 'running'
          ? style.cyan
          : agent.status === 'failed'
            ? style.red
            : agent.status === 'waiting_children'
              ? style.yellow
              : style.dim;
      const pieces: string[] = [
        `${prefix}${connColor(isLast ? '└─▶ ' : '├─▶ ')}${dagStatusIcon(agent.status, state.tick)} ${shortenText(displayName, 26)}`,
      ];
      if (colW >= 72 && agent.maxTurns && agent.maxTurns > 0 && agent.status === 'running') {
        pieces.push(formatTurnBar(agent.turn, agent.maxTurns, 7));
      }
      if (agent.turn > 0) {
        pieces.push(style.dim(`t${agent.turn}${agent.maxTurns ? `/${agent.maxTurns}` : ''}`));
      }
      if (agent.findingsCount > 0) {
        pieces.push(style.yellow(`▲${agent.findingsCount}`));
      }
      if (mergedCount > 1) {
        pieces.push(style.cyan(`⇐ ×${mergedCount}`));
      }
      if (agent.status === 'running' && agent.lastTool) {
        pieces.push(style.cyan(`⚙ ${shortenText(agent.lastTool, 22)}`));
      } else if (agent.status === 'failed' && agent.summary) {
        pieces.push(style.red(shortenText(agent.summary, 22)));
      }
      lines.push(pieces.join(' '));

      const nextPrefix = `${prefix}${isLast ? '    ' : `${style.border('│')}   `}`;
      childCandidates.forEach((child, idx) => {
        renderExpandedChild(child, nextPrefix, idx === childCandidates.length - 1, child.name);
      });
    };

    for (const branch of branches) {
      const sub: TuiAgentItem[] = [];
      const seen = new Set<string>();
      for (const m of branch.members) collectSubtreeAgents(m, sub, seen);

      const branchAuditors = sub.filter((a) => a.role !== 'poc_verifier');
      const branchVerifiers = sub.filter((a) => a.role === 'poc_verifier');
      const branchFindings = sub.reduce((acc, a) => acc + a.findingsCount, 0);
      const branchIcon = dagStatusIcon(aggregateStatus(sub.map((a) => a.status)), state.tick);

      if (branch.kind === 'group') {
        const modLabel = padRight(truncateWidth(branch.label, labelW), labelW);
        const audStrip = buildCompactGlyphStrip(branchAuditors, state.tick, 6);
        const rowParts = [
          `${branchIcon} ${style.bold(modLabel)}`,
          audStrip,
        ];
        if (branchFindings > 0) {
          rowParts.push(style.border('──▶'));
          rowParts.push(style.yellow(`▲${branchFindings}`));
        }
        if (branchVerifiers.length > 0) {
          const vDone = branchVerifiers.filter((v) => v.status === 'completed').length;
          rowParts.push(style.border('──▶'));
          rowParts.push(`${buildCompactGlyphStrip(branchVerifiers, state.tick, 10)} ${style.dim(`${vDone}/${branchVerifiers.length}`)}`);
        }
        lines.push(rowParts.join(' '));

        const interestingMembers = branch.members.filter((m) => {
          const mSub: TuiAgentItem[] = [];
          collectSubtreeAgents(m, mSub, new Set<string>());
          return mSub.some(
            (x) =>
              x.status === 'running' ||
              x.status === 'failed' ||
              x.status === 'waiting_children' ||
              ((x.dispatchMeta?.sources?.length ?? 0) > 1 && smallTree),
          );
        });
        interestingMembers.forEach((m, idx) => {
          const atIdx = m.name.indexOf('@');
          const roleName = atIdx > 0 ? m.name.slice(0, atIdx) : m.name;
          renderExpandedChild(m, '  ', idx === interestingMembers.length - 1, roleName);
        });
      } else {
        const single = branch.members[0]!;
        const singleParts = [`${branchIcon} ${style.bold(branch.label)}`];
        if (single.turn > 0) {
          singleParts.push(style.dim(`t${single.turn}${single.maxTurns ? `/${single.maxTurns}` : ''}`));
        }
        if (branchFindings > 0) {
          singleParts.push(style.yellow(`▲${branchFindings}`));
        }
        const mergedCount = single.dispatchMeta?.sources?.length ?? 0;
        if (mergedCount > 1) singleParts.push(style.cyan(`⇐ ×${mergedCount}`));
        const descendantVerifiers = sub.filter((a) => a.agentId !== single.agentId && a.role === 'poc_verifier');
        if (descendantVerifiers.length > 0) {
          const vDone = descendantVerifiers.filter((v) => v.status === 'completed').length;
          singleParts.push(style.border('──▶'));
          singleParts.push(`${buildCompactGlyphStrip(descendantVerifiers, state.tick, 8)} ${style.dim(`${vDone}/${descendantVerifiers.length}`)}`);
        } else if (single.status === 'running' && single.lastTool) {
          singleParts.push(style.cyan(`⚙ ${shortenText(single.lastTool, 22)}`));
        }
        lines.push(singleParts.join(' '));

        const interestingChildren = (childrenMap.get(single.agentId) ?? []).filter((c) => {
          const cSub: TuiAgentItem[] = [];
          collectSubtreeAgents(c, cSub, new Set<string>());
          return cSub.some(
            (x) =>
              x.status === 'running' ||
              x.status === 'failed' ||
              x.status === 'waiting_children' ||
              ((x.dispatchMeta?.sources?.length ?? 0) > 1 && smallTree),
          );
        });
        interestingChildren.forEach((child, idx) => {
          renderExpandedChild(child, '  ', idx === interestingChildren.length - 1, child.name);
        });
      }
    }

    if (lines.length === 0) {
      lines.push(style.dim(' Waiting for audit modules…'));
    }
    return lines;
  };

  // Band 2: Wide split layout (Module Flow DAG | Active Workers + Live Feed)
  const splitBody = safeW >= 112 && bodyH >= 8;
  const nonEmptyFeed = liveFeedLines.filter((l) => stripAnsi(l).trim().length > 0);
  const bodyRows: string[] = [];

  if (splitBody) {
    const leftColW = Math.floor((safeW - 3) * 0.56);
    const rightColW = safeW - 3 - leftColW;

    const moduleLines = buildModuleFlowLines(leftColW);
    const listH = Math.max(2, bodyH - 2);
    const maxScroll = Math.max(0, moduleLines.length - listH);
    const scroll = Math.max(0, Math.min(state.dagScrollOffset, maxScroll));
    const scrollRange =
      moduleLines.length > listH
        ? style.dim(` ${scroll + 1}-${Math.min(moduleLines.length, scroll + listH)}/${moduleLines.length}`)
        : '';
    const leftTitleRaw = `${style.bold('MODULE FLOW DAG')} ${style.dim(`(${branches.length} modules · active first)`)}`;
    const leftHeaderGap = Math.max(0, leftColW - displayWidth(leftTitleRaw) - displayWidth(scrollRange));
    const leftCol: string[] = [
      `${leftTitleRaw}${' '.repeat(leftHeaderGap)}${scrollRange}`,
      style.border('─'.repeat(Math.max(4, leftColW))),
      ...moduleLines.slice(scroll, scroll + listH),
    ];
    while (leftCol.length < bodyH) leftCol.push('');

    const runningAgents = workers.filter((a) => a.status === 'running');
    const maxActiveRows =
      runningAgents.length === 0
        ? 3
        : Math.min(Math.floor(bodyH * 0.55), runningAgents.length * 3 + 3);
    const activeLines = buildActiveWorkerLines(runningAgents, rightColW, maxActiveRows, state.tick);

    const feedHeader = `${style.bold('▸ LIVE FEED')}`;
    const remainingForFeed = Math.max(0, bodyH - activeLines.length - (activeLines.length > 0 ? 1 : 0));
    const rightCol: string[] = [...activeLines];
    if (remainingForFeed >= 2) {
      if (rightCol.length > 0) rightCol.push('');
      rightCol.push(feedHeader);
      rightCol.push(style.border('─'.repeat(Math.max(4, rightColW))));
      const feedBodyH = Math.max(0, bodyH - rightCol.length);
      const tail = nonEmptyFeed.slice(-feedBodyH);
      rightCol.push(...tail);
    }
    while (rightCol.length < bodyH) rightCol.push('');

    for (let i = 0; i < bodyH; i += 1) {
      const l = padRight(truncateWidth(leftCol[i] ?? '', leftColW), leftColW);
      const r = padRight(truncateWidth(rightCol[i] ?? '', rightColW), rightColW);
      bodyRows.push(`${l} ${style.border('│')} ${r}`);
    }
  } else {
    // Narrow single-column layout: scrollable Module Flow DAG + compact Live Feed ticker
    const showTicker = bodyH >= 10;
    const tickerRows = showTicker ? 4 : 0;
    const moduleLines = buildModuleFlowLines(safeW);
    const listH = Math.max(2, bodyH - tickerRows - 1);
    const maxScroll = Math.max(0, moduleLines.length - listH);
    const scroll = Math.max(0, Math.min(state.dagScrollOffset, maxScroll));
    const scrollRange =
      moduleLines.length > listH
        ? style.dim(` ${scroll + 1}-${Math.min(moduleLines.length, scroll + listH)}/${moduleLines.length}`)
        : '';
    const titleRaw = ` ${style.bold('MODULE FLOW DAG')} ${style.dim(`(${branches.length})`)}`;
    const gap = Math.max(0, safeW - displayWidth(titleRaw) - displayWidth(scrollRange));
    bodyRows.push(`${titleRaw}${' '.repeat(gap)}${scrollRange}`);
    bodyRows.push(...moduleLines.slice(scroll, scroll + listH));
    while (bodyRows.length < bodyH - tickerRows) bodyRows.push('');

    if (showTicker) {
      const label = '── Live Feed ';
      const fillLen = Math.max(0, safeW - displayWidth(label));
      bodyRows.push(`${style.border(label)}${style.border('─'.repeat(fillLen))}`);
      const tail = nonEmptyFeed.slice(-3);
      while (tail.length < 3) tail.unshift('');
      bodyRows.push(...tail);
    }
  }

  return [...headerLines, ...bodyRows]
    .slice(0, safeH)
    .map((line) => truncateWidth(line, safeW));
}

export const buildAllActivityDagRows = buildDashboardRows;
