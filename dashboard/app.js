// Liquid owner console (bundled to dist/dashboard.js). Lucide icons, Geist, Radix colour scales.
import {
  createElement, Droplet, LayoutGrid, Layers, MessageSquare, SquareFunction, Activity, Users, Settings, ChevronDown, RefreshCw,
  Sparkles, Globe, GitBranch, Wrench, Power, Trash2, X, Copy, Play, ExternalLink, LogOut, Table2, ChartColumn, Database, ShieldCheck, TriangleAlert,
  ScrollText, Download, Check, Ban, LogIn, Webhook, Send, RotateCcw,
} from 'lucide';

const LOGO = [['path', { d: 'M5 5 L16.4 8.81 A6 6 0 1 1 8.81 16.4 Z', fill: 'currentColor', stroke: 'none' }]];
const ICONS = { logo: LOGO, overview: LayoutGrid, changes: Layers, requests: MessageSquare, functions: SquareFunction, data: Database, shield: ShieldCheck, runs: Activity, people: Users, settings: Settings, chevron: ChevronDown, refresh: RefreshCw, spark: Sparkles, globe: Globe, branch: GitBranch, wrench: Wrench, power: Power, trash: Trash2, close: X, copy: Copy, play: Play, external: ExternalLink, logout: LogOut, drop: Droplet, table: Table2, chart: ChartColumn, alert: TriangleAlert, approvals: ShieldCheck, audit: ScrollText, download: Download, check: Check, ban: Ban, login: LogIn, hooks: Webhook, send: Send, redo: RotateCcw };
const icon = (name, size = 16) => { const el = createElement(ICONS[name] || Sparkles, { width: size, height: size, 'stroke-width': 1.75, 'aria-hidden': 'true' }); el.setAttribute('class', 'i'); return el; };
const NS = 'http://www.w3.org/2000/svg';
const $app = document.getElementById('app');

