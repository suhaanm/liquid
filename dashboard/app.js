// Liquid owner console (bundled to dist/dashboard.js). Lucide icons, Geist, Radix colour scales.
import {
  createElement, Droplet, LayoutGrid, Layers, MessageSquare, SquareFunction, Activity, Users, Settings, ChevronDown, RefreshCw,
  Sparkles, Globe, GitBranch, Wrench, Power, Trash2, X, Copy, Play, ExternalLink, LogOut, Table2, ChartColumn, Database, ShieldCheck, TriangleAlert,
} from 'lucide';

const LOGO = [['path', { d: 'M5 5 L16.4 8.81 A6 6 0 1 1 8.81 16.4 Z', fill: 'currentColor', stroke: 'none' }]];
const ICONS = { logo: LOGO, overview: LayoutGrid, changes: Layers, requests: MessageSquare, functions: SquareFunction, data: Database, shield: ShieldCheck, runs: Activity, people: Users, settings: Settings, chevron: ChevronDown, refresh: RefreshCw, spark: Sparkles, globe: Globe, branch: GitBranch, wrench: Wrench, power: Power, trash: Trash2, close: X, copy: Copy, play: Play, external: ExternalLink, logout: LogOut, drop: Droplet, table: Table2, chart: ChartColumn, alert: TriangleAlert };
const icon = (name, size = 16) => { const el = createElement(ICONS[name] || Sparkles, { width: size, height: size, 'stroke-width': 1.75, 'aria-hidden': 'true' }); el.setAttribute('class', 'i'); return el; };
const NS = 'http://www.w3.org/2000/svg';
const $app = document.getElementById('app');

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v; else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
function s(tag, attrs, ...kids) { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v)); for (const c of kids.flat()) if (c != null) el.append(c instanceof Node ? c : document.createTextNode(String(c))); return el; }
const ago = (t) => { if (!t) return '—'; const x = Math.round((Date.now() - t) / 1000); if (x < 45) return 'now'; if (x < 3600) return `${Math.round(x / 60)}m`; if (x < 86400) return `${Math.round(x / 3600)}h`; if (x < 86400 * 30) return `${Math.round(x / 86400)}d`; return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); };
const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const safePath = (u) => { try { return new URL(u).pathname; } catch (_) { return u || ''; } };
function toast(msg) { const t = h('div', { class: 'toast', role: 'status', text: msg }); document.body.append(t); setTimeout(() => t.remove(), 2800); }
function highlight(code) {
  const frag = document.createDocumentFragment();
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\b(const|let|var|function|return|if|else|for|of|in|while|await|async|new|try|catch|throw|typeof|null|undefined|true|false|this|class)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)(?=\s*\()/g;
  let last = 0; let m;
  while ((m = re.exec(code))) { if (m.index > last) frag.append(code.slice(last, m.index)); frag.append(h('span', { class: m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : m[4] ? 'n' : 'f', text: m[0] })); last = m.index + m[0].length; }
  frag.append(code.slice(last)); return frag;
}
function code(text, kind = 'js') {
  const p = h('pre', { class: 'code' });
  if (kind === 'diff') for (const line of String(text).split('\n')) p.append(h('span', { class: line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : line.startsWith('@@') ? 'hunk' : '', text: `${line}\n` }));
  else if (kind === 'text') p.textContent = String(text || '');
  else p.append(highlight(String(text || '')));
  return p;
}
function markdown(text) {
  const box = h('div', { class: 'md' }); let list = null;
  const inline = (str) => { const f = document.createDocumentFragment(); const re = /(\*\*[^*]+\*\*|`[^`]+`)/g; let last = 0; let m; while ((m = re.exec(str))) { if (m.index > last) f.append(str.slice(last, m.index)); f.append(m[0].startsWith('**') ? h('strong', { text: m[0].slice(2, -2) }) : h('code', { class: 'code-inline', text: m[0].slice(1, -1) })); last = m.index + m[0].length; } f.append(str.slice(last)); return f; };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trimEnd();
    if (/^#{1,4}\s/.test(line)) { list = null; box.append(h(line.startsWith('###') ? 'h4' : 'h3', null, inline(line.replace(/^#+\s*/, '')))); }
    else if (/^\s*([-*]|\d+\.)\s+/.test(line)) { if (!list) { list = h('ul'); box.append(list); } list.append(h('li', null, inline(line.replace(/^\s*([-*]|\d+\.)\s+/, '')))); }
    else if (!line.trim()) list = null;
    else { list = null; box.append(h('p', null, inline(line))); }
  }
  return box;
}

// ---------- api ----------
const state = { token: null, project: null, projects: [], route: 'overview', param: null, overview: null, viaSession: false };
// Served under a prefix (/liquid/dashboard) the server says so here; every API call goes under the same prefix.
const BASE = (document.querySelector('meta[name="liquid-base"]') || {}).content || '';
// #token=… is the admin token (kept in this browser). #session=… is an owner's own session, handed over by the
// widget's "Owner dashboard" link: kept for this tab only, and it expires with the session.
function readToken() {
  const m = location.hash.match(/(token|session)=([^&]+)/);
  if (m) {
    const v = decodeURIComponent(m[2]);
    if (m[1] === 'token') { localStorage.setItem('liquid:admin', v); sessionStorage.removeItem('liquid:session'); } else sessionStorage.setItem('liquid:session', v);
    history.replaceState(null, '', `${location.pathname}#/overview`);
  }
  const session = sessionStorage.getItem('liquid:session');
  state.viaSession = !!session;
  return session || localStorage.getItem('liquid:admin');
}
function forget() { localStorage.removeItem('liquid:admin'); sessionStorage.removeItem('liquid:session'); }
// A long request answered with a job id: wait for its result (any server can answer).
async function job(started) {
  if (!started || !started.jobId) return started;
  for (let i = 0; i < 600; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const st = await api(`/v1/admin/jobs/${started.jobId}`);
    if (st.status === 'done') return st.result;
    if (st.status === 'error') throw new Error(st.error || 'It did not finish');
  }
  throw new Error('This is taking too long; try again later');
}

async function api(path, opts = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${BASE}${path}${state.project && !state.viaSession ? `${sep}project=${encodeURIComponent(state.project)}` : ''}`, { ...opts, headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || (res.status === 403 && /Owner access|token/i.test(data.error || ''))) { forget(); renderLogin(state.viaSession ? 'Your session ended. Open the dashboard again from the Liquid widget.' : 'That token was not accepted.'); throw new Error('unauthorised'); }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- shell ----------
const NAV = [['overview', 'Overview'], ['changes', 'Changes'], ['requests', 'Requests'], ['functions', 'Functions'], ['data', 'Data'], ['runs', 'Runs'], ['people', 'People'], ['settings', 'Settings']];
let mainEl; let railEl;
const scrim = h('div', { class: 'scrim', onclick: () => closeDrawer() });
const drawer = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Details' });
function renderShell() {
  railEl = h('aside', { class: 'rail' }); mainEl = h('main', { id: 'main' });
  $app.className = ''; fill($app, h('div', { class: 'shell' }, railEl, mainEl), scrim, drawer);
  renderRail();
}
function renderRail() {
  const ov = state.overview || {};
  const attention = ov.byStatus ? (ov.byStatus.broken || 0) + (ov.byStatus['needs-attention'] || 0) + (ov.byStatus.repairing || 0) : 0;
  const badges = { changes: attention, requests: ov.openRequests || 0 };
  const sel = h('select', { 'aria-label': 'Project', onchange: (e) => { state.project = e.target.value; localStorage.setItem('liquid:project', state.project); refreshOverview().then(route); } },
    state.projects.map((p) => { const o = h('option', { value: p.id, text: p.id }); if (p.id === state.project) o.selected = true; return o; }));
  fill(railEl,
    h('div', { class: 'brand' }, h('span', { class: 'orb' }, icon('logo', 15)), 'Liquid'),
    h('div', { class: 'proj' }, sel, icon('chevron', 15)),
    h('nav', { class: 'menu', 'aria-label': 'Sections' }, NAV.map(([id, label]) => h('a', { href: `#/${id}`, 'aria-current': state.route === id ? 'page' : null }, icon(id), label, badges[id] ? h('span', { class: 'badge', text: String(badges[id]) }) : null))),
    h('div', { class: 'rail-foot' }, h('span', { class: `live${ov.aiProblem ? ' off' : ''}` }), ov.aiProblem ? h('a', { class: 'grow', href: '#/settings', title: ov.aiProblem, text: 'AI not set up' }) : h('span', { class: 'grow', text: ov.model || '' }), h('button', { class: 'icon-btn', title: 'Sign out', 'aria-label': 'Sign out', onclick: () => { forget(); location.reload(); } }, icon('logout', 15))));
}
function page(title, actions = [], ...body) {
  fill(mainEl, h('div', { class: 'ph' }, h('h1', { text: title }), actions.length ? h('div', { class: 'actions' }, actions) : null), ...body);
}
function openDrawer(...kids) { fill(drawer, ...kids); drawer.classList.add('on'); scrim.classList.add('on'); }
function closeDrawer() { drawer.classList.remove('on'); scrim.classList.remove('on'); if (state.route === 'changes' && state.param) { history.replaceState(null, '', '#/changes'); state.param = null; } }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawer.classList.contains('on')) closeDrawer(); });

