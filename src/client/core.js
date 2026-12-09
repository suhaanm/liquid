// Boots Liquid in a page: identity, cached + server changes, routing, health, runs and the event stream.
import { stringify } from './json.js';
import { outsideZone } from './zone.js';
import { LiquidApi } from './api.js';
import { Runtime, checkAnchors, runChecks } from './runtime.js';
import { createStores } from './store.js';
import { appApi, describeCapabilities, expose } from './capabilities.js';
import { installNetworkObserver, observedEndpoints } from './network.js';
import { domSnapshot, styleProfile, detectFrameworks, needsHydrationWait } from './snapshot.js';
import { patchAttachShadow, observeNewShadowRoot, startWatching, stableSelector, describeEl, queryAll, setStyleNonce } from './dom.js';
import { setServerBase, currentStrategy, used as execUsed } from './exec.js';
import { setTrustedTypesPolicyName } from './dom.js';
import { matchRoute } from '../shared/routes.js';

// Set by the build from package.json.
export const VERSION = typeof __LIQUID_VERSION__ === 'string' ? __LIQUID_VERSION__ : '0.0.0-dev';

const defined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

function emitter() {
  const map = new Map();
  return {
    on(type, fn) { if (!map.has(type)) map.set(type, new Set()); map.get(type).add(fn); return () => map.get(type).delete(fn); },
    emit(type, data) { for (const fn of map.get(type) || []) { try { fn(data); } catch (e) { console.error('[liquid]', type, e); } } for (const fn of map.get('*') || []) { try { fn(type, data); } catch (_) {} } },
  };
}

// Accepts what typical "current user" endpoints return: { token }, { user }, { customer }, { data: { user } } or the user.
export function normalizeIdentity(j) {
  if (!j || typeof j !== 'object') return null;
  if (typeof j.token === 'string' && j.token.split('.').length === 3) return { token: j.token };
  const u = j.user || j.customer || j.me || j.member || (j.data && (j.data.user || j.data)) || j;
  if (!u || typeof u !== 'object') return null;
  const id = u.id ?? u.pk ?? u.uuid ?? u.sub ?? u.username ?? u.email;
  if (id == null || id === '') return null;
  const first = u.first_name ?? u.firstName; const last = u.last_name ?? u.lastName;
  const name = u.name || u.full_name || u.fullName || u.display_name || u.displayName || [first, last].filter(Boolean).join(' ') || u.username || u.email || String(id);
  return { user: { id: String(id).slice(0, 128), name: String(name).slice(0, 100), email: typeof u.email === 'string' ? u.email : undefined } };
}

// A device id for signed-out visitors. Where storage is blocked (Safari "block all cookies", sandboxed frames,
// partitioned third-party storage) each page load gets its own random id: never one shared by every such visitor.
let memoryDevice = null;
const randomId = () => 'dev_' + (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2));
function deviceId() {
  try {
    let id = localStorage.getItem('liquid:device');
    if (!id) { id = randomId(); localStorage.setItem('liquid:device', id); }
    return id;
  } catch (_) { return (memoryDevice ||= randomId()); }
}

