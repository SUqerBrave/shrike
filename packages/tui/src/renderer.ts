import { providerSettings } from './request-settings';
import { basename } from 'node:path';
import {
  CONFIG_PROFILES,
  ROLE_METADATA,
  evaluateModelRecommendation,
  getLoginProviderDef,
  getProcessProviderSlotStatus,
  getProviderModelCandidates,
  resolveCoordinationRoot,
  type ConfigProfileName,
  type DiscoveredModel,
  type ProviderDiscoveryResult,
} from '@shrike/router';
import { ALL_MODEL_ROLES, type ProviderConfig } from '@shrike/schema';
import { displayWidth, padRight, style, wrapText } from './ansi';
import { matchSlashCommands } from './commands';
import { buildDashboardRows, buildMiniProgressStrip } from './dag-view';
import {
  SPINNER,
  computeSplitLayout,
  findingDetailLines,
  findingLayout,
  findingPageSize,
  flattenAgentTree,
  roundedBox,
  type SplitLayout,
} from './layout';
import { matchingSessions } from './sessions';
import type { ModelHubTab, TuiAgentItem, TuiAgentLogEntry, TuiState } from './state';

export {
  computeSplitLayout,
  findingDetailLines,
  findingPageSize,
  flattenAgentTree,
  type SplitLayout,
};

function shortModel(ref: string): string {
  const slash = ref.indexOf('/');
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}

function providerStatus(id: string, p: ProviderConfig, state: TuiState): string {
  const auth = state.authStatusMap[id];
  if (auth) {
    if (auth.expired) return style.red('OAUTH-EXPIRED');
    if (auth.source === 'api_key') return style.green(`AUTH:STORED`);
    if (auth.source === 'oauth') return style.green(`AUTH:OAUTH`);
    if (auth.source === 'env') return style.green(auth.detail);
    if (auth.source === 'cli_harness') return style.green(auth.detail);
    if (p.runtime === 'openai_compat') return style.cyan(p.baseUrl ?? 'unset');
    return style.yellow('UNAUTH');
  }
  if (p.runtime === 'harness_acp' || p.runtime === 'harness_jsonrpc') {
    const ok = p.command ? Bun.which(p.command) !== null : false;
    return ok ? style.green(`CLI:${p.command}`) : style.red(`CLI-MISSING:${p.command ?? '?'}`);
  }
  if (p.runtime === 'openai_compat') {
    return style.cyan(p.baseUrl ?? 'unset');
  }
  const envName = p.apiKeyEnv ?? '';
  const ok = envName ? Boolean(process.env[envName]) : false;
  return ok ? style.green(`ENV:${envName}`) : style.yellow(`ENV-UNSET:${envName}`);
}

function discoveryBadge(res?: ProviderDiscoveryResult, discovering?: boolean): string {
  if (discovering) return style.cyan('fetching…');
  if (!res) return '';
  if (res.status === 'ok') {
    const liveCount = res.models.filter((m) => m.source === 'live').length;
    if (liveCount > 0) return style.green(`${liveCount} live`);
    const cacheCount = res.models.filter((m) => m.source === 'cache').length;
    if (cacheCount > 0) return style.cyan(`${cacheCount} cached`);
  }
  if (res.models.some((m) => m.source === 'cache')) {
    return style.cyan(`${res.models.length} cached`);
  }
  if (res.status === 'unauthenticated') return style.yellow('unauth');
  if (res.status === 'static_only') return style.dim('cli');
  if (res.status === 'unavailable' || res.status === 'error') return style.red('offline');
  return '';
}

function sourceBadge(src: DiscoveredModel['source']): string {
  switch (src) {
    case 'live':
      return style.green('[live]');
    case 'cache':
      return style.cyan('[cache]');
    case 'configured':
      return style.dim('[cfg]');
    case 'preset':
      return style.muted('[preset]');
    case 'custom':
      return style.accent('[custom]');
  }
}

const SOURCE_RANK: Readonly<Record<DiscoveredModel['source'], number>> = {
  custom: -1,
  live: 0,
  cache: 1,
  configured: 2,
  preset: 3,
};

function isProviderAuthed(state: TuiState, pid: string): boolean {
  const s = state.authStatusMap[pid]?.source;
  return s === 'api_key' || s === 'oauth' || s === 'env' || s === 'cli_harness';
}

function companionBaseId(pid: string): string {
  return pid.replace(/_(fast|utility|frontier|sandbox)$/, '');
}

export function getFilteredModelCandidates(state: TuiState): DiscoveredModel[] {
  const role = ALL_MODEL_ROLES[state.selectedRoleIdx]!;
  const zone = state.config.modelRoles[role]!.policyZone;
  const rawTrim = state.modelSearchQuery.trim();
  const q = rawTrim.toLowerCase();

  const seenDedupKeys = new Set<string>();
  const all: DiscoveredModel[] = [];

  // Process base providers before companion aliases so dedup keeps clean base IDs
  const providerEntries = Object.entries(state.config.providers).sort(([a], [b]) => {
    const aIsCompanion = companionBaseId(a) !== a && Boolean(state.config.providers[companionBaseId(a)]);
    const bIsCompanion = companionBaseId(b) !== b && Boolean(state.config.providers[companionBaseId(b)]);
    if (aIsCompanion !== bIsCompanion) return aIsCompanion ? 1 : -1;
    return a.localeCompare(b);
  });

  for (const [pid, p] of providerEntries) {
    const base = companionBaseId(pid);
    const hasBase = base !== pid && Boolean(state.config.providers[base]);
    const baseSameUrl =
      hasBase && (state.config.providers[base]?.baseUrl ?? '') === (p.baseUrl ?? '');
    const userSearchedCompanion = Boolean(q && pid.toLowerCase().includes(q));

    for (const m of getProviderModelCandidates(state.config, pid, state.discoveredCatalog)) {
      const dedupKey = `${p.baseUrl ?? base}|${m.id}`;
      if (baseSameUrl && !userSearchedCompanion && seenDedupKeys.has(dedupKey)) {
        continue;
      }
      if (!baseSameUrl) {
        seenDedupKeys.add(dedupKey);
      }
      all.push(m);
    }
  }

  const filtered = q
    ? all.filter(
        (m) =>
          m.ref.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          (m.displayName?.toLowerCase().includes(q) ?? false),
      )
    : all;

  // Deterministic ranking: live/cache > configured > preset, authed > unauth, recommended > rest, matching zone > other, ref asc
  filtered.sort((a, b) => {
    const sr = SOURCE_RANK[a.source] - SOURCE_RANK[b.source];
    if (sr !== 0) return sr;
    const aa = isProviderAuthed(state, a.providerId) ? 0 : 1;
    const ba = isProviderAuthed(state, b.providerId) ? 0 : 1;
    if (aa !== ba) return aa - ba;
    const pa = state.config.providers[a.providerId];
    const pb = state.config.providers[b.providerId];
    const ra = evaluateModelRecommendation(role, a.id, pa).recommended ? 0 : 1;
    const rb = evaluateModelRecommendation(role, b.id, pb).recommended ? 0 : 1;
    if (ra !== rb) return ra - rb;
    const za = pa?.policyZone === zone ? 0 : 1;
    const zb = pb?.policyZone === zone ? 0 : 1;
    if (za !== zb) return za - zb;
    return a.ref.localeCompare(b.ref);
  });

  // Allow typing arbitrary custom provider/model or bare model name.
  // Explicit provider/model stays first; bare names appear first ONLY when no real model matched
  // (so searching "haiku"/"flash"/"opus" selects the real matched model on Enter).
  if (rawTrim) {
    if (rawTrim.includes('/')) {
      if (!filtered.some((m) => m.ref === rawTrim)) {
        const slash = rawTrim.indexOf('/');
        const custom: DiscoveredModel = {
          id: rawTrim.slice(slash + 1),
          ref: rawTrim,
          providerId: rawTrim.slice(0, slash),
          source: 'custom',
        };
        return [custom, ...filtered];
      }
    } else if (!filtered.some((m) => m.id === rawTrim)) {
      const pids = Object.keys(state.config.providers);
      const authedInZone = pids.find(
        (pid) => state.config.providers[pid]!.policyZone === zone && isProviderAuthed(state, pid),
      );
      const authedAny = pids.find((pid) => isProviderAuthed(state, pid));
      const curRef = state.config.modelRoles[role]!.primary;
      const curPid = curRef.includes('/') ? curRef.slice(0, curRef.indexOf('/')) : pids[0] ?? 'custom';
      const preferredPid = authedInZone ?? authedAny ?? curPid;
      const custom: DiscoveredModel = {
        id: rawTrim,
        ref: `${preferredPid}/${rawTrim}`,
        providerId: preferredPid,
        source: 'custom',
      };
      return filtered.length === 0 ? [custom] : [...filtered, custom];
    }
  }
  return filtered;
}