const STATUS = { active: ['ok', 'Live'], broken: ['warn', 'Broken'], repairing: ['info', 'Repairing'], 'needs-attention': ['bad', 'Needs attention'] };
const statusPill = (c) => { if (!c.enabled) return h('span', { class: 'pill', text: 'Off' }); const [cls, label] = STATUS[c.status] || ['', c.status]; return h('span', { class: `pill ${cls}`, text: label }); };
const RUN = { kept: ['ok', 'Kept'], ready: ['info', 'Waiting'], discarded: ['', 'Undone'], cannot: ['warn', 'Needs you'], answered: ['', 'Answered'], error: ['bad', 'Error'], cancelled: ['', 'Stopped'], expired: ['', 'Expired'], repaired: ['ok', 'Repaired'], failed: ['bad', 'Failed'], running: ['info', 'Running'], waiting: ['info', 'Asking'], queued: ['', 'Queued'] };
const runPill = (st) => { const [cls, label] = RUN[st] || ['', st]; return h('span', { class: `pill ${cls}`, text: label }); };
const runDot = (st) => h('span', { class: `dot ${['kept', 'repaired'].includes(st) ? 'ok' : ['error', 'failed'].includes(st) ? 'bad' : st === 'cannot' ? 'warn' : ['running', 'waiting', 'ready'].includes(st) ? 'info' : ''}` });

// ---------- overview ----------
async function refreshOverview() { state.overview = await api('/v1/admin/overview'); renderRail(); return state.overview; }

function chart(daily) {
  const days = []; const today = Math.floor(Date.now() / 86400000);
  for (let d = today - 13; d <= today; d++) { const r = daily.find((x) => x.d === d) || {}; days.push({ d, runs: r.runs || 0, kept: r.kept || 0 }); }
  const wrap = h('div', { class: 'chart' }); const tip = h('div', { class: 'tip', hidden: true }); wrap.append(tip);
  const table = h('table', { class: 'tbl', hidden: true }, h('thead', null, h('tr', null, h('th', { text: 'Day' }), h('th', { class: 'r', text: 'Requests' }), h('th', { class: 'r', text: 'Kept' }))), h('tbody', null, days.map((x) => h('tr', null, h('td', { text: new Date(x.d * 86400000).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) }), h('td', { class: 'r num', text: x.runs }), h('td', { class: 'r num', text: x.kept })))));
  const draw = () => {
    wrap.querySelector('svg')?.remove();
    const W = Math.max(320, wrap.clientWidth || 640); const H = 200; const padL = 26; const padB = 22; const padT = 6;
    const top = Math.ceil(Math.max(4, ...days.map((x) => x.runs)) / 4) * 4; const step = top / 4;
    const y = (v) => padT + (H - padT - padB) * (1 - v / top);
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Requests and kept changes, last 14 days: ${days.reduce((a, x) => a + x.runs, 0)} requests, ${days.reduce((a, x) => a + x.kept, 0)} kept.` });
    for (let i = 0; i <= 4; i++) svg.append(s('line', { class: 'gridline', x1: padL, x2: W, y1: y(step * i), y2: y(step * i) }), s('text', { class: 'axis', x: padL - 8, y: y(step * i) + 4, 'text-anchor': 'end' }, String(step * i)));
    const slot = (W - padL) / days.length; const bw = Math.max(4, Math.min(14, (slot - 10) / 2));
    days.forEach((x, i) => {
      const cx = padL + slot * i + slot / 2;
      const band = s('rect', { x: cx - slot / 2 + 1, y: padT, width: slot - 2, height: H - padT - padB, rx: 6, fill: 'transparent' }); svg.append(band);
      const bar = (v, x0, cls) => { if (!v) return null; const yy = y(v); const r = Math.min(4, (y(0) - yy) / 2, bw / 2); return s('path', { class: cls, d: `M${x0},${y(0)} V${yy + r} Q${x0},${yy} ${x0 + r},${yy} H${x0 + bw - r} Q${x0 + bw},${yy} ${x0 + bw},${yy + r} V${y(0)} Z` }); };
      svg.append(bar(x.runs, cx - bw - 1, 'bar1'), bar(x.kept, cx + 1, 'bar2'));
      if (i % 3 === (days.length - 1) % 3) svg.append(s('text', { class: 'axis', x: cx, y: H - 5, 'text-anchor': 'middle' }, new Date(x.d * 86400000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })));
      const hit = s('rect', { class: 'hit', x: cx - slot / 2, y: padT, width: slot, height: H - padT - padB, tabindex: 0, 'aria-label': `${new Date(x.d * 86400000).toDateString()}: ${x.runs} requests, ${x.kept} kept` });
      const show = () => { band.setAttribute('fill', 'var(--hover)'); tip.hidden = false; fill(tip, h('b', { text: new Date(x.d * 86400000).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' }) }), h('div', { class: 'row' }, h('i', { style: 'background:var(--s1)' }), 'Requests', h('span', { class: 'val', text: x.runs })), h('div', { class: 'row' }, h('i', { style: 'background:var(--s2)' }), 'Kept', h('span', { class: 'val', text: x.kept }))); tip.style.left = `${(cx / W) * 100}%`; tip.style.top = `${y(Math.max(x.runs, 1))}px`; };
      const hide = () => { band.setAttribute('fill', 'transparent'); tip.hidden = true; };
      hit.addEventListener('mouseenter', show); hit.addEventListener('focus', show); hit.addEventListener('mouseleave', hide); hit.addEventListener('blur', hide);
      svg.append(hit);
    });
    wrap.prepend(svg);
  };
  requestAnimationFrame(draw); new ResizeObserver(draw).observe(wrap);
  const toggle = h('button', { class: 'icon-btn', title: 'Show as table', 'aria-label': 'Show as table', onclick: (e) => { const on = table.hidden; table.hidden = !on; wrap.hidden = on; fill(e.currentTarget, icon(on ? 'chart' : 'table', 15)); } }, icon('table', 15));
  return { el: h('div', null, wrap, table), toggle };
}

async function viewOverview() {
  const ov = await refreshOverview();
  const changes = (await api('/v1/admin/changes')).changes;
  const needing = changes.filter((x) => ['broken', 'needs-attention', 'repairing'].includes(x.status));
  const kpi = (k, v, small) => h('div', { class: 'card kpi' }, h('div', { class: 'k', text: k }), h('div', { class: 'v' }, String(v), small ? h('small', { text: small }) : null));
  const c = chart(ov.daily || []);
  page('Overview', [h('span', { class: 'faint', style: 'font-size:12.5px', text: `${usd(ov.costWeek)} this week` }), h('button', { class: 'btn', onclick: () => openInsights() }, icon('spark', 15), 'Summarise')],
    ov.aiProblem ? h('a', { class: 'card setup', href: '#/settings' }, h('span', { class: 'mk' }, icon('alert', 16)), h('div', { class: 'grow' }, h('div', { class: 't', text: 'Requests can’t run yet' }), h('div', { class: 'd', text: ov.aiProblem })), h('span', { class: 'btn', text: 'Set up AI' })) : null,
    h('div', { class: 'grid kpis' },
      kpi('People', ov.activeUsers, `of ${ov.users}`),
      kpi('Live changes', (ov.byStatus && ov.byStatus.active) || 0),
      kpi('Kept this week', ov.keptWeek, ov.runsWeek ? `${Math.round((ov.keptWeek / ov.runsWeek) * 100)}%` : null),
      kpi('Auto-repaired', ov.repairedWeek, ov.repairsWeek ? `of ${ov.repairsWeek}` : null)),
    h('div', { class: 'grid split' },
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Requests' }), h('div', { class: 'legend', 'aria-hidden': 'true' }, h('span', null, h('i', { style: 'background:var(--s1)' }), 'Asked'), h('span', null, h('i', { style: 'background:var(--s2)' }), 'Kept')), h('span', { class: 'sp' }), c.toggle), h('div', { class: 'card-b' }, c.el)),
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: needing.length ? 'Needs attention' : 'Recent' }), h('span', { class: 'sp' }), h('a', { class: 'btn ghost', href: needing.length ? '#/changes' : '#/runs', text: 'All' })),
        needing.length ? h('div', { class: 'list' }, needing.slice(0, 6).map((x) => h('a', { class: 'li', href: `#/changes/${x.id}` }, h('span', { class: `dot ${STATUS[x.status] ? STATUS[x.status][0] : ''}` }), h('div', { class: 'grow' }, h('div', { class: 't', text: x.title }), h('div', { class: 'd', text: x.userName || x.userId })), statusPill(x))))
          : ov.recent.length ? h('div', { class: 'list' }, ov.recent.slice(0, 7).map((r) => h('a', { class: 'li', href: `#/runs/${r.id}` }, runDot(r.status), h('div', { class: 'grow' }, h('div', { class: 't', text: r.kind === 'repair' ? `Repair · ${r.change_title || ''}` : r.prompt || r.change_title || '—' }), h('div', { class: 'd', text: r.user_name || r.user_id })), h('span', { class: 'when', text: ago(r.started_at) }))))
            : h('div', { class: 'empty' }, h('span', { class: 'big', text: 'Quiet so far' }), 'Press Alt+L in your app to make the first change.'))));
}