// ---------- words and numbers ----------
// The console is in English. Every word of its own goes through t() by its English text, where it is written (values as
// {names}; a count {n} can have one form per plural category), and every number, price, date, time and duration through
// Intl, in one place, so a translation can be dropped in: localStorage "liquid:dashboard-labels" (JSON, like the
// widget's labels) and "liquid:dashboard-lang" (a BCP 47 language; numbers and dates otherwise follow the browser).
// h() itself never translates: titles, names, prompts, routes and code are shown exactly as they are.
const stored = (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } };
const LANG = (() => { try { return Intl.getCanonicalLocales(stored('liquid:dashboard-lang') || 'en')[0]; } catch (_) { return 'en'; } })();
const LABELS = (() => { try { const o = JSON.parse(stored('liquid:dashboard-labels') || '{}'); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; } })();
const NUM_LOCALE = LANG === 'en' ? undefined : LANG;
document.documentElement.lang = LANG;
if (/^(ar|he|fa|ur)(-|$)/.test(LANG)) document.documentElement.dir = 'rtl';
const EN_ONE = { '{n} servers still run {versions}: they ignore approvals, pauses, audiences and deprovisioning until they are updated': '{n} server still runs {versions}: it ignores approvals, pauses, audiences and deprovisioning until it is updated', 'Test event delivered to {n} hooks': 'Test event delivered to {n} hook', '{n} saved values': '{n} saved value', 'Erased ({n} changes)': 'Erased ({n} change)', '{n} models. Pick one from the model field': '{n} model. Pick it from the model field', '{n} turns': '{n} turn', '{n} attempts': '{n} attempt', '{n} versions in all': '{n} version in all', 'Waiting for {n} approvals': 'Waiting for {n} approval', '{k} of {n} approvals': '{k} of {n} approval', 'You approved this. It is waiting for {n} more.': 'You approved this. It is waiting for {n} more.', 'Approved. Waiting for {n} more.': 'Approved. Waiting for {n} more.', '{n} entries': '{n} entry' };
const plural = new Intl.PluralRules(LANG);
const nf = new Intl.NumberFormat(NUM_LOCALE);
function t(en, vars) {
  const n = vars && typeof vars.n === 'number' ? vars.n : null;
  let s = LABELS[en];
  if (s && typeof s === 'object') s = s[n != null ? plural.select(n) : 'other'] || s.other;
  if (typeof s !== 'string') s = n === 1 && EN_ONE[en] ? EN_ONE[en] : en;
  return vars ? s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? m : typeof vars[k] === 'number' ? nf.format(vars[k]) : String(vars[k]))) : s;
}
const rtf = new Intl.RelativeTimeFormat(LANG, { numeric: 'auto', style: 'narrow' });
const usdF = new Intl.NumberFormat(NUM_LOCALE, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const unit = (u) => { try { return new Intl.NumberFormat(NUM_LOCALE, { style: 'unit', unit: u, unitDisplay: 'narrow' }); } catch (_) { return { format: (x) => `${nf.format(x)}${u === 'second' ? 's' : ' ms'}` }; } };
const secF = unit('second'); const msF = unit('millisecond');
const fmt = {
  num: (x) => nf.format(Number(x) || 0),
  usd: (x) => usdF.format(Number(x) || 0),
  pct: (x) => new Intl.NumberFormat(NUM_LOCALE, { style: 'percent' }).format(x),
  secs: (x) => secF.format(Math.round(x)),
  ms: (x) => msF.format(Math.round(x)),
  date: (d, o) => new Date(d).toLocaleDateString(NUM_LOCALE, o),
  dateTime: (d, o) => new Date(d).toLocaleString(NUM_LOCALE, o),
  time: (d, o) => new Date(d).toLocaleTimeString(NUM_LOCALE, o),
};

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v; else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
function s(tag, attrs, ...kids) { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v)); for (const c of kids.flat()) if (c != null) el.append(c instanceof Node ? c : document.createTextNode(String(c))); return el; }
const ago = (ts) => { if (!ts) return '—'; const x = Math.max(0, Math.round((Date.now() - ts) / 1000)); if (x < 45) return rtf.format(0, 'second'); if (x < 3600) return rtf.format(-Math.round(x / 60), 'minute'); if (x < 86400) return rtf.format(-Math.round(x / 3600), 'hour'); if (x < 86400 * 30) return rtf.format(-Math.round(x / 86400), 'day'); return fmt.date(ts, { day: 'numeric', month: 'short' }); };
const usd = fmt.usd;
// A step the server describes: its template when the console has a translation for it, else its English words.
const serverLabel = (x) => (x.labelKey && LABELS[x.labelKey] ? t(x.labelKey, x.labelVars) : t(x.label || ''));
const safePath = (u) => { try { return new URL(u).pathname; } catch (_) { return u || ''; } };
// Toasts stack at the bottom; a warning from the server (an answer's `warnings`) stays longer and says what it is.
const toastsEl = h('div', { class: 'toasts' });
function toast(msg, warn) {
  const el = h('div', { class: `toast${warn ? ' warn' : ''}`, role: 'status' }, warn ? icon('alert', 15) : null, t(msg));
  if (!toastsEl.isConnected) document.body.append(toastsEl);
  toastsEl.append(el); setTimeout(() => el.remove(), warn ? 9000 : 2800);
}
function highlight(code) {
  const frag = document.createDocumentFragment();
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\b(const|let|var|function|return|if|else|for|of|in|while|await|async|new|try|catch|throw|typeof|null|undefined|true|false|this|class)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)(?=\s*\()/g;
  let last = 0; let m;
  while ((m = re.exec(code))) { if (m.index > last) frag.append(code.slice(last, m.index)); frag.append(h('span', { class: m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : m[4] ? 'n' : 'f', text: m[0] })); last = m.index + m[0].length; }
  frag.append(code.slice(last)); return frag;
}
function code(text, kind = 'js') {
  const p = h('pre', { class: 'code', tabindex: '0' }); // scrollable, so reachable from the keyboard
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
const state = { token: null, project: null, projects: [], route: 'overview', param: null, overview: null, viaSession: false, sessionRole: null, role: 'admin', whoName: '', me: null, brand: null, approvalsOn: null, pendingCount: 0 };
// What the signed-in role may do (the server checks every call; this only hides what would be refused). Roles: admin
// (everything), deployer (reads, promote), auditor (reads only); an owner session does what owners do (no pause).
const can = (what) => { const r = state.role; if (r === 'admin') return true; if (r === 'owner') return what !== 'pause'; if (r === 'deployer') return what === 'promote'; return false; };
// Served under a prefix (/liquid/dashboard) the server says so here; every API call goes under the same prefix.
const BASE = (document.querySelector('meta[name="liquid-base"]') || {}).content || '';
// #token=… is an admin token; #session=… is an owner's own session, handed over by the widget's "Owner dashboard" link.
// Both are kept for this tab only (sessionStorage): closing it signs out. A token earlier versions kept in localStorage
// (every tab, forever) is moved here once and deleted there.
// (&go=/changes/<id> after it: the page to open, as the widget's "Publish from the dashboard" sends it)
function readToken() {
  const m = location.hash.match(/(token|session)=([^&]+)/);
  let go = (location.hash.match(/[#&]go=([^&]+)/) || [])[1];
  try { go = go && decodeURIComponent(go); } catch (_) { go = null; }
  if (go && !/^\/[\w/.~%-]*$/.test(go)) go = null; // (a page of this dashboard, nothing else)
  if (m) {
    const v = decodeURIComponent(m[2]);
    if (m[1] === 'token') { sessionStorage.setItem('liquid:admin', v); sessionStorage.removeItem('liquid:session'); sessionStorage.removeItem('liquid:session-role'); } else { sessionStorage.setItem('liquid:session', v); sessionStorage.removeItem('liquid:session-role'); }
  }
  if (m || go) history.replaceState(null, '', `${location.pathname}#${go || '/overview'}`);
  try { const old = localStorage.getItem('liquid:admin'); if (old) { if (!sessionStorage.getItem('liquid:admin')) sessionStorage.setItem('liquid:admin', old); localStorage.removeItem('liquid:admin'); } } catch (_) {}
  const session = sessionStorage.getItem('liquid:session');
  state.viaSession = !!session;
  // a session signed in here (SSO) may carry an admin role (admin.rules): it then works across projects like a token
  state.sessionRole = session ? sessionStorage.getItem('liquid:session-role') || claimsOf(session).a || null : null;
  return session || sessionStorage.getItem('liquid:admin');
}
function forget() { try { localStorage.removeItem('liquid:admin'); } catch (_) {} for (const k of ['liquid:admin', 'liquid:session', 'liquid:session-role']) sessionStorage.removeItem(k); }
// The person behind an owner session (its token says so; read for the screen only, the server checks every call).
const claimsOf = (token) => { try { const b = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(atob(b + '='.repeat((4 - (b.length % 4)) % 4))) || {}; } catch (_) { return {}; } };
function sessionUser(token) { return claimsOf(token).u || null; }
// Signed out: a sign-in proxy in front (identity.header / trustedHeaders) knows who this is, so ask the server for a
// session on this same origin first. Returns the token of an owner session, or what went wrong.
// The dashboard is served by the server it talks to, so it is as new as that server: it says so on every request
// (X-Liquid-Client), from the page's liquid-version tag or the X-Liquid-Server header of an answer.
let serverVersion = '';
const clientHeader = () => (serverVersion ? { 'X-Liquid-Client': serverVersion } : {});
async function knowVersion() {
  if (!serverVersion) serverVersion = meta('liquid-version');
  if (!serverVersion) { try { const r = await fetch(`${BASE}/health`, { cache: 'no-store', credentials: 'same-origin' }); serverVersion = r.headers.get('X-Liquid-Server') || ''; } catch (_) {} }
  return serverVersion;
}
// project: the one picked (the server's own project when none); an owner of it, or an admin by sign-in (admin.rules,
// answered as `admin: role`), gets in.
async function signInHere(project) {
  try {
    await knowVersion();
    const res = await fetch(`${BASE}/v1/session`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...clientHeader() }, body: JSON.stringify(project ? { project } : {}) });
    const s = await res.json().catch(() => null);
    if (!res.ok || !s || !s.session) return { token: null, error: res.status === 404 && s && s.error ? s.error : null };
    if (s.brand) applyBrand(s.brand);
    if (!s.owner && !s.admin) return { token: null, notOwner: true, who: (s.user && (s.user.name || s.user.id)) || '' };
    sessionStorage.setItem('liquid:session', s.session);
    if (s.admin) sessionStorage.setItem('liquid:session-role', String(s.admin)); else sessionStorage.removeItem('liquid:session-role');
    state.sessionRole = s.admin || null; state.whoName = (s.user && (s.user.name || s.user.id)) || '';
    if (project) state.project = project;
    return { token: s.session };
  } catch (_) { return { token: null }; }
}
// The owner's brand (config brand): the title, and the name and icon in the corner. The icon is only an <img src>.
// (the server writes them into the page: liquid-brand-name, liquid-brand-icon, liquid-signin-url)
const meta = (name) => (document.querySelector(`meta[name="${name}"]`) || {}).content || '';
const SIGN_IN_URL = meta('liquid-signin-url');
const brandName = () => (state.brand && typeof state.brand.name === 'string' && state.brand.name.trim()) || 'Liquid';
// (the same rule as the server's brandIconOk: an http(s) URL, a path on the site, or a data:image of a known type)
const iconOk = (v) => typeof v === 'string' && v.length <= 100000 && (/^data:image\/(svg\+xml|png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)(;base64)?,[A-Za-z0-9+/=%._~!$&'()*,;:@-]*$/i.test(v) || /^https?:\/\/[^\s"'<>]+$/i.test(v) || /^\/(?!\/)[^\s"'<>]*$/.test(v));
const brandIcon = () => { const i = state.brand && typeof state.brand.icon === 'string' ? state.brand.icon.trim() : ''; return iconOk(i) ? i : ''; };
function applyBrand(b) {
  if (!b || typeof b !== 'object') return;
  state.brand = b;
  document.title = `${brandName()} · ${t('Owner console')}`;
  if (railEl) renderRail();
}
const brandMark = () => (brandIcon() ? h('img', { class: 'orb img', src: brandIcon(), alt: '', width: 26, height: 26 }) : h('span', { class: 'orb' }, icon('logo', 15)));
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

async function api(path, opts = {}, again = true) {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${BASE}${path}${state.project && (!state.viaSession || state.sessionRole) && !/[?&]project=/.test(path) ? `${sep}project=${encodeURIComponent(state.project)}` : ''}`, { ...opts, headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json', ...clientHeader(), ...(opts.headers || {}) } });
  if (!serverVersion) serverVersion = res.headers.get('X-Liquid-Server') || '';
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.viaSession && again) { const s = await signInHere(state.project); if (s.token) { state.token = s.token; state.me = sessionUser(s.token); return api(path, opts, false); } }
  // Signed out only when the credential itself is refused (401, code "unauthorized"); a 403 is "not allowed this", and
  // the page says so. (A server from before error codes said "Owner access…" on a 403 for a session that lost it.)
  if (res.status === 401 || data.code === 'unauthorized' || (res.status === 403 && !data.code && /Owner access|token/i.test(data.error || ''))) { forget(); renderLogin(state.viaSession ? 'Your session ended. Open the dashboard again from the Liquid widget.' : 'That token was not accepted.'); throw new Error('unauthorised'); }
  // (the server's code comes along: approval-changed, run-active, …)
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, code: data.code || null });
  // (what the server did but wants known: older servers in the fleet that ignore this control, …)
  if (Array.isArray(data.warnings)) for (const w of data.warnings) if (typeof w === 'string' && w) toast(w, true);
  return data;
}

// Rows from servers before round 7 were raw database rows (snake_case names, 0/1 flags, JSON as text): read either.
const camelRow = (o) => {
  if (!o || typeof o !== 'object') return o;
  const out = { ...o };
  for (const [k, v] of Object.entries(o)) if (k.includes('_')) { const c = k.replace(/_([a-z])/g, (_, x) => x.toUpperCase()); if (!(c in out)) out[c] = v; }
  if (out.to == null && out.toAddr != null) out.to = out.toAddr;
  for (const k of ['claims', 'result']) if (typeof out[k] === 'string') { try { out[k] = JSON.parse(out[k]); } catch (_) {} }
  return out;
};
const rowsOf = (list) => (Array.isArray(list) ? list.map(camelRow) : []);
// "Load more" for a list the server pages (?after=<nextAfter>); hidden on the last page, and for a server that sends
// everything at once. add(rows) puts the next page on screen.
function moreButton(path, key, next, add, label = 'Load more') {
  const btn = h('button', { class: 'btn', 'data-k': `more-${key}`, hidden: !next, onclick: async () => {
    btn.disabled = true;
    try { const r = await api(`${path}${path.includes('?') ? '&' : '?'}after=${encodeURIComponent(next)}`); add(rowsOf(r[key])); next = r.nextAfter || null; btn.hidden = !next; } catch (e) { toast(e.message); }
    btn.disabled = false;
  } }, t(label));
  return h('div', { class: 'more-row' }, btn);
}

// ---------- shell ----------
const NAV = [['overview', 'Overview'], ['changes', 'Changes'], ['approvals', 'Approvals'], ['requests', 'Requests'], ['functions', 'Functions'], ['data', 'Data'], ['runs', 'Runs'], ['people', 'People'], ['hooks', 'Hooks'], ['audit', 'Audit log'], ['settings', 'Settings']];
let mainEl; let railEl;
const scrim = h('div', { class: 'scrim', onclick: () => closeDrawer() });
// Closed, the drawer is inert (nothing in it can be tabbed to or read out); open, it is a modal dialog and the page
// behind it is inert. Focus moves into it and comes back to what opened it (the same row, even after a re-render).
const drawer = h('div', { class: 'drawer', role: 'dialog', 'aria-label': t('Details'), inert: true });
let shellEl = null; let drawerReturn = null;
function renderShell() {
  railEl = h('aside', { class: 'rail' }); mainEl = h('main', { id: 'main' });
  shellEl = h('div', { class: 'shell' }, railEl, mainEl);
  $app.className = ''; fill($app, shellEl, scrim, drawer);
  renderRail();
}
function renderRail() {
  const ov = state.overview || {};
  const attention = ov.byStatus ? (ov.byStatus.broken || 0) + (ov.byStatus['needs-attention'] || 0) + (ov.byStatus.repairing || 0) : 0;
  const badges = { changes: attention, requests: ov.openRequests || 0, approvals: state.pendingCount };
  const sel = h('select', { 'aria-label': t('Project'), onchange: async (e) => {
    const next = e.target.value; localStorage.setItem('liquid:project', next);
    // an owner's session belongs to one project: sign in to the other one (an admin role or a token just switches)
    if (state.viaSession && !state.sessionRole) { const s2 = await signInHere(next); if (!s2.token) { toast(s2.notOwner ? 'You are not an owner of that project.' : 'Could not sign in to that project.'); e.target.value = state.project; return; } state.token = s2.token; state.me = sessionUser(s2.token); }
    state.project = next; refreshOverview().then(route);
  } },
    state.projects.map((p) => { const o = h('option', { value: p.id, text: p.id }); if (p.id === state.project) o.selected = true; return o; }));
  fill(railEl,
    h('div', { class: 'brand' }, brandMark(), h('span', { text: brandName() })),
    h('div', { class: 'proj' }, sel, icon('chevron', 15)),
    // (Approvals only where the server has them)
    h('nav', { class: 'menu', 'aria-label': t('Sections') }, NAV.filter(([id]) => id !== 'approvals' || state.approvalsOn !== false).map(([id, label]) => h('a', { href: `#/${id}`, 'aria-current': state.route === id ? 'page' : null }, icon(id), t(label), badges[id] ? h('span', { class: 'badge', text: String(badges[id]) }) : null))),
    h('div', { class: 'who', 'data-k': 'who' }, h('span', { class: 'grow', text: state.whoName || (state.viaSession ? state.me || '' : t('Admin token')) }), h('span', { class: `pill${state.role === 'admin' ? ' info' : ''}`, text: t(ROLE_LABEL[state.role] || state.role) })),
    ov.paused ? h('a', { class: 'paused-flag', href: '#/settings', text: t(ov.paused === 'all' ? 'Paused: no changes run' : 'Paused: changes for everyone are off') }) : null,
    h('div', { class: 'rail-foot' }, h('span', { class: `live${ov.aiProblem ? ' off' : ''}` }), ov.aiProblem ? h('a', { class: 'grow', href: '#/settings', title: ov.aiProblem, text: t('AI not set up') }) : h('span', { class: 'grow', text: ov.model || '' }), h('button', { class: 'icon-btn', title: t('Sign out'), 'aria-label': t('Sign out'), onclick: () => { forget(); location.reload(); } }, icon('logout', 15))));
}
const ROLE_LABEL = { admin: 'Admin', deployer: 'Deployer', auditor: 'Auditor', owner: 'Owner' };
// (a view that finishes after the person already moved on to another one never draws over it)
function page(title, actions = [], ...body) {
  const want = (NAV.find(([id]) => id === state.route) || [])[1];
  if (want && title !== want && title !== 'Something went wrong') return;
  fill(mainEl, h('div', { class: 'ph' }, h('h1', { text: t(title) }), actions.length ? h('div', { class: 'actions' }, actions) : null), fleetEl, ...body);
}
// Servers of an older Liquid sharing the database (a rolling deploy or a rollback not finished: GET /v1/admin/overview
// olderServers) ignore the newer controls; until they are gone every page says so, with which servers they are.
const fleetEl = h('div', { 'data-k': 'older-servers' });
let fleetSeen = '';
function renderFleet() {
  const list = (state.overview && Array.isArray(state.overview.olderServers) ? state.overview.olderServers : []).filter((x) => x && typeof x === 'object');
  const key = JSON.stringify(list);
  if (key === fleetSeen) return;
  fleetSeen = key;
  const versions = [...new Set(list.map((x) => String(x.version || '?')))];
  fill(fleetEl, list.length ? h('div', { class: 'card setup fleet', role: 'status' }, h('span', { class: 'mk' }, icon('alert', 16)), h('div', { class: 'grow' },
    h('div', { class: 't', text: t('{n} servers still run {versions}: they ignore approvals, pauses, audiences and deprovisioning until they are updated', { n: list.length, versions: new Intl.ListFormat(LANG, { type: 'conjunction' }).format(versions) }) }),
    h('div', { class: 'd', text: t('Finish the rollout (or the rollback) before relying on them: people an older server answers may see changes meant for a few, ask while Liquid is paused, and keep access you removed.') }),
    h('div', { class: 'hosts' }, list.slice(0, 8).map((x) => h('span', { class: 'code-inline', title: x.id ? String(x.id) : null }, String(x.host || x.id || '?'), ' ', h('b', { text: String(x.version || '?') }))), list.length > 8 ? h('span', { class: 'faint', text: t('and {n} more', { n: list.length - 8 }) }) : null))) : null);
}
const focusKey = (el) => (el && el.getAttribute ? { k: el.getAttribute('data-k'), id: (el.closest('[data-id]') || el).getAttribute('data-id') } : null);
function openDrawer(...kids) {
  const wasOpen = drawer.classList.contains('on');
  const a = document.activeElement;
  // (a row that opened it through the address is re-rendered before this runs: it is found again by its id)
  if (!wasOpen) drawerReturn = a && a !== document.body && !drawer.contains(a) ? { el: a, ...focusKey(a) } : state.param ? { id: state.param } : null;
  const keep = wasOpen && drawer.contains(a) ? focusKey(a) : null; // re-rendered (a tab, an action): stay on the same control
  fill(drawer, ...kids);
  drawer.classList.add('on'); scrim.classList.add('on');
  drawer.removeAttribute('inert'); drawer.setAttribute('aria-modal', 'true'); if (shellEl) shellEl.inert = true;
  const again = keep && keep.k ? drawer.querySelector(`[data-k="${CSS.escape(keep.k)}"]`) : null;
  if (again) again.focus();
  else if (!wasOpen || !drawer.contains(document.activeElement)) { const head = drawer.querySelector('h2'); if (head) { head.tabIndex = -1; head.focus(); } }
}
function hideDrawer() { drawer.classList.remove('on'); scrim.classList.remove('on'); drawer.setAttribute('inert', ''); drawer.removeAttribute('aria-modal'); if (shellEl) shellEl.inert = false; }
function closeDrawer() {
  const back = drawerReturn; drawerReturn = null;
  hideDrawer();
  if (state.route === 'changes' && state.param) { history.replaceState(null, '', '#/changes'); state.param = null; }
  // the element that opened it, or its replacement after the list re-rendered
  const el = back && (back.el && back.el.isConnected ? back.el : back.id ? mainEl.querySelector(`[data-id="${CSS.escape(back.id)}"]`) : null);
  if (el) el.focus(); else if (mainEl) { const h1 = mainEl.querySelector('h1'); if (h1) { h1.tabIndex = -1; h1.focus(); } }
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawer.classList.contains('on')) closeDrawer(); });

const STATUS = { active: ['ok', 'Live'], broken: ['warn', 'Broken'], repairing: ['info', 'Repairing'], 'needs-attention': ['bad', 'Needs attention'] };
const statusPill = (c) => { if (!c.enabled) return h('span', { class: 'pill', text: t('Off') }); const [cls, label] = STATUS[c.status] || ['', c.status]; return h('span', { class: `pill ${cls}`, text: t(label) }); };
const RUN = { kept: ['ok', 'Kept'], ready: ['info', 'Waiting'], discarded: ['', 'Undone'], cannot: ['warn', 'Needs you'], answered: ['', 'Answered'], error: ['bad', 'Error'], cancelled: ['', 'Stopped'], expired: ['', 'Expired'], repaired: ['ok', 'Repaired'], failed: ['bad', 'Failed'], running: ['info', 'Running'], waiting: ['info', 'Asking'], queued: ['', 'Queued'] };
const runPill = (st) => { const [cls, label] = RUN[st] || ['', st]; return h('span', { class: `pill ${cls}`, text: t(label) }); };
const runDot = (st) => h('span', { class: `dot ${['kept', 'repaired'].includes(st) ? 'ok' : ['error', 'failed'].includes(st) ? 'bad' : st === 'cannot' ? 'warn' : ['running', 'waiting', 'ready'].includes(st) ? 'info' : ''}` });

// ---------- overview ----------
async function refreshOverview() { state.overview = await api('/v1/admin/overview'); state.overview.recent = rowsOf(state.overview.recent); if (state.overview.brand) applyBrand(state.overview.brand); renderRail(); renderFleet(); refreshApprovals(); return state.overview; }
async function refreshApprovals() {
  if (state.approvalsOn === false) return;
  try { const r = await api('/v1/admin/approvals'); state.approvalsOn = true; state.pendingCount = (r.approvals || []).length; renderRail(); }
  catch (e) { if (/\(404\)|not found/i.test(e.message)) { state.approvalsOn = false; renderRail(); } }
}

function chart(daily) {
  const days = []; const today = Math.floor(Date.now() / 86400000);
  for (let d = today - 13; d <= today; d++) { const r = daily.find((x) => x.d === d) || {}; days.push({ d, runs: r.runs || 0, kept: r.kept || 0 }); }
  const wrap = h('div', { class: 'chart' }); const tip = h('div', { class: 'tip', hidden: true }); wrap.append(tip);
  const table = h('table', { class: 'tbl', hidden: true }, h('thead', null, h('tr', null, h('th', { text: t('Day') }), h('th', { class: 'r', text: t('Requests') }), h('th', { class: 'r', text: t('Kept') }))), h('tbody', null, days.map((x) => h('tr', null, h('td', { text: fmt.date(x.d * 86400000, { weekday: 'short', day: 'numeric', month: 'short' }) }), h('td', { class: 'r num', text: fmt.num(x.runs) }), h('td', { class: 'r num', text: fmt.num(x.kept) })))));
  const draw = () => {
    wrap.querySelector('svg')?.remove();
    const W = Math.max(320, wrap.clientWidth || 640); const H = 200; const padL = 26; const padB = 22; const padT = 6;
    const top = Math.ceil(Math.max(4, ...days.map((x) => x.runs)) / 4) * 4; const step = top / 4;
    const y = (v) => padT + (H - padT - padB) * (1 - v / top);
    // One summary for screen readers (the table view has the numbers); the bars show their tooltip on hover.
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': t('Requests and kept changes, last 14 days: {runs} requests, {kept} kept.', { runs: days.reduce((a, x) => a + x.runs, 0), kept: days.reduce((a, x) => a + x.kept, 0) }) });
    for (let i = 0; i <= 4; i++) svg.append(s('line', { class: 'gridline', x1: padL, x2: W, y1: y(step * i), y2: y(step * i) }), s('text', { class: 'axis', x: padL - 8, y: y(step * i) + 4, 'text-anchor': 'end' }, fmt.num(step * i)));
    const slot = (W - padL) / days.length; const bw = Math.max(4, Math.min(14, (slot - 10) / 2));
    days.forEach((x, i) => {
      const cx = padL + slot * i + slot / 2;
      const band = s('rect', { x: cx - slot / 2 + 1, y: padT, width: slot - 2, height: H - padT - padB, rx: 6, fill: 'transparent' }); svg.append(band);
      const bar = (v, x0, cls) => { if (!v) return null; const yy = y(v); const r = Math.min(4, (y(0) - yy) / 2, bw / 2); return s('path', { class: cls, d: `M${x0},${y(0)} V${yy + r} Q${x0},${yy} ${x0 + r},${yy} H${x0 + bw - r} Q${x0 + bw},${yy} ${x0 + bw},${yy + r} V${y(0)} Z` }); };
      svg.append(bar(x.runs, cx - bw - 1, 'bar1'), bar(x.kept, cx + 1, 'bar2'));
      if (i % 3 === (days.length - 1) % 3) svg.append(s('text', { class: 'axis', x: cx, y: H - 5, 'text-anchor': 'middle' }, fmt.date(x.d * 86400000, { day: 'numeric', month: 'short' })));
      const hit = s('rect', { class: 'hit', x: cx - slot / 2, y: padT, width: slot, height: H - padT - padB });
      const show = () => { band.setAttribute('fill', 'var(--hover)'); tip.hidden = false; fill(tip, h('b', { text: fmt.date(x.d * 86400000, { weekday: 'long', day: 'numeric', month: 'short' }) }), h('div', { class: 'row' }, h('i', { style: 'background:var(--s1)' }), t('Requests'), h('span', { class: 'val', text: fmt.num(x.runs) })), h('div', { class: 'row' }, h('i', { style: 'background:var(--s2)' }), t('Kept'), h('span', { class: 'val', text: fmt.num(x.kept) }))); tip.style.left = `${(cx / W) * 100}%`; tip.style.top = `${y(Math.max(x.runs, 1))}px`; };
      const hide = () => { band.setAttribute('fill', 'transparent'); tip.hidden = true; };
      hit.addEventListener('mouseenter', show); hit.addEventListener('mouseleave', hide);
      svg.append(hit);
    });
    wrap.prepend(svg);
  };
  requestAnimationFrame(draw); new ResizeObserver(draw).observe(wrap);
  const toggle = h('button', { class: 'icon-btn', title: t('Show as table'), 'aria-label': t('Show as table'), 'aria-pressed': 'false', onclick: (e) => { const on = table.hidden; table.hidden = !on; wrap.hidden = on; e.currentTarget.setAttribute('aria-pressed', String(on)); fill(e.currentTarget, icon(on ? 'chart' : 'table', 15)); } }, icon('table', 15));
  return { el: h('div', null, wrap, table), toggle };
}

async function viewOverview() {
  const ov = await refreshOverview();
  const changes = (await api('/v1/admin/changes')).changes;
  if (ov.paused) { const ps = await api('/v1/admin/pause').catch(() => null); const st = ps && ps.state; ov.pausedReason = st ? [st.reason, st.by ? t('Paused by {who}', { who: st.by }) : null].filter(Boolean).join(' · ') : ps && ps.fromEnvironment ? t('Paused by LIQUID_PAUSED in the server\'s environment.') : null; }
  const needing = changes.filter((x) => ['broken', 'needs-attention', 'repairing'].includes(x.status));
  const kpi = (k, v, small) => h('div', { class: 'card kpi' }, h('div', { class: 'k', text: t(k) }), h('div', { class: 'v' }, fmt.num(v), small ? h('small', { text: small }) : null));
  const c = chart(ov.daily || []);
  page('Overview', [h('span', { class: 'faint', style: 'font-size:12.5px', text: t('{cost} this week', { cost: usd(ov.costWeek) }) }), h('button', { class: 'btn', onclick: () => openInsights() }, icon('spark', 15), t('Summarise'))],
    ov.paused ? h('div', { class: 'card setup paused', role: 'status' }, h('span', { class: 'mk' }, icon('power', 16)), h('div', { class: 'grow' }, h('div', { class: 't', text: t(ov.paused === 'all' ? 'Liquid is paused: no changes run for anyone' : 'Liquid is paused: changes for everyone are off') }), h('div', { class: 'd', text: ov.pausedReason || t('An admin paused this app. Personal changes and requests are unaffected unless everything is paused.') })), can('pause') ? h('button', { class: 'btn', 'data-k': 'resume', onclick: (e) => setPause(null, e.currentTarget) }, t('Resume')) : null) : null,
    ov.budgets && ov.budgets.enforced === false && (ov.budgets.unpriced || []).length ? h('a', { class: 'card setup', href: '#/settings', 'data-k': 'budgets' }, h('span', { class: 'mk' }, icon('alert', 16)), h('div', { class: 'grow' }, h('div', { class: 't', text: t('AI budgets are not enforced') }), h('div', { class: 'd', text: t('AI budgets are not enforced: Liquid has no prices for model {models}. Enter them in Settings → AI provider → Advanced and limits (ai.prices).', { models: ov.budgets.unpriced.map((m) => `"${m}"`).join(', ') }) })), h('span', { class: 'btn', text: t('Add prices') })) : null,
    // what pages reported in the last 7 days: the page's setup (CSP, Trusted Types, storage) stopping changes
    ov.environment && (ov.environment.items || []).length ? h(ov.environment.changeId ? 'a' : 'div', { class: 'card setup', 'data-k': 'env-overview', ...(ov.environment.changeId ? { href: `#/changes/${ov.environment.changeId}` } : {}) }, h('span', { class: 'mk' }, icon('shield', 16)), h('div', { class: 'grow' }, h('div', { class: 't', text: t('The page’s setup blocks some changes') }), h('div', { class: 'd', text: t('Browsers report: {what}. Not a fault in the changes, so they aren’t repaired; allow Liquid in the page’s Content-Security-Policy or Trusted Types settings.', { what: ov.environment.items.slice(0, 3).map((x) => x.message || x.directive || x.kind).join('; ') }) }))) : null,
    ov.aiProblem ? h('a', { class: 'card setup', href: '#/settings' }, h('span', { class: 'mk' }, icon('alert', 16)), h('div', { class: 'grow' }, h('div', { class: 't', text: t('Requests can’t run yet') }), h('div', { class: 'd', text: ov.aiProblem })), h('span', { class: 'btn', text: t('Set up AI') })) : null,
    h('div', { class: 'grid kpis' },
      kpi('People', ov.activeUsers, t('of {n}', { n: ov.users || 0 })),
      kpi('Live changes', (ov.byStatus && ov.byStatus.active) || 0),
      kpi('Kept this week', ov.keptWeek, ov.runsWeek ? fmt.pct(ov.keptWeek / ov.runsWeek) : null),
      kpi('Auto-repaired', ov.repairedWeek, ov.repairsWeek ? t('of {n}', { n: ov.repairsWeek }) : null)),
    h('div', { class: 'grid split' },
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: t('Requests') }), h('div', { class: 'legend', 'aria-hidden': 'true' }, h('span', null, h('i', { style: 'background:var(--s1)' }), t('Asked')), h('span', null, h('i', { style: 'background:var(--s2)' }), t('Kept'))), h('span', { class: 'sp' }), c.toggle), h('div', { class: 'card-b' }, c.el)),
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: needing.length ? t('Needs attention') : t('Recent') }), h('span', { class: 'sp' }), h('a', { class: 'btn ghost', href: needing.length ? '#/changes' : '#/runs', text: t('All') })),
        needing.length ? h('div', { class: 'list' }, needing.slice(0, 6).map((x) => h('a', { class: 'li', href: `#/changes/${x.id}` }, h('span', { class: `dot ${STATUS[x.status] ? STATUS[x.status][0] : ''}` }), h('div', { class: 'grow' }, h('div', { class: 't', text: x.title }), h('div', { class: 'd', text: x.userName || x.userId })), statusPill(x))))
          : ov.recent.length ? h('div', { class: 'list' }, ov.recent.slice(0, 7).map((r) => h('a', { class: 'li', href: `#/runs/${r.id}` }, runDot(r.status), h('div', { class: 'grow' }, h('div', { class: 't', text: r.kind === 'repair' ? t('Repair · {title}', { title: r.changeTitle || '' }) : r.prompt || r.changeTitle || '—' }), h('div', { class: 'd', text: r.userName || r.userId })), h('span', { class: 'when', text: ago(r.startedAt) }))))
            : h('div', { class: 'empty' }, h('span', { class: 'big', text: t('Quiet so far') }), t('Press Alt+L in your app to make the first change.')))));
}

