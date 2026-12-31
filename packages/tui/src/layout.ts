import { displayWidth, padRight, style, wrapText } from './ansi';
import type { TuiAgentItem, TuiState } from './state';

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export function roundedBox(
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

  const body = contentLines.map((line) => `${b('│')}${padRight(line, innerW)}${b('│')}`);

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

export function findingDetailLines(state: TuiState, width: number, page = findingPageSize(state, state.viewportRows - 4)): string[] {
  const finding = state.findings[state.selectedFindingIdx];
  if (!finding) return [];
  const wrap = (text: string, indent = 2) =>
    wrapText(text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' '), width - indent - 4)
      .map(line => ' '.repeat(indent) + line);
  const lines = [
    ...wrap(finding.title).map(style.bold),
    ...wrap(`${finding.id} · ${finding.category} · ${finding.state} · confidence ${finding.confidence}`).map(style.dim),
  ];
  const headerLength = lines.length;
  function section(label: string, text: string) {
    if (page < 14 && label !== 'Patch diff') {
      const indent = 12;
      const [first, ...rest] = wrap(text, indent);
      if (lines.length > headerLength) lines.push('');
      lines.push('  ' + style.cyan(padRight(label, indent - 2)) + first!.slice(indent), ...rest);
    } else {
      lines.push('', '  ' + style.cyan(label), ...wrap(text, 4));
    }
  }
  if (finding.callChain.length) {
    section('调用链', finding.callChain.map(c => `→ ${c.file}:${c.startLine}-${c.endLine} ${c.symbol}`).join('\n'));
  }
  section('根因', finding.rootCause);
  section('影响', finding.businessImpact);
  section('修复建议', finding.remediationAdvice);
  if (finding.cvssScore !== undefined) {
    section('CVSS', `${finding.cvssScore.toFixed(1)}${finding.cvssVector ? ` (${finding.cvssVector})` : ''}`);
  }
  if (finding.chainedFromIds?.length || finding.attackChainNote) {
    const chainParts = [
      finding.chainedFromIds?.length ? `串联来源: ${finding.chainedFromIds.join(' → ')} → ${finding.id}` : '',
      finding.attackChainNote ?? '',
    ].filter(Boolean);
    section('攻击链', chainParts.join('\n'));
  }
  if (finding.verificationSummary) section('验证结果', finding.verificationSummary);
  const verification = state.verificationsByFinding?.[finding.id];
  if (verification) {
    section('验证结论', `${verification.outcome} · ${verification.modeUsed}\n${verification.summaryForFrontier}`);
    if (verification.controlObserved) {
      section('对照实验', verification.controlObserved);
    }
    if (verification.stateDiffSummary) {
      section('状态差异', JSON.stringify(verification.stateDiffSummary, null, 2));
    }
    if (verification.regressionAssertion) {
      section('回归断言', verification.regressionAssertion);
    }
    if (verification.exchangeIds.length > 0) {
      section('抓包请求', verification.exchangeIds.join(', '));
    }
    if (verification.artifactPaths.length > 0) {
      const formattedPaths = verification.artifactPaths.map((p) =>
        p.startsWith('/workspace/work/')
          ? p.replace('/workspace/work/', `verifications/`)
          : p,
      );
      section('PoC / 产物', formattedPaths.join('\n'));
    }
  }
  if (state.patchDiffPreview) section('Patch diff', state.patchDiffPreview);
  return lines;
}

export function findingLayout(state: TuiState, cols: number, maxH: number) {
  const width = Math.min(cols - 4, 220);
  const listWidth = width >= 108 ? Math.min(Math.floor(width * 0.34), 68) : 0;
  // Borders, run info and section divider are fixed across pages.
  const available = maxH - 4 - Number(state.preconditions.length > 0)
    - Number(Boolean(state.statusNotice)) - Number(Boolean(state.findingsError));
  const count = Math.min(state.findings.length, listWidth ? available : Math.min(6, Math.floor(maxH / 5)));
  const page = Math.max(1, available - (listWidth ? 0 : count));
  const detailWidth = listWidth ? width - listWidth - 1 : width;
  return { width, listWidth, count, page, detailWidth };
}

export function findingPageSize(state: TuiState, maxH: number): number {
  return findingLayout(state, state.viewportCols, maxH).page;
}

export interface SplitLayout {
  readonly leftW: number;
  readonly rightW: number;
  readonly mainH: number;
  readonly innerH: number;
  readonly listStartRow: number; // 1-indexed row of first selectable row in left pane
  readonly composerTopRow: number; // 1-indexed row of top border of composer box
}

export function computeSplitLayout(colsInput: number, rowsInput: number, chromeH: number): SplitLayout {
  const cols = Math.max(80, colsInput);
  const rows = Math.max(20, rowsInput);
  const leftW = Math.max(30, Math.min(44, Math.floor(cols * 0.35)));
  const rightW = cols - leftW;
  const mainH = Math.max(6, rows - chromeH);
  const innerH = Math.max(4, mainH - 2);
  return {
    leftW,
    rightW,
    mainH,
    innerH,
    listStartRow: 2,
    composerTopRow: Math.max(1, rows - 3),
  };
}

export function flattenAgentTree(
  agents: readonly TuiAgentItem[],
): Array<{ agent: TuiAgentItem; depth: number }> {
  const out: Array<{ agent: TuiAgentItem; depth: number }> = [];
  const visited = new Set<string>();
  const visit = (parentId: string | null, depth: number) => {
    for (const a of agents) {
      if (visited.has(a.agentId)) continue;
      if (a.parentId !== parentId) continue;
      visited.add(a.agentId);
      out.push({ agent: a, depth });
      visit(a.agentId, depth + 1);
    }
  };
  visit(null, 0);
  for (const a of agents) {
    if (!visited.has(a.agentId)) {
      visited.add(a.agentId);
      out.push({ agent: a, depth: 0 });
    }
  }
  return out;
}