async function openInsights() {
  const body = h('div', { class: 'db' }, h('p', { class: 'muted', text: 'Reading every request and kept change…' }));
  openDrawer(h('div', { class: 'dh' }, h('div', { style: 'flex:1' }, h('h2', { text: 'What people want' })), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closeDrawer }, icon('close'))), body);
  try { const r = await job(await api('/v1/admin/insights', { method: 'POST', body: '{"async":true}' })); fill(body, markdown(r.text)); } catch (e) { fill(body, h('p', { class: 'muted', text: e.message })); }
}

// ---------- changes ----------
let filter = 'all';
async function viewChanges() {
  const all = (await api('/v1/admin/changes')).changes;
  const F = { all: () => true, user: (c) => c.scope === 'user', global: (c) => c.scope === 'global', attention: (c) => ['broken', 'repairing', 'needs-attention'].includes(c.status), suggested: (c) => c.suggested };
  const list = all.filter(F[filter]);
  const seg = h('div', { class: 'seg', role: 'group' }, [['all', 'All'], ['user', 'Personal'], ['global', 'Everyone'], ['attention', 'Attention'], ['suggested', 'Suggested']].map(([id, label]) => h('button', { 'aria-pressed': String(filter === id), onclick: () => { filter = id; viewChanges(); } }, label, h('span', { class: 'n', text: all.filter(F[id]).length }))));
  page('Changes', [seg], list.length ? h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' },
    h('thead', null, h('tr', null, ['Change', 'Pages', 'Status', 'Updated'].map((t, i) => h('th', { class: i === 3 ? 'r' : '', text: t })))),
    h('tbody', null, list.map((c) => h('tr', { class: `click${state.param === c.id ? ' sel' : ''}`, tabindex: '0', onclick: () => { location.hash = `#/changes/${c.id}`; }, onkeydown: (e) => { if (e.key === 'Enter') location.hash = `#/changes/${c.id}`; } },
      h('td', null, h('div', { class: 'ttl', text: c.title }), h('div', { class: 'sub', text: c.scope === 'global' ? 'Everyone' : c.userName || c.userId })),
      h('td', null, (c.version ? c.version.routes : []).slice(0, 2).map((r) => h('span', { class: 'tag', style: 'margin-right:4px', text: r }))),
      h('td', null, statusPill(c)),
      h('td', { class: 'r faint num', text: ago(c.updatedAt) })))))) : h('div', { class: 'card empty' }, h('span', { class: 'big', text: filter === 'all' ? 'No changes yet' : 'Nothing here' }), filter === 'all' ? 'Kept changes appear here.' : ''));
  if (state.param) openChange(state.param);
}