function hydrationReady() {
  const domReady = new Promise((r) => (document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', r, { once: true }) : r()));
  return domReady.then(() => {
    if (!needsHydrationWait()) return undefined;
    const loaded = new Promise((r) => (document.readyState === 'complete' ? r() : window.addEventListener('load', r, { once: true })));
    const idle = () => new Promise((r) => (window.requestIdleCallback ? requestIdleCallback(() => r(), { timeout: 800 }) : setTimeout(r, 200)));
    return loaded.then(idle).then(idle).then(() => new Promise((r) => setTimeout(r, 150)));
  });
}

export function createCore(settings) {
  const ev = emitter();
  const server = settings.server;
  const project = settings.project;
  const api = new LiquidApi({ server, project, credentials: settings.credentials });
  setServerBase(server);
  const url = new URL(location.href);
  const safeParam = url.searchParams.get('liquid');
  if (safeParam === 'off' || safeParam === 'safe') { try { sessionStorage.setItem('liquid:safe', '1'); } catch (_) {} }
  if (safeParam === 'on') { try { sessionStorage.removeItem('liquid:safe'); } catch (_) {} }
  const safeMode = (() => { try { return sessionStorage.getItem('liquid:safe') === '1'; } catch (_) { return false; } })();

  const state = {
    settings, safeMode, user: null, owner: false, session: null, changes: [], notifications: [], online: true, runs: new Map(), ready: false, features: {},
  };

  setStyleNonce(settings.nonce);
  if (settings.trustedTypesPolicy) setTrustedTypesPolicyName(settings.trustedTypesPolicy);
  patchAttachShadow((root) => observeNewShadowRoot(root));
  // data-network="false" keeps Liquid from looking at the app's API traffic at all.
  if (settings.network !== false) installNetworkObserver({ liquidServer: server, apiOrigins: settings.apiOrigins || [] });

  let stores = null;
  let cacheKey = `liquid:${project}`;
  const logs = [];
  const ready = hydrationReady();

  // Changes can start (from cache) before the session exists. Anything that needs the server waits
  // for the session; if it never comes, the error is marked transient so it never counts as a crash.
  const transient = (e) => { e.transient = true; return e; };
  let sessionResolve; const sessionPromise = new Promise((r) => { sessionResolve = r; });
  const whenSession = (ms = 15000) => (api.token ? Promise.resolve() : Promise.race([sessionPromise, new Promise((_, rej) => setTimeout(() => rej(transient(new Error('Liquid is offline right now'))), ms))]));
  const isTransient = (e) => !e.status || e.status === 401 || e.status === 429 || e.status >= 502;
  const gated = (fn) => (...a) => whenSession().then(() => fn(...a)).catch((e) => { throw isTransient(e) ? transient(e) : e; });
  const gatedApi = { get: gated((p, o) => api.get(p, o)), put: gated((p, b, o) => api.put(p, b, o)), post: gated((p, b, o) => api.post(p, b, o)), del: gated((p, o) => api.del(p, o)), onStatus: (fn) => api.onStatus(fn) };
  const getStores = () => (stores ||= createStores(gatedApi, { cacheKey: `${cacheKey}:store` }));

  const runtime = new Runtime({
    user: null,
    emit: (type, data) => onRuntimeEvent(type, data),
    store: (id) => getStores().storeFor(id),
    api: makeAppApi(settings),
    app: appApi,
    serverCall: (id, name, input, version) => gatedApi.post(`/v1/fn/${encodeURIComponent(id)}/${encodeURIComponent(name)}`, { input: input ?? null, version }, { timeout: 30000 }).then((r) => r.result),
    data: (id, name, op, version, preview) => gatedApi.post(`/v1/data/${encodeURIComponent(name)}`, { ...op, changeId: id, version, preview }, { timeout: 30000 }),
    log: (id, level, args) => { const line = { id, level, at: Date.now(), text: args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' ') }; logs.push(line); if (logs.length > 200) logs.shift(); (console[level] || console.log)('[liquid change]', ...args); ev.emit('log', line); },
    ready,
    navigate: (path) => navigate(path),
  });

  // ---------- runtime events -> server + UI ----------
  const reported = new Set();
  function onRuntimeEvent(type, data) {
    if (type === 'changed') { ev.emit('changes', mergedChanges()); return; }
    if (type === 'toast') { ev.emit('toast', data); return; }
    if (type === 'change-error') { ev.emit('change-error', data); return; }
    if (type === 'health' || type === 'change-crashed') {
      if (data.preview || settings.check) return; // previews report through their run; checks report themselves
      const status = type === 'change-crashed' ? 'crashed' : data.status;
      const key = `${data.id}:${data.version}:${status}:${location.pathname}`;
      if (reported.has(key)) return;
      if (reported.size > 500) reported.clear();
      reported.add(key);
      // A change seen healthy here recently needs no "ok" report on every page view.
      const okKey = `liquid:ok:${data.id}:${data.version}`;
      const known = state.changes.find((c) => c.id === data.id);
      const markedBroken = known && ['broken', 'needs-attention'].includes(known.status); // its "ok" puts it right on the server
      if (status === 'ok' && !markedBroken) { try { if (Date.now() - Number(localStorage.getItem(okKey) || 0) < 10 * 60000) return; localStorage.setItem(okKey, String(Date.now())); } catch (_) {} }
      const body = { id: data.id, version: data.version, status, url: location.href, missing: data.missing, errors: data.errors || (data.error ? [data.error] : []) };
      if (status !== 'ok') { if (settings.repairSnapshots !== false) Object.assign(body, sendable(buildPageContext({ light: true }))); else body.url = location.origin + location.pathname; ev.emit('toast', { message: status === 'crashed' ? `“${data.title || 'A change'}” hit an error and was switched off. Liquid will try to fix it.` : 'One of your changes no longer fits this page. Liquid is repairing it.', tone: 'warn' }); }
      queueHealth(body);
    }
  }
  // Health reports from one page view go out together, in one request (a page with thirty changes for everyone
  // would otherwise send thirty).
  let healthQueue = []; let healthTimer = null;
  // leaving the page (multi-page apps navigate often) sends what is queued, with keepalive
  window.addEventListener('pagehide', () => {
    if (!healthQueue.length) return;
    clearTimeout(healthTimer); healthTimer = null;
    const batch = healthQueue.splice(0, 50);
    try { api.beacon('/v1/health', { reports: batch }); } catch (_) {}
  });
  function queueHealth(body) {
    healthQueue.push(body);
    if (healthTimer) return;
    healthTimer = setTimeout(() => {
      const batch = healthQueue.splice(0, 50); healthTimer = null;
      if (healthQueue.length) queueHealth(healthQueue.shift());
      api.post('/v1/health', { reports: batch }).catch((e) => {
        // an older server without the batch endpoint: one request each, as before
        if (e && e.status === 404) for (const b of batch) api.post(`/v1/changes/${encodeURIComponent(b.id)}/health`, b).catch(() => {});
      });
    }, 1500);
  }

  function safeJson(v) { try { return stringify(v); } catch (_) { return String(v); } }

  // settings.beforeSend(context) sees (and may edit or redact) every page context before it leaves the browser.
  function sendable(ctx) {
    if (typeof settings.beforeSend !== 'function') return ctx;
    try { const out = settings.beforeSend(ctx); return out && typeof out === 'object' ? out : ctx; } catch (e) { console.warn('[liquid] beforeSend failed; sending nothing from the page', e); return { url: location.origin + location.pathname, route: location.pathname, snapshot: '', endpoints: [] }; }
  }

  // ---------- routes where Liquid stays out of the way (data-exclude="/checkout/**,/admin/billing") ----------
  let userPaused = false; let routePaused = false; let cachePaused = false;
  const excludedHere = () => Array.isArray(settings.exclude) && settings.exclude.length > 0 && matchRoute(settings.exclude, location);
  async function applyExclusion() {
    const ex = excludedHere();
    if (ex === routePaused) return;
    routePaused = ex;
    await runtime.setPaused(userPaused || routePaused || cachePaused);
    ev.emit('excluded', ex);
  }

  function mergedChanges() {
    const live = new Map(runtime.list().map((c) => [c.id, c]));
    return state.changes.map((c) => ({ ...c, live: live.get(c.id) || null }));
  }

  // ---------- routing ----------
  let syncTimer = null;
  function onNavigate() {
    clearTimeout(syncTimer);
    // history.pushState runs inside the app's router (Angular's zone): the timer starts outside it.
    syncTimer = outsideZone(() => setTimeout(async () => { await applyExclusion(); runtime.sync(); ev.emit('route', location.pathname); recheckIdentity(); syncTagIdentity(); }, 30));
  }

  // ---------- identity written into the script tag (data-token / data-user-*) ----------
  // Turbo, htmx, Livewire and pjax swap the body on navigation, signing in and out included: the new page's Liquid
  // tag carries the new person (or none), so it is read again after each such navigation.
  // (settings.identityFromTag: set by Liquid.init when the identity came from the tag, or there is none yet)
  const subOf = (t) => { try { return JSON.parse(atob(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub || null; } catch (_) { return null; } };
  function readTag() {
    const tags = Array.from(document.querySelectorAll('script[data-project], script[data-liquid]')).filter((x) => /liquid/i.test(x.src || '') || x.hasAttribute('data-liquid'));
    const tag = tags[tags.length - 1];
    if (!tag) return null;
    const d = tag.dataset;
    return { token: d.token || null, user: d.userId ? { id: d.userId, name: d.userName || d.userId, email: d.userEmail || undefined, tenant: d.userTenant || undefined } : null };
  }
  async function syncTagIdentity(fromTag = null) {
    if (!settings.identityFromTag || settings.identity || settings.session) return;
    const t = fromTag || readTag();
    if (!t) return;
    const curId = settings.token ? subOf(settings.token) || settings.token : settings.user && settings.user.id;
    const nextId = t.token ? subOf(t.token) || t.token : t.user && t.user.id;
    if (curId === nextId) { if (t.token && t.token !== settings.token) settings.token = t.token; return; } // a fresh token for the same person
    await core.reidentify(t.user, t.token);
  }

  // ---------- identity from the app (data-identity="/api/me") ----------
  // Server-rendered apps and admin panels often know the signed-in person only on the server. Liquid asks
  // a same-origin endpoint, and asks again after navigation (sign-in and sign-out happen without reloads).
  let identityCheckedAt = 0; let identityBusy = false;
  async function fetchIdentity() {
    if (!settings.identity) return null;
    try {
      const r = await fetch(new URL(settings.identity, location.href).href, { credentials: 'include', redirect: 'manual', headers: { Accept: 'application/json' } });
      if (!r.ok) return { anonymous: true };
      return normalizeIdentity(await r.json()) || { anonymous: true };
    } catch (_) { return null; }
  }
  async function recheckIdentity() {
    if (!settings.identity || identityBusy || settings.session || Date.now() - identityCheckedAt < 20000) return;
    identityBusy = true; identityCheckedAt = Date.now();
    try {
      const got = await fetchIdentity();
      if (!got) return;
      const current = state.user && !settings.anonymousFromIdentity ? state.user.id : null;
      const next = got.token ? 'token' : got.user ? got.user.id : null;
      if (got.anonymous && current) { settings.anonymousFromIdentity = true; await core.reidentify(null, null); }
      else if (!got.anonymous && (next === 'token' || next !== current)) { settings.anonymousFromIdentity = false; await core.reidentify(got.user || null, got.token || null); }
    } finally { identityBusy = false; }
  }
  for (const m of ['pushState', 'replaceState']) {
    const orig = history[m];
    history[m] = function () { const r = orig.apply(this, arguments); try { onNavigate(); } catch (_) {} return r; };
  }
  api.onStatus((online) => { if (online) runtime.retryWaiting(); });
  window.addEventListener('popstate', onNavigate);
  window.addEventListener('hashchange', onNavigate);
  if (window.navigation && window.navigation.addEventListener) window.navigation.addEventListener('navigatesuccess', onNavigate);
  for (const evName of ['turbo:load', 'htmx:afterSettle', 'htmx:historyRestore', 'astro:page-load', 'phx:page-loading-stop', 'livewire:navigated', 'pjax:end']) document.addEventListener(evName, onNavigate);
  // Turbo keeps a copy of each page for Back: Liquid takes its changes off before the copy is made, so a restored page
  // never holds stale copies of them (duplicated buttons, hides that can't be undone); they come back on the next page.
  document.addEventListener('turbo:before-cache', () => { cachePaused = true; runtime.stripNow(); runtime.setPaused(true); });
  for (const evName of ['turbo:render', 'turbo:load']) document.addEventListener(evName, () => { if (cachePaused) { cachePaused = false; runtime.setPaused(userPaused || routePaused); } });
  window.addEventListener('pageshow', (e) => { if (e.persisted) onNavigate(); });

  function navigate(path) {
    const u = new URL(path, location.href);
    if (u.origin !== location.origin) throw new Error('ctx.navigate only goes to pages of this app');
    const target = u.pathname + u.search + u.hash;
    const link = queryAll(`a[href="${target.replace(/"/g, '\\"')}"]`).find((a) => !a.closest('[data-liquid],[data-liquid-ui]')) || queryAll(`>>> a[href="${target.replace(/"/g, '\\"')}"]`).find((a) => !a.closest('[data-liquid],[data-liquid-ui]'));
    if (link) { link.click(); return; }
    location.assign(target);
  }

  // A fresh identity when the session's token was refused: the app's getToken(), or its identity endpoint again.
  api.reauth = async () => {
    if (typeof settings.getToken === 'function') { const t = await settings.getToken(); if (t) { settings.token = t; return { ...identity(), token: t }; } }
    if (settings.identity) { const got = await fetchIdentity(); if (got && got.token) { settings.token = got.token; return { ...identity(), token: got.token }; } if (got && got.user) { settings.user = got.user; return identity(); } }
    return null;
  };

  // ---------- page context for the agent ----------
  function buildPageContext({ picked = null, light = false } = {}) {
    const snap = domSnapshot({ maxChars: light ? 40000 : 160000, picked });
    return {
      url: location.href, route: location.pathname, title: document.title,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      snapshot: snap.html, snapshotTruncated: snap.truncated,
      frameworks: detectFrameworks(),
      style: light ? undefined : styleProfile(),
      endpoints: observedEndpoints().slice(0, light ? 15 : 60),
      picked: picked ? { selector: stableSelector(picked), description: describeEl(picked) } : null,
      execStrategy: currentStrategy(),
      language: settings.lang || document.documentElement.lang || navigator.language,
    };
  }

  // ---------- sessions and changes ----------
  function identity() {
    const s = settings;
    let timezone = null;
    try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (_) {}
    if (s.token) return { token: s.token, deviceId: deviceId(), timezone };
    if (s.user && s.user.id) return { user: defined(s.user), deviceId: deviceId(), timezone };
    return { user: { id: deviceId(), name: 'You', anonymous: true }, deviceId: deviceId(), timezone };
  }

  function loadCache() {
    try { const v = JSON.parse(localStorage.getItem(`${cacheKey}:changes`) || 'null'); return Array.isArray(v) ? v : null; } catch (_) { return null; }
  }
  function saveCache(list) { try { localStorage.setItem(`${cacheKey}:changes`, stringify(list)); localStorage.setItem(`liquid:${project}:last-cache`, cacheKey); } catch (_) {} }

  async function refresh() {
    const res = await api.get('/v1/changes');
    state.changes = res.changes || [];
    saveCache(state.changes);
    if (!safeMode) await runtime.setChanges(state.changes.filter((c) => c.status !== 'draft'));
    ev.emit('changes', mergedChanges());
    return state.changes;
  }

  let stopStream = null;
  let retryDelay = 2000; let failures = 0; let retryTimer = null; let destroyed = false;
  async function connect() {
    if (destroyed) return;
    await applyExclusion();
    if (settings.session) return connectWithSession();
    if (settings.identity && !settings.token && !(settings.user && settings.user.id) && !settings.anonymousFromIdentity) {
      // While the app says who is signed in, the last person's cached changes already apply (it is almost always the
      // same person), so the page doesn't flash without them; a different person replaces them a moment later.
      // Only their styles apply (never their code, which could show that person's stored data), and nothing (the
      // store, the cache) is bound to them.
      if (!state.changes.length && !safeMode) {
        try {
          const last = localStorage.getItem(`liquid:${project}:last-cache`);
          const early = last ? JSON.parse(localStorage.getItem(`${last}:changes`) || 'null') : null;
          if (Array.isArray(early)) runtime.setChanges(early.filter((c) => c.status !== 'draft' && c.version && c.version.css).map((c) => ({ ...c, version: { ...c.version, version: `${c.version.version}:early`, js: '', server: [], anchors: [], checks: [] } })));
        } catch (_) {}
      }
      identityCheckedAt = Date.now();
      const got = await fetchIdentity();
      if (got && got.token) settings.token = got.token;
      else if (got && got.user) settings.user = got.user;
      else if (got && got.anonymous) settings.anonymousFromIdentity = true;
    }
    const ident = identity();
    let lastTokenUser = null;
    try { lastTokenUser = localStorage.getItem(`liquid:${project}:token-user`); } catch (_) {}
    const userKey = ident.token ? (lastTokenUser || 'token') : ident.user.id;
    if (cacheKey !== `liquid:${project}:${userKey}`) stores = null;
    cacheKey = `liquid:${project}:${userKey}`;
    const cached = loadCache();
    if (cached && !safeMode) { state.changes = cached; runtime.setChanges(cached.filter((c) => c.status !== 'draft')); }
    try {
      const sess = await api.start(ident);
      state.session = sess; state.user = sess.user; state.owner = !!sess.owner; state.features = sess.features || {};
      runtime.user = { id: sess.user.id, name: sess.user.name };
      if (ident.token) { try { localStorage.setItem(`liquid:${project}:token-user`, sess.user.id); } catch (_) {} }
      if (cacheKey !== `liquid:${project}:${sess.user.id}`) { cacheKey = `liquid:${project}:${sess.user.id}`; stores = null; }
      sessionResolve();
      retryDelay = 2000; failures = 0;
      ev.emit('session', sess);
      await refresh();
      startStream();
      resumeRuns();
      loadNotifications();
      runtime.retryWaiting();
    } catch (e) {
      ev.emit('offline', e);
      // Back off (2 s doubling to a minute, with jitter) and only say so now and then, so an outage stays quiet.
      if (failures++ % 5 === 0) console.warn('[liquid] could not reach the Liquid server at', server, '-', e.message);
      if (e.status === 401 || e.status === 403 || e.status === 400 || e.status === 404) retryDelay = Math.max(retryDelay, 30000);
      retryTimer = setTimeout(connect, retryDelay * (0.8 + Math.random() * 0.4));
      retryDelay = Math.min(retryDelay * 2, 60000);
    }
  }

  // Check mode (liquid check / CI): a pre-minted session, no widget, no health reports; exposes results.
  async function connectWithSession() {
    api.token = settings.session;
    state.session = { user: { id: 'check' } };
    cacheKey = `liquid:${project}:check`;
    sessionResolve();
    await refresh();
    window.__liquidCheck = () => checkAll();
  }

  async function checkAll() {
    await ready;
    await runtime.sync();
    await new Promise((r) => setTimeout(r, 300));

    const out = [];
    for (const e of runtime.entries.values()) {
      if (!e.inst && e.state !== 'crashed') continue;
      const anchors = await checkAnchors(e.version.anchors || [], { timeout: 6000 });
      const checks = e.inst ? await runChecks(e.version.checks || [], { timeout: 4000, ctx: e.inst.ctx }) : [];
      out.push({ id: e.id, title: e.title, crashed: e.state === 'crashed', anchors, checks, errors: e.errors.slice(-5).map((x) => ({ message: x.message, where: x.where })) });
    }
    return out;
  }

  function startStream() {
    if (stopStream) stopStream();
    let opened = 0;
    const catchUp = () => { refresh().catch(() => {}); loadNotifications(); };
    const handle = (type, data) => {
      // A change for everyone reaches every open browser at once: they refetch spread over a moment, not all at once.
      if (type === 'changes') { const spread = data && data.scope === 'global' ? Math.random() * 3000 : 0; setTimeout(() => refresh().catch(() => {}), spread); }
      else if (type === 'store') stores && stores.applyRemote(data.changeId, data.key, data.value);
      else if (type === 'notification') {
        state.notifications.unshift(data); ev.emit('notifications', state.notifications);
        const shown = data.changeId && recentToasts.get(data.changeId);
        if (!(shown && Date.now() - shown < 20000)) ev.emit('toast', { message: data.title, tone: 'info' });
      }
      else if (type === 'verify') verifyRequest(data);
      else if (type === 'toast') ev.emit('toast', data);
      else if (type === 'resync') catchUp();
    };
    const open = (onEvent, { onLeaderOpen, onCatchUp } = {}) => api.stream('/v1/stream', onEvent, {
      // a reconnect may have missed pushes: catch up (and so do the other tabs this one serves)
      onOpen: () => { if (opened++) { catchUp(); if (onCatchUp) onCatchUp(); } if (onLeaderOpen) onLeaderOpen(); },
      pauseWhenHidden: true,
      onResume: () => { catchUp(); if (onCatchUp) onCatchUp(); },
      // where event streams can't get through, check for changes now and then instead
      poll: async () => { catchUp(); if (onCatchUp) onCatchUp(); return { events: [] }; },
      pollMs: 20000,
    });
    stopStream = sharedStream(handle, open) || open(handle);
  }

  // One event stream per browser, not per tab: browsers allow only six connections per site over HTTP/1.1, which
  // a few tabs of an app serving Liquid from its own domain would use up (stalling the app's own requests). The tab
  // holding the stream (a Web Lock decides) passes events to the others over a BroadcastChannel; when it closes or
  // goes to the background, another tab takes over. settings.sharedStream = false keeps one stream per tab.
  function sharedStream(handle, open) {
    if (settings.sharedStream === false || typeof BroadcastChannel !== 'function' || !(navigator.locks && navigator.locks.request)) return null;
    const who = state.user && state.user.id;
    if (!who) return null;
    const name = `liquid-stream:1:${settings.server}:${project}:${who}`;
    let bc; try { bc = new BroadcastChannel(name); } catch (_) { return null; }
    let stopOwn = null; let release = null; let stopped = false; let hiddenTimer = null;
    bc.onmessage = (m) => { const msg = m.data || {}; if (!stopOwn && msg.type) handle(msg.type, msg.data); };
    const lead = () => { const asked = Date.now(); return navigator.locks.request(name, () => new Promise((resolve) => {
      if (stopped) { resolve(); return; }
      release = resolve;
      const tookOver = Date.now() - asked > 150; // waited for another tab: it may have missed what came in between
      let first = true;
      const resync = () => { try { bc.postMessage({ type: 'resync' }); } catch (_) {} };
      stopOwn = open((type, data) => { handle(type, data); try { bc.postMessage({ type, data }); } catch (_) {} }, {
        // a new leader may have missed what came between the old one leaving and now: everyone catches up, itself too
        onLeaderOpen: () => { if (first) { first = false; if (tookOver) { resync(); handle('resync'); } } },
        onCatchUp: resync,
      });
    })).catch(() => {}); };
    const stepDown = () => { if (stopOwn) { stopOwn(); stopOwn = null; } if (release) { const r = release; release = null; r(); } };
    // A leader in a background tab hands over to a visible tab that is waiting (hidden tabs pause their streams).
    const onVis = () => {
      clearTimeout(hiddenTimer);
      if (document.visibilityState !== 'hidden' || !stopOwn) return;
      hiddenTimer = setTimeout(async () => {
        try {
          const st = await navigator.locks.query();
          if (stopOwn && document.visibilityState === 'hidden' && (st.pending || []).some((p) => p.name === name)) { stepDown(); if (!stopped) lead(); }
        } catch (_) {}
      }, 10000);
    };
    document.addEventListener('visibilitychange', onVis);
    lead();
    return () => { stopped = true; clearTimeout(hiddenTimer); document.removeEventListener('visibilitychange', onVis); stepDown(); try { bc.close(); } catch (_) {} };
  }

  async function loadNotifications() {
    try { const r = await api.get('/v1/notifications'); state.notifications = r.notifications || []; ev.emit('notifications', state.notifications); } catch (_) {}
  }

  // The server asks this browser to test a repaired version (the person is online on a matching page).
  const recentToasts = new Map(); // changeId -> when we last told the person about it
  async function verifyRequest({ runId, change }) {
    if (safeMode) return;
    const report = await runtime.preview(change);
    try { await api.post(`/v1/runs/${runId}/verify`, { report, proposalId: change.proposalId }); } catch (_) {}
    if (report.ok) { runtime.keep(change.id); recentToasts.set(change.id, Date.now()); ev.emit('toast', { message: `Repaired “${change.title}” after an app update.`, tone: 'ok' }); }
    else await runtime.discard(change.id);
    refresh().catch(() => {});
  }

  // ---------- runs ----------
  class Run {
    constructor(id, meta) {
      this.id = id; this.meta = meta; this.events = []; this.listeners = new Set(); this.status = 'running'; this.proposal = null; this.stop = null;
    }
    on(fn) { this.listeners.add(fn); for (const e of this.events) fn(e.type, e.data); return () => this.listeners.delete(fn); }
    push(type, data) { this.events.push({ type, data }); for (const fn of this.listeners) { try { fn(type, data); } catch (e) { console.error(e); } } }
    attach() {
      this.stop = api.stream(`/v1/runs/${this.id}/events`, async (type, data) => {
        if (type === 'proposal') {
          this.proposal = data.change;
          this.push('proposal', data);
          const report = await runtime.preview(data.change);
          this.push('verified', { report, change: data.change });
          try { await api.post(`/v1/runs/${this.id}/verify`, { report, proposalId: data.proposalId }); } catch (e) { this.push('error', { message: `Could not send the test result: ${e.message}` }); }
          return;
        }
        if (type === 'status') this.status = data.status;
        if (type === 'done' || type === 'cannot' || type === 'answer' || type === 'error' || type === 'cancelled') this.status = type === 'done' ? (data.status || 'ready') : type === 'answer' ? 'answered' : type;
        this.push(type, data);
      }, {
        onError: (e) => { if (e.status === 404) this.push('error', { message: 'This request expired on the server.' }); },
        poll: async (after) => { const r = await api.get(`/v1/runs/${encodeURIComponent(this.id)}/poll?after=${encodeURIComponent(after || 0)}`); return { events: r.events || [], done: !!r.done }; },
        pollMs: 1500,
      });
    }
    reply(text) { return api.post(`/v1/runs/${this.id}/reply`, { text }); }
    async cancel() { try { await api.post(`/v1/runs/${this.id}/cancel`); } catch (_) {} if (this.proposal) await runtime.discard(this.proposal.id); this.close(); }
    async keep() {
      const p = this.proposal; if (!p) return null;
      const res = await api.post(`/v1/changes/${encodeURIComponent(p.id)}/keep`, { version: p.version.version, runId: this.id });
      runtime.keep(p.id); this.status = 'kept'; this.close();
      await refresh();
      return res;
    }
    async discard() {
      const p = this.proposal;
      if (p) { await runtime.discard(p.id); try { await api.post(`/v1/changes/${encodeURIComponent(p.id)}/discard`, { version: p.version.version, runId: this.id }); } catch (_) {} }
      this.status = 'discarded'; this.close();
      await refresh().catch(() => {});
    }
    close() { if (this.stop) this.stop(); this.stop = null; state.runs.delete(this.id); ev.emit('runs', Array.from(state.runs.values())); }
  }

  async function startRun({ prompt, changeId = null, picked = null, attachments = [] }) {
    const context = buildPageContext({ picked });
    context.capabilities = await describeCapabilities();
    context.attachments = attachments;
    Object.assign(context, sendable(context));
    const res = await api.post('/v1/runs', { prompt, changeId, context }, { timeout: 30000 });
    const run = new Run(res.runId, { prompt, changeId });
    state.runs.set(run.id, run);
    run.attach();
    ev.emit('runs', Array.from(state.runs.values()));
    return run;
  }

  async function resumeRuns() {
    try {
      const r = await api.get('/v1/runs?active=1');
      for (const meta of r.runs || []) {
        if (state.runs.has(meta.id)) continue;
        const run = new Run(meta.id, meta);
        state.runs.set(run.id, run);
        run.attach();
      }
      if ((r.runs || []).length) ev.emit('resume', Array.from(state.runs.values()));
    } catch (_) {}
  }

  // ---------- public core ----------
  const core = {
    VERSION, settings, state, api, runtime, ev, on: ev.on, logs, execUsed,
    get user() { return state.user; },
    get owner() { return state.owner; },
    buildPageContext, startRun, refresh,
    changes: mergedChanges,
    async setEnabled(id, enabled) { await api.patch(`/v1/changes/${encodeURIComponent(id)}`, { enabled }); await runtime.setEnabled(id, enabled); await refresh(); },
    async setHidden(id, hidden) { await api.patch(`/v1/changes/${encodeURIComponent(id)}`, { hidden }); await refresh(); },
    async rename(id, title) { await api.patch(`/v1/changes/${encodeURIComponent(id)}`, { title }); await refresh(); },
    async remove(id) { await api.del(`/v1/changes/${encodeURIComponent(id)}`); runtime.remove(id); await refresh(); },
    versions: (id) => api.get(`/v1/changes/${encodeURIComponent(id)}/versions`),
    async restore(id, version) { await api.post(`/v1/changes/${encodeURIComponent(id)}/restore`, { version }); await refresh(); },
    suggest: (id, note) => api.post(`/v1/changes/${encodeURIComponent(id)}/suggest`, { note }),
    sendRequest: (text, runId) => api.post('/v1/requests', { text, runId, url: location.href }),
    async markRead(id) { await api.post(`/v1/notifications/${encodeURIComponent(id)}/read`); const n = state.notifications.find((x) => x.id === id); if (n) n.read = true; ev.emit('notifications', state.notifications); },
    async pause(p) { userPaused = !!p; await runtime.setPaused(userPaused || routePaused || cachePaused); ev.emit('changes', mergedChanges()); },
    get excluded() { return routePaused; },
    get paused() { return runtime.paused; },
    setSafeMode(on) { try { if (on) sessionStorage.setItem('liquid:safe', '1'); else sessionStorage.removeItem('liquid:safe'); } catch (_) {} const u = new URL(location.href); u.searchParams.delete('liquid'); location.replace(u.toString()); },
    makeGlobal: (id) => api.post(`/v1/admin/changes/${encodeURIComponent(id)}/global`),
    promote: (id) => api.post(`/v1/admin/changes/${encodeURIComponent(id)}/promote`),
    // Owners open the dashboard with their own session (no shared admin token needed); it lasts as long as the session.
    dashboardUrl: () => (state.owner && api.token ? `${server}/dashboard#session=${encodeURIComponent(api.token)}` : `${server}/dashboard`),
    expose,
    start: connect,
    async destroy() {
      destroyed = true;
      clearTimeout(retryTimer); clearTimeout(api.renewTimer); clearInterval(runtime.styleTimer);
      if (stopStream) { stopStream(); stopStream = null; }
      for (const r of Array.from(state.runs.values())) r.close();
      await runtime.setChanges([]);
    },
    syncTagIdentity,
    async reidentify(user, token) {
      settings.user = user || null; settings.token = token || null;
      if (stopStream) { stopStream(); stopStream = null; }
      for (const r of Array.from(state.runs.values())) r.close();
      state.changes = []; state.notifications = [];
      await runtime.setChanges([]);
      ev.emit('changes', []);
      await connect();
    },
  };
  return core;
}

// The CSRF token server-rendered frameworks expect on same-origin writes, found where each one puts it: Rails,
// Laravel and Phoenix (<meta name="csrf-token">), Django (csrftoken cookie), Laravel/Angular (XSRF-TOKEN cookie),
// ASP.NET (__RequestVerificationToken field). data-csrf="false" turns this off.
function csrfHeaders() {
  const out = {};
  const cookie = (name) => { const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`)); if (!m) return null; try { return decodeURIComponent(m[1]); } catch (_) { return m[1]; } };
  const meta = document.querySelector('meta[name="csrf-token"], meta[name="_csrf"], meta[name="csrf_token"]');
  if (meta && meta.content) {
    const header = (document.querySelector('meta[name="_csrf_header"]') || {}).content; // Spring Security
    out[header || 'X-CSRF-Token'] = meta.content;
  }
  const django = cookie('csrftoken'); if (django) out['X-CSRFToken'] = django;
  const xsrf = cookie('XSRF-TOKEN'); if (xsrf) out['X-XSRF-TOKEN'] = xsrf;
  const aspnet = document.querySelector('input[name="__RequestVerificationToken"]'); if (aspnet && aspnet.value) out.RequestVerificationToken = aspnet.value;
  return out;
}

// ctx.api: the app's own HTTP API, same origin (or origins the owner allowed), with the user's session.
function makeAppApi(settings) {
  const allowed = new Set([location.origin, ...(settings.apiOrigins || []).map((o) => { try { return new URL(o).origin; } catch (_) { return o; } })]);
  const request = async (method, path, body, opts = {}) => {
    const u = new URL(path, location.href);
    if (!allowed.has(u.origin)) throw new Error(`ctx.api can only call this app's own API (${location.origin}); ${u.origin} is not allowed`);
    // apiHeaders: what the app's own requests carry, e.g. a bearer token from its sign-in SDK:
    // Liquid.init({ apiHeaders: async () => ({ Authorization: `Bearer ${await getAccessToken()}` }) })
    let extra = {};
    try { extra = typeof settings.apiHeaders === 'function' ? (await settings.apiHeaders(u.toString())) || {} : settings.apiHeaders || {}; } catch (e) { console.warn('[liquid] apiHeaders failed', e); }
    const headers = { Accept: 'application/json', ...(method !== 'GET' && method !== 'HEAD' && u.origin === location.origin && settings.csrf !== false ? csrfHeaders() : {}), ...extra, ...(opts.headers || {}) };
    let payload = body;
    if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') { headers['Content-Type'] = 'application/json'; payload = stringify(body); }
    const res = await window.fetch(u.toString(), { method, headers, body: payload, credentials: u.origin === location.origin ? 'same-origin' : 'include' });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json().catch(() => null) : await res.text();
    if (!res.ok) { const e = new Error(`${method} ${u.pathname} failed with ${res.status}`); e.status = res.status; e.data = data; throw e; }
    return data;
  };
  return {
    request,
    get: (p, o) => request('GET', p, undefined, o),
    post: (p, b, o) => request('POST', p, b, o),
    put: (p, b, o) => request('PUT', p, b, o),
    patch: (p, b, o) => request('PATCH', p, b, o),
    delete: (p, o) => request('DELETE', p, undefined, o),
  };
}

export { startWatching };
