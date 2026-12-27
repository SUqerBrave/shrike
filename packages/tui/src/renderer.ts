import { basename } from 'node:path';
import {
  CONFIG_PROFILES,
  ROLE_METADATA,
  evaluateModelRecommendation,
  getLoginProviderDef,
  getProviderModelCandidates,
  type ConfigProfileName,
  type DiscoveredModel,
  type ProviderDiscoveryResult,
} from '@shrike/router';
import { ALL_MODEL_ROLES, type ProviderConfig } from '@shrike/schema';
import { displayWidth, padRight, style, wrapText } from './ansi';
import { matchSlashCommands } from './commands';
import type { TuiAgentItem, TuiState } from './state';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function shortModel(ref: string): string {
  const slash = ref.indexOf('/');
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}

function roundedBox(
  title: string,
  contentLines: readonly string[],
  width: number,
  focused = false,
  footerHint?: string,
): string[] {
  const innerW = Math.max(4, width - 2);
  const b = focused ? style.borderFocus : style.border;
  const titleChunk = title ? ` ${title} ` : '';
  const topFill = Math.max(0, innerW - displayWidth(titleChunk));
  const top = `${b('╭')}${titleChunk ? style.bold(style.accent(titleChunk)) : ''}${b('─'.repeat(topFill))}${b('╮')}`;

  const body = contentLines.map(
    (line) => `${b('│')}${padRight(line, innerW)}${b('│')}`,
  );

  let bottom: string;
  if (footerHint) {
    const hintChunk = ` ${footerHint} `;
    const botFill = Math.max(0, innerW - displayWidth(hintChunk));
    bottom = `${b('╰')}${style.muted(hintChunk)}${b('─'.repeat(botFill))}${b('╯')}`;
  } else {
    bottom = `${b('╰')}${b('─'.repeat(innerW))}${b('╯')}`;
  }
  return [top, ...body, bottom];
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
      out.push(` ${style.yellow('▲')} ${style.bold(title)}`);
      for (const line of block.lines) {
        for (const w of wrapText(line, contentW)) {
          out.push(`   ${w}`);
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
        out.push(` ${style.cyan('⚙')} ${style.muted(line)}`);
      }
      continue;
    }

    if (block.kind === 'assistant') {
      if (block.title) {
        out.push(` ${style.accent('●')} ${style.bold(block.title)}`);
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
      out.push(` ${style.muted('•')} ${style.bold(block.title)}`);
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
  return [padRight(style.surface(text), width)];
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

function buildStatusLine(state: TuiState, width: number): string {
  const dir = basename(state.targetPath) || state.targetPath;
  const deep = state.config.modelRoles.auditor_deep!;
  const triage = state.config.modelRoles.sast_triage!;
  const totalIn = state.stats.inputTokens;
  const cachePct =
    totalIn > 0 ? ` ${((state.stats.cacheReadTokens / totalIn) * 100).toFixed(0)}%c` : '';
  const tokStr =
    totalIn + state.stats.outputTokens > 0
      ? `tok ${totalIn}+${state.stats.outputTokens}${cachePct}`
      : 'tok 0';
  const dirty = state.configDirty ? style.yellow(' *unsaved') : '';
  const zone = state.config.policyZones.strictZoneIsolation
    ? style.green('strict')
    : style.red('open');
  const scrollHint = state.scrollOffset > 0 ? style.yellow(` ↑${state.scrollOffset}`) : '';
  const line = ` ${style.bold('shrike')} · ${dir} · deep:${style.cyan(shortModel(deep.primary))}(${deep.effort}) · triage:${shortModel(triage.primary)} · zone:${zone} · ${tokStr}${dirty}${scrollHint} ${style.dim('│ Ctrl+P models · Ctrl+O findings · Ctrl+B bench · Ctrl+G agents')}`;
  return padRight(style.surface(line), width);
}

function renderModelHubOverlay(state: TuiState, width: number, maxH: number): string[] {
  const tabs: Array<['roles' | 'providers' | 'presets', string]> = [
    ['roles', 'Roles (7)'],
    ['providers', `Providers (${Object.keys(state.config.providers).length})`],
    ['presets', 'Presets (4)'],
  ];
  const tabHeader = tabs
    .map(([id, label]) =>
      id === state.modelHubTab ? style.selected(` ${label} `) : style.muted(` ${label} `),
    )
    .join('  ');

  const lines: string[] = [` ${tabHeader}`, style.border('─'.repeat(Math.max(10, width - 4)))];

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
  let hint = '↑/↓ select · Enter continue · x logout · Esc close';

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
      const badge =
        st?.expired
          ? style.red('expired  ')
          : st?.source === 'api_key'
            ? style.green('stored   ')
            : st?.source === 'oauth'
              ? style.green('oauth    ')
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

    if (wiz.step === 'select_endpoint') {
      hint = '↑/↓ endpoint · Enter choose · Esc back';
      const eps = def?.endpoints ?? [];
      lines.push(style.dim('  Select endpoint / protocol:'));
      eps.forEach((ep, idx) => {
        const row = `  ${ep.label}${ep.baseUrl ? ` — ${ep.baseUrl}` : ''}`;
        lines.push(idx === wiz.selectedEndpointIdx ? style.selected(row) : row);
      });
    } else if (wiz.step === 'input_custom_url') {
      hint = 'Type Base URL · Enter next · Esc back';
      lines.push(`  ${style.bold('Custom Base URL:')} ${style.accent(wiz.input)}█`);
    } else if (wiz.step === 'input_key') {
      hint = def?.requireApiKey
        ? 'Paste/type API key (masked) · Enter validate & save · Esc back'
        : 'Optional API key (masked) · Enter validate & save · Esc back';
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

function renderFindingsOverlay(state: TuiState, width: number, maxH: number): string[] {
  const lines: string[] = [];
  if (state.findings.length === 0) {
    lines.push(style.muted('  No findings loaded yet. Run /audit <path> to start.'));
  } else {
    lines.push(style.dim('  Findings:'));
    state.findings.slice(0, 6).forEach((f, idx) => {
      const sev = f.severity === 'high' ? style.red('HIGH') : style.yellow('MED ');
      const row = `  [${sev}] ${f.id} ${f.state} · ${f.title}`;
      lines.push(idx === state.selectedFindingIdx ? style.selected(row) : row);
    });
    const sel = state.findings[state.selectedFindingIdx];
    if (sel) {
      lines.push('', style.border('─'.repeat(Math.max(10, width - 4))));
      lines.push(`  ${style.bold(sel.title)} (${sel.category} · ${sel.state})`);
      for (const c of sel.callChain.slice(0, 4)) {
        lines.push(`  ${style.cyan('→')} ${c.file}:${c.startLine}-${c.endLine} ${style.dim(c.symbol)}`);
      }
      lines.push(`  ${style.dim('Root cause:')} ${sel.rootCause.slice(0, Math.max(40, width - 18))}`);
      lines.push(`  ${style.dim('Fix:')} ${sel.remediationAdvice.slice(0, Math.max(40, width - 12))}`);
    }
  }
  if (state.preconditions.length > 0) {
    lines.push('', style.dim('  Preconditions [p: protected · u: unprotected]:'));
    state.preconditions.slice(0, 4).forEach((p, idx) => {
      const st =
        p.status === 'protected'
          ? style.green('PROT')
          : p.status === 'unprotected'
            ? style.red('OPEN')
            : style.yellow('PEND');
      const row = `  [${st}] ${p.id} ${p.statement}`;
      lines.push(idx === state.selectedPreconditionIdx ? style.selected(row) : row);
    });
  }
  if (state.statusNotice) {
    lines.push('', `  ${style.yellow(state.statusNotice)}`);
  }
  return roundedBox(
    `Findings (${state.findings.length}) & Preconditions (${state.preconditions.length})`,
    lines.slice(0, Math.max(8, maxH - 2)),
    width,
    true,
    '↑/↓ finding · p protected · u unprotected · Esc close',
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

function formatAgentLines(agents: readonly TuiAgentItem[], tick: number): string[] {
  if (agents.length === 0) {
    return [style.muted('  No active agents. Run /audit <path> to start.')];
  }
  const icon = (s: TuiAgentItem['status']) =>
    s === 'running'
      ? style.cyan(SPINNER[tick % SPINNER.length]!)
      : s === 'completed'
        ? style.green('✓')
        : s === 'failed'
          ? style.red('✗')
          : style.yellow('◌');
  const out: string[] = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const a of agents) {
      if (a.parentId !== parentId) continue;
      out.push(
        `  ${'  '.repeat(Math.min(depth, 4))}${icon(a.status)} ${a.name} ${style.dim(`[${a.role}]`)}${a.summary ? style.muted(` · ${a.summary.slice(0, 28)}`) : ''}`,
      );
      visit(a.agentId, depth + 1);
    }
  };
  visit(null, 0);
  if (out.length === 0) {
    for (const a of agents) {
      out.push(`  ${icon(a.status)} ${a.name} ${style.dim(`[${a.role}]`)}`);
    }
  }
  return out;
}

function stampOverlay(baseRows: string[], overlayBox: readonly string[], cols: number): string[] {
  const out = [...baseRows];
  const boxW = displayWidth(overlayBox[0] ?? '');
  const startRow = Math.max(1, Math.floor((out.length - overlayBox.length) / 2));
  const leftPad = Math.max(0, Math.floor((cols - boxW) / 2));
  for (let i = 0; i < overlayBox.length; i++) {
    const rowIdx = startRow + i;
    if (rowIdx >= 0 && rowIdx < out.length - 1) {
      out[rowIdx] = `${' '.repeat(leftPad)}${overlayBox[i]!}`;
    }
  }
  return out;
}

export function renderFrame(state: TuiState, colsInput = 100, rowsInput = 28): string {
  const cols = Math.max(80, colsInput);
  const rows = Math.max(20, rowsInput);

  const dockLines = buildDockLines(state, cols);
  const autocompleteLines = state.overlay ? [] : buildAutocompleteLines(state, cols);
  const composerLines = roundedBox(
    '',
    [` ${style.accent('❯')} ${state.composerText}${state.overlay ? '' : style.bold('█')}`],
    cols,
    state.overlay === null,
  );
  const statusLine = buildStatusLine(state, cols);

  const chromeH =
    dockLines.length + autocompleteLines.length + composerLines.length + 1;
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

  let screen = [
    ...visible.map((l) => padRight(l, cols)),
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
        box = renderFindingsOverlay(state, overlayW, maxOverlayH);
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
    }
    screen = stampOverlay(screen, box, cols);
  }

  return screen.slice(0, rows).join('\n');
}