async function openChange(id, tab = 'overview') {
  let d;
  try { d = await api(`/v1/admin/changes/${encodeURIComponent(id)}`); } catch (e) { toast(e.message); return; }
  const c = d.change;
  const act = async (label, fn) => { try { await fn(); toast(label); await openChange(id, tab); viewChanges(); refreshOverview(); } catch (e) { toast(e.message); } };
  const tool = (name, label, fn, cls = '') => h('button', { class: `icon-btn ${cls}`, title: label, 'aria-label': label, onclick: fn }, icon(name, 17));
  let confirmDelete = false;
  const delBtn = tool('trash', 'Delete', async () => { if (!confirmDelete) { confirmDelete = true; delBtn.title = 'Click again to delete'; delBtn.style.color = 'var(--bad)'; toast('Click again to delete'); return; } await act('Deleted', () => api(`/v1/admin/changes/${id}`, { method: 'DELETE' })); closeDrawer(); }, 'danger');
  const body = h('div', { class: 'db' });
  const tabs = [['overview', 'Overview'], ['code', 'Code'], ['health', 'Health'], ['activity', 'Activity']];
  const tabBar = h('div', { class: 'tabs', role: 'tablist' }, tabs.map(([t, label]) => h('button', { role: 'tab', 'aria-selected': String(t === tab), onclick: () => openChange(id, t) }, label)));
  const promoteBox = h('div');
  if (tab === 'overview') {
    fill(body,
      c.intent ? h('div', null, h('h3', { text: 'Asked for' }), h('div', { class: 'quote', text: c.intent })) : null,
      c.summary ? h('p', { class: 'muted', style: 'margin:0', text: c.summary }) : null,
      h('dl', { class: 'kv' }, h('dt', { text: 'Pages' }), h('dd', null, (c.version ? c.version.routes : []).map((r) => h('span', { class: 'tag', style: 'margin-right:4px', text: r }))),
        h('dt', { text: 'Version' }), h('dd', { text: `v${c.version ? c.version.version : 1} · ${d.versions.length} total` }),
        d.schedules.length ? h('dt', { text: 'Schedule' }) : null, d.schedules.length ? h('dd', { text: d.schedules.map((x) => `${x.name} · ${x.pattern} · next ${x.next ? new Date(x.next).toLocaleString() : '—'}`).join(', ') }) : null,
        h('dt', { text: 'Store' }), h('dd', { text: `${d.storeKeys} saved value${d.storeKeys === 1 ? '' : 's'}` }),
        d.globalCopies.length ? h('dt', { text: 'For everyone' }) : null, d.globalCopies.length ? h('dd', null, d.globalCopies.map((g) => h('a', { href: `#/changes/${g.id}`, text: g.title }))) : null),
      promoteBox,
      d.promotions.length ? h('div', null, h('h3', { text: 'Promotions' }), h('div', { class: 'list', style: 'padding:0' }, d.promotions.map((p) => h('div', { class: 'li click', onclick: () => followPromotion(p.id, promoteBox) }, runDot(p.status === 'ready' ? 'kept' : p.status === 'error' ? 'error' : 'running'), h('div', { class: 'grow' }, h('div', { class: 't mono', text: p.branch }), h('div', { class: 'd', text: p.error || p.diffstat?.split('\n').pop() || '' })), h('span', { class: 'when', text: ago(p.created_at) }))))) : null);
  } else if (tab === 'code') {
    let sel = d.versions[0] ? d.versions[0].version : null;
    const box = h('div', { style: 'display:flex;flex-direction:column;gap:14px' });
    const render = () => {
      const v = d.versions.find((x) => x.version === sel); if (!v) { fill(box, h('p', { class: 'muted', text: 'No versions.' })); return; }
      fill(box,
        h('div', { style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' }, h('div', { class: 'seg' }, d.versions.slice(0, 8).map((x) => h('button', { 'aria-pressed': String(x.version === sel), onclick: () => { sel = x.version; render(); } }, `v${x.version}`))), h('span', { class: 'faint', style: 'font-size:12.5px', text: `${v.reason || 'edit'} · ${ago(v.createdAt)}${v.verified ? ' · tested' : ''}` })),
        // A version that isn't the one running (a repair waiting for review, or an older one): use it from here.
        c.version && v.version !== c.version.version ? h('div', { class: 'note', style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' },
          h('span', { class: 'grow', text: v.version > c.version.version ? `v${v.version} is not running yet${/repaired/.test(v.reason || '') ? ': Liquid repaired this change after an app update and it waits for you' : ''}. ${c.scope === 'global' ? 'Everyone runs' : 'This person runs'} v${c.version.version}.` : `v${v.version} is an earlier version; v${c.version.version} is running.` }),
          h('button', { class: 'btn pri', onclick: () => act(`Using v${v.version}`, () => api(`/v1/admin/changes/${id}/activate`, { method: 'POST', body: JSON.stringify({ version: v.version }) })) }, `Use v${v.version}`)) : null,
        v.css ? h('div', null, h('h3', { text: 'CSS' }), code(v.css)) : null,
        v.js ? h('div', null, h('h3', { text: 'JavaScript' }), code(v.js)) : null,
        (v.server || []).map((f) => h('div', null, h('h3', { text: `Server · ${f.name}${f.schedule ? ` · ${f.schedule}` : ''}` }), code(f.code))),
        v.anchors.length ? h('div', null, h('h3', { text: 'Depends on' }), h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, v.anchors.map((a) => h('span', { class: 'tag', title: a.description || '', text: a.text ? `${a.selector} “${a.text}”` : a.selector })))) : null);
    };
    render(); fill(body, box);
  } else if (tab === 'health') {
    fill(body, d.health.length ? h('ul', { class: 'timeline' }, d.health.slice(0, 30).map((x) => h('li', null, h('span', { class: 'when', text: ago(x.at) }), h('span', { class: `dot ${x.status === 'ok' ? 'ok' : x.status === 'crashed' ? 'bad' : 'warn'}` }), h('span', null, `${x.status} · v${x.version}`, h('span', { class: 'faint', text: `${x.details && x.details.missing && x.details.missing.length ? ` · missing ${x.details.missing.map((m) => m.text ? `“${m.text}”` : m.selector).join(', ')}` : ''}${x.details && x.details.errors && x.details.errors.length ? ` · ${x.details.errors[0].message}` : ''} · ${safePath(x.url)}` })))))
      : h('div', { class: 'empty', text: 'No health reports yet.' }));
  } else {
    fill(body,
      d.runs.length ? h('div', null, h('h3', { text: 'Agent runs' }), h('ul', { class: 'timeline' }, d.runs.map((r) => h('li', null, h('span', { class: 'when', text: ago(r.started_at) }), runDot(r.status), h('span', null, h('a', { href: `#/runs/${r.id}`, text: r.kind === 'repair' ? 'Repair' : r.prompt || 'Request' }), h('span', { class: 'faint', text: ` · ${RUN[r.status] ? RUN[r.status][1] : r.status}${r.cost_usd ? ` · ${usd(r.cost_usd)}` : ''}` })))))) : null,
      d.fnRuns.length ? h('div', null, h('h3', { text: 'Server function runs' }), h('ul', { class: 'timeline' }, d.fnRuns.slice(0, 15).map((f) => h('li', null, h('span', { class: 'when', text: ago(f.at) }), h('span', { class: `dot ${f.status === 'ok' ? 'ok' : 'bad'}` }), h('span', null, `${f.name} · ${f.trigger} · ${f.ms}ms`, f.error ? h('span', { class: 'faint', text: ` · ${f.error}` }) : null))))) : null,
      !d.runs.length && !d.fnRuns.length ? h('div', { class: 'empty', text: 'No activity yet.' }) : null);
  }
  openDrawer(
    h('div', { class: 'dh' }, h('div', { style: 'flex:1;min-width:0' }, h('h2', { text: c.title }), h('div', { class: 'meta' }, statusPill(c), h('span', { text: c.scope === 'global' ? 'Everyone' : c.userName || c.userId }), h('span', { text: `· ${ago(c.createdAt)}` }))), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closeDrawer }, icon('close'))),
    h('div', { class: 'dtools' },
      c.scope === 'user' ? h('button', { class: 'btn pri', onclick: () => act('Applied for everyone', () => api(`/v1/admin/changes/${id}/global`, { method: 'POST', body: '{}' })) }, icon('globe', 15), 'Apply for everyone') : null,
      h('button', { class: 'btn', style: 'margin-left:6px', onclick: async (e) => { e.currentTarget.disabled = true; try { const r = await api(`/v1/admin/changes/${id}/promote`, { method: 'POST', body: '{}' }); toast(`Building on ${r.branch}`); if (tab !== 'overview') await openChange(id, 'overview'); followPromotion(r.id, drawer.querySelector('[data-promote]') || promoteBox); } catch (err) { toast(err.message); e.currentTarget.disabled = false; } } }, icon('branch', 15), 'Promote to code'),
      h('span', { class: 'sp' }),
      tool('wrench', 'Repair now', () => act('Repair started', () => api(`/v1/admin/changes/${id}/repair`, { method: 'POST', body: '{}' }))),
      tool('power', c.enabled ? 'Turn off' : 'Turn on', () => act(c.enabled ? 'Turned off' : 'Turned on', () => api(`/v1/admin/changes/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !c.enabled }) }))),
      delBtn),
    tabBar, body);
  promoteBox.setAttribute('data-promote', '');
}

async function followPromotion(pid, box) {
  const render = (p) => fill(box, h('div', { class: 'card', style: 'box-shadow:var(--ring)' },
    h('div', { class: 'card-h' }, h('h2', { class: 'mono', text: p.branch }), h('span', { class: 'sp' }), runPill(p.status === 'ready' ? 'kept' : p.status === 'error' ? 'error' : 'running')),
    h('div', { class: 'card-b', style: 'display:flex;flex-direction:column;gap:10px' },
      p.status === 'running' ? h('ul', { class: 'timeline' }, (p.events || []).filter((e) => e.type === 'step').slice(-6).map((e) => h('li', null, h('span', { class: 'when', text: ago(e.at) }), h('span', { class: 'dot info' }), h('span', null, e.data.label, e.data.detail ? h('span', { class: 'faint mono', text: ` ${e.data.detail}` }) : null)))) : null,
      p.error ? h('p', { class: 'muted', style: 'margin:0', text: p.error }) : null,
      p.summary ? h('p', { class: 'muted', style: 'margin:0', text: p.summary }) : null,
      p.pr_url ? h('a', { class: 'btn pri', href: p.pr_url, target: '_blank', rel: 'noopener', style: 'align-self:flex-start' }, icon('external', 15), h('span', { text: 'Open the pull request' })) : null,
      p.status === 'ready' ? h('div', { class: 'snip' }, code(`git switch ${p.branch}`, 'text'), h('button', { class: 'btn', onclick: () => { navigator.clipboard.writeText(`git switch ${p.branch}`); toast('Copied'); } }, icon('copy', 15))) : null,
      p.patch ? h('details', null, h('summary', { class: 'faint', style: 'cursor:pointer;font-size:13px', text: p.diffstat ? p.diffstat.split('\n').pop().trim() : 'Diff' }), h('div', { style: 'margin-top:10px' }, code(p.patch, 'diff'))) : null)));
  const poll = async () => { const p = await api(`/v1/admin/promotions/${pid}`); render(p); if (p.status === 'running' && box.isConnected) setTimeout(poll, 2000); };
  poll().catch((e) => toast(e.message));
}

// ---------- requests ----------
async function viewRequests() {
  const { requests } = await api('/v1/admin/requests');
  page('Requests', [], requests.length ? h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Request', 'From', '', 'Status'].map((t) => h('th', { text: t })))),
    h('tbody', null, requests.map((q) => h('tr', null, h('td', null, h('div', { class: 'ttl', style: 'font-weight:450', text: q.text }), q.url ? h('div', { class: 'sub', text: safePath(q.url) }) : null), h('td', { class: 'muted', text: q.user_name || q.user_id || '—' }), h('td', { class: 'faint num', text: ago(q.created_at) }),
      h('td', null, h('select', { class: 'inline', 'aria-label': 'Status', onchange: async (e) => { try { await api(`/v1/admin/requests/${q.id}`, { method: 'PATCH', body: JSON.stringify({ status: e.target.value }) }); toast('Updated'); refreshOverview(); } catch (err) { toast(err.message); } } }, ['open', 'suggested', 'planned', 'done', 'declined'].map((st) => { const o = h('option', { value: st, text: st[0].toUpperCase() + st.slice(1) }); if (st === q.status) o.selected = true; return o; }))))))))
    : h('div', { class: 'card empty' }, h('span', { class: 'big', text: 'No requests' }), 'Things people need from you land here.'));
}

// ---------- functions ----------
async function viewFunctions() {
  const [data, outbox] = await Promise.all([api('/v1/admin/functions'), api('/v1/admin/outbox')]);
  const result = h('div');
  page('Functions', [],
    data.functions.length ? h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Function', 'Change', 'Schedule', 'Next', ''].map((t) => h('th', { text: t })))),
      h('tbody', null, data.functions.map((f) => { const sch = data.schedules.find((x) => x.changeId === f.changeId && x.name === f.name); return h('tr', null, h('td', null, h('div', { class: 'ttl mono', text: f.name }), h('div', { class: 'sub', text: f.scope === 'global' ? 'Everyone' : f.userId })), h('td', null, h('a', { href: `#/changes/${f.changeId}`, text: f.changeTitle })), h('td', null, f.schedule ? h('span', { class: 'tag', text: f.schedule }) : h('span', { class: 'faint', text: 'On demand' })), h('td', { class: 'faint num', text: sch && sch.next ? new Date(sch.next).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '—' }),
        h('td', { class: 'r' }, h('button', { class: 'icon-btn', title: 'Run now', 'aria-label': `Run ${f.name} now`, onclick: async (e) => { const btn = e.currentTarget; btn.disabled = true; try { const r = await api('/v1/admin/functions/run', { method: 'POST', body: JSON.stringify({ changeId: f.changeId, name: f.name }) }); fill(result, h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'card-h' }, h('h2', { class: 'mono', text: f.name }), h('span', { class: 'sp' }), h('span', { class: `pill ${r.ok ? 'ok' : 'bad'}`, text: `${r.ok ? 'ok' : 'failed'} · ${r.ms}ms` })), h('div', { class: 'card-b', style: 'display:flex;flex-direction:column;gap:8px' }, code(JSON.stringify(r.ok ? r.result : r.error, null, 2)), r.logs && r.logs.length ? code(r.logs.map((l) => `${l.level}: ${l.text}`).join('\n'), 'text') : null))); } catch (err) { toast(err.message); } btn.disabled = false; } }, icon('play', 15)))); }))))
      : h('div', { class: 'card empty' }, h('span', { class: 'big', text: 'No server functions' }), 'Try “email me pending orders every morning”.'),
    result,
    h('div', { class: 'grid split', style: 'margin-top:12px' },
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Runs' })), data.recent.length ? h('div', { class: 'list' }, data.recent.slice(0, 12).map((f) => h('div', { class: 'li' }, h('span', { class: `dot ${f.status === 'ok' ? 'ok' : 'bad'}` }), h('div', { class: 'grow' }, h('div', { class: 't mono', text: f.name }), h('div', { class: 'd', text: `${f.trigger} · ${f.ms}ms${f.error ? ` · ${f.error}` : ''}` })), h('span', { class: 'when', text: ago(f.at) })))) : h('div', { class: 'empty', text: 'Nothing has run yet.' })),
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Outbox' })), outbox.emails.length ? h('div', { class: 'list' }, outbox.emails.slice(0, 12).map((e) => h('div', { class: 'li' }, h('span', { class: `dot ${e.status === 'sent' ? 'ok' : e.status === 'failed' ? 'bad' : ''}` }), h('div', { class: 'grow' }, h('div', { class: 't', text: e.subject }), h('div', { class: 'd', text: e.to_addr })), h('span', { class: 'when', text: ago(e.created_at) })))) : h('div', { class: 'empty', text: 'No emails yet.' }))));
}