function buildWelcomeCard(state: TuiState, width: number): string[] {
  const deep = state.config.modelRoles.auditor_deep!;
  const triage = state.config.modelRoles.sast_triage!;
  const verifier = state.config.modelRoles.poc_verifier!;
  const dirName = state.targetPath;

  const lines = [
    ` ${style.bold(style.accent('Shrike'))} ${style.muted('v0.1')}  ${style.dim('Defensive White-box AppSec Audit & Dynamic Verification')}`,
    ` ${style.muted('cwd')}     ${dirName}`,
    ` ${style.muted('deep')}    ${style.cyan(deep.primary)} ${style.dim(`(${deep.effort})`)}   ${style.muted('triage')} ${style.cyan(triage.primary)} ${style.dim(`(${triage.effort})`)}`,
    ` ${style.muted('sandbox')} ${style.green(verifier.primary)} ${style.dim('(strict local isolation)')}`,
    '',
    ` ${style.dim('Type')} /login ${style.dim('auth ·')} /audit <path> ${style.dim('scan ·')} Ctrl+P ${style.dim('Models ·')} Ctrl+O ${style.dim('Findings ·')} Ctrl+B ${style.dim('Bench ·')} /help`,
  ];
  return roundedBox('', lines, Math.min(width, 96));
}

function buildTranscriptLines(state: TuiState, width: number): string[] {
  const contentW = Math.max(20, width - 4);
  const out: string[] = [];

  for (const l of buildWelcomeCard(state, width)) {
    out.push(l);
  }
  out.push('');

  for (const block of state.transcript) {
    if (block.kind === 'user') {
      const promptLine = ` ${style.accent('❯')} ${style.bold(block.lines[0] ?? '')}`;
      out.push(...wrapText(promptLine, width - 1));
      for (const extra of block.lines.slice(1)) {
        out.push(`   ${extra}`);
      }
      out.push('');
      continue;
    }

    if (block.kind === 'finding') {
      const title = block.title ?? 'Finding';
      wrapText(title, contentW).forEach((line, i) => {
        out.push(`${i === 0 ? ' ' + style.yellow('▲') + ' ' : '   '}${style.bold(line)}`);
      });
      for (const line of block.lines) {
        for (const w of wrapText(line, contentW)) {
          out.push(`   ${style.dim(w)}`);
        }
      }
      out.push('');
      continue;
    }

    if (block.kind === 'error') {
      for (const line of block.lines) {
        for (const w of wrapText(line, contentW)) {
          out.push(` ${style.red('✗')} ${style.red(w)}`);
        }
      }
      out.push('');
      continue;
    }

    if (block.kind === 'tool') {
      for (const line of block.lines) {
        const flat = line.replace(/\s+/g, ' ').trim();
        out.push(` ${style.cyan('⚙')} ${style.muted(flat)}`);
      }
      continue;
    }

    if (block.kind === 'assistant') {
      if (block.title) {
        out.push(` ${style.accent('●')} ${style.bold(block.title.replace(/[\r\n\t]+/g, ' '))}`);
      }
      for (const line of block.lines) {
        for (const w of wrapText(line, contentW)) {
          out.push(`   ${w}`);
        }
      }
      out.push('');
      continue;
    }

    // system
    if (block.title) {
      out.push(` ${style.muted('•')} ${style.bold(block.title.replace(/[\r\n\t]+/g, ' '))}`);
      for (const line of block.lines) {
        for (const w of wrapText(line, contentW)) {
          out.push(`   ${style.muted(w)}`);
        }
      }
      out.push('');
    } else {
      for (const line of block.lines) {
        for (const w of wrapText(line, contentW)) {
          out.push(` ${style.muted('•')} ${style.muted(w)}`);
        }
      }
    }
  }

  return out;
}

function buildDockLines(state: TuiState, width: number): string[] {
  if (state.pausedView) {
    const status = state.auditRunning || state.benchRunning ? '后台任务继续运行' : '无运行中任务';
    return [padRight(style.yellow(` 会话视图已暂停 · ${state.pausedView.id.slice(0, 8)} · ${status} · Enter 恢复 · /sessions`), width)];
  }
  if (!state.auditRunning && !state.benchRunning) return [];
  const spin = SPINNER[state.tick % SPINNER.length]!;
  const runningAgents = state.agents.filter((a) => a.status === 'running').length;
  const doneAgents = state.agents.filter((a) => a.status === 'completed').length;
  const elapsed = state.stats.startedAtMs
    ? `${Math.floor((Date.now() - state.stats.startedAtMs) / 1000)}s`
    : '0s';
  const text = state.benchRunning
    ? ` ${style.cyan(spin)} ${style.bold('Benchmark running')} · golden-appsec static-baseline`
    : ` ${style.cyan(spin)} ${style.bold(state.currentStage)} · agents ${runningAgents} active / ${doneAgents} done · findings ${state.findings.length} · ${elapsed} ${style.dim('· Ctrl+G agents')}`;
  const hint = ' Ctrl+Z 暂停视图 ';
  return [style.surface(padRight(text, width - displayWidth(hint)) + hint)];
}