async function openInsights() {
  const body = h('div', { class: 'db' }, h('p', { class: 'muted', text: t('Reading every request and kept change…') }));
  openDrawer(h('div', { class: 'dh' }, h('div', { style: 'flex:1' }, h('h2', { text: t('What people want') })), h('button', { class: 'icon-btn', 'aria-label': t('Close'), onclick: closeDrawer }, icon('close'))), body);
  try { const r = await job(await api('/v1/admin/insights', { method: 'POST', body: '{"async":true}' })); fill(body, markdown(r.text)); } catch (e) { fill(body, h('p', { class: 'muted', text: e.message })); }
}

// ---------- changes ----------
let filter = 'all';
// The changes loaded so far (the server pages them: nextAfter); "Load more" adds the next page, the filters count
// what is loaded. fromCache: redraw (a filter, the next page) without asking again.
let changePages = null;
async function viewChanges(fromCache) {
  if (!fromCache || !changePages || changePages.project !== state.project) { const r = await api('/v1/admin/changes'); changePages = { project: state.project, all: r.changes || [], next: r.nextAfter || null }; }
  const all = changePages.all;
  const F = { all: () => true, user: (c) => c.scope === 'user', global: (c) => c.scope === 'global', attention: (c) => ['broken', 'repairing', 'needs-attention'].includes(c.status), suggested: (c) => c.suggested };
  const list = all.filter(F[filter]);
  const seg = h('div', { class: 'seg', role: 'group' }, [['all', 'All'], ['user', 'Personal'], ['global', 'Everyone'], ['attention', 'Attention'], ['suggested', 'Suggested']].map(([id, label]) => h('button', { 'aria-pressed': String(filter === id), onclick: () => { filter = id; viewChanges(true); } }, t(label), h('span', { class: 'n', text: all.filter(F[id]).length }))));
  const more = changePages.next ? h('div', { class: 'more-row' }, h('button', { class: 'btn', 'data-k': 'more-changes', onclick: async (e) => {
    e.currentTarget.disabled = true;
    try { const r = await api(`/v1/admin/changes?after=${encodeURIComponent(changePages.next)}`); changePages.all = changePages.all.concat(r.changes || []); changePages.next = r.nextAfter || null; viewChanges(true); } catch (err) { toast(err.message); e.currentTarget.disabled = false; }
  } }, t('Load more'))) : null;
  page('Changes', [seg], list.length ? h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' },
    h('thead', null, h('tr', null, ['Change', 'Pages', 'Status', 'Updated'].map((x, i) => h('th', { class: i === 3 ? 'r' : '', text: t(x) })))),
    h('tbody', null, list.map((c) => h('tr', { class: `click${state.param === c.id ? ' sel' : ''}`, tabindex: '0', 'data-id': c.id, onclick: () => { location.hash = `#/changes/${c.id}`; }, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = `#/changes/${c.id}`; } } },
      h('td', null, h('div', { class: 'ttl', text: c.title }), h('div', { class: 'sub', text: c.scope === 'global' ? t('Everyone') : c.userName || c.userId })),
      h('td', null, (c.version ? c.version.routes : []).slice(0, 2).map((r) => h('span', { class: 'tag', style: 'margin-right:4px', text: r }))),
      h('td', null, statusPill(c)),
      h('td', { class: 'r faint num', text: ago(c.updatedAt) })))))) : h('div', { class: 'card empty' }, h('span', { class: 'big', text: filter === 'all' ? t('No changes yet') : t('Nothing here') }), filter === 'all' ? t('Kept changes appear here.') : ''), more);
  if (state.param) openChange(state.param);
}