// ---------- data ----------
const DATA_EXAMPLE = `"connectors": {
  "shop": {
    "url": "env:DATABASE_URL",
    "description": "Store database",
    "tables": { "*": true, "order": { "scope": { "column": "email", "value": "email" } } }
  }
}`;
async function viewData() {
  const [st, lg] = await Promise.all([api('/v1/admin/data'), api('/v1/admin/data/log')]);
  if (st.mode === 'app-api-only') {
    return page('Data', [], h('div', { class: 'card empty' }, icon('shield', 22), h('span', { class: 'big', text: 'App API only' }), 'Changes reach data through your app’s own API and the capabilities you expose. Direct database connectors are off for this project.'));
  }
  if (!st.connectors.length) {
    return page('Data', [], h('div', { class: 'card empty' }, icon('data', 22), h('span', { class: 'big', text: 'No data connected' }), 'Connect a database so changes can show totals, history and related records. Read-only, owners only and sensitive columns hidden until you say otherwise.', h('div', { style: 'text-align:left;width:min(520px,100%);margin-top:12px' }, code(DATA_EXAMPLE))));
  }
  const stat = (n, label) => h('div', { class: 'ds' }, h('b', { class: 'num', text: String(n) }), h('span', { text: label }));
  const cards = st.connectors.map((c) => h('div', { class: 'card conn' },
    h('div', { class: 'card-h' }, h('span', { class: `dot ${c.ok ? 'ok' : 'bad'}` }), h('h2', { class: 'mono', text: c.name }), h('span', { class: 'tag', text: c.type || 'plugin' }), h('span', { class: 'sp' }), h('span', { class: 'faint num', text: c.ok ? `${c.ms} ms` : 'unreachable' })),
    h('div', { class: 'card-b' },
      c.description ? h('p', { class: 'muted', style: 'margin:0 0 12px', text: c.description }) : null,
      c.ok ? h('div', { class: 'dstats' }, stat(c.tables, 'tables'), stat(c.perPerson.length, 'per person'), stat(c.writable.length, 'writable'), stat(c.hiddenColumns, 'hidden')) : h('div', { class: 'sub bad-t', text: c.error }),
      h('div', { class: 'chips', style: 'margin-top:12px' }, h('span', { class: 'pill', text: c.who === 'everyone' ? 'Everyone' : 'Owners only' }), h('span', { class: 'pill', text: c.readOnly ? 'Read-only' : 'Writes allowed' }), c.sql === false ? h('span', { class: 'pill', text: 'No raw SQL' }) : null))));
  const opText = (l) => `${l.op}${l.tables.length ? ` · ${l.tables.join(', ')}` : ''}`;
  page('Data', [],
    h('div', { class: 'grid conns' }, cards),
    h('div', { class: 'card', style: 'margin-top:12px;overflow:auto' }, h('div', { class: 'card-h' }, h('h2', { text: 'Access log' }), h('span', { class: 'sp' }), h('span', { class: 'faint', text: 'Every read and write by changes, server functions and the agent' })),
      lg.log.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['What', 'Person', 'Change', 'Rows', 'Time', ''].map((t, i) => h('th', { class: i >= 3 ? 'r' : '', text: t })))),
        h('tbody', null, lg.log.slice(0, 80).map((l) => h('tr', null,
          h('td', null, h('div', { class: 'ttl mono', text: opText(l) }), h('div', { class: 'sub' }, h('span', { class: `dot ${l.ok ? 'ok' : 'bad'}` }), ` ${l.connector} · ${l.source}${l.dryRun ? ' · test run' : ''}${l.error ? ` · ${l.error}` : ''}`)),
          h('td', { class: 'muted', text: l.userName || l.userId || '—' }),
          h('td', null, l.changeId ? h('a', { href: `#/changes/${l.changeId}`, text: l.changeTitle || 'Change' }) : h('span', { class: 'faint', text: '—' })),
          h('td', { class: 'r num', text: l.ok ? String(l.rows) : '—' }), h('td', { class: 'r faint num', text: `${l.ms} ms` }), h('td', { class: 'r faint num', text: ago(l.at) }))))) : h('div', { class: 'empty', text: 'No data access yet.' })));
}