function buildAutocompleteLines(state: TuiState, width: number): string[] {
  const matches = matchSlashCommands(state.composerText);
  if (matches.length === 0) return [];
  const shown = matches.slice(0, 7);
  const innerLines = shown.map((c, idx) => {
    const label = `${c.name}${c.args ? ` ${style.dim(c.args)}` : ''}`;
    const left = padRight(label, 38);
    const row = ` ${left} ${style.muted(c.description)}`;
    return idx === state.autocompleteIdx ? style.selected(row) : row;
  });
  return roundedBox('Commands [↑/↓ Tab Enter]', innerLines, Math.min(width, 92), true);
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function buildStatusLine(state: TuiState, width: number): string {
  if (state.auditRunning && state.quotaWindows.size) {
    const now = Date.now();
    const countdowns = [...state.quotaWindows].filter(([, until]) => until > now).map(([group, until]) => {
      const seconds = Math.ceil((until - now) / 1000);
      const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(n => String(n).padStart(2, '0')).join(':');
      return `${clock} ${group}`;
    });
    if (countdowns.length) return padRight(style.yellow(` 额度等待 · ${countdowns.join(' · ')} · 到时自动重试 · /cancel 取消`), width);
  }
  const dir = basename(state.targetPath) || state.targetPath;
  const deep = state.config.modelRoles.auditor_deep!;
  const triage = state.config.modelRoles.sast_triage!;
  const totalIn = state.stats.inputTokens;
  const cachePct =
    totalIn > 0 ? ` ${((state.stats.cacheReadTokens / totalIn) * 100).toFixed(0)}%c` : '';
  const costStr = formatUsd(state.stats.estimatedUsd);
  const costChunk = costStr ? ` ${style.yellow(costStr)}` : '';
  const tokStr =
    totalIn + state.stats.outputTokens > 0
      ? `tok ${formatTokens(totalIn)}+${formatTokens(state.stats.outputTokens)}${cachePct}${costChunk}`
      : 'tok 0';
  const dirty = state.configDirty ? style.yellow(' *unsaved') : '';
  const zone = state.config.policyZones.strictZoneIsolation
    ? style.green('strict')
    : style.red('open');
  const scrollHint = state.scrollOffset > 0 ? style.yellow(` ↑${state.scrollOffset}`) : '';
  const active = state.findings.filter(f => f.state !== 'RuledOut');
  const high = active.filter(f => f.severity === 'high').length;
  const ruledOut = state.findings.length - active.length;
  let findings = '0';
  if (active.length) findings = `${style.red(high + ' HIGH')} · ${style.yellow((active.length - high) + ' MED')}`;
  if (ruledOut) findings += ` · ${ruledOut} 已排除`;
  if (state.findingsError) findings = style.red('读取失败');
  const notice = state.statusNotice && !state.overlay ? ` · ${style.yellow(`▸ ${state.statusNotice}`)}` : '';
  const line = ` ${style.bold('shrike')}${notice} · Ctrl+O Findings ${findings} · ${dir} · deep:${style.cyan(shortModel(deep.primary))}(${deep.effort}) · triage:${shortModel(triage.primary)} · zone:${zone} · ${tokStr}${dirty}${scrollHint} ${style.dim('│ Ctrl+P models · Ctrl+B bench · Ctrl+G agents')}`;
  return padRight(style.surface(line), width);
}

function renderModelHubOverlay(state: TuiState, width: number, maxH: number): string[] {
  const tabs: Array<[ModelHubTab, string]> = [
    ['roles', 'Roles (7)'],
    ['providers', `Providers (${Object.keys(state.config.providers).length})`],
    ['presets', 'Presets (4)'],
    ['requests', 'Requests'],
  ];
  const tabHeader = tabs
    .map(([id, label]) =>
      id === state.modelHubTab ? style.selected(` ${label} `) : style.muted(` ${label} `),
    )
    .join('  ');

  const lines: string[] = [` ${tabHeader}`, style.border('─'.repeat(Math.max(10, width - 4)))];

  if (state.modelHubTab === 'requests') {
    const settings = [
      ['Agent 并发上限', String(state.config.budget.maxConcurrentAgents), 'budget.maxConcurrentAgents'],
      ['每模型总尝试次数', String(state.config.retry.maxAttemptsPerModel), 'retry.maxAttemptsPerModel'],
      ['Retry 基础退避', `${state.config.retry.backoffBaseMs}ms`, 'retry.backoffBaseMs'],
      ['Retry 最大退避', `${state.config.retry.backoffMaxMs}ms`, 'retry.backoffMaxMs'],
      ['配额耗尽时暂停', state.config.retry.pauseOnQuotaExhausted ? 'ON' : 'OFF', 'retry.pauseOnQuotaExhausted'],
      ['Retry 最长等待', state.config.retry.maxWaitMs === 0 ? '不限' : `${state.config.retry.maxWaitMs}ms`, 'retry.maxWaitMs'],
      ['PoC 并发发包上限', String(state.config.sandbox.raceBurst.maxConcurrency), 'sandbox.raceBurst.maxConcurrency'],
      ...providerSettings(state.config).map(row => [row.label, row.value, row.path] as const),
    ] as const;
    const maxBody = Math.max(8, maxH - 2);
    const coordination = getProcessProviderSlotStatus(resolveCoordinationRoot(state.configPath));
    const rates = coordination.rates ?? [];
    const selectedPath = settings[state.selectedRequestSettingIdx]?.[2];
    const rate = rates.find(r => selectedPath?.startsWith('requestLimits.rateLimits.' + r.group + '.'))
      ?? rates.find(r => r.waiting > 0) ?? rates[0];
    const settingPageSize = Math.max(3, maxBody - 14 - (rate ? 2 : 0));
    const settingStart = Math.max(
      0,
      Math.min(
        state.selectedRequestSettingIdx - Math.floor(settingPageSize / 2),
        settings.length - settingPageSize,
      ),
    );
    const settingEnd = Math.min(settings.length, settingStart + settingPageSize);
    lines.push(style.dim(`  请求与恢复配置 ${state.selectedRequestSettingIdx + 1}/${settings.length}`));
    settings.slice(settingStart, settingEnd).forEach(([label, value, path], visibleIdx) => {
      const idx = settingStart + visibleIdx;
      const row = `  ${padRight(label, 22)} ${padRight(`‹ ${value} ›`, 12)} ${path}`;
      lines.push(idx === state.selectedRequestSettingIdx ? style.selected(row) : row);
    });
    if (settings.length > settingPageSize) {
      lines.push(style.dim(`  … 显示 ${settingStart + 1}-${settingEnd}/${settings.length}，↑/↓ 移动选项`));
    }
    lines.push(style.yellow('  Agent/PoC 上限下次审计生效；Provider 限流和 retry 由后续请求/恢复决策读取。'));
    if (state.statusNotice) lines.push(`  ${style.yellow(state.statusNotice)}`);
    const coordinationLabel =
      coordination.state === 'disabled'
        ? `仅本进程（${coordination.detail ?? '已禁用'}）`
        : coordination.state === 'attached'
          ? `daemon PID ${coordination.daemonPid} · 在途 ${coordination.active ?? 0} · 等待 ${coordination.waiting ?? 0}`
          : coordination.state === 'attaching'
            ? `正在连接 daemon · 等待 ${coordination.waiting ?? 0}`
            : coordination.state === 'unavailable'
              ? `daemon 不可用，回退本进程（${coordination.detail ?? '稍后重试'}）`
              : 'daemon 按需连接 · 当前空闲';
    lines.push(style.dim(`  跨进程协调  ${coordinationLabel}`));

    if (rate) {
      const rule = state.config.requestLimits.rateLimits[rate.group];
      const cooldown = Math.max(0, Math.ceil((rate.blockedUntil - Date.now()) / 1000));
      const last = rate.last429 ? Math.floor((Date.now() - rate.last429) / 1000) + 's 前' : '—';
      lines.push(
        style.cyan(`  ${rate.group}  在途 ${rate.active}  等待 ${rate.waiting}  RPM ${rate.rpm}/${rate.effectiveRpm} (上限 ${rule?.requestsPerMinute ?? '—'})  TPM ${rate.tpm}/${rule?.tokensPerMinute ?? '∞'}`),
        style.dim(`  排队 P50/P95 ${rate.p50}/${rate.p95}ms · 429 ${rate.limited} (最近 ${last}) · 重试 ${rate.retries} · 冷却 ${cooldown}s`),
      );
    }
    const workers = state.agents.filter((agent) => agent.parentId !== null);
    const running = state.auditRunning ? workers.filter((agent) => agent.status === 'running').length : 0;
    const waiting = state.auditRunning ? workers.filter((agent) => agent.status === 'waiting').length : 0;
    const failed = workers.filter((agent) => agent.status === 'failed');
    const limited = failed.filter((agent) => /^HTTP 429\b/.test(agent.summary ?? '')).length;
    const forbidden = failed.filter((agent) => /^HTTP 403\b/.test(agent.summary ?? '')).length;
    lines.push(
      `  子 Agent  运行 ${running} · 等待 ${waiting} · 失败 ${failed.length} (429: ${limited}, 403: ${forbidden})`,
      style.dim('  额度为最近响应中的剩余请求数 / 上限，缺失时显示 —'),
      '',
      style.dim('  HTTP  429  403 重试  额度        Provider / Model'),
    );
    if (!state.requestStats.size) lines.push('  本次会话尚无请求记录');
    const rows = [...state.requestStats].slice(state.requestOffset);
    for (const [model, stats] of rows) {
      const quota = `${stats.remainingRequests ?? '—'}/${stats.requestLimit ?? '—'}`;
      const counts = [stats.responses, stats.limited, stats.forbidden, stats.retries]
        .map((n, index) => String(n).padStart(index === 0 ? 5 : 4)).join(' ');
      lines.push(` ${counts}  ${quota.padEnd(11)} ${model}`);
    }
    return roundedBox(
      `Model Hub${state.configDirty ? ' *unsaved' : ''}`,
      lines.slice(0, maxBody),
      width,
      true,
      'Tab 视图 · ↑/↓ 选项 · ←/→ 调整 · PgUp/PgDn 统计 · s 保存 · Esc',
    );
  }
  if (state.modelHubTab === 'roles') {
    lines.push(style.dim('  #  Role              Zone                Effort   Primary'));
    ALL_MODEL_ROLES.forEach((role, idx) => {
      const rc = state.config.modelRoles[role]!;
      const row = `  ${idx + 1}  ${role.padEnd(17)} ${rc.policyZone.padEnd(19)} ${rc.effort.padEnd(8)} ${rc.primary}`;
      lines.push(idx === state.selectedRoleIdx ? style.selected(row) : row);
    });
    const curRole = ALL_MODEL_ROLES[state.selectedRoleIdx]!;
    const meta = ROLE_METADATA[curRole];
    const fbs = state.config.retry.fallbackChains[curRole] ?? [];
    lines.push('');
    lines.push(
      `  ${style.cyan(curRole)} · ${meta.title}  ${style.green(meta.recommendedHint)}`,
    );
    lines.push(`  ${style.muted(meta.description)}`);
    lines.push(`  ${style.dim('fallbacks:')} ${fbs.join(' → ') || '(none)'}`);

    if (state.modelPickerOpen) {
      const cands = getFilteredModelCandidates(state);
      const safeIdx = Math.max(0, Math.min(state.modelPickerIdx, Math.max(0, cands.length - 1)));
      const pageSize = Math.max(5, Math.min(9, maxH - 16));
      const winStart = Math.max(
        0,
        Math.min(Math.max(0, cands.length - pageSize), safeIdx - Math.floor(pageSize / 2)),
      );
      const visible = cands.slice(winStart, winStart + pageSize);
      const hasLiveOrCache = cands.some((m) => m.source === 'live' || m.source === 'cache');
      const posLabel = cands.length > 0 ? ` · ${safeIdx + 1}/${cands.length}` : '';

      lines.push('');
      lines.push(
        `  ${style.bold(`Filter / custom (${cands.length} models${posLabel}):`)} ${style.accent(state.modelSearchQuery || '')}█ ${style.dim(state.discoveringModels ? '(refreshing…)' : '')}`,
      );
      if (cands.length === 0) {
        lines.push(style.muted('    (no matches — type provider/model or model ID directly)'));
      } else {
        visible.forEach((m, i) => {
          const absIdx = winStart + i;
          const rec = evaluateModelRecommendation(curRole, m.id, state.config.providers[m.providerId]);
          const recBadge = rec.tag
            ? rec.recommended
              ? style.green(rec.tag)
              : style.yellow(`[${rec.tag}]`)
            : '';
          const text = `${m.ref.padEnd(44)} ${padRight(sourceBadge(m.source), 9)} ${recBadge}`;
          lines.push(absIdx === safeIdx ? style.selected(`  > ${text}`) : `    ${text}`);
        });
      }
      if (curRole === 'poc_verifier') {
        lines.push(
          `  ${style.yellow('提示: 可自由选择任意模型；建议使用自部署或无审查模型以保证动态验证质量')}`,
        );
      }
      if (!hasLiveOrCache) {
        lines.push(
          `  ${style.yellow('提示: 按 Ctrl+P → Providers → l 或输入 /login 登录订阅以拉取真实模型列表')}`,
        );
      }
    }
  } else if (state.modelHubTab === 'providers') {
    const entries = Object.entries(state.config.providers);
    lines.push(style.dim('  Provider               Zone                Runtime          Models      Status'));
    entries.forEach(([id, p], idx) => {
      const disc = padRight(discoveryBadge(state.discoveredCatalog[id], state.discoveringModels), 11);
      const row = `  ${id.padEnd(22)} ${p.policyZone.padEnd(19)} ${p.runtime.padEnd(16)} ${disc} ${providerStatus(id, p, state)}`;
      lines.push(idx === state.selectedProviderIdx ? style.selected(row) : row);
    });
    if (state.providerEditor) {
      const ed = state.providerEditor;
      lines.push('');
      const label =
        ed.mode === 'add'
          ? `Add provider (${ed.field})`
          : `Edit ${ed.providerId}.${ed.field}`;
      const hintTxt =
        ed.field === 'runtime'
          ? 'openai_compat | direct_api_openai | direct_api_anthropic'
          : ed.field === 'zone'
            ? 'sandbox_verifier | fast_utility | defensive_frontier'
            : 'Enter next/save · Esc cancel';
      lines.push(`  ${style.bold(label)}: ${style.accent(ed.input)}█  ${style.dim(`(${hintTxt})`)}`);
    }
  } else {
    const names = Object.keys(CONFIG_PROFILES) as ConfigProfileName[];
    names.forEach((name, idx) => {
      const p = CONFIG_PROFILES[name];
      const row = `  ${p.id.padEnd(14)} ${p.label} — ${p.description}`;
      lines.push(idx === state.presetPickerIdx ? style.selected(row) : row);
    });
  }

  if (state.statusNotice) {
    lines.push('', `  ${style.yellow(state.statusNotice)}`);
  }

  const maxBody = Math.max(8, maxH - 2);
  const hint =
    state.modelHubTab === 'roles'
      ? state.modelPickerOpen
        ? 'Type filter · ↑/↓ PgUp/PgDn select · Enter apply · Esc back'
        : 'Tab view · ↑/↓ role · Enter model · e effort · r discover · t test · s save · Esc'
      : state.modelHubTab === 'providers'
        ? 'Tab view · ↑/↓ select · Enter edit · l login · x logout · a add · r discover · s save · Esc'
        : 'Tab view · ↑/↓ select · Enter apply preset · s save · Esc close';

  return roundedBox(
    `Model Hub${state.configDirty ? ' *unsaved' : ''}`,
    lines.slice(0, maxBody),
    width,
    true,
    hint,
  );
}

function renderLoginOverlay(state: TuiState, width: number, maxH: number): string[] {
  const wiz = state.loginWizard;
  const lines: string[] = [];
  let hint = '↑/↓ select · Enter login · a add account · x logout · Esc close';

  if (wiz.step === 'select_provider') {
    lines.push(style.dim('  Provider             Category            Auth        Description'));
    const providers = Object.entries(state.authStatusMap);
    const visibleCount = Math.max(8, maxH - 2) - 1;
    const first = Math.max(0, Math.min(wiz.selectedProviderIdx, providers.length - visibleCount));
    const selectedId = providers[wiz.selectedProviderIdx]?.[0];
    if (selectedId && !getLoginProviderDef(selectedId)) {
      hint = '↑/↓ select · Custom provider status · Esc close';
    }
    providers.slice(first, first + visibleCount).forEach(([id, st], idx) => {
      const p = getLoginProviderDef(id);
      const count = st?.accountCount ?? 0;
      const badge =
        st?.expired
          ? style.red('expired  ')
          : st?.source === 'api_key'
            ? style.green((count > 1 ? `stored(${count})` : 'stored').padEnd(9))
            : st?.source === 'oauth'
              ? style.green((count > 1 ? `oauth(${count})` : 'oauth').padEnd(9))
              : st?.source === 'env'
                ? style.green('env      ')
                : st?.source === 'cli_harness'
                  ? style.green('cli      ')
                  : style.muted('-        ');
      const row = `  ${id.padEnd(20)} ${(p?.category ?? 'custom').padEnd(19)} ${badge}  ${p?.name ?? 'Configured provider'}`;
      lines.push(first + idx === wiz.selectedProviderIdx ? style.selected(row) : row);
    });
  } else {
    const def = wiz.providerId ? getLoginProviderDef(wiz.providerId) : undefined;
    lines.push(`  ${style.bold(def?.name ?? wiz.providerId ?? 'Provider')} ${style.dim(`(${def?.defaultPolicyZone ?? ''})`)}`);
    if (def?.authUrl) {
      lines.push(`  ${style.dim('Console / Docs:')} ${style.cyan(def.authUrl)}`);
    }
    lines.push('');

    if (wiz.step === 'input_account') {
      hint = 'Type account label (e.g. acct2) · Enter next · Esc back';
      const existing = wiz.providerId ? state.authStatusMap[wiz.providerId]?.accountLabels ?? [] : [];
      if (existing.length > 0) {
        lines.push(`  ${style.dim('Existing accounts:')} ${style.cyan(existing.join(', '))}`);
      }
      lines.push(`  ${style.bold('Account Label:')} ${style.accent(wiz.input)}█`);
    } else if (wiz.step === 'select_endpoint') {
      hint = '↑/↓ endpoint · Enter choose · Esc back';
      const eps = def?.endpoints ?? [];
      lines.push(`  ${style.dim('Account:')} ${style.cyan(wiz.accountLabel?.trim() || 'default')}`);
      lines.push(style.dim('  Select endpoint / protocol:'));
      eps.forEach((ep, idx) => {
        const row = `  ${ep.label}${ep.baseUrl ? ` — ${ep.baseUrl}` : ''}`;
        lines.push(idx === wiz.selectedEndpointIdx ? style.selected(row) : row);
      });
    } else if (wiz.step === 'input_custom_url') {
      hint = 'Type Base URL · Enter next · Esc back';
      lines.push(`  ${style.dim('Account:')} ${style.cyan(wiz.accountLabel?.trim() || 'default')}`);
      lines.push(`  ${style.bold('Custom Base URL:')} ${style.accent(wiz.input)}█`);
    } else if (wiz.step === 'input_key') {
      hint = def?.requireApiKey
        ? 'Paste/type API key (masked) · Enter validate & save · Esc back'
        : 'Optional API key (masked) · Enter validate & save · Esc back';
      lines.push(`  ${style.dim('Account:')} ${style.cyan(wiz.accountLabel?.trim() || 'default')}`);
      lines.push(`  ${style.dim('Endpoint:')} ${style.cyan(wiz.baseUrl)} (${wiz.protocol})`);
      const masked = '•'.repeat(wiz.input.length);
      lines.push(`  ${style.bold('API Key:')} ${style.accent(masked)}█`);
    } else if (wiz.step === 'validating') {
      hint = 'Validating… · Esc back';
      const spin = SPINNER[state.tick % SPINNER.length]!;
      lines.push(`  ${style.cyan(spin)} ${wiz.message ?? 'Validating credentials...'}`);
    }
  }

  if (wiz.message && wiz.step !== 'validating') {
    lines.push('', `  ${style.yellow(wiz.message)}`);
  }

  return roundedBox(
    'Provider Login (~/.shrike/auth.db)',
    lines.slice(0, Math.max(8, maxH - 2)),
    width,
    true,
    hint,
  );
}



function renderFindingsOverlay(state: TuiState, cols: number, maxH: number): string[] {
  const { width, listWidth, count, page, detailWidth } = findingLayout(state, cols, maxH);
  const lines: string[] = [style.dim(`  Run  ${state.currentRunId ?? '—'}`)];
  if (state.findingsError) lines.push(style.red(`  读取失败 · ${state.findingsError}`));
  const index = state.selectedFindingIdx;
  const total = state.findings.length;
  if (total) {
    const start = Math.max(0, Math.min(index - Math.floor(count / 2), total - count));
    const list = state.findings.slice(start, start + count).map((finding, offset) => {
      const excluded = finding.state === 'RuledOut';
      const high = finding.severity === 'high';
      const verified = state.verificationsByFinding?.[finding.id]?.outcome === 'verified_reproducible';
      const severity = excluded ? '排除' : high ? 'HIGH' : 'MED ';
      const mark = verified ? '✓' : ' ';
      const title = finding.title.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
      const rowWidth = (listWidth || width - 2) - 2;
      if (start + offset === index) {
        return ' ' + style.selected(padRight(`› ${severity} ${mark} ${title}`, rowWidth));
      }
      const badge = excluded ? style.dim(severity) : high ? style.red(severity) : style.yellow(severity);
      const pocBadge = verified ? style.green('✓') : ' ';
      return ' ' + padRight(`  ${badge} ${pocBadge} ${excluded ? style.dim(title) : title}`, rowWidth);
    });
    const details = findingDetailLines(state, detailWidth, page);
    const top = Math.min(state.findingScroll, Math.max(0, details.length - page));
    const visible = details.slice(top, top + page);
    const position = `${index + 1}/${total}`;
    const range = details.length > page ? `  ${top + 1}–${top + visible.length}/${details.length}` : '';
    const divider = (label: string, size: number) =>
      style.muted(`  ${label}  ` + '─'.repeat(Math.max(0, size - displayWidth(label) - 6)));
    if (listWidth) {
      const columns = (left: string, right: string) => padRight(left, listWidth) + style.border('│') + right;
      lines.push(columns(divider(`列表  ${position}`, listWidth), divider(`详情${range}`, detailWidth - 2)));
      for (let i = 0; i < Math.max(list.length, visible.length); i++) {
        lines.push(columns(list[i] ?? '', visible[i] ?? ''));
      }
    } else {
      lines.push(...list, divider(`详情  ${position}${range}`, width - 2), ...visible);
    }
  } else if (!state.findingsError) {
    lines.push(style.muted(state.auditRunning ? '  正在运行，发现记录会自动显示。' : '  当前没有发现记录。'));
  }
  const pre = state.preconditions[state.selectedPreconditionIdx];
  if (pre) {
    lines.push(padRight(`  前置条件 ${state.selectedPreconditionIdx + 1}/${state.preconditions.length} [${pre.status}] ${pre.statement.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')}`, width - 4));
  }
  if (state.statusNotice) lines.push(style.yellow('  ' + state.statusNotice));
  const actions = pre ? ' · Tab 条件 · p 已保护 · u 未保护' : '';
  return roundedBox(
    `Findings (${total}) & Preconditions (${state.preconditions.length})`,
    lines, width, true, `↑/↓ 选条目 · 滚轮/j/k/PgUp/Dn 滚详情${actions} · r 刷新 · Esc`,
  );
}

function renderBenchOverlay(state: TuiState, width: number, maxH: number): string[] {
  const lines: string[] = [
    style.dim('  Label                Suite          TPR     FPR     F1      Pair    Tokens    Avg(ms)'),
  ];
  if (state.benchRuns.length === 0) {
    lines.push(style.muted('  No run-result.json found yet. Press [r] to run golden-appsec static-baseline.'));
  } else {
    for (const r of state.benchRuns.slice(0, 10)) {
      lines.push(
        `  ${r.label.slice(0, 20).padEnd(20)} ${r.suiteId.slice(0, 14).padEnd(14)} ${(r.tpr * 100).toFixed(1).padStart(5)}%  ${(r.fpr * 100).toFixed(1).padStart(5)}%  ${(r.f1 * 100).toFixed(1).padStart(5)}%  ${r.pairAcc.padEnd(7)} ${String(r.totalTokens).padStart(8)}  ${r.avgMs.toFixed(1)}`,
      );
    }
  }
  if (state.benchCases.length > 0) {
    lines.push('', style.dim('  golden-appsec cases:'));
    for (const c of state.benchCases.slice(0, 8)) {
      lines.push(`  ${style.muted(c)}`);
    }
  }
  return roundedBox(
    `Benchmarks${state.benchRunning ? ' (RUNNING…)' : ''}`,
    lines.slice(0, Math.max(8, maxH - 2)),
    width,
    true,
    'r run static-baseline · Esc close',
  );
}



function agentStatusIcon(s: TuiAgentItem['status'], tick: number): string {
  return s === 'running'
    ? style.cyan(SPINNER[tick % SPINNER.length]!)
    : s === 'completed'
      ? style.green('✓')
      : s === 'failed'
        ? style.red('✗')
        : s === 'waiting_children'
          ? style.yellow('◷')
          : style.yellow('◌');
}

function formatAgentLogLines(logs: readonly TuiAgentLogEntry[], maxW: number): string[] {
  if (logs.length === 0) {
    return [style.muted(' Waiting for agent activity…')];
  }
  const out: string[] = [];
  for (const entry of logs) {
    const ts = style.dim(entry.ts);
    let prefix: string;
    let body: string;
    switch (entry.kind) {
      case 'turn':
        prefix = style.accent('▸');
        body = style.bold(entry.text);
        break;
      case 'tool_call':
        prefix = style.cyan('⚙');
        body = entry.text;
        break;
      case 'tool_ok':
        prefix = style.green('✓');
        body = style.muted(entry.text);
        break;
      case 'tool_err':
        prefix = style.red('✗');
        body = style.red(entry.text);
        break;
      case 'finding':
        prefix = style.yellow('▲');
        body = style.yellow(entry.text);
        break;
      case 'status':
        prefix = style.muted('•');
        body = style.muted(entry.text);
        break;
      case 'reasoning':
        prefix = style.dim('◇');
        body = style.dim(entry.text);
        break;
      case 'text':
      default:
        prefix = style.accent('·');
        body = entry.text;
        break;
    }
    const rawLines = entry.kind === 'text' || entry.kind === 'reasoning' ? body.split('\n') : [body];
    let firstLine = true;
    for (const rawLine of rawLines) {
      if (!rawLine.trim()) {
        if (!firstLine) out.push('');
        firstLine = false;
        continue;
      }
      const wrapped = wrapText(rawLine, Math.max(12, maxW - 13));
      for (const line of wrapped) {
        if (firstLine) {
          out.push(` ${ts} ${prefix} ${line}`);
          firstLine = false;
        } else {
          out.push(`            ${line}`);
        }
      }
    }
  }
  return out;
}

function buildSplitAgentRows(
  state: TuiState,
  layout: SplitLayout,
): string[] {
  const { leftW, rightW, innerH } = layout;
  const flat = flattenAgentTree(state.agents);
  const workers = state.agents.filter(a => a.agentId !== 'root');
  const runningCount = workers.filter(a => a.status === 'running').length;

  // Left pane: All Activity + flattened agent tree
  const leftInnerW = Math.max(10, leftW - 2);
  const allRows: string[] = [];
  const allSelected = state.selectedAgentId === null;
  const allIcon = state.auditRunning
    ? style.cyan(SPINNER[state.tick % SPINNER.length]!)
    : style.accent('★');
  const allLabel = ` ${allIcon} All Activity ${style.dim(`(${state.currentStage})`)}`;
  allRows.push(allSelected ? style.selected(padRight(allLabel, leftInnerW)) : allLabel);

  for (const { agent, depth } of flat) {
    const indent = '  '.repeat(Math.min(depth, 4));
    const effectiveStatus =
      agent.agentId === 'root' && state.auditRunning ? 'running' : agent.status;
    const icon = agentStatusIcon(effectiveStatus, state.tick);
    const shortName = agent.name.length > 22 ? `${agent.name.slice(0, 21)}…` : agent.name;
    const turnBadge =
      agent.turn > 0
        ? style.dim(` t${agent.turn}${agent.maxTurns ? `/${agent.maxTurns}` : ''}`)
        : '';
    const findingBadge =
      agent.findingsCount > 0 ? style.yellow(` ▲${agent.findingsCount}`) : '';
    const mergedCount = agent.dispatchMeta?.sources?.length ?? 0;
    const mergeBadge = mergedCount > 1 ? style.cyan(` ×${mergedCount}`) : '';
    const rawLine = ` ${indent}${icon} ${shortName}${turnBadge}${findingBadge}${mergeBadge}`;
    const isSel = state.selectedAgentId === agent.agentId;
    allRows.push(isSel ? style.selected(padRight(rawLine, leftInnerW)) : rawLine);
  }

  const maxListScroll = Math.max(0, allRows.length - innerH);
  const listScroll = Math.max(0, Math.min(state.agentListScroll, maxListScroll));
  const leftBody = allRows.slice(listScroll, listScroll + innerH);
  while (leftBody.length < innerH) {
    leftBody.push('');
  }
  const leftTitle =
    state.agents.length > 0 ? `运行 ${runningCount} · 任务 ${workers.length}` : 'Audit Pipeline';
  const leftBox = roundedBox(
    leftTitle,
    leftBody,
    leftW,
    state.focusedPane === 'agents' && state.overlay === null,
    'Click / ↑↓ select · Tab pane',
  );

  // Right pane: unified timeline or selected subagent inspector
  const rightInnerW = Math.max(16, rightW - 2);
  let rightTitle: string;
  let rightBody: string[];
  const selectedAgent = state.selectedAgentId
    ? state.agents.find((a) => a.agentId === state.selectedAgentId)
    : undefined;
  let rightFooter = 'Wheel / PgUp PgDn scroll · Ctrl+O findings';

  if (!selectedAgent) {
    rightTitle = `Audit Timeline (${state.currentStage})`;
    const allTranscript = buildTranscriptLines(state, rightInnerW);
    const showMiniHeader = state.agents.length > 0 && innerH >= 6;
    const headerRows = showMiniHeader
      ? [
          buildMiniProgressStrip(state, rightInnerW),
          style.border('─'.repeat(Math.max(4, rightInnerW))),
        ]
      : [];
    const feedH = Math.max(1, innerH - headerRows.length);
    const maxScroll = Math.max(0, allTranscript.length - feedH);
    const scroll = Math.min(state.scrollOffset, maxScroll);
    const endIdx = Math.max(0, allTranscript.length - scroll);
    const startIdx = Math.max(0, endIdx - feedH);
    rightBody = [...headerRows, ...allTranscript.slice(startIdx, endIdx)];
    rightFooter =
      state.agents.length > 0
        ? 'Wheel / PgUp PgDn scroll · /dashboard DAG · Ctrl+O findings'
        : 'Wheel / PgUp PgDn scroll · Ctrl+O findings';
  } else {
    rightTitle = `${selectedAgent.name} [${selectedAgent.role}]`;
    const endMs = selectedAgent.endedAtMs ?? Date.now();
    const elapsedSec = Math.max(0, Math.floor((endMs - selectedAgent.startedAtMs) / 1000));
    const statusLabel =
      selectedAgent.status === 'running'
        ? style.cyan('RUNNING')
        : selectedAgent.status === 'completed'
          ? style.green('DONE')
          : selectedAgent.status === 'failed'
            ? style.red('FAILED')
            : selectedAgent.status === 'waiting_children'
              ? style.yellow('WAITING_CHILDREN')
              : style.yellow(selectedAgent.status.toUpperCase());
    const turnStr = `${selectedAgent.turn}${selectedAgent.maxTurns ? `/${selectedAgent.maxTurns}` : ''}`;
    const dispatchHeaderLines: string[] = [];
    if (selectedAgent.dispatchMeta) {
      const dm = selectedAgent.dispatchMeta;
      const srcCount = dm.sources?.length ?? 1;
      const metaParts = [
        `${style.dim('from:')} ${style.cyan(dm.dispatchedBy)}`,
        `${style.dim('kind:')} ${dm.taskKind}`,
        ...(dm.priority ? [`${style.dim('prio:')} ${dm.priority}`] : []),
        `${style.dim('sources:')} ${srcCount}`,
      ];
      dispatchHeaderLines.push(` ${metaParts.join('  ·  ')}`);
      if (dm.hypothesis) {
        const wrappedHyp = wrapText(`hypothesis: ${dm.hypothesis}`, Math.max(16, rightInnerW - 2));
        for (const hLine of wrappedHyp.slice(0, 2)) {
          dispatchHeaderLines.push(` ${style.muted(hLine)}`);
        }
      }
    }
    const isRoot = selectedAgent.agentId === 'root';
    const effectiveRootStatus = isRoot && state.auditRunning ? 'running' : selectedAgent.status;
    const headerLines = isRoot
      ? [
          ` ${agentStatusIcon(effectiveRootStatus, state.tick)} ${effectiveRootStatus === 'running' ? style.cyan('RUNNING') : statusLabel}  ${style.dim('role:')} coordinator (max ${state.config.budget.maxConcurrentAgents} concurrent)  ${style.dim(`${elapsedSec}s`)}`,
          ` ${style.dim('total tokens:')} in=${formatTokens(state.stats.inputTokens)} out=${formatTokens(state.stats.outputTokens)} cache=${formatTokens(state.stats.cacheReadTokens)}  ·  ${style.dim('findings:')} ${state.findings.length}`,
          ` ${style.dim('stage:')} ${state.currentStage}${selectedAgent.summary ? `  ·  ${selectedAgent.summary}` : ''}`,
          style.border('─'.repeat(Math.max(4, rightInnerW))),
        ]
      : [
          ` ${agentStatusIcon(selectedAgent.status, state.tick)} ${statusLabel}  ${style.dim('model:')} ${style.cyan(selectedAgent.modelRef ?? 'spawning…')}  ${style.dim('turn:')} ${turnStr}  ${style.dim(`${elapsedSec}s`)}`,
          ` ${style.dim('tokens:')} in=${formatTokens(selectedAgent.inputTokens)} out=${formatTokens(selectedAgent.outputTokens)} cache=${formatTokens(selectedAgent.cacheReadTokens)}  ·  ${style.dim('tools:')} ${selectedAgent.toolCalls}  ·  ${style.dim('findings:')} ${selectedAgent.findingsCount}`,
          ` ${style.dim('last:')} ${selectedAgent.lastTool ?? '-'}${selectedAgent.summary ? `  ·  ${selectedAgent.summary}` : ''}`,
          ...dispatchHeaderLines,
          style.border('─'.repeat(Math.max(4, rightInnerW))),
        ];
    const logH = Math.max(2, innerH - headerLines.length);
    const logLines = formatAgentLogLines(selectedAgent.logs, rightInnerW);
    const maxLogScroll = Math.max(0, logLines.length - logH);
    const logScroll = Math.max(0, Math.min(state.detailScrollOffset, maxLogScroll));
    const endIdx = Math.max(0, logLines.length - logScroll);
    const startIdx = Math.max(0, endIdx - logH);
    const visibleLogs = logLines.slice(startIdx, endIdx);
    while (visibleLogs.length < logH) {
      visibleLogs.push('');
    }
    rightBody = [...headerLines, ...visibleLogs];
  }

  while (rightBody.length < innerH) {
    rightBody.push('');
  }
  const rightBox = roundedBox(
    rightTitle,
    rightBody.slice(0, innerH),
    rightW,
    state.focusedPane === 'detail' && state.overlay === null,
    rightFooter,
  );

  const joined: string[] = [];
  for (let i = 0; i < Math.max(leftBox.length, rightBox.length); i++) {
    joined.push(`${leftBox[i] ?? ' '.repeat(leftW)}${rightBox[i] ?? ' '.repeat(rightW)}`);
  }
  return joined;
}

function formatAgentLines(agents: readonly TuiAgentItem[], tick: number): string[] {
  if (agents.length === 0) {
    return [style.muted('  No active agents. Run /audit <path> to start.')];
  }
  return flattenAgentTree(agents).map(
    ({ agent: a, depth }) =>
      `  ${'  '.repeat(Math.min(depth, 4))}${agentStatusIcon(a.status, tick)} ${a.name} ${style.dim(`[${a.role}]`)}${a.summary ? style.muted(` · ${a.summary.slice(0, 28)}`) : ''}`,
  );
}

function stampOverlay(baseRows: string[], overlayBox: readonly string[], cols: number): string[] {
  const out = [...baseRows];
  const boxW = displayWidth(overlayBox[0] ?? '');
  const startRow = Math.max(1, Math.floor((out.length - overlayBox.length) / 2));
  const leftPad = Math.max(0, Math.floor((cols - boxW) / 2));
  for (let i = 0; i < overlayBox.length; i++) {
    const rowIdx = startRow + i;
    if (rowIdx >= 0 && rowIdx < out.length - 1) {
      out[rowIdx] = padRight(`${' '.repeat(leftPad)}${overlayBox[i]!}`, cols);
    }
  }
  return out;
}

export function renderFrame(state: TuiState, colsInput = 100, rowsInput = 28): string {
  if (state.pausedView) {
    state = {
      ...state,
      transcript: state.pausedView.transcript,
      scrollOffset: state.pausedView.scrollOffset,
      splitAgentView: false,
    };
  }
  const cols = Math.max(80, colsInput);
  const rows = Math.max(20, rowsInput);

  const dockLines = buildDockLines(state, cols);
  const showAutocomplete =
    !state.overlay && (!state.splitAgentView || state.focusedPane === 'composer');
  const autocompleteLines = showAutocomplete ? buildAutocompleteLines(state, cols) : [];
  const composerFocused =
    state.overlay === null && (!state.splitAgentView || state.focusedPane === 'composer');
  const composerLines = roundedBox(
    '',
    [` ${style.accent('❯')} ${state.composerText}${composerFocused ? style.bold('█') : ''}`],
    cols,
    composerFocused,
  );
  const statusLine = state.pausedView
    ? padRight(' /resume 恢复 · /sessions 历史会话 · PgUp/PgDn 滚动 · Ctrl+D 退出', cols)
    : buildStatusLine(state, cols);

  const chromeH =
    dockLines.length + autocompleteLines.length + composerLines.length + 1;

  let mainRows: string[];
  if (state.splitAgentView) {
    const layout = computeSplitLayout(cols, rows, chromeH);
    mainRows = buildSplitAgentRows(state, layout).map((l) => padRight(l, cols));
  } else {
    const transcriptH = Math.max(4, rows - chromeH);
    const allTranscript = buildTranscriptLines(state, cols);
    const maxScroll = Math.max(0, allTranscript.length - transcriptH);
    const scroll = Math.min(state.scrollOffset, maxScroll);
    const endIdx = Math.max(0, allTranscript.length - scroll);
    const startIdx = Math.max(0, endIdx - transcriptH);
    const visible = allTranscript.slice(startIdx, endIdx);
    while (visible.length < transcriptH) {
      visible.push('');
    }
    mainRows = visible.map((l) => padRight(l, cols));
  }

  let screen = [
    ...mainRows,
    ...dockLines,
    ...autocompleteLines,
    ...composerLines,
    statusLine,
  ];

  if (state.overlay) {
    const overlayW = Math.min(cols - 4, 108);
    const maxOverlayH = Math.max(10, rows - 4);
    let box: string[];
    switch (state.overlay) {
      case 'sessions': {
        const visible = maxOverlayH - 3;
        if (state.sessionLines) {
          const start = Math.min(state.sessionOffset, Math.max(0, state.sessionLines.length - visible - 1));
          box = roundedBox('历史会话 · 只读', state.sessionLines.slice(start, start + visible + 1),
            overlayW, true, '最新事件在前 · ↑/↓ 滚动 · PgUp/PgDn 翻页 · Esc 返回列表');
          break;
        }
        const sessions = matchingSessions(state);
        const start = Math.max(0, state.sessionIndex - visible + 1);
        const lines = [`  搜索  ${state.sessionSearch}█`];
        if (!sessions.length) lines.push('  没有匹配的历史会话');
        sessions.slice(start, start + visible).forEach((session, index) => {
          lines.push(start + index === state.sessionIndex ? style.selected(` > ${session.label}`) : `   ${session.label}`);
        });
        const action = state.auditRunning || state.benchRunning ? 'Enter 预览' : 'Enter 恢复会话或查看日志';
        box = roundedBox(`历史会话 (${sessions.length}) · 上次记录状态`, lines, overlayW, true,
          `输入关键词 · ↑/↓ 选择 · ${action} · Esc 关闭`);
        break;
      }
      case 'models':
        box = renderModelHubOverlay(state, overlayW, maxOverlayH);
        break;
      case 'login':
        box = renderLoginOverlay(state, overlayW, maxOverlayH);
        break;
      case 'logout': {
        const { logoutAccounts, logoutIndex } = state;
        const count = maxOverlayH - 2;
        const start = Math.max(0, logoutIndex - count + 1);
        const lines = logoutAccounts.slice(start, start + count).map((account, index) => {
          const label = `${account.providerId}  /  ${account.accountLabel}`;
          return start + index === logoutIndex ? style.selected(`  > ${label}`) : `    ${label}`;
        });
        box = roundedBox(
          `Provider Logout · 选择本地账号 (${logoutIndex + 1}/${logoutAccounts.length})`,
          lines, overlayW, true, '↑/↓ 选择 · Enter 删除所选账号的本地凭据 · Esc 取消',
        );
        break;
      }
      case 'findings':
        box = renderFindingsOverlay(state, cols, maxOverlayH);
        break;
      case 'bench':
        box = renderBenchOverlay(state, overlayW, maxOverlayH);
        break;
      case 'agents':
        box = roundedBox(
          `Agent Graph (${state.agents.length})`,
          formatAgentLines(state.agents, state.tick).slice(0, maxOverlayH - 2),
          overlayW,
          true,
          'Esc close',
        );
        break;
      case 'dashboard': {
        const dashW = Math.max(76, cols - 2);
        const dashH = Math.max(12, rows - 2);
        const dashInnerW = Math.max(20, dashW - 2);
        const dashInnerH = Math.max(8, dashH - 2);
        const feedLines = buildTranscriptLines(state, Math.max(30, Math.floor(dashInnerW * 0.44)));
        box = roundedBox(
          `Shrike Dashboard · Execution DAG (${state.currentStage})`,
          buildDashboardRows(state, dashInnerW, dashInnerH, feedLines),
          dashW,
          true,
          '↑↓/j/k/Wheel scroll modules · PgUp/PgDn page · g top · Esc close',
        );
        break;
      }
    }
    screen = stampOverlay(screen, box, cols);
  }

  return screen.slice(0, rows).join('\n');
}