async function openChange(id, tab = 'overview') {
  let d;
  try { d = await api(`/v1/admin/changes/${encodeURIComponent(id)}`); } catch (e) { toast(e.message); return; }
  for (const k of ['health', 'runs', 'fnRuns', 'promotions']) d[k] = rowsOf(d[k]);
  const c = d.change;
  const act = async (label, fn) => { try { await fn(); toast(label); await openChange(id, tab); viewChanges(); refreshOverview(); } catch (e) { toast(e.message); } };
  const tool = (name, label, fn, cls = '') => h('button', { class: `icon-btn ${cls}`, title: t(label), 'aria-label': t(label), 'data-k': name, onclick: fn }, icon(name, 17));
  let confirmDelete = false;
  const delBtn = tool('trash', 'Delete', async () => { if (!confirmDelete) { confirmDelete = true; delBtn.title = t('Click again to delete'); delBtn.style.color = 'var(--bad)'; toast('Click again to delete'); return; } await act('Deleted', () => api(`/v1/admin/changes/${id}`, { method: 'DELETE' })); closeDrawer(); }, 'danger');
  const body = h('div', { class: 'db', role: 'tabpanel', 'aria-labelledby': `tab-${tab}` });
  const tabs = [['overview', 'Overview'], ['code', 'Code'], ['health', 'Health'], ['activity', 'Activity']];
  // Arrow keys move between the tabs (one tab stop), as in every tab list.
  const tabBar = h('div', { class: 'tabs', role: 'tablist', 'aria-label': t('Change details') }, tabs.map(([k, label], i) => h('button', { role: 'tab', id: `tab-${k}`, 'data-k': `tab-${k}`, 'aria-selected': String(k === tab), tabindex: k === tab ? '0' : '-1', onclick: () => openChange(id, k), onkeydown: (e) => { const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null; if (j == null) return; e.preventDefault(); const next = tabs[(j + tabs.length) % tabs.length][0]; openChange(id, next).then(() => { const b = drawer.querySelector(`#tab-${next}`); if (b) b.focus(); }); } }, t(label))));
  const promoteBox = h('div');
  if (tab === 'overview') {
    fill(body,
      c.intent ? h('div', null, h('h3', { text: t('Asked for') }), h('div', { class: 'quote', text: c.intent })) : null,
      c.summary ? h('p', { class: 'muted', style: 'margin:0', text: c.summary }) : null,
      h('dl', { class: 'kv' }, h('dt', { text: t('Pages') }), h('dd', null, (c.version ? c.version.routes : []).map((r) => h('span', { class: 'tag', style: 'margin-right:4px', text: r }))),
        h('dt', { text: t('Version') }), h('dd', { text: `v${c.version ? c.version.version : 1} · ${t('{n} versions in all', { n: d.versions.length })}` }),
        d.schedules.length ? h('dt', { text: t('Schedule') }) : null, d.schedules.length ? h('dd', { text: d.schedules.map((x) => t('{name} · {pattern} · next {when}', { name: x.name, pattern: x.pattern, when: x.next ? fmt.dateTime(x.next) : '—' })).join(', ') }) : null,
        h('dt', { text: t('Store') }), h('dd', { text: t('{n} saved values', { n: d.storeKeys }) }),
        d.globalCopies.length ? h('dt', { text: t('For everyone') }) : null, d.globalCopies.length ? h('dd', null, d.globalCopies.map((g) => h('a', { href: `#/changes/${g.id}`, text: g.title }))) : null),
      c.pending ? h('p', { class: 'note' }, t('Waiting for {n} approvals', { n: Math.max(1, (Number(c.pending.approvalsNeeded) || 1) - (c.pending.approvals || []).length) }), ' · ', h('a', { href: '#/approvals', text: t('Approvals') })) : null,
      c.scope === 'global' && can('write') ? rolloutBox(c, id) : null,
      promoteBox,
      d.promotions.length ? h('div', null, h('h3', { text: t('Promotions') }), h('div', { class: 'list', style: 'padding:0' }, d.promotions.map((p) => h('div', { class: 'li click', onclick: () => followPromotion(p.id, promoteBox) }, runDot(p.status === 'ready' ? 'kept' : p.status === 'error' ? 'error' : 'running'), h('div', { class: 'grow' }, h('div', { class: 't mono', text: p.branch }), h('div', { class: 'd', text: p.error || p.diffstat?.split('\n').pop() || '' })), h('span', { class: 'when', text: ago(p.createdAt) }))))) : null);
  } else if (tab === 'code') {
    let sel = d.versions[0] ? d.versions[0].version : null;
    const box = h('div', { style: 'display:flex;flex-direction:column;gap:14px' });
    const render = () => {
      const v = d.versions.find((x) => x.version === sel); if (!v) { fill(box, h('p', { class: 'muted', text: t('No versions.') })); return; }
      fill(box,
        h('div', { style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' }, h('div', { class: 'seg' }, d.versions.slice(0, 8).map((x) => h('button', { 'aria-pressed': String(x.version === sel), onclick: () => { sel = x.version; render(); } }, `v${x.version}`))), h('span', { class: 'faint', style: 'font-size:12.5px', text: `${t(v.reason || 'edit')} · ${ago(v.createdAt)}${v.verified ? ` · ${t('tested')}` : ''}` })),
        // A version that isn't the one running (a repair waiting for review, or an older one): use it from here.
        c.version && v.version !== c.version.version ? h('div', { class: 'note', style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap' },
          h('span', { class: 'grow', text: v.version > c.version.version ? `v${v.version} is not running yet${/repaired/.test(v.reason || '') ? ': Liquid repaired this change after an app update and it waits for you' : ''}. ${c.scope === 'global' ? 'Everyone runs' : 'This person runs'} v${c.version.version}.` : `v${v.version} is an earlier version; v${c.version.version} is running.` }),
          h('button', { class: 'btn pri', onclick: () => act(`Using v${v.version}`, () => api(`/v1/admin/changes/${id}/activate`, { method: 'POST', body: JSON.stringify({ version: v.version }) })) }, t('Use v{version}', { version: v.version }))) : null,
        v.css ? h('div', null, h('h3', { text: t('CSS') }), code(v.css)) : null,
        v.js ? h('div', null, h('h3', { text: t('JavaScript') }), code(v.js)) : null,
        (v.server || []).map((f) => h('div', null, h('h3', { text: f.schedule ? t('Server · {name} · {schedule}', { name: f.name, schedule: f.schedule }) : t('Server · {name}', { name: f.name }) }), code(f.code))),
        v.anchors.length ? h('div', null, h('h3', { text: t('Depends on') }), h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, v.anchors.map((a) => h('span', { class: 'tag', title: a.description || '', text: a.text ? `${a.selector} “${a.text}”` : a.selector })))) : null);
    };
    render(); fill(body, box);
  } else if (tab === 'health') {
    // The page refused something Liquid needs (Trusted Types, Content-Security-Policy, blocked storage): reported by
    // browsers as `environment`, never the change's fault, never repaired. Said once above the reports.
    const envOf = (x) => (x.details && Array.isArray(x.details.environment) ? x.details.environment : Array.isArray(x.environment) ? x.environment : []);
    const envText = (e) => (typeof e === 'string' ? e : (e && (e.message || e.kind)) || '');
    const envAll = []; for (const x of d.health) for (const e of envOf(x)) { const m = envText(e); if (m && !envAll.includes(m)) envAll.push(m); }
    // Another script on the page keeps writing over what the change wrote (health details overridden /
    // overriddenSelectors): not the change's fault either, so it isn't repaired; said once, with the elements.
    const overOf = (x) => { const dt = x.details || {}; const sel = Array.isArray(dt.overriddenSelectors) ? dt.overriddenSelectors : dt.overridden && dt.selector ? [dt.selector] : []; return dt.overridden || sel.length ? (sel.length ? sel : ['']) : []; };
    const overAll = []; for (const x of d.health) for (const sel of overOf(x)) if (!overAll.includes(sel)) overAll.push(sel);
    const overNote = overAll.length ? h('div', { class: 'note', 'data-k': 'overridden', role: 'note' }, h('b', { text: t('Another script on the page keeps changing this') }), ' ', overAll.some(Boolean) ? t('Something else on the page keeps changing {what} back after the change writes it, so the change stops fighting it. Look for the app’s own code that updates these elements.', { what: overAll.filter(Boolean).slice(0, 4).join(', ') }) : t('Something else on the page keeps changing what the change writes, so the change stops fighting it. Look for the app’s own code that updates those elements.')) : null;
    const envNote = envAll.length ? h('div', { class: 'note env-note', 'data-k': 'environment', role: 'note' }, h('b', { text: t('The page’s setup blocked something') }), ' ', t('Browsers reported these (not a fault in the change, so it isn’t repaired): {notes}. Allow it in the page’s Content-Security-Policy or Trusted Types settings, or see the troubleshooting guide.', { notes: envAll.slice(0, 3).join('; ') })) : null;
    fill(body, envNote, overNote, d.health.length ? h('ul', { class: 'timeline' }, d.health.slice(0, 30).map((x) => h('li', null, h('span', { class: 'when', text: ago(x.at) }), h('span', { class: `dot ${x.status === 'ok' ? 'ok' : x.status === 'crashed' ? 'bad' : 'warn'}` }), h('span', null, `${t(x.status)} · v${x.version}`, h('span', { class: 'faint', text: `${x.details && x.details.missing && x.details.missing.length ? ` · ${t('missing {what}', { what: x.details.missing.map((m) => m.text ? `“${m.text}”` : m.selector).join(', ') })}` : ''}${x.details && x.details.errors && x.details.errors.length ? ` · ${x.details.errors[0].message}` : ''}${envOf(x).length ? ` · ${t('page setup: {what}', { what: envText(envOf(x)[0]) })}` : ''}${overOf(x).length ? ` · ${overOf(x).filter(Boolean).length ? t('another script keeps changing {what}', { what: overOf(x).filter(Boolean).join(', ') }) : t('another script keeps changing it')}` : ''} · ${safePath(x.url)}` })))))
      : h('div', { class: 'empty', text: t('No health reports yet.') }));
  } else {
    fill(body,
      d.runs.length ? h('div', null, h('h3', { text: t('Agent runs') }), h('ul', { class: 'timeline' }, d.runs.map((r) => h('li', null, h('span', { class: 'when', text: ago(r.startedAt) }), runDot(r.status), h('span', null, h('a', { href: `#/runs/${r.id}`, text: r.kind === 'repair' ? t('Repair') : r.prompt || t('Request') }), h('span', { class: 'faint', text: ` · ${t(RUN[r.status] ? RUN[r.status][1] : r.status)}${r.costUsd ? ` · ${usd(r.costUsd)}` : ''}` })))))) : null,
      d.fnRuns.length ? h('div', null, h('h3', { text: t('Server function runs') }), h('ul', { class: 'timeline' }, d.fnRuns.slice(0, 15).map((f) => h('li', null, h('span', { class: 'when', text: ago(f.at) }), h('span', { class: `dot ${f.status === 'ok' ? 'ok' : 'bad'}` }), h('span', null, `${f.name} · ${t(f.trigger)} · ${fmt.ms(f.ms)}`, f.error ? h('span', { class: 'faint', text: ` · ${f.error}` }) : null))))) : null,
      !d.runs.length && !d.fnRuns.length ? h('div', { class: 'empty', text: t('No activity yet.') }) : null);
  }
  openDrawer(
    h('div', { class: 'dh' }, h('div', { style: 'flex:1;min-width:0' }, h('h2', { text: c.title }), h('div', { class: 'meta' }, statusPill(c), h('span', { text: c.scope === 'global' ? t('Everyone') : c.userName || c.userId }), h('span', { text: `· ${ago(c.createdAt)}` }))), h('button', { class: 'icon-btn', 'aria-label': t('Close'), onclick: closeDrawer }, icon('close'))),
    h('div', { class: 'dtools' },
      // (a change already applied for everyone has its copy listed under "For everyone": no second one, N3)
      c.scope === 'user' && !(d.globalCopies || []).length && can('write') ? publishButton(c, id, () => openChange(id, tab)) : null,
      !can('promote') ? null : h('button', { class: 'btn', style: 'margin-inline-start:6px', 'data-k': 'promote', onclick: async (e) => { e.currentTarget.disabled = true; try { const r = await api(`/v1/admin/changes/${id}/promote`, { method: 'POST', body: '{}' }); toast(t('Building on {branch}', { branch: r.branch })); if (tab !== 'overview') await openChange(id, 'overview'); followPromotion(r.id, drawer.querySelector('[data-promote]') || promoteBox); } catch (err) { toast(err.message); e.currentTarget.disabled = false; } } }, icon('branch', 15), t('Promote to code')),
      h('span', { class: 'sp' }),
      !can('write') ? null : tool('wrench', 'Repair now', () => act('Repair started', () => api(`/v1/admin/changes/${id}/repair`, { method: 'POST', body: '{}' }))),
      !can('write') ? null : tool('power', c.enabled ? 'Turn off' : 'Turn on', () => act(c.enabled ? 'Turned off' : 'Turned on', () => api(`/v1/admin/changes/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !c.enabled }) }))),
      can('write') ? delBtn : null),
    tabBar, body);
  promoteBox.setAttribute('data-promote', '');
}

// "Apply for everyone": the first press says what will happen (the Code tab shows what it does), the second applies;
// with approvals required (policy.everyone.approvals) the answer is a request that waits for other owners.
function publishButton(c, id, reopen) {
  let armed = false;
  const label = h('span', { text: t('Apply for everyone') });
  const btn = h('button', { class: 'btn pri', 'data-k': 'global', onclick: async () => {
    if (!armed) { armed = true; label.textContent = t('Everyone gets it: apply?'); btn.setAttribute('aria-describedby', 'publish-note'); toast('Press again to apply it for everyone. The Code tab shows what it does.'); return; }
    btn.disabled = true;
    try {
      const r = await api(`/v1/admin/changes/${encodeURIComponent(id)}/global`, { method: 'POST', body: '{}' });
      toast(r && r.pending ? t('Waiting for {n} approvals', { n: Math.max(1, (Number(r.approvalsNeeded) || 1) - ((r.approvals || []).length)) }) : r && r.existing ? 'It was already applied for everyone' : 'Applied for everyone');
      await reopen(); viewChanges(); refreshOverview();
    } catch (e) { toast(e.message); btn.disabled = false; }
  } }, icon('globe', 15), label);
  return btn;
}

// Who gets a change for everyone: a share of people or organisations (a stable choice, so a person keeps what they
// had while it ramps up) and, optionally, only some organisations. PATCH { audience }; 100% and no list is everyone.
function rolloutBox(c, id) {
  const au = c.audience && typeof c.audience === 'object' ? c.audience : {};
  const start = au.percent == null ? 100 : Number(au.percent);
  const startBy = au.by || 'person'; const startTenants = (au.tenants || []).join(', ');
  const pct = h('input', { type: 'range', class: 'range', id: 'ro-pct', min: 0, max: 100, step: 1, value: start, 'aria-label': t('Share who get it') });
  const out = h('output', { class: 'num ro-val', for: 'ro-pct', text: fmt.pct(start / 100) });
  pct.addEventListener('input', () => { out.textContent = fmt.pct(Number(pct.value) / 100); });
  const by = h('select', { class: 'in', 'aria-label': t('Counted by') }, [['tenant', 'By organisation'], ['person', 'By person']].map(([v, label]) => { const o = h('option', { value: v, text: t(label) }); if (startBy === v) o.selected = true; return o; }));
  const tenants = h('input', { class: 'in', value: startTenants, placeholder: t('All organisations'), 'aria-label': t('Only these organisations (comma-separated)'), spellcheck: 'false' });
  const save = h('button', { class: 'btn', 'data-k': 'rollout', onclick: async () => {
    // The audience as it is, with only what was changed here: a share or "counted by" left alone stays exactly as it
    // was (rules and dates set through the API too). A full share drops the share; nothing left means everyone.
    const audience = { ...au };
    const percent = Number(pct.value);
    if (percent !== start) { if (percent >= 100) delete audience.percent; else audience.percent = percent; }
    if (by.value !== startBy) audience.by = by.value;
    if (audience.percent == null) delete audience.by;
    if (tenants.value.trim() !== startTenants) { const list = tenants.value.split(',').map((x) => x.trim()).filter(Boolean); if (list.length) audience.tenants = list; else delete audience.tenants; }
    if (JSON.stringify(audience) === JSON.stringify(au)) { toast('Nothing changed'); return; }
    save.disabled = true;
    try { const r = await api(`/v1/admin/changes/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ audience: Object.keys(audience).length ? audience : null }) }); toast(r && r.unchanged ? 'Nothing changed' : r && r.pending ? t('Waiting for {n} approvals', { n: Math.max(1, Number(r.approvalsNeeded) || 1) }) : 'Rollout saved'); await openChange(id, 'overview'); } catch (e) { toast(e.message); save.disabled = false; }
  } }, t('Save'));
  const extra = au.rules || au.from || au.until ? h('p', { class: 'hint', text: t('Also limited by rules or dates set through the API; they are kept.') }) : null;
  return h('div', { class: 'rollout' }, h('h3', { text: t('Who gets it') }),
    h('div', { class: 'ro-row' }, pct, out, by),
    h('label', { class: 'field' }, h('span', { class: 'lbl', text: t('Only these organisations') }), tenants),
    extra, h('div', { class: 'ro-foot' }, save));
}

async function followPromotion(pid, box) {
  const render = (p) => fill(box, h('div', { class: 'card', style: 'box-shadow:var(--ring)' },
    h('div', { class: 'card-h' }, h('h2', { class: 'mono', text: p.branch }), h('span', { class: 'sp' }), runPill(p.status === 'ready' ? 'kept' : p.status === 'error' ? 'error' : 'running')),
    h('div', { class: 'card-b', style: 'display:flex;flex-direction:column;gap:10px' },
      p.status === 'running' ? h('ul', { class: 'timeline' }, (p.events || []).filter((e) => e.type === 'step').slice(-6).map((e) => h('li', null, h('span', { class: 'when', text: ago(e.at) }), h('span', { class: 'dot info' }), h('span', null, serverLabel(e.data), e.data.detail ? h('span', { class: 'faint mono', text: ` ${e.data.detail}` }) : null)))) : null,
      p.error ? h('p', { class: 'muted', style: 'margin:0', text: p.error }) : null,
      p.summary ? h('p', { class: 'muted', style: 'margin:0', text: p.summary }) : null,
      p.prUrl ? h('a', { class: 'btn pri', href: p.prUrl, target: '_blank', rel: 'noopener', style: 'align-self:flex-start' }, icon('external', 15), h('span', { text: t('Open the pull request') })) : null,
      p.status === 'ready' ? h('div', { class: 'snip' }, code(`git switch ${p.branch}`, 'text'), h('button', { class: 'btn', onclick: () => { navigator.clipboard.writeText(`git switch ${p.branch}`); toast('Copied'); } }, icon('copy', 15))) : null,
      p.patch ? h('details', null, h('summary', { class: 'faint', style: 'cursor:pointer;font-size:13px', text: p.diffstat ? p.diffstat.split('\n').pop().trim() : 'Diff' }), h('div', { style: 'margin-top:10px' }, code(p.patch, 'diff'))) : null)));
  const poll = async () => { const p = await api(`/v1/admin/promotions/${pid}`); render(p); if (p.status === 'running' && box.isConnected) setTimeout(poll, 2000); };
  poll().catch((e) => toast(e.message));
}