// ---------- runs ----------
async function viewRuns() {
  if (state.param) return viewRun(state.param);
  const { runs } = await api('/v1/admin/runs');
  page('Runs', [], runs.length ? h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Request', 'Person', 'Outcome', 'Time', 'Cost', ''].map((t, i) => h('th', { class: i === 3 || i === 4 ? 'r' : '', text: t })))),
    h('tbody', null, runs.map((r) => h('tr', { class: 'click', tabindex: '0', onclick: () => { location.hash = `#/runs/${r.id}`; } }, h('td', null, h('div', { class: 'ttl', style: 'font-weight:450', text: r.kind === 'repair' ? `Repair · ${r.change_title || ''}` : r.prompt }), r.error ? h('div', { class: 'sub', text: r.error }) : null), h('td', { class: 'muted', text: r.user_name || r.user_id }), h('td', null, runPill(r.status)), h('td', { class: 'r faint num', text: r.finished_at ? `${Math.round((r.finished_at - r.started_at) / 1000)}s` : '—' }), h('td', { class: 'r faint num', text: r.cost_usd ? usd(r.cost_usd) : '—' }), h('td', { class: 'r faint num', text: ago(r.started_at) }))))))
    : h('div', { class: 'card empty' }, h('span', { class: 'big', text: 'No runs yet' })));
}
async function viewRun(id) {
  const r = await api(`/v1/admin/runs/${encodeURIComponent(id)}`);
  const evs = (r.events || []).filter((e) => e.type !== 'status' || e.data.label);
  page('Runs', [h('a', { class: 'btn ghost', href: '#/runs', text: 'All runs' })],
    h('div', { class: 'card' }, h('div', { class: 'card-b' }, h('div', { class: 'quote', style: 'margin-bottom:16px', text: r.kind === 'repair' ? 'Automatic repair' : r.prompt }), h('dl', { class: 'kv' },
      h('dt', { text: 'Outcome' }), h('dd', null, runPill(r.status)), h('dt', { text: 'Person' }), h('dd', null, r.user_name || r.user_id, r.user_name && r.user_name !== r.user_id ? h('span', { class: 'faint', text: ` · ${r.user_id}` }) : null),
      h('dt', { text: 'Time' }), h('dd', { text: r.finished_at ? `${Math.round((r.finished_at - r.started_at) / 1000)}s` : 'running' }), h('dt', { text: 'Cost' }), h('dd', { text: `${usd(r.cost_usd)} · ${r.turns || 0} turns · ${r.model || ''}` }),
      r.change_id ? h('dt', { text: 'Change' }) : null, r.change_id ? h('dd', null, h('a', { href: `#/changes/${r.change_id}`, text: 'Open' })) : null,
      r.error ? h('dt', { text: 'Error' }) : null, r.error ? h('dd', { text: r.error }) : null))),
    h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'card-h' }, h('h2', { text: 'Timeline' })), h('div', { class: 'card-b' }, h('ul', { class: 'timeline' }, evs.map((e) => {
      const d = e.data || {};
      const text = e.type === 'step' ? `${d.label}${d.detail ? ` · ${d.detail}` : ''}` : e.type === 'proposal' ? `Proposed “${d.change && d.change.title}”` : e.type === 'question' ? `Asked: ${d.question}` : e.type === 'reply-ack' ? `Answer: ${d.text}` : e.type === 'cannot' ? `Needs the developer: ${d.reason}` : e.type === 'answer' ? `Answered · ${String(d.text || '').replace(/[*`]/g, '').slice(0, 240)}` : e.type === 'done' ? `Ready · ${d.summary || ''}` : e.type === 'error' ? `Error · ${d.message}` : e.type === 'status' ? d.label : e.type;
      return h('li', null, h('span', { class: 'when', text: e.at ? new Date(e.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }) : '' }), h('span', { class: `dot ${e.type === 'error' ? 'bad' : e.type === 'done' ? 'ok' : e.type === 'proposal' ? 'info' : ''}` }), h('span', { text }));
    })))));
}

// ---------- people ----------
async function viewPeople() {
  const { users } = await api('/v1/admin/users');
  page('People', [], users.length ? h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Name', 'Changes', 'Time zone', 'Last seen', ''].map((t, i) => h('th', { class: i === 1 || i === 3 ? 'r' : '', text: t })))),
    h('tbody', null, users.map((u) => h('tr', null, h('td', null, h('div', { class: 'ttl', text: u.name || u.id }, u.owner ? h('span', { class: 'tag', style: 'margin-left:8px', text: 'owner' }) : null), h('div', { class: 'sub', text: u.email || (u.anonymous ? 'anonymous' : u.id) })), h('td', { class: 'r num', text: u.changes }), h('td', { class: 'faint', text: u.timezone || '—' }), h('td', { class: 'r faint num', text: ago(u.last_seen) }), h('td', { class: 'r' }, personActions(u)))))))
    : h('div', { class: 'card empty' }, h('span', { class: 'big', text: 'Nobody yet' })));
}

// A person's data, for access and deletion requests: download everything Liquid holds about them, or erase it.
function personActions(u) {
  const exp = h('button', { class: 'btn ghost', title: 'Download everything Liquid holds about this person (JSON)', onclick: async (e) => {
    e.currentTarget.disabled = true;
    try {
      const data = await api(`/v1/admin/users/${encodeURIComponent(u.id)}/export`);
      const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), download: `liquid-${u.id}.json` });
      document.body.appendChild(a); a.click(); a.remove();
    } catch (err) { toast(err.message); } finally { e.currentTarget.disabled = false; }
  } }, h('span', { text: 'Export' }));
  const del = h('button', { class: 'btn ghost', title: 'Erase this person and their own changes, requests, runs and stored data', onclick: async () => {
    if (!window.confirm(`Erase ${u.name || u.id}? Their own changes, stored data, requests, runs, notifications and emails are deleted for good. Changes they applied for everyone stay, without their name.`)) return;
    try { const r = await api(`/v1/admin/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' }); toast(`Erased (${r.changes} change${r.changes === 1 ? '' : 's'})`); viewPeople(); } catch (err) { toast(err.message); }
  } }, h('span', { text: 'Erase' }));
  return h('div', { class: 'inrow' }, exp, del);
}

// ---------- settings ----------
async function viewSettings() {
  const [cfg, ai] = await Promise.all([api('/v1/admin/config'), api('/v1/admin/ai')]);
  const tag = `<script src="${(cfg.publicUrl || location.origin + BASE).replace(/\/$/, '')}/liquid.js" data-project="${cfg.project}" async></script>`;
  const copyRow = (text) => h('div', { class: 'snip' }, code(text, 'text'), h('button', { class: 'btn', title: 'Copy', 'aria-label': 'Copy', onclick: () => { navigator.clipboard.writeText(text); toast('Copied'); } }, icon('copy', 15)));
  const row = (k, v) => [h('dt', { text: k }), h('dd', null, v)];
  page('Settings', [],
    aiCard(ai),
    h('div', { class: 'grid split', style: 'margin-top:12px' },
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: cfg.project })), h('div', { class: 'card-b' }, h('dl', { class: 'kv' },
        row('Identity', cfg.identity.mode === 'signed' ? 'Signed tokens' : 'Open'), row('Owners', (cfg.identity.owners || []).join(', ') || '—'),
        row('Source', cfg.source ? h('span', { class: 'mono', style: 'word-break:break-all', text: cfg.source.root }) : 'Not shared'),
        row('Server functions', cfg.functions.enabled ? (cfg.functions.allowHosts.join(', ') || 'No outside hosts') : 'Off'),
        row('Data', cfg.data.mode === 'app-api-only' ? 'App API only' : (cfg.data.connectors.map((c) => c.name).join(', ') || 'No connectors')),
        row('Capabilities', cfg.capabilities.map((c) => c.name).join(', ') || 'None'), row('Email', cfg.email.provider),
        row('Auto-repair', cfg.repair.auto !== false ? `On · ${cfg.repair.maxAttempts} attempts` : 'Off'),
        row('Promote', cfg.promote.enabled && cfg.source ? `${cfg.promote.branchPrefix}*` : 'Off')))),
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: 'Install' })), h('div', { class: 'card-b', style: 'display:flex;flex-direction:column;gap:14px' },
        h('div', null, h('h3', { class: 'faint', style: 'font-size:12px;font-weight:500;margin:0 0 6px', text: 'Script tag' }), copyRow(tag)),
        h('div', null, h('h3', { class: 'faint', style: 'font-size:12px;font-weight:500;margin:0 0 6px', text: 'No code changes' }), copyRow('npx liquid dev --proxy http://localhost:3000')),
        h('div', null, h('h3', { class: 'faint', style: 'font-size:12px;font-weight:500;margin:0 0 6px', text: 'CI check' }), copyRow('npx liquid check --url http://localhost:3000'))))));
}

