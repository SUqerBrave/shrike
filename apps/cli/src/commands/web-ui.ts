export const SHRIKE_WEB_UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Shrike Security Viewer</title>
<style>
  :root {
    --bg: #0b0e14;
    --panel: #111622;
    --panel-2: #161c2c;
    --border: #232c42;
    --text: #e6ecf5;
    --muted: #8c98b3;
    --accent: #38bdf8;
    --high: #fb7185;
    --med: #fbbf24;
    --ok: #34d399;
    --dim: #475569;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 13.5px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; }
  a { color: var(--accent); text-decoration: none; }
  header {
    display: flex; align-items: center; gap: 14px; padding: 12px 20px;
    background: var(--panel); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 20;
  }
  .logo { font-weight: 700; font-size: 15px; letter-spacing: .3px; display: flex; align-items: center; gap: 8px; }
  .logo-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 10px var(--accent); }
  select, input[type="search"], button {
    background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 8px; padding: 6px 10px; font-size: 12.5px; outline: none;
  }
  select:focus, input[type="search"]:focus { border-color: var(--accent); }
  button { cursor: pointer; transition: .15s; }
  button:hover { border-color: var(--accent); }
  .spacer { flex: 1; }
  .badge {
    display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px;
    border-radius: 999px; font-size: 11px; font-weight: 600; letter-spacing: .2px; border: 1px solid transparent;
  }
  .b-high { background: rgba(251,113,133,.14); color: var(--high); border-color: rgba(251,113,133,.32); }
  .b-med { background: rgba(251,191,36,.12); color: var(--med); border-color: rgba(251,191,36,.3); }
  .b-ok { background: rgba(52,211,153,.14); color: var(--ok); border-color: rgba(52,211,153,.32); }
  .b-info { background: rgba(56,189,248,.12); color: var(--accent); border-color: rgba(56,189,248,.28); }
  .b-dim { background: rgba(140,152,179,.1); color: var(--muted); border-color: var(--border); }

  main { max-width: 1560px; margin: 0 auto; padding: 18px 20px 32px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .kpi .label { color: var(--muted); font-size: 11.5px; margin-bottom: 6px; }
  .kpi .value { font-size: 24px; font-weight: 700; letter-spacing: -.3px; }
  .kpi .sub { color: var(--muted); font-size: 11.5px; margin-top: 2px; }

  .tabs { display: flex; gap: 6px; margin-bottom: 14px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
  .tab { background: transparent; border: 1px solid transparent; color: var(--muted); padding: 6px 12px; border-radius: 8px; }
  .tab.active { background: var(--panel-2); border-color: var(--border); color: var(--text); font-weight: 600; }

  .split { display: grid; grid-template-columns: 380px 1fr; gap: 16px; height: calc(100vh - 220px); min-height: 540px; }
  @media (max-width: 960px) { .split { grid-template-columns: 1fr; height: auto; } }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; display: flex; flex-direction: column; min-height: 0; }
  .list-head { padding: 10px 12px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; }
  .filters { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { padding: 3px 9px; font-size: 11.5px; border-radius: 999px; background: var(--panel-2); border: 1px solid var(--border); color: var(--muted); }
  .chip.active { background: rgba(56,189,248,.16); border-color: var(--accent); color: var(--text); }
  .list-body { flex: 1; overflow-y: auto; min-height: 0; }
  .item { padding: 10px 12px; border-bottom: 1px solid rgba(35,44,66,.65); cursor: pointer; transition: .12s; }
  .item:hover { background: var(--panel-2); }
  .item.active { background: rgba(56,189,248,.11); box-shadow: inset 3px 0 0 var(--accent); }
  .item-top { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
  .item-title { font-weight: 500; font-size: 13px; color: var(--text); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

  .detail { padding: 20px 24px; overflow-y: auto; display: block; min-height: 0; }
  .detail h2 { margin: 0 0 8px; font-size: 18px; line-height: 1.35; }
  .meta-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 16px; }
  .sec { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); }
  .sec h3 { margin: 0 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .7px; color: var(--accent); }
  .chain-item { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; padding: 5px 10px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 6px; margin-bottom: 5px; }
  pre {
    background: #080b10; border: 1px solid var(--border); border-radius: 8px;
    padding: 12px; overflow-x: auto; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: #cbd5e1; white-space: pre-wrap; word-break: break-word;
  }
  .poc-box {
    background: linear-gradient(180deg, rgba(16,185,129,.07) 0%, rgba(17,22,34,.95) 100%);
    border: 1px solid rgba(52,211,153,.28); border-radius: 12px; padding: 18px 20px; margin-top: 8px;
    display: block;
  }
  .poc-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-bottom: 12px; margin-bottom: 14px; border-bottom: 1px solid rgba(52,211,153,.18); }
  .poc-block { background: rgba(8,11,16,.62); border: 1px solid var(--border); border-radius: 8px; padding: 12px 15px; margin-bottom: 12px; min-width: 0; }
  .poc-block:last-child { margin-bottom: 0; }
  .poc-block.ctrl { border-left: 3px solid var(--accent); }
  .poc-block.assert { border-left: 3px solid var(--ok); }
  .poc-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .6px; color: var(--muted); margin-bottom: 6px; }
  .poc-text { font-size: 13px; line-height: 1.65; color: var(--text); white-space: pre-wrap; word-break: break-word; }
  .diff-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 1100px) { .diff-grid { grid-template-columns: 1fr; } }
  .diff-col { background: #080b10; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; min-width: 0; }
  .diff-col-head { font-size: 11px; font-weight: 700; letter-spacing: .5px; text-transform: uppercase; padding: 7px 12px; border-bottom: 1px solid var(--border); }
  .diff-col.before .diff-col-head { color: var(--muted); background: rgba(140,152,179,.08); }
  .diff-col.after .diff-col-head { color: var(--ok); background: rgba(52,211,153,.09); }
  .diff-kv { display: flex; flex-direction: column; gap: 3px; padding: 8px 12px; border-bottom: 1px solid rgba(35,44,66,.5); font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .diff-kv:last-child { border-bottom: none; }
  .diff-k { color: var(--muted); font-size: 11px; }
  .diff-v { color: var(--text); white-space: pre-wrap; word-break: break-word; }
  .diff-v.changed { color: var(--ok); font-weight: 600; }
  .ex-pills { display: flex; flex-wrap: wrap; gap: 5px; }
  .ex-pill { font: 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 4px 8px; border-radius: 6px; background: rgba(56,189,248,.12); color: var(--accent); border: 1px solid rgba(56,189,248,.25); }
  .art-list { display: flex; flex-direction: column; gap: 6px; }
  .art-item { font: 11.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; color: #cbd5e1; background: #080b10; border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; word-break: break-all; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; background: var(--panel-2); position: sticky; top: 0; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .agent-row { display: flex; align-items: center; gap: 10px; padding: 9px 14px; border-bottom: 1px solid rgba(35,44,66,.65); }
  .empty { color: var(--muted); padding: 36px; text-align: center; }
</style>
</head>
<body>
<header>
  <div class="logo"><span class="logo-dot"></span>Shrike Viewer</div>
  <select id="runSelect"></select>
  <span id="runStatusBadge" class="badge b-dim">—</span>
  <div class="spacer"></div>
  <label style="color:var(--muted);font-size:12px;display:flex;align-items:center;gap:6px;cursor:pointer;">
    <input id="autoRefresh" type="checkbox" /> 自动刷新
  </label>
  <button id="refreshBtn">刷新</button>
</header>
<main>
  <div class="kpis" id="kpis"></div>
  <div class="tabs">
    <button class="tab active" data-tab="findings">Findings</button>
    <button class="tab" data-tab="agents">Agents</button>
    <button class="tab" data-tab="coverage">Coverage</button>
    <button class="tab" data-tab="tokens">Tokens & Cost</button>
  </div>
  <section id="view"></section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtTok = (n) => n >= 1e6 ? (n/1e6).toFixed(1)+'M' : n >= 1e3 ? (n/1e3).toFixed(1)+'K' : String(n||0);

let state = {
  runs: [],
  runId: '',
  data: null,
  tab: 'findings',
  filter: 'all',
  query: '',
  selectedFindingId: '',
  timer: null,
};

async function loadRuns() {
  const res = await fetch('/api/runs');
  const json = await res.json();
  state.runs = json.runs || [];
  const sel = $('runSelect');
  sel.innerHTML = state.runs.map(r =>
    \`<option value="\${esc(r.runId)}">\${esc(r.runId)} · \${r.status} · \${r.findingsCount}F / \${r.verifiedCount}V</option>\`
  ).join('');
  if (!state.runId && state.runs.length) state.runId = state.runs[0].runId;
  sel.value = state.runId;
  if (state.runId) await loadRun(state.runId);
  else render();
}

async function loadRun(runId) {
  state.runId = runId;
  const res = await fetch('/api/runs/' + encodeURIComponent(runId));
  if (!res.ok) { $('view').innerHTML = '<div class="empty">读取运行数据失败</div>'; return; }
  state.data = await res.json();
  if (!state.selectedFindingId && state.data.findings?.length) {
    state.selectedFindingId = state.data.findings[0].id;
  }
  render();
}

function renderKpis() {
  const d = state.data;
  if (!d) { $('kpis').innerHTML = ''; return; }
  const fs = d.findings || [];
  const high = fs.filter(f => f.severity === 'high' && f.state !== 'RuledOut').length;
  const med = fs.filter(f => f.severity === 'medium' && f.state !== 'RuledOut').length;
  const ruled = fs.filter(f => f.state === 'RuledOut').length;
  const verMap = d.verificationsByFinding || {};
  const verified = Object.values(verMap).filter(v => v.outcome === 'verified_reproducible').length;
  const totalVer = Object.keys(verMap).length;
  const ledger = d.costLedger || [];
  const tokIn = ledger.reduce((a, r) => a + (r.inputTokens || 0), 0);
  const tokOut = ledger.reduce((a, r) => a + (r.outputTokens || 0), 0);
  const tokCache = ledger.reduce((a, r) => a + (r.cacheReadTokens || 0), 0);
  const usd = ledger.reduce((a, r) => a + (r.estimatedUsd || 0), 0);
  const cachePct = tokIn > 0 ? ((tokCache / tokIn) * 100).toFixed(1) + '%' : '0%';
  const st = d.meta?.status || 'unknown';
  const badge = $('runStatusBadge');
  badge.textContent = st;
  badge.className = 'badge ' + (st === 'completed' ? 'b-ok' : st === 'running' ? 'b-info' : st === 'failed' ? 'b-high' : 'b-med');

  $('kpis').innerHTML = [
    ['Findings', fs.length, \`\${high} High · \${med} Med · \${ruled} 排除\`],
    ['Verified PoCs', verified, \`共 \${totalVer} 份验证结果\`],
    ['Coverage Points', (d.coverage || []).length, \`\${(d.preconditions || []).length} 个前置条件\`],
    ['Agents', (d.agents || []).filter(a => a.status === 'completed').length + '/' + (d.agents || []).length, 'completed / total'],
    ['Token Usage', fmtTok(tokIn + tokOut), \`in \${fmtTok(tokIn)} · out \${fmtTok(tokOut)} · cache \${cachePct}\${usd > 0 ? ' · $'+usd.toFixed(2) : ''}\`],
  ].map(([l, v, s]) => \`<div class="kpi"><div class="label">\${esc(l)}</div><div class="value">\${esc(v)}</div><div class="sub">\${esc(s)}</div></div>\`).join('');
}

function renderFindings() {
  const d = state.data;
  if (!d) return '<div class="empty">暂无运行记录</div>';
  const verMap = d.verificationsByFinding || {};
  const q = state.query.trim().toLowerCase();
  const list = (d.findings || []).filter(f => {
    if (state.filter === 'high' && f.severity !== 'high') return false;
    if (state.filter === 'medium' && f.severity !== 'medium') return false;
    if (state.filter === 'verified' && verMap[f.id]?.outcome !== 'verified_reproducible') return false;
    if (state.filter === 'ruled_out' && f.state !== 'RuledOut') return false;
    if (q && !(f.id + ' ' + f.title + ' ' + f.category + ' ' + f.rootCause).toLowerCase().includes(q)) return false;
    return true;
  });
  const sel = list.find(f => f.id === state.selectedFindingId) || list[0];
  if (sel) state.selectedFindingId = sel.id;
  const v = sel ? verMap[sel.id] : null;

  return \`
  <div class="split">
    <div class="card">
      <div class="list-head">
        <input type="search" id="searchInput" placeholder="搜索 ID / 标题 / 类别 / 根因…" value="\${esc(state.query)}" />
        <div class="filters">
          \${[['all','全部'],['high','High'],['medium','Medium'],['verified','已验证 PoC'],['ruled_out','已排除']].map(([k,l]) =>
            \`<button class="chip \${state.filter===k?'active':''}" data-filter="\${k}">\${l}</button>\`
          ).join('')}
        </div>
      </div>
      <div class="list-body">
        \${list.length ? list.map(f => {
          const isVer = verMap[f.id]?.outcome === 'verified_reproducible';
          const sevBadge = f.state === 'RuledOut' ? '<span class="badge b-dim">排除</span>'
            : f.severity === 'high' ? '<span class="badge b-high">HIGH</span>'
            : '<span class="badge b-med">MED</span>';
          return \`<div class="item \${sel?.id===f.id?'active':''}" data-id="\${esc(f.id)}">
            <div class="item-top">\${sevBadge}<span class="mono" style="color:var(--muted)">\${esc(f.id)}</span>\${isVer?'<span class="badge b-ok">✓ PoC</span>':''}</div>
            <div class="item-title">\${esc(f.title)}</div>
          </div>\`;
        }).join('') : '<div class="empty">无匹配条目</div>'}
      </div>
    </div>
    <div class="card detail">
      \${sel ? \`
        <h2>\${esc(sel.title)}</h2>
        <div class="meta-row">
          <span class="badge \${sel.severity==='high'?'b-high':'b-med'}">\${esc(sel.severity.toUpperCase())}</span>
          <span class="badge b-info">\${esc(sel.state)}</span>
          <span class="badge b-dim">\${esc(sel.category)}</span>
          <span class="badge b-dim">confidence: \${esc(sel.confidence)}</span>
          \${sel.cvssScore != null ? \`<span class="badge b-high">CVSS \${esc(sel.cvssScore)}</span>\` : ''}
        </div>
        \${sel.callChain?.length ? \`<div class="sec"><h3>调用链</h3>\${sel.callChain.map(c => \`<div class="chain-item">→ \${esc(c.file)}:\${c.startLine}-\${c.endLine} <b>\${esc(c.symbol)}</b></div>\`).join('')}</div>\` : ''}
        \${(sel.chainedFromIds?.length || sel.attackChainNote) ? \`<div class="sec"><h3>攻击链</h3>\${sel.chainedFromIds?.length?\`<div class="mono">\${esc(sel.chainedFromIds.join(' → '))} → \${esc(sel.id)}</div>\`:''}<p>\${esc(sel.attackChainNote||'')}</p></div>\` : ''}
        <div class="sec"><h3>根因</h3><div>\${esc(sel.rootCause)}</div></div>
        <div class="sec"><h3>业务影响</h3><div>\${esc(sel.businessImpact)}</div></div>
        <div class="sec"><h3>反证核查</h3><div>\${esc(sel.counterevidenceChecked)}</div></div>
        <div class="sec"><h3>修复建议</h3><div>\${esc(sel.remediationAdvice)}</div>\${sel.suggestedPatchSnippet?\`<pre>\${esc(sel.suggestedPatchSnippet)}</pre>\`:''}</div>
        \${v ? renderPocSection(v) : ''}
      \` : '<div class="empty">请从左侧选择一个 Finding</div>'}
    </div>
  </div>\`;
}

function renderStateDiff(diff) {
  if (!diff) return '';
  const hasPairs = diff && typeof diff === 'object' && diff.before && diff.after && typeof diff.before === 'object' && typeof diff.after === 'object';
  if (!hasPairs) {
    return \`<div class="poc-block"><div class="poc-label">状态差异</div><pre style="margin:0">\${esc(JSON.stringify(diff, null, 2))}</pre></div>\`;
  }
  const keys = Array.from(new Set([...Object.keys(diff.before), ...Object.keys(diff.after)]));
  const fmtVal = (val) => val === undefined ? '—' : typeof val === 'object' ? JSON.stringify(val) : String(val);
  const renderCol = (title, obj, otherObj, cls) => \`
    <div class="diff-col \${cls}">
      <div class="diff-col-head">\${title}</div>
      \${keys.map(k => {
        const cur = fmtVal(obj[k]);
        const other = fmtVal(otherObj[k]);
        const changed = cls === 'after' && cur !== other;
        return \`<div class="diff-kv"><span class="diff-k" title="\${esc(k)}">\${esc(k)}</span><span class="diff-v \${changed?'changed':''}">\${esc(cur)}</span></div>\`;
      }).join('')}
    </div>\`;
  return \`<div class="poc-block"><div class="poc-label">状态差异（Before → After）</div><div class="diff-grid">\${renderCol('Before', diff.before, diff.after, 'before')}\${renderCol('After', diff.after, diff.before, 'after')}</div></div>\`;
}

function renderPocSection(v) {
  const outcomeCls = v.outcome === 'verified_reproducible' ? 'b-ok' : v.outcome === 'blocked_by_control' ? 'b-info' : 'b-med';
  const outcomeLabel = v.outcome === 'verified_reproducible' ? '✓ 已复现' : v.outcome === 'blocked_by_control' ? '已拦住 (Control)' : v.outcome;
  return \`<div class="sec"><h3>动态验证 & PoC</h3>
    <div class="poc-box">
      <div class="poc-head">
        <span class="badge \${outcomeCls}">\${esc(outcomeLabel)}</span>
        <span class="badge b-dim">\${esc(v.modeUsed || 'harness_test')}</span>
        \${v.ticketId ? \`<span class="mono" style="color:var(--muted)">\${esc(v.ticketId)}</span>\` : ''}
        <div class="spacer"></div>
        \${v.exchangeIds?.length ? \`<div class="ex-pills">\${v.exchangeIds.slice(0, 10).map(id => \`<span class="ex-pill">#\${esc(id)}</span>\`).join('')}\${v.exchangeIds.length > 10 ? \`<span class="ex-pill">+\${v.exchangeIds.length - 10}</span>\` : ''}</div>\` : ''}
      </div>
      <div class="poc-block"><div class="poc-label">验证结论</div><div class="poc-text">\${esc(v.summaryForFrontier)}</div></div>
      \${v.controlObserved ? \`<div class="poc-block ctrl"><div class="poc-label">对照实验</div><div class="poc-text">\${esc(v.controlObserved)}</div></div>\` : ''}
      \${renderStateDiff(v.stateDiffSummary)}
      \${v.regressionAssertion ? \`<div class="poc-block assert"><div class="poc-label">修复回归断言</div><div class="poc-text">\${esc(v.regressionAssertion)}</div></div>\` : ''}
      \${v.artifactPaths?.length ? \`<div class="poc-block"><div class="poc-label">PoC / 验证产物（\${v.artifactPaths.length}）</div><div class="art-list">\${v.artifactPaths.map(p => \`<div class="art-item">\${esc(p.replace('/workspace/work/', 'verifications/'))}</div>\`).join('')}</div></div>\` : ''}
    </div>
  </div>\`;
}

function renderAgents() {
  const agents = state.data?.agents || [];
  if (!agents.length) return '<div class="empty">暂无 Agent 记录</div>';
  const byParent = new Map();
  for (const a of agents) {
    const p = a.parentId || '__root__';
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(a);
  }
  const rows = [];
  const walk = (parentKey, depth) => {
    for (const a of byParent.get(parentKey) || []) {
      rows.push({ a, depth });
      walk(a.agentId, depth + 1);
    }
  };
  walk('__root__', 0);
  return \`<div class="card">\${rows.map(({a, depth}) => {
    const cls = a.status==='completed'?'b-ok':a.status==='failed'?'b-high':a.status==='running'?'b-info':'b-dim';
    return \`<div class="agent-row" style="padding-left:\${14 + Math.min(depth,5)*22}px">
      <span class="badge \${cls}">\${esc(a.status)}</span>
      <span class="mono" style="font-weight:600">\${esc(a.name)}</span>
      <span class="badge b-dim">\${esc(a.role)}</span>
      <span class="spacer"></span>
      <span style="color:var(--muted);font-size:12px">\${esc(a.summary||'')}</span>
    </div>\`;
  }).join('')}</div>\`;
}

function renderCoverage() {
  const cov = state.data?.coverage || [];
  if (!cov.length) return '<div class="empty">暂无覆盖率记录</div>';
  return \`<div class="card table-wrap"><table>
    <thead><tr><th>结果</th><th>风险域</th><th>审计面</th><th>证据</th></tr></thead>
    <tbody>\${cov.map(c => \`<tr>
      <td><span class="badge \${c.outcome==='reported'?'b-high':c.outcome==='ruled_out'?'b-ok':'b-dim'}">\${esc(c.outcome)}</span></td>
      <td class="mono">\${esc(c.riskArea)}</td>
      <td class="mono">\${esc(c.surface)}</td>
      <td style="color:var(--muted)">\${esc(c.evidence)}</td>
    </tr>\`).join('')}</tbody>
  </table></div>\`;
}

function renderTokens() {
  const ledger = state.data?.costLedger || [];
  if (!ledger.length) return '<div class="empty">暂无 Token / Cost 记录</div>';
  return \`<div class="card table-wrap"><table>
    <thead><tr><th>Provider</th><th>Model</th><th>Role</th><th>Calls</th><th>Input</th><th>Output</th><th>Cache</th><th>Hit%</th><th>Est. USD</th></tr></thead>
    <tbody>\${ledger.map(r => {
      const hit = r.inputTokens > 0 ? ((r.cacheReadTokens || 0) / r.inputTokens * 100).toFixed(1)+'%' : '0%';
      return \`<tr>
        <td class="mono">\${esc(r.providerId)}</td>
        <td class="mono">\${esc(r.modelId)}</td>
        <td><span class="badge b-dim">\${esc(r.role)}</span></td>
        <td>\${esc(r.calls)}</td>
        <td>\${fmtTok(r.inputTokens)}</td>
        <td>\${fmtTok(r.outputTokens)}</td>
        <td>\${fmtTok(r.cacheReadTokens)}</td>
        <td>\${hit}</td>
        <td class="mono">$\${(r.estimatedUsd||0).toFixed(4)}</td>
      </tr>\`;
    }).join('')}</tbody>
  </table></div>\`;
}

function render() {
  renderKpis();
  const view = $('view');
  if (state.tab === 'findings') view.innerHTML = renderFindings();
  else if (state.tab === 'agents') view.innerHTML = renderAgents();
  else if (state.tab === 'coverage') view.innerHTML = renderCoverage();
  else if (state.tab === 'tokens') view.innerHTML = renderTokens();

  view.querySelectorAll('[data-filter]').forEach(el => el.onclick = () => { state.filter = el.dataset.filter; render(); });
  view.querySelectorAll('.item').forEach(el => el.onclick = () => { state.selectedFindingId = el.dataset.id; render(); });
  const si = $('searchInput');
  if (si) si.oninput = (e) => { state.query = e.target.value; render(); $('searchInput')?.focus(); };
}

$('runSelect').onchange = (e) => { state.selectedFindingId = ''; loadRun(e.target.value); };
$('refreshBtn').onclick = () => state.runId ? loadRun(state.runId) : loadRuns();
$('autoRefresh').onchange = (e) => {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  if (e.target.checked) state.timer = setInterval(() => state.runId && loadRun(state.runId), 4000);
};
document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
  t.classList.add('active');
  state.tab = t.dataset.tab;
  render();
});

loadRuns();
</script>
</body>
</html>`;