// ---------- approvals ----------
// Changes for everyone waiting for other owners (policy.everyone.approvals): what they do compared with what everyone
// runs now, approved or rejected here. The person who asked can't approve their own request.
async function viewApprovals() {
  const { approvals = [] } = await api('/v1/admin/approvals');
  state.pendingCount = approvals.length; renderRail();
  page('Approvals', [], approvals.length ? h('div', { class: 'grid' }, approvals.map(approvalCard))
    : h('div', { class: 'card empty' }, h('span', { class: 'big', text: t('Nothing waiting') }), t('With policy.everyone.approvals set, changes for everyone wait here for another owner.')));
}
// Approved, but applying it failed (409 apply-failed): the request waits again and an approver retries by approving
// again. The server marks it (applyFailed); what this page saw is kept too.
const applyFailures = new Map();
function approvalCard(a) {
  const id = a.changeId; const got = (a.approvals || []).length; const need = Math.max(1, Number(a.approvalsNeeded) || 1);
  const failedApply = a.applyFailed || applyFailures.get(id) || null;
  // approved and being applied (state 'applying'): approving again applies it again
  const applying = a.state === 'applying';
  const mine = !!state.me && a.requestedBy === state.me;
  const approved = !!state.me && (a.approvals || []).includes(state.me) && !failedApply && !applying;
  const why = !can('write') ? t('Your role can see approvals but not decide them.') : mine ? t('You asked for this, so another owner has to approve it.') : approved ? t('You approved this. It is waiting for {n} more.', { n: Math.max(0, need - got) }) : '';
  const diffs = h('div', { class: 'diffs' }, h('p', { class: 'muted', text: t('Loading the code…') }));
  compareCode(a, diffs);
  const reason = h('input', { class: 'in', placeholder: t('Reason (optional)'), 'aria-label': t('Reason for rejecting'), disabled: !!why });
  const decide = async (verb, btn) => {
    btn.disabled = true;
    try {
      // approvalId names exactly the request shown (version too, for servers from before approval ids)
      const which = { ...(a.approvalId ? { approvalId: a.approvalId } : {}), version: a.version };
      const r = await api(`/v1/admin/changes/${encodeURIComponent(id)}/${verb}`, { method: 'POST', body: JSON.stringify(verb === 'reject' ? { ...which, reason: reason.value.trim() || undefined } : which) });
      toast(r && r.already ? (verb === 'reject' ? 'You had already rejected this' : 'You had already approved this') : verb === 'reject' ? 'Rejected' : r && r.applied ? 'Approved. Everyone gets it now.' : t('Approved. Waiting for {n} more.', { n: Math.max(1, (Number(r && r.approvalsNeeded) || need) - ((r && r.approvals) || []).length) }));
      viewApprovals(); refreshOverview();
    } catch (e) {
      // replaced since it was shown (another version or audience): nothing was decided; show what waits now
      if (e.code === 'approval-changed') { toast('This request changed since you opened it'); viewApprovals(); refreshOverview().catch(() => {}); return; }
      if (e.code === 'apply-failed') {
        const why = (/could not be applied: ([\s\S]*?)\. Approve again/.exec(e.message) || [])[1] || e.message;
        applyFailures.set(id, why);
        toast(t('Approved, but applying it failed: {error}. Approve again to retry.', { error: why })); viewApprovals(); refreshOverview().catch(() => {}); return;
      }
      if (e.code === 'approval-decided') { toast('This request was already decided'); viewApprovals(); refreshOverview().catch(() => {}); return; }
      toast(e.message); btn.disabled = false;
    }
  };
  const au = a.audience;
  return h('section', { class: 'card approval', 'data-id': id, 'aria-labelledby': `ap-${id}` },
    h('div', { class: 'card-h' }, h('h2', { id: `ap-${id}`, text: a.title || id }), h('span', { class: 'pill info', text: a.kind === 'version' ? t('New version v{version}', { version: a.version }) : t('For everyone') }), h('span', { class: 'sp' }),
      failedApply ? h('span', { class: 'pill bad', 'data-k': 'apply-failed', text: t('Applying failed') }) : applying ? h('span', { class: 'pill info', 'data-k': 'applying', text: t('Being applied') }) : null,
      h('span', { class: 'faint', text: t('{k} of {n} approvals', { k: got, n: need }) })),
    h('div', { class: 'card-b' },
      h('p', { class: 'muted ap-meta', text: t('Asked by {who} · {when}', { who: a.requestedBy || '—', when: ago(a.requestedAt) }) }),
      au ? h('p', { class: 'muted ap-meta', text: t('Audience: {audience}', { audience: audienceText(au) }) }) : null,
      diffs,
      failedApply ? h('p', { class: 'note bad-note', role: 'note', text: t('Approved, but applying it failed: {error}. Approve again to retry.', { error: failedApply }) }) : null,
      why ? h('p', { class: 'note', id: `why-${id}`, text: why }) : null,
      h('div', { class: 'ap-acts' }, reason,
        h('button', { class: 'btn', 'data-k': `reject-${id}`, disabled: !!why, 'aria-describedby': why ? `why-${id}` : null, onclick: (e) => decide('reject', e.currentTarget) }, icon('ban', 15), t('Reject')),
        h('button', { class: 'btn pri', 'data-k': `approve-${id}`, disabled: !!why, 'aria-describedby': why ? `why-${id}` : null, onclick: (e) => decide('approve', e.currentTarget) }, icon('check', 15), t(failedApply || applying ? 'Approve again' : 'Approve')))));
}
const audienceText = (au) => [au.percent != null ? t('{share} of {unit}', { share: fmt.pct(Number(au.percent) / 100), unit: t(au.by === 'person' ? 'people' : 'organisations') }) : null, (au.tenants || []).length ? au.tenants.join(', ') : null, au.from ? t('from {when}', { when: fmt.dateTime(au.from) }) : null, au.until ? t('until {when}', { when: fmt.dateTime(au.until) }) : null, (au.rules || []).length ? t('with rules') : null].filter(Boolean).join(' · ') || t('everyone');
// The requested code next to what everyone runs now (nothing, for a change that is new for everyone).
async function compareCode(a, box) {
  // the server sends what runs now (current); an older server doesn't, so the change is asked for
  let now = a.current || null;
  if (a.kind === 'version' && a.current === undefined) { try { const d = await api(`/v1/admin/changes/${encodeURIComponent(a.changeId)}`); now = d.change && d.change.version; } catch (_) {} }
  const next = a.code || {};
  const fns = Array.from(new Set([...((now && now.server) || []), ...(next.server || [])].map((f) => f.name)));
  const fn = (list, name) => ((list || []).find((f) => f.name === name) || {}).code || '';
  const part = (label, before, after) => {
    if (!before && !after) return null;
    const lines = lineDiff(before || '', after || '');
    const changed = lines.some((l) => l[0] !== ' ');
    return h('div', null, h('h3', { text: label }), changed ? code(lines.join('\n'), 'diff') : h('p', { class: 'muted', style: 'margin:0', text: t('No change') }));
  };
  fill(box,
    h('p', { class: 'muted', style: 'margin:0', text: now ? (now.version ? t('Compared with v{version}, which everyone runs now.', { version: now.version }) : t('Compared with what everyone runs now.')) : t('New for everyone: all of it is added.') }),
    part(t('Pages'), now ? (now.routes || []).join('\n') : '', (next.routes || []).join('\n')),
    part('CSS', now && now.css, next.css),
    part('JavaScript', now && now.js, next.js),
    fns.map((name) => part(t('Server · {name}', { name }), fn(now && now.server, name), fn(next.server, name))));
}
// A line diff (longest common subsequence): "  same", "- removed", "+ added".
function lineDiff(before, after) {
  const A = before ? before.split('\n') : []; const B = after ? after.split('\n') : [];
  if (A.length * B.length > 250000) return [...A.map((l) => `- ${l}`), ...B.map((l) => `+ ${l}`)];
  const L = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let i = 0; let j = 0;
  while (i < A.length && j < B.length) { if (A[i] === B[j]) { out.push(`  ${A[i]}`); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) out.push(`- ${A[i++]}`); else out.push(`+ ${B[j++]}`); }
  while (i < A.length) out.push(`- ${A[i++]}`);
  while (j < B.length) out.push(`+ ${B[j++]}`);
  return out;
}

// ---------- audit log ----------
// Every owner and admin action, newest first, a page at a time; exported whole as CSV (cells that a spreadsheet would
// run as a formula are made plain text) or JSON.
// Admins and auditors (a token or an admin role, not limited to some projects) can read every project's log at once.
let auditAll = false;
async function viewAudit() {
  const rows = h('tbody'); let next = null; let shown = 0;
  const scope = () => (auditAll ? '&project=*' : '');
  const rowOf = (e) => auditRow(auditAll && e.project ? { ...e, target: `${e.project} · ${e.target || ''}` } : e);
  const count = h('span', { class: 'faint', 'aria-live': 'polite' });
  const more = h('button', { class: 'btn', 'data-k': 'older', hidden: true, onclick: () => load() }, t('Load older'));
  const load = async () => {
    more.disabled = true;
    try {
      let r;
      try { r = await api(`/v1/admin/audit?limit=100${scope()}${next ? `&before=${encodeURIComponent(next)}` : ''}`); }
      catch (e) { if (auditAll && e.status === 403) { auditAll = false; state.projectsLimited = true; toast(e.message); viewAudit(); return; } throw e; }
      rows.append(...(r.entries || []).map(rowOf)); shown += (r.entries || []).length;
      next = r.nextBefore || null; more.hidden = !next; count.textContent = t('{n} entries', { n: shown });
    } catch (e) { toast(e.message); }
    more.disabled = false;
  };
  const LIMIT = 500000; // in this browser's memory; past it, page through GET /v1/admin/audit
  const exportAll = async (kind, btn) => {
    btn.disabled = true;
    try {
      const all = []; let before = null;
      do {
        const r = await api(`/v1/admin/audit?limit=1000${scope()}${before ? `&before=${encodeURIComponent(before)}` : ''}`); all.push(...(r.entries || [])); before = r.nextBefore || null;
        if (before) count.textContent = t('Exporting… {n} entries', { n: all.length });
      } while (before && all.length < LIMIT);
      const stamp = new Date().toISOString().slice(0, 10);
      download(`liquid-audit-${auditAll ? 'all-projects' : state.project || 'project'}-${stamp}.${kind}`, kind === 'csv' ? auditCsv(all) : JSON.stringify(all, null, 2), kind === 'csv' ? 'text/csv' : 'application/json');
      if (before) toast(t('Exported the newest {n} entries; older ones are in GET /v1/admin/audit', { n: all.length }));
    } catch (e) { toast(e.message); }
    count.textContent = t('{n} entries', { n: shown });
    btn.disabled = false;
  };
  const canAll = ['admin', 'auditor'].includes(state.role) && !(state.viaSession && !state.sessionRole) && !state.projectsLimited;
  const allBox = canAll ? h('label', { class: 'inrow faint', style: 'font-size:12.5px;gap:6px' }, h('input', { type: 'checkbox', 'data-k': 'audit-all', checked: auditAll, onchange: (e) => { auditAll = e.target.checked; viewAudit(); } }), t('All projects')) : null;
  page('Audit log', [allBox, count,
    h('button', { class: 'btn', 'data-k': 'export-csv', onclick: (e) => exportAll('csv', e.currentTarget) }, icon('download', 15), t('CSV')),
    h('button', { class: 'btn', 'data-k': 'export-json', onclick: (e) => exportAll('json', e.currentTarget) }, icon('download', 15), t('JSON'))],
    h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl audit' },
      h('thead', null, h('tr', null, ['When', 'Who', 'Action', 'What', 'Details'].map((x) => h('th', { text: t(x) })))), rows)),
    h('div', { class: 'more-row' }, more));
  await load();
}
const auditRow = (e) => h('tr', null,
  h('td', { class: 'faint num', text: e.at ? fmt.dateTime(e.at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—' }),
  h('td', { text: e.by || '—' }), h('td', { text: t(e.action || '') }), h('td', { class: 'mono', text: e.target || '' }),
  h('td', { class: 'mono faint audit-d', text: e.detail && Object.keys(e.detail).length ? JSON.stringify(e.detail) : '' }));
// A cell a spreadsheet would read as a formula (= + - @, tab, carriage return) is prefixed with ' so it stays text.
const csvCell = (v) => { let x = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return `"${x.replace(/"/g, '""')}"`; };
const auditCsv = (all) => [['time', 'by', 'action', 'target', 'tenant', 'detail'].map(csvCell).join(','), ...all.map((e) => [e.at ? new Date(e.at).toISOString() : '', e.by, e.action, e.target, e.tenant, e.detail && Object.keys(e.detail).length ? e.detail : ''].map(csvCell).join(','))].join('\r\n') + '\r\n';
function download(name, text, type) { const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name }); document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }

// ---------- requests ----------
async function viewRequests() {
  const first = await api('/v1/admin/requests');
  const requests = rowsOf(first.requests);
  const requestRow = (q) => h('tr', null, h('td', null, h('div', { class: 'ttl', style: 'font-weight:450', text: q.text }), q.url ? h('div', { class: 'sub', text: safePath(q.url) }) : null), h('td', { class: 'muted', text: q.userName || q.userId || '—' }), h('td', { class: 'faint num', text: ago(q.createdAt) }),
      h('td', null, h('select', { class: 'inline', 'aria-label': t('Status'), disabled: !can('write'), onchange: async (e) => { try { await api(`/v1/admin/requests/${q.id}`, { method: 'PATCH', body: JSON.stringify({ status: e.target.value }) }); toast('Updated'); refreshOverview(); } catch (err) { toast(err.message); } } }, ['open', 'suggested', 'planned', 'done', 'declined'].map((st) => { const o = h('option', { value: st, text: t(st[0].toUpperCase() + st.slice(1)) }); if (st === q.status) o.selected = true; return o; }))));
  const body = h('tbody', null, requests.map(requestRow));
  page('Requests', [], requests.length ? [h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Request', 'From', 'Sent', 'Status'].map((x, i) => h('th', null, i === 2 ? h('span', { class: 'sr', text: t(x) }) : t(x))))), body)),
    moreButton('/v1/admin/requests', 'requests', first.nextAfter, (rows) => body.append(...rows.map(requestRow)))]
    : h('div', { class: 'card empty' }, h('span', { class: 'big', text: t('No requests') }), t('Things people need from you land here.')));
}

// ---------- functions ----------
async function viewFunctions() {
  const [data, outbox] = await Promise.all([api('/v1/admin/functions'), api('/v1/admin/outbox')]);
  data.recent = rowsOf(data.recent); outbox.emails = rowsOf(outbox.emails);
  const fnRow = (f) => h('div', { class: 'li' }, h('span', { class: `dot ${f.status === 'ok' ? 'ok' : 'bad'}` }), h('div', { class: 'grow' }, h('div', { class: 't mono', text: f.name }), h('div', { class: 'd', text: `${t(f.trigger)} · ${fmt.ms(f.ms)}${f.error ? ` · ${f.error}` : ''}` })), h('span', { class: 'when', text: ago(f.at) }));
  const mailRow = (e) => h('div', { class: 'li' }, h('span', { class: `dot ${e.status === 'sent' ? 'ok' : e.status === 'failed' ? 'bad' : ''}` }), h('div', { class: 'grow' }, h('div', { class: 't', text: e.subject }), h('div', { class: 'd', text: e.to })), h('span', { class: 'when', text: ago(e.createdAt) }));
  const fnList = h('div', { class: 'list' }, data.recent.map(fnRow)); const mailList = h('div', { class: 'list' }, outbox.emails.map(mailRow));
  const result = h('div');
  page('Functions', [],
    data.functions.length ? h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Function', 'Change', 'Schedule', 'Next', 'Run'].map((x, i) => h('th', null, i === 4 ? h('span', { class: 'sr', text: t(x) }) : t(x))))),
      h('tbody', null, data.functions.map((f) => { const sch = data.schedules.find((x) => x.changeId === f.changeId && x.name === f.name); return h('tr', null, h('td', null, h('div', { class: 'ttl mono', text: f.name }), h('div', { class: 'sub', text: f.scope === 'global' ? t('Everyone') : f.userId })), h('td', null, h('a', { href: `#/changes/${f.changeId}`, text: f.changeTitle })), h('td', null, f.schedule ? h('span', { class: 'tag', text: f.schedule }) : h('span', { class: 'faint', text: t('On demand') })), h('td', { class: 'faint num', text: sch && sch.next ? fmt.dateTime(sch.next, { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '—' }),
        h('td', { class: 'r' }, !can('write') ? null : h('button', { class: 'icon-btn', title: t('Run now'), 'aria-label': t('Run {name} now', { name: f.name }), onclick: async (e) => { const btn = e.currentTarget; btn.disabled = true; try { const r = await api('/v1/admin/functions/run', { method: 'POST', body: JSON.stringify({ changeId: f.changeId, name: f.name }) }); fill(result, h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'card-h' }, h('h2', { class: 'mono', text: f.name }), h('span', { class: 'sp' }), h('span', { class: `pill ${r.ok ? 'ok' : 'bad'}`, text: `${t(r.ok ? 'ok' : 'failed')} · ${fmt.ms(r.ms)}` })), h('div', { class: 'card-b', style: 'display:flex;flex-direction:column;gap:8px' }, code(JSON.stringify(r.ok ? r.result : r.error, null, 2)), r.logs && r.logs.length ? code(r.logs.map((l) => `${l.level}: ${l.text}`).join('\n'), 'text') : null))); } catch (err) { toast(err.message); } btn.disabled = false; } }, icon('play', 15)))); }))))
      : h('div', { class: 'card empty' }, h('span', { class: 'big', text: t('No server functions') }), t('Try “email me pending orders every morning”.')),
    result,
    h('div', { class: 'grid split', style: 'margin-top:12px' },
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: t('Runs') })), data.recent.length ? [fnList, moreButton('/v1/admin/functions', 'recent', data.nextAfter, (rows) => fnList.append(...rows.map(fnRow)))] : h('div', { class: 'empty', text: t('Nothing has run yet.') })),
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: t('Outbox') })), outbox.emails.length ? [mailList, moreButton('/v1/admin/outbox', 'emails', outbox.nextAfter, (rows) => mailList.append(...rows.map(mailRow)))] : h('div', { class: 'empty', text: t('No emails yet.') }))));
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
    return page('Data', [], h('div', { class: 'card empty' }, icon('shield', 22), h('span', { class: 'big', text: t('App API only') }), t('Changes reach data through your app’s own API and the capabilities you expose. Direct database connectors are off for this project.')));
  }
  if (!st.connectors.length) {
    return page('Data', [], h('div', { class: 'card empty' }, icon('data', 22), h('span', { class: 'big', text: t('No data connected') }), t('Connect a database so changes can show totals, history and related records. Read-only, owners only and sensitive columns hidden until you say otherwise.'), h('div', { style: 'text-align:left;width:min(520px,100%);margin-top:12px' }, code(DATA_EXAMPLE))));
  }
  const stat = (n, label) => h('div', { class: 'ds' }, h('b', { class: 'num', text: fmt.num(n) }), h('span', { text: t(label) }));
  const cards = st.connectors.map((c) => h('div', { class: 'card conn' },
    h('div', { class: 'card-h' }, h('span', { class: `dot ${c.ok ? 'ok' : 'bad'}` }), h('h2', { class: 'mono', text: c.name }), h('span', { class: 'tag', text: c.type || 'plugin' }), h('span', { class: 'sp' }), h('span', { class: 'faint num', text: c.ok ? fmt.ms(c.ms) : t('unreachable') })),
    h('div', { class: 'card-b' },
      c.description ? h('p', { class: 'muted', style: 'margin:0 0 12px', text: c.description }) : null,
      c.ok ? h('div', { class: 'dstats' }, stat(c.tables, 'tables'), stat(c.perPerson.length, 'per person'), stat(c.writable.length, 'writable'), stat(c.hiddenColumns, 'hidden')) : h('div', { class: 'sub bad-t', text: c.error }),
      h('div', { class: 'chips', style: 'margin-top:12px' }, h('span', { class: 'pill', text: c.who === 'everyone' ? t('Everyone') : t('Owners only') }), h('span', { class: 'pill', text: c.readOnly ? t('Read-only') : t('Writes allowed') }), c.sql === false ? h('span', { class: 'pill', text: t('No raw SQL') }) : null))));
  const logRow = dataLogRow; let logBody = null;
  page('Data', [],
    h('div', { class: 'grid conns' }, cards),
    h('div', { class: 'card', style: 'margin-top:12px;overflow:auto' }, h('div', { class: 'card-h' }, h('h2', { text: t('Access log') }), h('span', { class: 'sp' }), h('span', { class: 'faint', text: t('Every read and write by changes, server functions and the agent') })),
      lg.log.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['What', 'Person', 'Change', 'Rows', 'Time', 'When'].map((x, i) => h('th', { class: i >= 3 ? 'r' : '' }, i === 5 ? h('span', { class: 'sr', text: t(x) }) : t(x))))),
        logBody = h('tbody', null, lg.log.map((l) => logRow(l)))) : h('div', { class: 'empty', text: t('No data access yet.') })),
    lg.log.length ? moreButton('/v1/admin/data/log', 'log', lg.nextAfter, (rows) => logBody.append(...rows.map(logRow))) : null);
}
function dataLogRow(l) {
  const opText = (x) => `${x.op}${(x.tables || []).length ? ` · ${x.tables.join(', ')}` : ''}`;
  return h('tr', null,
          h('td', null, h('div', { class: 'ttl mono', text: opText(l) }), h('div', { class: 'sub' }, h('span', { class: `dot ${l.ok ? 'ok' : 'bad'}` }), ` ${l.connector} · ${l.source}${l.dryRun ? ` · ${t('test run')}` : ''}${l.error ? ` · ${l.error}` : ''}`)),
          h('td', { class: 'muted', text: l.userName || l.userId || '—' }),
          h('td', null, l.changeId ? h('a', { href: `#/changes/${l.changeId}`, text: l.changeTitle || t('Change') }) : h('span', { class: 'faint', text: t('—') })),
          h('td', { class: 'r num', text: l.ok ? fmt.num(l.rows) : '—' }), h('td', { class: 'r faint num', text: fmt.ms(l.ms) }), h('td', { class: 'r faint num', text: ago(l.at) }));
}