// AI provider: chosen here, applied to the next request (no restart or redeploy). Keys are write-only.
function aiCard(state) {
  const presets = state.providers;
  const P = (id) => presets.find((p) => p.id === id) || presets[0];
  const savedProject = state.saved.project; const savedServer = state.saved.server;
  const start = savedProject || savedServer || null;
  const eff = state.effective;
  const v = {
    scope: savedProject ? 'project' : savedServer ? 'server' : 'project',
    provider: (start && start.provider) || eff.provider,
    model: (start && start.model) || eff.model || '',
    effort: (start && start.effort) || eff.effort || 'medium',
    baseUrl: (start && start.baseUrl) || '',
    authHeader: (start && start.authHeader) || '',
    headers: start && start.headers ? JSON.stringify(start.headers) : '',
    extraBody: start && start.extraBody ? JSON.stringify(start.extraBody) : '',
    maxTokens: (start && start.maxTokens) || '',
    pin: start && start.prices ? start.prices.input : '', pout: start && start.prices ? start.prices.output : '',
    budget: (start && start.budgetPerUserPerDayUsd != null ? start.budgetPerUserPerDayUsd : eff.budgetPerUserPerDayUsd) ?? '',
    conc: (start && start.maxConcurrent) || eff.maxConcurrent || '',
    appBudget: (start && start.budgetPerProjectPerDayUsd != null ? start.budgetPerProjectPerDayUsd : eff.budgetPerProjectPerDayUsd) ?? '',
    timeout: (start && start.requestTimeoutMs) || '',
    region: (start && start.region) || '', projectId: (start && start.projectId) || '', resource: (start && start.resource) || '', apiVersion: (start && start.apiVersion) || '',
  };
  const saved = v.scope === 'server' ? savedServer : savedProject;
  const input = (props) => h('input', { class: 'in', ...props });
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'lbl', text: label }), control, hint ? h('span', { class: 'hint', text: hint }) : null);
  const groups = Array.from(new Set(presets.map((p) => p.group)));
  const provSel = h('select', { class: 'in' }, groups.map((g) => h('optgroup', { label: g }, presets.filter((p) => p.group === g).map((p) => { const o = h('option', { value: p.id, text: p.label }); if (p.id === v.provider) o.selected = true; return o; }))));
  const modelList = h('datalist', { id: 'lq-models' });
  const modelIn = input({ value: v.model, list: 'lq-models', placeholder: 'Choose or type a model id', spellcheck: 'false', autocomplete: 'off' });
  const keyIn = input({ type: 'password', autocomplete: 'new-password', spellcheck: 'false' });
  const effortSel = h('select', { class: 'in' }, ['low', 'medium', 'high', 'xhigh', 'max'].map((e) => { const o = h('option', { value: e, text: e }); if (e === v.effort) o.selected = true; return o; }));
  const baseIn = input({ value: v.baseUrl, spellcheck: 'false' });
  const authSel = h('select', { class: 'in' }, [['', 'The provider\'s usual header'], ['authorization', 'Authorization: Bearer'], ['api-key', 'api-key header (Azure)'], ['x-api-key', 'x-api-key header']].map(([val, t]) => { const o = h('option', { value: val, text: t }); if (val === v.authHeader) o.selected = true; return o; }));
  const regionIn = input({ value: v.region, spellcheck: 'false', placeholder: 'us-east-1 · us-central1' });
  const projectIn = input({ value: v.projectId, spellcheck: 'false', placeholder: 'my-gcp-project' });
  const resourceIn = input({ value: v.resource, spellcheck: 'false', placeholder: 'my-resource.azure.anthropic.com' });
  const apiVersionIn = input({ value: v.apiVersion, spellcheck: 'false', placeholder: 'Only for deployment URLs, e.g. 2024-10-21' });
  const appBudgetIn = input({ value: v.appBudget, inputmode: 'decimal', placeholder: 'No limit' });
  const timeoutIn = input({ value: v.timeout, inputmode: 'numeric', placeholder: '600000' });
  const headersIn = input({ value: v.headers, placeholder: '{"HTTP-Referer": "https://myapp.com"}', spellcheck: 'false' });
  const extraIn = input({ value: v.extraBody, placeholder: '{"reasoning_effort": "medium"}', spellcheck: 'false' });
  const maxTokIn = input({ value: v.maxTokens, inputmode: 'numeric', placeholder: 'Provider default' });
  const pinIn = input({ value: v.pin, inputmode: 'decimal' }); const poutIn = input({ value: v.pout, inputmode: 'decimal' });
  const budgetIn = input({ value: v.budget, inputmode: 'decimal' }); const concIn = input({ value: v.conc, inputmode: 'numeric' });
  const scopeSeg = h('div', { class: 'seg' }, [['project', `This project`], ['server', 'Every project']].map(([val, t]) => h('button', { type: 'button', 'aria-pressed': String(val === v.scope), onclick: (e) => { v.scope = val; for (const b of scopeSeg.children) b.setAttribute('aria-pressed', String(b === e.currentTarget)); } }, t)));
  const status = h('div', { class: 'ai-status' });
  const note = h('p', { class: 'hint ai-note' });
  const effortField = field('Effort', effortSel, 'Higher thinks longer and costs more');
  const keyField = field('API key', keyIn);
  const baseField = field('Base URL', baseIn);
  const authField = field('Key header', authSel);
  const cloudFields = { region: field('Region', regionIn), projectId: field('Google Cloud project', projectIn), resource: field('Azure resource', resourceIn), apiVersion: field('API version', apiVersionIn) };

  const isClaude = (id) => ['agent-sdk', 'anthropic'].includes(P(id).engine);
  function sync(changedProvider) {
    const p = P(provSel.value);
    const claude = isClaude(p.id);
    effortField.hidden = !claude;
    baseField.hidden = claude && !p.custom; authField.hidden = !p.custom;
    keyField.hidden = p.engine === 'agent-sdk' || (!!p.cloud && !p.needsKey);
    for (const [k, f] of Object.entries(cloudFields)) f.hidden = !(p.fields || []).includes(k);
    baseIn.placeholder = p.baseUrl || 'https://my-gateway.example.com/v1';
    const savedSame = saved && saved.provider === p.id;
    keyIn.placeholder = savedSame && saved.keySet ? `Saved (${saved.keyHint}). Type to replace` : (eff.provider === p.id && eff.keySet ? `Using the key from the ${eff.keySource}` : p.needsKey ? `${p.keyHint || 'Paste the key'}` : 'Optional');
    const price = state.claudePrices[modelIn.value];
    pinIn.placeholder = price ? `${price[0]} (list price)` : 'Unknown'; poutIn.placeholder = price ? `${price[1]} (list price)` : 'Unknown';
    fill(note, p.note || '', p.keyUrl ? h('a', { href: p.keyUrl, target: '_blank', rel: 'noopener', text: ` Get a ${p.label} key` }) : null);
    if (changedProvider) {
      keyIn.value = '';
      if (claude && !p.custom && !/claude/.test(modelIn.value)) modelIn.value = p.defaultModel || 'claude-opus-5-5';
      if (claude && p.cloud === 'bedrock' && /^claude-/.test(modelIn.value)) modelIn.value = `global.anthropic.${modelIn.value}`;
      if (claude && p.cloud !== 'bedrock' && /^global\.anthropic\./.test(modelIn.value)) modelIn.value = modelIn.value.replace(/^global\.anthropic\./, '');
      if (!claude && /claude-/.test(modelIn.value) && !['openrouter', 'custom'].includes(p.id)) modelIn.value = '';
      fill(modelList); fill(status);
    }
  }
  provSel.addEventListener('change', () => sync(true));
  modelIn.addEventListener('input', () => sync(false));

  function collect() {
    const parseJson = (el, label) => { const t = el.value.trim(); if (!t) return ''; try { const o = JSON.parse(t); if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(); return o; } catch (_) { throw new Error(`${label} must be a JSON object`); } };
    const claude = isClaude(provSel.value);
    const body = {
      scope: v.scope, provider: provSel.value, model: modelIn.value.trim(), effort: claude ? effortSel.value : '',
      baseUrl: claude && !P(provSel.value).custom ? '' : baseIn.value.trim(), authHeader: P(provSel.value).custom ? authSel.value : '',
      region: regionIn.value.trim(), projectId: projectIn.value.trim(), resource: resourceIn.value.trim(), apiVersion: apiVersionIn.value.trim(),
      budgetPerProjectPerDayUsd: appBudgetIn.value.trim(), requestTimeoutMs: timeoutIn.value.trim(),
      headers: parseJson(headersIn, 'Extra headers'), extraBody: parseJson(extraIn, 'Extra request fields'),
      maxTokens: maxTokIn.value.trim(), prices: pinIn.value.trim() || poutIn.value.trim() ? { input: pinIn.value.trim(), output: poutIn.value.trim() } : '',
      budgetPerUserPerDayUsd: budgetIn.value.trim(), maxConcurrent: concIn.value.trim(),
    };
    if (keyIn.value.trim()) body.apiKey = keyIn.value.trim();
    return body;
  }
  const showResult = (r) => fill(status, h('span', { class: `pill ${r.ok ? 'ok' : 'bad'}`, text: r.ok ? 'Works' : 'Failed' }), h('span', { class: 'muted', text: r.ok ? ` Called a tool in ${r.ms < 1000 ? `${r.ms} ms` : `${(r.ms / 1000).toFixed(1)} s`}${r.model ? ` with ${r.model}` : ''}${r.usage && (r.usage.input || r.usage.output) ? ` · ${r.usage.input + r.usage.output} tokens` : ''}` : ` ${r.error || 'No answer'}` }));
  async function act(btn, fn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); try { await fn(); } catch (e) { toast(e.message); } finally { btn.disabled = false; btn.removeAttribute('aria-busy'); } }
  const loadBtn = h('button', { class: 'btn', type: 'button', title: 'Load the models this provider offers', onclick: (e) => act(e.currentTarget, async () => {
    const r = await api('/v1/admin/ai/models', { method: 'POST', body: JSON.stringify(collect()) });
    fill(modelList, r.models.map((m) => h('option', { value: m })));
    toast(r.models.length ? `${r.models.length} models. Pick one from the model field` : 'This provider listed no models');
    modelIn.focus();
  }) }, icon('refresh', 15), h('span', { text: 'Load models' }));
  const testBtn = h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, async () => { fill(status, h('span', { class: 'muted', text: 'Sending a small test request…' })); showResult(await api('/v1/admin/ai/test', { method: 'POST', body: JSON.stringify(collect()) })); }) }, icon('play', 15), h('span', { text: 'Test connection' }));
  const saveBtn = h('button', { class: 'btn pri', type: 'button', onclick: (e) => act(e.currentTarget, async () => {
    const r = await api('/v1/admin/ai', { method: 'PUT', body: JSON.stringify(collect()) });
    toast(`Saved. New requests use ${r.effective.label}${r.effective.model ? ` · ${r.effective.model}` : ''}`);
    await refreshOverview(); route();
  }) }, h('span', { text: 'Save' }));
  const resetBtn = saved ? h('button', { class: 'btn ghost', type: 'button', title: 'Forget what was set here and use liquid.config.json', onclick: (e) => act(e.currentTarget, async () => { await api(`/v1/admin/ai?scope=${v.scope}`, { method: 'DELETE' }); toast('Back to the config file settings'); await refreshOverview(); route(); }) }, 'Reset to config file') : null;
  const removeKey = saved && saved.keySet ? h('button', { class: 'linkish', type: 'button', onclick: (e) => act(e.currentTarget, async () => { await api('/v1/admin/ai', { method: 'PUT', body: JSON.stringify({ scope: v.scope, apiKey: null }) }); toast('Key removed'); await refreshOverview(); route(); }) }, 'Remove saved key') : null;
  if (removeKey && !state.locked) keyField.appendChild(removeKey);
  // Settings managed as code (ai.locked / LIQUID_SETTINGS_LOCKED): shown and testable, not changeable here.
  if (state.locked) { saveBtn.disabled = true; saveBtn.title = 'AI settings are managed in configuration on this server'; }

  const card = h('div', { class: 'card ai' },
    h('div', { class: 'card-h' }, h('h2', { text: 'AI provider' }), h('span', { class: `pill ${eff.source === 'dashboard' ? 'info' : ''}`, text: eff.source === 'dashboard' ? 'Set here' : 'From config file' }), h('span', { class: 'sp' }), h('span', { class: 'faint', text: `Now: ${eff.label}${eff.model ? ` · ${eff.model}` : ''}` })),
    h('div', { class: 'card-b' },
      eff.problem ? h('div', { class: 'ai-warn', role: 'status' }, icon('alert', 15), h('span', { text: eff.problem })) : null,
      state.locked ? h('div', { class: 'ai-warn', role: 'status' }, icon('shield', 15), h('span', { text: 'These settings are managed in configuration on this server (locked). You can test them here; change them in liquid.config.json or the environment.' })) : null,
      h('div', { class: 'form' },
        field('Provider', provSel), field('Model', h('div', { class: 'inrow' }, modelIn, loadBtn, modelList)),
        keyField, effortField, baseField, authField, cloudFields.region, cloudFields.projectId, cloudFields.resource, cloudFields.apiVersion),
      note,
      h('details', { class: 'adv' }, h('summary', { text: 'Advanced and limits' }),
        h('div', { class: 'form' },
          field('Price per 1M input tokens ($)', pinIn, 'Shows cost and enforces the daily limit'), field('Price per 1M output tokens ($)', poutIn),
          field('Daily limit per person ($)', budgetIn, 'Owners are exempt; 0 turns it off'), field('Daily limit for the whole app ($)', appBudgetIn, 'Everyone, owners and repairs included'),
          field('Requests at once', concIn, 'Others wait in a queue (per Liquid server)'), field('Request timeout (ms)', timeoutIn, 'How long one call to the model may take'),
          field('Max output tokens per reply', maxTokIn), field('Extra headers (JSON)', headersIn),
          field('Extra request fields (JSON)', extraIn, 'Sent with every request, e.g. reasoning settings'))),
      h('div', { class: 'ai-foot' }, state.locked ? null : h('div', { class: 'scope' }, h('span', { class: 'lbl', text: 'Apply to' }), scopeSeg), h('span', { class: 'sp' }), status, state.locked ? null : resetBtn, testBtn, state.locked ? null : saveBtn),
      state.locked ? null : h('p', { class: 'hint', text: `Saved settings apply to the next request, with no restart or redeploy. Keys are encrypted on the server${state.settingsKeyFromEnv ? ' with LIQUID_SETTINGS_KEY' : ''} and never shown again.` })));
  sync(false);
  return card;
}