// ---------- runs ----------
async function viewRuns() {
  if (state.param) return viewRun(state.param);
  const first = await api('/v1/admin/runs');
  const runs = rowsOf(first.runs);
  const runRow = (r) => h('tr', { class: 'click', tabindex: '0', 'data-id': r.id, onclick: () => { location.hash = `#/runs/${r.id}`; }, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = `#/runs/${r.id}`; } } }, h('td', null, h('div', { class: 'ttl', style: 'font-weight:450', text: r.kind === 'repair' ? t('Repair · {title}', { title: r.changeTitle || '' }) : r.prompt }), r.error ? h('div', { class: 'sub', text: r.error }) : null), h('td', { class: 'muted', text: r.userName || r.userId }), h('td', null, runPill(r.status)), h('td', { class: 'r faint num', text: r.finishedAt ? fmt.secs((r.finishedAt - r.startedAt) / 1000) : '—' }), h('td', { class: 'r faint num', text: r.costUsd ? usd(r.costUsd) : '—' }), h('td', { class: 'r faint num', text: ago(r.startedAt) }));
  const body = h('tbody', null, runs.map(runRow));
  page('Runs', [], runs.length ? [h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Request', 'Person', 'Outcome', 'Time', 'Cost', 'Started'].map((x, i) => h('th', { class: i === 3 || i === 4 ? 'r' : '' }, i === 5 ? h('span', { class: 'sr', text: t(x) }) : t(x))))), body)),
    moreButton('/v1/admin/runs', 'runs', first.nextAfter, (rows) => body.append(...rows.map(runRow)))]
    : h('div', { class: 'card empty' }, h('span', { class: 'big', text: t('No runs yet') })));
}
async function viewRun(id) {
  const r = camelRow(await api(`/v1/admin/runs/${encodeURIComponent(id)}`));
  const evs = (r.events || []).filter((e) => e.type !== 'status' || e.data.label);
  page('Runs', [h('a', { class: 'btn ghost', href: '#/runs', text: t('All runs') })],
    h('div', { class: 'card' }, h('div', { class: 'card-b' }, h('div', { class: 'quote', style: 'margin-bottom:16px', text: r.kind === 'repair' ? t('Automatic repair') : r.prompt }), h('dl', { class: 'kv' },
      h('dt', { text: t('Outcome') }), h('dd', null, runPill(r.status)), h('dt', { text: t('Person') }), h('dd', null, r.userName || r.userId, r.userName && r.userName !== r.userId ? h('span', { class: 'faint', text: ` · ${r.userId}` }) : null),
      h('dt', { text: t('Time') }), h('dd', { text: r.finishedAt ? fmt.secs((r.finishedAt - r.startedAt) / 1000) : t('running') }), h('dt', { text: t('Cost') }), h('dd', { text: `${usd(r.costUsd)} · ${t('{n} turns', { n: r.turns || 0 })} · ${r.model || ''}` }),
      r.changeId ? h('dt', { text: t('Change') }) : null, r.changeId ? h('dd', null, h('a', { href: `#/changes/${r.changeId}`, text: t('Open') })) : null,
      r.error ? h('dt', { text: t('Error') }) : null, r.error ? h('dd', { text: r.error }) : null))),
    h('div', { class: 'card', style: 'margin-top:12px' }, h('div', { class: 'card-h' }, h('h2', { text: t('Timeline') })), h('div', { class: 'card-b' }, h('ul', { class: 'timeline' }, evs.map((e) => {
      const d = e.data || {};
      const text = e.type === 'step' ? `${serverLabel(d)}${d.detail ? ` · ${d.detail}` : ''}` : e.type === 'proposal' ? t('Proposed “{title}”', { title: d.change && d.change.title }) : e.type === 'question' ? t('Asked: {question}', { question: d.question }) : e.type === 'reply-ack' ? t('Answer: {text}', { text: d.text }) : e.type === 'cannot' ? t('Needs the developer: {reason}', { reason: d.reason }) : e.type === 'answer' ? t('Answered · {text}', { text: String(d.text || '').replace(/[*`]/g, '').slice(0, 240) }) : e.type === 'done' ? t('Ready · {summary}', { summary: d.summary || '' }) : e.type === 'error' ? t('Error · {message}', { message: d.messageKey && LABELS[d.messageKey] ? t(d.messageKey, d.messageVars) : d.message }) : e.type === 'status' ? serverLabel(d) : e.type;
      return h('li', null, h('span', { class: 'when', text: e.at ? fmt.time(e.at, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }) : '' }), h('span', { class: `dot ${e.type === 'error' ? 'bad' : e.type === 'done' ? 'ok' : e.type === 'proposal' ? 'info' : ''}` }), h('span', { text }));
    })))));
}

// ---------- hooks ----------
// Webhook deliveries (GET /v1/admin/hooks): what went to which hook, and what failed. "Send test" sends a ping event to
// the hooks; "Redeliver failed" queues the failed deliveries again, in order (a hook gets its events in order, so a
// failed one holds back the ones after it). Admins and owners act; auditors and deployers read.
async function viewHooks() {
  const [first, cfg] = await Promise.all([api('/v1/admin/hooks?limit=50'), api('/v1/admin/config').catch(() => null)]);
  const list = rowsOf(first.deliveries);
  const configured = cfg && Array.isArray(cfg.hooks) ? cfg.hooks : null;
  const bad = (st) => st === 'failed' || st === 'dropped';
  const unsupported = (e) => e && (e.status === 404 || e.status === 405) && !e.code;
  const countOf = (r) => { for (const k of ['queued', 'redelivered', 'count', 'sent']) if (r && typeof r[k] === 'number') return r[k]; return r && Array.isArray(r.ids) ? r.ids.length : null; };
  // The server answers each hook's result ({ ok, results: [{ hook, ok, status, error, ms }] }): a failed test says so.
  const testOut = h('div', { 'aria-live': 'polite' });
  async function sendTest(btn) {
    btn.disabled = true;
    try {
      const r = await api('/v1/admin/hooks/test', { method: 'POST', body: '{}' });
      const results = Array.isArray(r && r.results) ? r.results : null;
      const failed = results ? results.filter((x) => !x.ok) : [];
      const why = (x) => x.error || (x.status ? `HTTP ${x.status}` : t('no answer'));
      if (results && failed.length) toast(t('Test failed for {hooks}: {why}', { hooks: failed.map((x) => x.hook).join(', '), why: why(failed[0]) }));
      else if (r && r.ok === false) toast('The test event was not delivered');
      else toast(results ? t('Test event delivered to {n} hooks', { n: results.length }) : 'Test event sent');
      fill(testOut, results && results.length ? h('div', { class: 'card', style: 'margin-bottom:12px', 'data-k': 'hook-test-result' }, h('div', { class: 'card-h' }, h('h2', { text: t('Test event') })), h('div', { class: 'list' }, results.map((x) => h('div', { class: 'li' }, h('span', { class: `dot ${x.ok ? 'ok' : 'bad'}` }), h('div', { class: 'grow' }, h('div', { class: 't mono', text: x.hook }), h('div', { class: 'd', text: x.ok ? `${t('Delivered')}${x.status ? ` · HTTP ${x.status}` : ''}` : why(x) })), x.ms != null ? h('span', { class: 'when', text: fmt.ms(x.ms) }) : null)))) : null);
    } catch (e) { toast(unsupported(e) ? 'This server can’t send test events yet.' : e.message); }
    btn.disabled = false;
  }
  async function redeliver(what, btn) {
    btn.disabled = true;
    try { const r = await api('/v1/admin/hooks/redeliver', { method: 'POST', body: JSON.stringify(what) }); const n = countOf(r); toast(n == null ? 'Queued again' : t('Queued again: {n}', { n: fmt.num(n) })); setTimeout(() => { if (state.route === 'hooks') route(); }, 900); }
    catch (e) { toast(unsupported(e) ? 'This server can’t redeliver yet.' : e.message); btn.disabled = false; }
  }
  const row = (d) => h('tr', { 'data-id': d.id },
    h('td', null, h('div', { class: 'ttl mono', text: d.event }), h('div', { class: 'sub', text: [d.hook, d.seq != null ? `#${d.seq}` : null].filter(Boolean).join(' · ') || '—' })),
    h('td', null, h('span', { class: `pill ${d.status === 'sent' ? 'ok' : bad(d.status) ? 'bad' : ''}`, text: t(d.status || '—') }), d.error ? h('div', { class: 'sub', text: d.error }) : null),
    h('td', { class: 'r num', text: fmt.num(d.attempts || 0) }),
    h('td', { class: 'r faint num', text: ago(d.sentAt || d.createdAt) }),
    h('td', { class: 'r' }, can('write') && bad(d.status) ? h('button', { class: 'icon-btn', title: t('Send again'), 'aria-label': t('Send {event} again', { event: d.event }), 'data-k': 'redeliver-one', onclick: (e) => redeliver({ ids: [d.id] }, e.currentTarget) }, icon('redo', 15)) : null));
  const body = h('tbody', null, list.map(row));
  // each hook's queue: what waits, since when, the next try, and whether it is failing (fails in a row, last error) or
  // resting (skipped for a while after timeouts; its events wait)
  const receivers = rowsOf(first.receivers);
  const recvCard = receivers.length ? h('div', { class: 'card', style: 'margin-bottom:12px;overflow:auto', 'data-k': 'receivers' }, h('div', { class: 'card-h' }, h('h2', { text: t('Receivers') })),
    h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Hook', 'Waiting', 'Oldest', 'Next try', 'State'].map((x, i) => h('th', { class: i >= 1 && i <= 3 ? 'r' : '', text: t(x) })))),
      h('tbody', null, receivers.map((r) => h('tr', { 'data-hook': r.hook },
        h('td', null, h('div', { class: 'ttl mono', text: r.hook })),
        h('td', { class: 'r num', text: fmt.num(r.pending || 0) }),
        h('td', { class: 'r faint num', text: r.oldestAt ? ago(r.oldestAt) : '—' }),
        h('td', { class: 'r faint num', text: r.nextAt ? (r.nextAt <= Date.now() ? t('now') : fmt.time(r.nextAt, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })) : '—' }),
        h('td', null, r.resting ? h('span', { class: 'pill warn', text: t('Resting') }) : r.failing ? h('span', { class: 'pill bad', text: t('Failing · {n} in a row', { n: r.fails || 1 }) }) : h('span', { class: 'pill ok', text: t('OK') }),
          r.lastError && (r.failing || r.resting) ? h('div', { class: 'sub', text: r.lastError }) : null)))))) : null;
  const actions = can('write') && (configured == null || configured.length) ? [
    h('button', { class: 'btn', 'data-k': 'hook-test', onclick: (e) => sendTest(e.currentTarget) }, icon('send', 15), t('Send test')),
    h('button', { class: 'btn', 'data-k': 'hook-redeliver', onclick: (e) => redeliver({ status: 'failed' }, e.currentTarget) }, icon('redo', 15), t('Redeliver failed'))] : [];
  // (the deliveries answer names the configured hooks, in order: their id when set, else where they point)
  const labels = Array.isArray(first.hooks) ? first.hooks : [];
  const hookList = configured && configured.length ? configured : labels.map(() => ({}));
  const hookCards = hookList.length ? h('div', { class: 'chips', style: 'margin-bottom:12px' }, hookList.map((x, i) => { const ev = Array.isArray(x.events) ? x.events.join(', ') : x.events ? t('every event') : ''; return h('span', { class: 'pill', 'data-k': 'hook-chip', title: ev || null }, [x.id || labels[i] || t('Hook {n}', { n: i + 1 }), ev, x.signed ? t('signed') : ''].filter(Boolean).join(' · ')); })) : null;
  page('Hooks', actions,
    configured && !configured.length ? h('div', { class: 'card empty' }, icon('hooks', 22), h('span', { class: 'big', text: t('No hooks yet') }), t('Liquid can tell your systems when changes are kept, applied for everyone, repaired, broken or deleted. Add a hook to liquid.config.json (leave out "events" for every event):'), h('div', { style: 'text-align:left;margin-top:12px' }, code('"hooks": [{ "url": "https://example.com/liquid", "events": ["change.kept", "change.global", "change.deleted", "change.broken"], "secret": "env:LIQUID_HOOK_SECRET" }]', 'json'))) : null,
    hookCards, recvCard, testOut,
    list.length ? [h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Event', 'Status', 'Tries', 'When', 'Again'].map((x, i) => h('th', { class: i >= 2 ? 'r' : '' }, i >= 3 ? h('span', { class: 'sr', text: t(x) }) : t(x))))), body)),
      moreButton('/v1/admin/hooks?limit=50', 'deliveries', first.nextAfter, (rows) => body.append(...rows.map(row)))]
      : configured && !configured.length ? null : h('div', { class: 'card empty' }, h('span', { class: 'big', text: t('Nothing sent yet') }), t('Deliveries appear here.')));
}

// ---------- people ----------
// People, a page at a time (?after=&limit=, answered with nextAfter); a server without paging answers them all at once.
async function viewPeople() {
  const first = await api('/v1/admin/users?limit=100');
  const users = rowsOf(first.users);
  const personRow = (u) => h('tr', null, h('td', null, h('div', { class: 'ttl', text: u.name || u.id }, u.owner ? h('span', { class: 'tag', style: 'margin-left:8px', text: t('owner') }) : null), h('div', { class: 'sub', text: u.email || (u.anonymous ? t('anonymous') : u.id) })), h('td', { class: 'r num', text: fmt.num(u.changes) }), h('td', { class: 'faint', text: u.timezone || '—' }), h('td', { class: 'r faint num', text: ago(u.lastSeen) }), h('td', { class: 'r' }, can('write') ? personActions(u) : null));
  const body = h('tbody', null, users.map(personRow));
  const more = moreButton('/v1/admin/users?limit=100', 'users', first.nextAfter, (rows) => body.append(...rows.map(personRow)));
  more.firstChild.setAttribute('data-k', 'more-people');
  page('People', [], users.length ? [h('div', { class: 'card', style: 'overflow:auto' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Name', 'Changes', 'Time zone', 'Last seen', 'Their data'].map((x, i) => h('th', { class: i === 1 || i === 3 ? 'r' : '' }, i === 4 ? h('span', { class: 'sr', text: t(x) }) : t(x))))), body)), more]
    : h('div', { class: 'card empty' }, h('span', { class: 'big', text: t('Nobody yet') })));
}

// A person's data, for access and deletion requests: download everything Liquid holds about them, or erase it.
function personActions(u) {
  const exp = h('button', { class: 'btn ghost', title: t('Download everything Liquid holds about this person (JSON)'), onclick: async (e) => {
    e.currentTarget.disabled = true;
    try {
      const data = await api(`/v1/admin/users/${encodeURIComponent(u.id)}/export`);
      const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), download: `liquid-${u.id}.json` });
      document.body.appendChild(a); a.click(); a.remove();
    } catch (err) { toast(err.message); } finally { e.currentTarget.disabled = false; }
  } }, h('span', { text: t('Export') }));
  const del = h('button', { class: 'btn ghost', title: t('Erase this person and their own changes, requests, runs and stored data'), onclick: async () => {
    if (!window.confirm(t('Erase {name}? Their own changes, stored data, requests, runs, notifications and emails are deleted for good. Changes they applied for everyone stay, without their name.', { name: u.name || u.id }))) return;
    try { const r = await api(`/v1/admin/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' }); toast(t('Erased ({n} changes)', { n: r.changes })); viewPeople(); } catch (err) { toast(err.message); }
  } }, h('span', { text: t('Erase') }));
  return h('div', { class: 'inrow' }, exp, del);
}

// ---------- settings ----------
async function viewSettings() {
  const [cfg, ai] = await Promise.all([api('/v1/admin/config'), api('/v1/admin/ai')]);
  // (with signed identity the page passes the person's token, signed by the app's own server: data-token)
  const tag = `<script src="${(cfg.publicUrl || location.origin + BASE).replace(/\/$/, '')}/liquid.js" data-project="${cfg.project}"${cfg.identity && cfg.identity.mode === 'signed' ? ' data-token="SIGNED_TOKEN_FROM_YOUR_SERVER"' : ''} async></script>`;
  const copyRow = (text) => h('div', { class: 'snip' }, code(text, 'text'), h('button', { class: 'btn', title: t('Copy'), 'aria-label': t('Copy'), onclick: () => { navigator.clipboard.writeText(text); toast('Copied'); } }, icon('copy', 15)));
  const row = (k, v) => [h('dt', { text: t(k) }), h('dd', null, v)]; // v: data as it is, or a word already in t()
  page('Settings', [],
    can('write') ? aiCard(ai) : null,
    h('div', { class: 'grid split', style: can('write') ? 'margin-top:12px' : '' },
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: cfg.project })), h('div', { class: 'card-b' }, h('dl', { class: 'kv' },
        row('Identity', t(cfg.identity.mode === 'signed' ? 'Signed tokens' : 'Open')), row('Owners', (cfg.identity.owners || []).join(', ') || '—'),
        row('Source', cfg.source ? h('span', { class: 'mono', style: 'word-break:break-all', text: cfg.source.root }) : t('Not shared')),
        row('Server functions', cfg.functions.enabled ? (cfg.functions.allowHosts.join(', ') || t('No outside hosts')) : t('Off')),
        row('Data', cfg.data.mode === 'app-api-only' ? t('App API only') : (cfg.data.connectors.map((c) => c.name).join(', ') || t('No connectors'))),
        row('Capabilities', cfg.capabilities.map((c) => c.name).join(', ') || t('None')), row('Email', cfg.email.provider),
        row('Auto-repair', cfg.repair.auto !== false ? `${t('On')} · ${t('{n} attempts', { n: cfg.repair.maxAttempts })}` : t('Off')),
        row('Promote', cfg.promote.enabled && cfg.source ? `${cfg.promote.branchPrefix}*` : t('Off'))))),
      h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('h2', { text: t('Install') })), h('div', { class: 'card-b', style: 'display:flex;flex-direction:column;gap:14px' },
        h('div', null, h('h3', { class: 'faint', style: 'font-size:12px;font-weight:500;margin:0 0 6px', text: t('Script tag') }), copyRow(tag)),
        h('div', null, h('h3', { class: 'faint', style: 'font-size:12px;font-weight:500;margin:0 0 6px', text: t('No code changes') }), copyRow('npx useliquid dev --proxy http://localhost:3000')),
        h('div', null, h('h3', { class: 'faint', style: 'font-size:12px;font-weight:500;margin:0 0 6px', text: t('CI check') }), copyRow('npx useliquid check --url http://localhost:3000'))))),
    can('pause') ? pauseCard(state.overview && state.overview.paused) : null);
}

// Emergency pause (admin role): changes for everyone off, or every change off, for this project, right away; people's
// browsers hear it at once. Resume puts them back.
async function setPause(scope, btn, reason) {
  if (scope && !window.confirm(t(scope === 'all' ? 'Pause every change (personal ones too) for everyone using this app?' : 'Pause the changes for everyone in this app?'))) return;
  if (btn) btn.disabled = true;
  try {
    const r = scope ? await api('/v1/admin/pause', { method: 'POST', body: JSON.stringify({ scope, ...(reason ? { reason } : {}) }) }) : await api('/v1/admin/pause', { method: 'DELETE' });
    // (LIQUID_PAUSED in the server's environment outlasts a resume here: the server says so)
    toast(r && r.note ? r.note : scope ? 'Paused' : 'Resumed'); await refreshOverview(); route();
  } catch (e) { toast(e.message); if (btn) btn.disabled = false; }
}
function pauseCard(paused) {
  const scope = h('select', { class: 'in', 'aria-label': t('What to pause') }, [['everyone', 'Changes for everyone'], ['all', 'Every change, personal ones too']].map(([v, label]) => h('option', { value: v, text: t(label) })));
  const reason = h('input', { class: 'in', placeholder: t('Reason (shown in the audit log)'), 'aria-label': t('Reason for pausing') });
  return h('div', { class: 'card pause-card', style: 'margin-top:12px' }, h('div', { class: 'card-h' }, h('h2', { text: t('Emergency pause') }), paused ? h('span', { class: 'pill warn', text: t(paused === 'all' ? 'Everything paused' : 'Changes for everyone paused') }) : null),
    h('div', { class: 'card-b' }, h('p', { class: 'hint', style: 'margin:0 0 10px', text: t('Turns changes off for this project at once, in every open browser, until you resume. Requests and the dashboard keep working.') }),
      paused ? h('button', { class: 'btn pri', 'data-k': 'resume', onclick: (e) => setPause(null, e.currentTarget) }, t('Resume'))
        : h('div', { class: 'ap-acts' }, scope, reason, h('button', { class: 'btn', 'data-k': 'pause', onclick: (e) => setPause(scope.value, e.currentTarget, reason.value.trim()) }, icon('power', 15), t('Pause')))));
}

// The Claude model an id names, as the server's price table spells it (the same rule as the server's claudeModelId):
// lower case; region and provider prefixes go (us.anthropic.claude-…, anthropic/…, models/…), and so do a Vertex
// "@20250929", a dated "-20251001", Bedrock's "-v1:0", a context suffix like "[1m]" and "-fast" (twice the rates).
function claudeListPrice(table, model) {
  let m = String(model || '').trim().toLowerCase();
  const at = m.indexOf('claude-');
  if (at < 0 || !table) return null;
  m = m.slice(at).replace(/\[[^\]]*\]$/, '').replace(/@\d{8}$/, '').replace(/:\d+$/, '').replace(/-v\d+$/, '');
  const fast = /-fast$/.test(m); if (fast) m = m.slice(0, -5);
  m = m.replace(/-\d{8}$/, '');
  const p = table[m];
  return p ? [p[0] * (fast ? 2 : 1), p[1] * (fast ? 2 : 1)] : null;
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
    contextTokens: (start && start.contextTokens) || '', maxTurns: (start && start.maxTurns) || '',
    stream: start && start.stream != null && start.stream !== '' ? String(start.stream) : '', systemRole: (start && start.systemRole) || '', maxTokensParam: (start && start.maxTokensParam) || '',
    strictSchema: start && start.strictSchema != null && start.strictSchema !== '' ? String(start.strictSchema) : '', eagerInputStreaming: start && start.eagerInputStreaming != null && start.eagerInputStreaming !== '' ? String(start.eagerInputStreaming) : '',
  };
  const saved = v.scope === 'server' ? savedServer : savedProject;
  const input = (props) => h('input', { class: 'in', ...props });
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'lbl', text: t(label) }), control, hint ? h('span', { class: 'hint', text: t(hint) }) : null);
  const groups = Array.from(new Set(presets.map((p) => p.group)));
  const provSel = h('select', { class: 'in' }, groups.map((g) => h('optgroup', { label: g }, presets.filter((p) => p.group === g).map((p) => { const o = h('option', { value: p.id, text: p.label }); if (p.id === v.provider) o.selected = true; return o; }))));
  const modelList = h('datalist', { id: 'lq-models' });
  const modelIn = input({ value: v.model, list: 'lq-models', placeholder: t('Choose or type a model id'), spellcheck: 'false', autocomplete: 'off' });
  const keyIn = input({ type: 'password', autocomplete: 'new-password', spellcheck: 'false' });
  const effortSel = h('select', { class: 'in' }, [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max'], ['none', 'Don\'t send (models without effort)']].map(([e, label]) => { const o = h('option', { value: e, text: t(label) }); if (e === v.effort) o.selected = true; return o; }));
  const pick = (value, options) => h('select', { class: 'in' }, options.map(([val, label]) => { const o = h('option', { value: val, text: t(label) }); if (val === value) o.selected = true; return o; }));
  const ctxIn = input({ value: v.contextTokens, inputmode: 'numeric', placeholder: t('Large (hosted models)') });
  const turnsIn = input({ value: v.maxTurns, inputmode: 'numeric', placeholder: t('40') });
  const streamSel = pick(v.stream, [['', 'Off (default)'], ['true', 'On: wait as long as tokens keep coming']]);
  const roleSel = pick(v.systemRole, [['', 'system (default)'], ['developer', 'developer'], ['user', 'user (endpoint has no system role)']]);
  const mtpSel = pick(v.maxTokensParam, [['', 'The provider\'s usual field'], ['max_tokens', 'max_tokens'], ['max_completion_tokens', 'max_completion_tokens (OpenAI reasoning models)']]);
  const strictSel = pick(v.strictSchema, [['', 'The provider\'s default'], ['true', 'Strict (Gemini-style schemas)'], ['false', 'Full JSON Schema']]);
  const eagerSel = pick(v.eagerInputStreaming, [['', 'Automatic (Anthropic API only)'], ['true', 'On'], ['false', 'Off']]);
  const baseIn = input({ value: v.baseUrl, spellcheck: 'false' });
  const authSel = h('select', { class: 'in' }, [['', 'The provider\'s usual header'], ['authorization', 'Authorization: Bearer'], ['api-key', 'api-key header (Azure)'], ['x-api-key', 'x-api-key header']].map(([val, label]) => { const o = h('option', { value: val, text: t(label) }); if (val === v.authHeader) o.selected = true; return o; }));
  const regionIn = input({ value: v.region, spellcheck: 'false', placeholder: t('us-east-1 · us-central1') });
  const projectIn = input({ value: v.projectId, spellcheck: 'false', placeholder: t('my-gcp-project') });
  const resourceIn = input({ value: v.resource, spellcheck: 'false', placeholder: t('my-resource.azure.anthropic.com') });
  const apiVersionIn = input({ value: v.apiVersion, spellcheck: 'false', placeholder: t('Only for deployment URLs, e.g. 2024-10-21') });
  const appBudgetIn = input({ value: v.appBudget, inputmode: 'decimal', placeholder: t('No limit') });
  const timeoutIn = input({ value: v.timeout, inputmode: 'numeric', placeholder: t('600000') });
  const headersIn = input({ value: v.headers, placeholder: t('{"HTTP-Referer": "https://myapp.com"}'), spellcheck: 'false' });
  const extraIn = input({ value: v.extraBody, placeholder: t('{"reasoning_effort": "medium"}'), spellcheck: 'false' });
  const maxTokIn = input({ value: v.maxTokens, inputmode: 'numeric', placeholder: t('Provider default') });
  const pinIn = input({ value: v.pin, inputmode: 'decimal' }); const poutIn = input({ value: v.pout, inputmode: 'decimal' });
  const budgetIn = input({ value: v.budget, inputmode: 'decimal' }); const concIn = input({ value: v.conc, inputmode: 'numeric' });
  const scopeSeg = h('div', { class: 'seg' }, [['project', 'This project'], ['server', 'Every project']].map(([val, label]) => h('button', { type: 'button', 'aria-pressed': String(val === v.scope), onclick: (e) => { v.scope = val; for (const b of scopeSeg.children) b.setAttribute('aria-pressed', String(b === e.currentTarget)); } }, t(label))));
  const status = h('div', { class: 'ai-status' });
  const note = h('p', { class: 'hint ai-note' });
  const effortField = field('Effort', effortSel, 'Higher thinks longer and costs more');
  const keyField = field('API key', keyIn);
  const baseField = field('Base URL', baseIn);
  const authField = field('Key header', authSel);
  const openaiOnly = {}; const claudeOnly = {};
  const cloudFields = { region: field('Region', regionIn), projectId: field('Google Cloud project', projectIn), resource: field('Azure resource', resourceIn), apiVersion: field('API version', apiVersionIn) };

  const isClaude = (id) => ['agent-sdk', 'anthropic'].includes(P(id).engine);
  function sync(changedProvider) {
    const p = P(provSel.value);
    const claude = isClaude(p.id);
    effortField.hidden = !claude;
    for (const f of Object.values(openaiOnly)) if (f) f.hidden = claude;
    for (const f of Object.values(claudeOnly)) if (f) f.hidden = !claude || p.engine === 'agent-sdk';
    baseField.hidden = claude && !p.custom; authField.hidden = !p.custom;
    keyField.hidden = p.engine === 'agent-sdk' || (!!p.cloud && !p.needsKey);
    for (const [k, f] of Object.entries(cloudFields)) f.hidden = !(p.fields || []).includes(k);
    baseIn.placeholder = p.baseUrl || 'https://my-gateway.example.com/v1';
    const savedSame = saved && saved.provider === p.id;
    keyIn.placeholder = savedSame && saved.keySet ? t('Saved ({hint}). Type to replace', { hint: saved.keyHint }) : (eff.provider === p.id && eff.keySet ? t('Using the key from the {source}', { source: t(eff.keySource) }) : p.needsKey ? t(p.keyHint || 'Paste the key') : t('Optional'));
    const price = claudeListPrice(state.claudePrices, modelIn.value);
    pinIn.placeholder = price ? t('{price} (list price)', { price: price[0] }) : t('Unknown'); poutIn.placeholder = price ? t('{price} (list price)', { price: price[1] }) : t('Unknown');
    fill(note, p.note ? t(p.note) : '', p.keyUrl ? h('a', { href: p.keyUrl, target: '_blank', rel: 'noopener', text: ` ${t('Get a {provider} key', { provider: p.label })}` }) : null);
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
      contextTokens: ctxIn.value.trim(), maxTurns: turnsIn.value.trim(), stream: claude ? '' : streamSel.value, systemRole: claude ? '' : roleSel.value,
      maxTokensParam: claude ? '' : mtpSel.value, strictSchema: claude ? '' : strictSel.value, eagerInputStreaming: claude ? eagerSel.value : '',
    };
    if (keyIn.value.trim()) body.apiKey = keyIn.value.trim();
    return body;
  }
  const showResult = (r) => fill(status, h('span', { class: `pill ${r.ok ? 'ok' : 'bad'}`, text: r.ok ? t('Works') : t('Failed') }), h('span', { class: 'muted', text: r.ok ? ` ${t(r.model ? 'Called a tool in {time} with {model}' : 'Called a tool in {time}', { time: r.ms < 1000 ? fmt.ms(r.ms) : fmt.secs(r.ms / 1000), model: r.model })}${r.usage && (r.usage.input || r.usage.output) ? ` · ${t('{n} tokens', { n: r.usage.input + r.usage.output })}` : ''}` : ` ${r.error || t('No answer')}` }));
  async function act(btn, fn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); try { await fn(); } catch (e) { toast(e.message); } finally { btn.disabled = false; btn.removeAttribute('aria-busy'); } }
  const loadBtn = h('button', { class: 'btn', type: 'button', title: t('Load the models this provider offers'), onclick: (e) => act(e.currentTarget, async () => {
    const r = await api('/v1/admin/ai/models', { method: 'POST', body: JSON.stringify(collect()) });
    fill(modelList, r.models.map((m) => h('option', { value: m })));
    toast(r.models.length ? t('{n} models. Pick one from the model field', { n: r.models.length }) : 'This provider listed no models');
    modelIn.focus();
  }) }, icon('refresh', 15), h('span', { text: t('Load models') }));
  const testBtn = h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, async () => { fill(status, h('span', { class: 'muted', text: t('Sending a small test request…') })); showResult(await api('/v1/admin/ai/test', { method: 'POST', body: JSON.stringify(collect()) })); }) }, icon('play', 15), h('span', { text: t('Test connection') }));
  const saveBtn = h('button', { class: 'btn pri', type: 'button', onclick: (e) => act(e.currentTarget, async () => {
    const r = await api('/v1/admin/ai', { method: 'PUT', body: JSON.stringify(collect()) });
    toast(t('Saved. New requests use {provider}', { provider: `${r.effective.label}${r.effective.model ? ` · ${r.effective.model}` : ''}` }));
    await refreshOverview(); route();
  }) }, h('span', { text: t('Save') }));
  const resetBtn = saved ? h('button', { class: 'btn ghost', type: 'button', title: t('Forget what was set here and use liquid.config.json'), onclick: (e) => act(e.currentTarget, async () => { await api(`/v1/admin/ai?scope=${v.scope}`, { method: 'DELETE' }); toast('Back to the config file settings'); await refreshOverview(); route(); }) }, t('Reset to config file')) : null;
  const removeKey = saved && saved.keySet ? h('button', { class: 'linkish', type: 'button', onclick: (e) => act(e.currentTarget, async () => { await api('/v1/admin/ai', { method: 'PUT', body: JSON.stringify({ scope: v.scope, apiKey: null }) }); toast('Key removed'); await refreshOverview(); route(); }) }, t('Remove saved key')) : null;
  if (removeKey && !state.locked) keyField.appendChild(removeKey);
  // Settings managed as code (ai.locked / LIQUID_SETTINGS_LOCKED): shown and testable, not changeable here.
  if (state.locked) { saveBtn.disabled = true; saveBtn.title = 'AI settings are managed in configuration on this server'; }

  const card = h('div', { class: 'card ai' },
    h('div', { class: 'card-h' }, h('h2', { text: t('AI provider') }), h('span', { class: `pill ${eff.source === 'dashboard' ? 'info' : ''}`, text: eff.source === 'dashboard' ? t('Set here') : t('From config file') }), h('span', { class: 'sp' }), h('span', { class: 'faint', text: t('Now: {provider}', { provider: `${eff.label}${eff.model ? ` · ${eff.model}` : ''}` }) })),
    h('div', { class: 'card-b' },
      eff.problem ? h('div', { class: 'ai-warn', role: 'status' }, icon('alert', 15), h('span', { text: eff.problem })) : null,
      state.locked ? h('div', { class: 'ai-warn', role: 'status' }, icon('shield', 15), h('span', { text: t('These settings are managed in configuration on this server (locked). You can test them here; change them in liquid.config.json or the environment.') })) : null,
      h('div', { class: 'form' },
        field('Provider', provSel), field('Model', h('div', { class: 'inrow' }, modelIn, loadBtn, modelList)),
        keyField, effortField, baseField, authField, cloudFields.region, cloudFields.projectId, cloudFields.resource, cloudFields.apiVersion),
      note,
      h('details', { class: 'adv' }, h('summary', { text: t('Advanced and limits') }),
        h('div', { class: 'form' },
          field('Price per 1M input tokens ($)', pinIn, 'Shows cost and enforces the daily limit'), field('Price per 1M output tokens ($)', poutIn),
          field('Daily limit per person ($)', budgetIn, 'Owners are exempt; 0 turns it off'), field('Daily limit for the whole app ($)', appBudgetIn, 'Everyone, owners and repairs included'),
          field('Requests at once', concIn, 'Others wait in a queue (per Liquid server)'), field('Request timeout (ms)', timeoutIn, 'How long one call to the model may take'),
          field('Max output tokens per reply', maxTokIn), field('Extra headers (JSON)', headersIn),
          field('Extra request fields (JSON)', extraIn, 'Sent with every request, e.g. reasoning settings'),
          field('Context window (tokens)', ctxIn, 'The model\'s real window, e.g. 32768 for a local model: Liquid sizes the page it sends to fit'),
          field('Most steps per request', turnsIn, 'Tool calls the agent may make before it stops'),
          openaiOnly.stream = field('Streaming', streamSel, 'For slow local models and gateways that cut idle connections'),
          openaiOnly.role = field('Instructions sent as', roleSel),
          openaiOnly.mtp = field('Max tokens field', mtpSel),
          openaiOnly.strict = field('Tool schemas', strictSel),
          claudeOnly.eager = field('Eager tool streaming', eagerSel, 'Turn off for gateways or clouds that reject it'))),
      h('div', { class: 'ai-foot' }, state.locked ? null : h('div', { class: 'scope' }, h('span', { class: 'lbl', text: t('Apply to') }), scopeSeg), h('span', { class: 'sp' }), status, state.locked ? null : resetBtn, testBtn, state.locked ? null : saveBtn),
      state.locked ? null : h('p', { class: 'hint', text: state.settingsKeyFromEnv ? t('Saved settings apply to the next request, with no restart or redeploy. Keys are encrypted on the server with LIQUID_SETTINGS_KEY and never shown again.') : t('Saved settings apply to the next request, with no restart or redeploy. Keys are encrypted on the server and never shown again.') })));
  sync(false);
  return card;
}

// ---------- login & routing ----------
function renderLogin(msg, signedInAs) {
  const input = h('input', { type: 'password', placeholder: t('Admin token'), 'aria-label': t('Admin token'), autocomplete: 'off' });
  const go = () => { if (!input.value.trim()) return; sessionStorage.setItem('liquid:admin', input.value.trim()); location.reload(); };
  // Signed in (a sign-in proxy) but not an owner or admin of the server's own project: try another project.
  const proj = signedInAs != null ? h('input', { class: 'proj-in', placeholder: t('Project'), 'aria-label': t('Project to sign in to'), value: localStorage.getItem('liquid:project') || '', spellcheck: 'false' }) : null;
  const tryProject = async () => { const v = proj.value.trim(); if (!v) return; localStorage.setItem('liquid:project', v); const s = await signInHere(v); if (s.token) location.reload(); else renderLogin(s.notOwner ? t('Signed in as {who}, but not as an owner or admin of "{project}".', { who: s.who || signedInAs, project: v }) : s.error || 'Could not sign in to that project.', signedInAs); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  $app.className = '';
  // with dashboard.signInUrl: the company's own sign-in first, the admin token as the other way in
  const sso = SIGN_IN_URL ? h('a', { class: 'btn pri sso', href: SIGN_IN_URL }, icon('login', 15), t('Sign in')) : null;
  fill($app, h('main', { class: 'card login' }, h('div', { class: 'brand', style: 'padding:0' }, brandMark(), h('span', { text: brandName() })), h('h1', { text: t('Owner console') }),
    msg ? h('p', { class: 'muted', role: 'status', style: 'margin:0 0 6px;font-size:13.5px', text: t(msg) }) : null, sso,
    proj ? h('div', { class: 'inrow', style: 'margin:0 0 12px' }, proj, h('button', { class: 'btn', onclick: tryProject }, t('Sign in to it'))) : null,
    h('p', { class: 'muted', style: 'margin:0;font-size:13.5px' }, sso ? t('Or use the admin token: ') : '', t('Open the link from '), h('span', { class: 'code-inline', text: 'liquid dev' }), t(' or '), h('span', { class: 'code-inline', text: 'liquid token' }), '.'), input, h('button', { class: sso ? 'btn' : 'btn pri', onclick: go }, t('Continue'))));
  setTimeout(() => (sso || input).focus(), 30);
}

let routeSeq = 0;
async function route() {
  const m = location.hash.replace(/^#\/?/, '').split('/');
  state.route = NAV.some(([id]) => id === m[0]) ? m[0] : 'overview';
  state.param = m[1] ? decodeURIComponent(m[1]) : null;
  renderRail();
  if (!(state.route === 'changes' && state.param) && drawer.classList.contains('on')) hideDrawer();
  const seq = ++routeSeq;
  try {
    await ({ overview: viewOverview, changes: viewChanges, approvals: viewApprovals, audit: viewAudit, requests: viewRequests, functions: viewFunctions, data: viewData, runs: viewRuns, people: viewPeople, hooks: viewHooks, settings: viewSettings })[state.route]();
  } catch (e) { if (e.message !== 'unauthorised' && seq === routeSeq) page('Something went wrong', [h('button', { class: 'btn', onclick: () => route() }, icon('refresh', 15), t('Retry'))], h('div', { class: 'card empty', text: e.message })); }
}

async function boot() {
  if (meta('liquid-brand-name') || meta('liquid-brand-icon')) applyBrand({ name: meta('liquid-brand-name'), icon: meta('liquid-brand-icon') });
  state.token = readToken();
  if (!state.token) {
    const s = await signInHere(localStorage.getItem('liquid:project') || undefined);
    if (!s.token) { renderLogin(s.notOwner ? t('Signed in as {who}, but not as an owner or admin of this app.', { who: s.who || '?' }) : undefined, s.notOwner ? s.who || '' : null); return; }
    state.token = s.token; state.viaSession = true;
  }
  state.me = state.viaSession ? sessionUser(state.token) : null;
  try {
    await knowVersion();
    const res = await fetch(`${BASE}/v1/admin/projects`, { headers: { Authorization: `Bearer ${state.token}`, ...clientHeader() } });
    if (!res.ok) { forget(); renderLogin(res.status === 401 || res.status === 403 ? 'That token was not accepted.' : `The server answered ${res.status}.`); return; }
    const data = await res.json();
    state.projects = data.projects;
    // the role: a session's (admin role, or an owner), or what the server says about this token (default admin)
    // (the server names the role of a token or of an admin by sign-in; a server from before roles: admin)
    if (state.viaSession && data.role) state.sessionRole = data.role;
    // a token or admin role limited to some projects (the server says so) can't read every project's audit log
    state.projectsLimited = data.limited === true || data.projectsLimited === true || Array.isArray(data.allowedProjects);
    state.role = state.viaSession ? (state.sessionRole || 'owner') : (data.role || 'admin');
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