// ---------- login & routing ----------
function renderLogin(msg) {
  const input = h('input', { type: 'password', placeholder: 'Admin token', 'aria-label': 'Admin token', autocomplete: 'off' });
  const go = () => { if (!input.value.trim()) return; localStorage.setItem('liquid:admin', input.value.trim()); location.reload(); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  $app.className = '';
  fill($app, h('div', { class: 'card login' }, h('div', { class: 'brand', style: 'padding:0' }, h('span', { class: 'orb' }, icon('logo', 15)), 'Liquid'), h('h1', { text: 'Owner console' }), h('p', { class: 'muted', style: 'margin:0;font-size:13.5px' }, msg ? `${msg} ` : '', 'Open the link from ', h('span', { class: 'code-inline', text: 'liquid dev' }), ' or ', h('span', { class: 'code-inline', text: 'liquid token' }), '.'), input, h('button', { class: 'btn pri', onclick: go }, 'Continue')));
  setTimeout(() => input.focus(), 30);
}

async function route() {
  const m = location.hash.replace(/^#\/?/, '').split('/');
  state.route = NAV.some(([id]) => id === m[0]) ? m[0] : 'overview';
  state.param = m[1] ? decodeURIComponent(m[1]) : null;
  renderRail();
  if (!(state.route === 'changes' && state.param)) { drawer.classList.remove('on'); scrim.classList.remove('on'); }
  try {
    await ({ overview: viewOverview, changes: viewChanges, requests: viewRequests, functions: viewFunctions, data: viewData, runs: viewRuns, people: viewPeople, settings: viewSettings })[state.route]();
  } catch (e) { if (e.message !== 'unauthorised') page('Something went wrong', [h('button', { class: 'btn', onclick: () => route() }, icon('refresh', 15), 'Retry')], h('div', { class: 'card empty', text: e.message })); }
}

async function boot() {
  state.token = readToken();
  if (!state.token) { renderLogin(); return; }
  try {
    const res = await fetch(`${BASE}/v1/admin/projects`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!res.ok) { forget(); renderLogin(res.status === 401 || res.status === 403 ? 'That token was not accepted.' : `The server answered ${res.status}.`); return; }
    const data = await res.json();
    state.projects = data.projects;
    const saved = localStorage.getItem('liquid:project');
    state.project = data.projects.some((p) => p.id === saved) ? saved : (data.projects.slice().sort((a, b) => b.changes - a.changes)[0] || { id: data.default }).id;
  } catch (e) { renderLogin(`Can’t reach the Liquid server (${e.message}).`); return; }
  renderShell();
  await refreshOverview().catch(() => {});
  window.addEventListener('hashchange', route);
  route();
  setInterval(() => { if (document.visibilityState === 'visible') refreshOverview().catch(() => {}); }, 20000);
}
boot();
