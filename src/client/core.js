// Boots Liquid in a page: identity, cached + server changes, routing, health, runs and the event stream.
import { stringify } from './json.js';
import { outsideZone } from './zone.js';
import { LiquidApi, withSession } from './api.js';
import { Runtime, checkAnchors, runChecks } from './runtime.js';
import { createStores } from './store.js';
import { appApi, describeCapabilities, expose } from './capabilities.js';
import { installNetworkObserver, uninstallNetworkObserver, observedEndpoints, originKey, pageBase } from './network.js';
import { domSnapshot, domSnapshotSliced, nextTask, styleProfile, detectFrameworks, needsHydrationWait, viewportClass } from './snapshot.js';
import { patchAttachShadow, observeNewShadowRoot, startWatching, stableSelector, describeEl, queryAll, setStyleNonce } from './dom.js';
import { setServerBase, currentStrategy, used as execUsed } from './exec.js';
import { setTrustedTypesPolicyName } from './dom.js';
import { matchRoute } from '../shared/routes.js';
import { cut } from '../shared/text.js';

// What the page had when Liquid loaded (see api.js): the identity endpoint is asked, and the owner's dashboard opened,
// through these, never through a wrapper something installed later.
const pageFetch = typeof window !== 'undefined' && typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
const openWindow = typeof window !== 'undefined' && typeof window.open === 'function' ? window.open : null;

// Set by the build from package.json.
export const VERSION = typeof __LIQUID_VERSION__ === 'string' ? __LIQUID_VERSION__ : '0.0.0-dev';
// The snapshot budget (characters) when the server doesn't say (its session answer's snapshotChars).
const SNAPSHOT_CHARS = 45000;

// The server is the folder the script came from, so Liquid can live under a prefix on the app's own domain
// (https://app.example.com/liquid/liquid.js → https://app.example.com/liquid).
export function serverFromScriptSrc(src, base = typeof location !== 'undefined' ? location.href : undefined) {
  try { const u = new URL(src, base); return u.href.slice(0, u.href.length - u.pathname.length - u.search.length - u.hash.length) + u.pathname.replace(/\/[^/]*$/, ''); } catch (_) { return null; }
}
// Liquid's own script tag: its src (liquid.js / liquid.min.js / liquid.mjs), or a data-liquid attribute, or a
// data-project attribute on a script whose src mentions Liquid (never some other library's tag).
export const OWN_SRC = /\/liquid(\.min)?\.m?js(\?|#|$)/;
export const isLiquidTag = (s) => !!s && (OWN_SRC.test(s.src || '') || s.hasAttribute('data-liquid') || (s.hasAttribute('data-project') && /liquid/i.test(s.src || '')));
// Which Liquid a script tag starts (the same defaults Liquid.init uses), and who it says the person is.
export function tagTarget(tag) {
  const d = tag.dataset;
  return { server: String(d.server || serverFromScriptSrc(tag.src) || '').replace(/\/$/, ''), project: d.project || location.host };
}
export function tagIdentity(tag) {
  const d = tag.dataset;
  return { token: d.token || null, user: d.userId ? { id: d.userId, name: d.userName || d.userId, email: d.userEmail || undefined, tenant: d.userTenant || undefined } : null };
}

const defined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));
// A deep copy of plain data (objects and arrays; anything else as it is), frozen if asked: what page code is handed
// (Liquid.changes, Liquid.session, events, runs), so nothing it does to it can change what Liquid itself goes by.
export function copyOut(v, freeze = false, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 24) return v;
  let out;
  if (Array.isArray(v)) out = v.map((x) => copyOut(x, freeze, depth + 1));
  else {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return v; // (elements, errors, maps: as they are)
    out = {};
    for (const k of Object.keys(v)) out[k] = copyOut(v[k], freeze, depth + 1);
  }
  return freeze ? Object.freeze(out) : out;
}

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
  return { user: { id: cut(String(id), 128), name: cut(String(name), 100), email: typeof u.email === 'string' ? u.email : undefined } };
}

// ---------- what Liquid keeps in localStorage ----------
// Apps that cache until the quota is hit leave no room: Liquid then makes room by dropping its own stale entries.
const lsOrNull = () => { try { return window.localStorage; } catch (_) { return null; } };
// (the keys are read first: browsers may reorder them as items are removed)
const lsKeys = (ls) => { const out = []; try { for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k && k.startsWith('liquid:')) out.push(k); } } catch (_) {} return out; };
let swept = false;
// "Seen healthy here lately" markers: one map, pruned as it is written (older versions kept one key per change version
// and never removed them; those are swept once per page).
function sweepLegacy(ls) {
  if (swept || !ls) return; swept = true;
  try { for (const k of lsKeys(ls)) if (k.startsWith('liquid:ok:')) ls.removeItem(k); } catch (_) {}
}
// true when this change version was reported healthy from here in the last ten minutes; otherwise notes it now
function recentlyOk(key) {
  const ls = lsOrNull(); if (!ls) return false;
  const now = Date.now(); const ttl = 10 * 60000;
  let map = {};
  try { map = JSON.parse(ls.getItem('liquid:ok') || '{}') || {}; } catch (_) { map = {}; }
  if (now - Number(map[key] || 0) < ttl) return true;
  for (const k of Object.keys(map)) if (!(now - Number(map[k]) < ttl)) delete map[k];
  map[key] = now;
  const keys = Object.keys(map); for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete map[k];
  try { ls.setItem('liquid:ok', stringify(map)); } catch (_) {}
  sweepLegacy(ls);
  return false;
}
// What the runtime remembers per change about the pages it held on (liquid:seen:<change id>): the changes this page
// runs keep theirs (refresh() keeps the list), others' go after two weeks unused, and at most 200 are kept.
const liveIds = new Set();
const SEEN = 'liquid:seen:';
const seenAt = (ls, k) => { try { const j = JSON.parse(ls.getItem(k) || 'null'); return Math.max(0, ...Object.values((j && j.p) || {}).map((x) => Number(x && x.at) || 0)); } catch (_) { return 0; } };
function pruneSeen(ls, all = false) {
  if (!ls) return false;
  let freed = false;
  try {
    const keys = lsKeys(ls).filter((k) => k.startsWith(SEEN) && !liveIds.has(k.slice(SEEN.length)));
    const old = Date.now() - 14 * 86400000;
    const dated = keys.map((k) => [k, seenAt(ls, k)]).sort((a, b) => b[1] - a[1]);
    dated.forEach(([k, at], i) => { if (all || at < old || i >= 200) { ls.removeItem(k); freed = true; } });
  } catch (_) {}
  return freed;
}
// Room for something that matters (the device id): Liquid's markers, what it remembers about changes this page
// doesn't run, and other people's cached change lists go first.
function freeStorage(ls, keepPrefix = '') {
  let freed = pruneSeen(ls, true);
  try {
    for (const k of lsKeys(ls)) {
      if (k === 'liquid:ok' || k.startsWith('liquid:ok:') || (k.endsWith(':changes') && !(keepPrefix && k.startsWith(keepPrefix)))) { ls.removeItem(k); freed = true; }
    }
  } catch (_) {}
  return freed;
}

// A device id for signed-out visitors, kept in localStorage. Where that is full, Liquid makes room (above), then keeps
// it in a first-party cookie and the tab's sessionStorage, so the visitor stays one person (with their changes) from
// page to page. Where localStorage is missing or refused but cookies work (an Android WebView with DOM storage off),
// the cookie keeps the id. Where both are blocked (Safari "block all cookies", sandboxed frames, partitioned
// third-party storage) each page load gets its own random id: never one shared by every such visitor.
let memoryDevice = null;
const lsAvailable = () => { try { const ls = window.localStorage; ls.getItem('liquid:device'); return true; } catch (_) { return false; } };
const DEVICE_KEY = 'liquid:device'; const DEVICE_COOKIE = 'liquid_device';
const randomId = () => 'dev_' + (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2));
const readCookie = (name) => { try { const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([\\w:.-]{1,128})(?:;|$)`)); return m ? m[1] : null; } catch (_) { return null; } };
function writeCookie(name, value, maxAge) {
  try { document.cookie = `${name}=${value}; max-age=${maxAge}; path=/; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`; } catch (_) {}
}
let memoryDeviceCookie = false;
function deviceId(keepPrefix, guest = true) {
  if (memoryDevice) {
    // an id made for a signed-in person (no cookie) that a guest now uses: kept for the next page load
    if (guest && !memoryDeviceCookie && !lsAvailable()) { writeCookie(DEVICE_COOKIE, memoryDevice, 400 * 86400); memoryDeviceCookie = true; }
    return memoryDevice;
  }
  const ls = lsOrNull();
  let id = null;
  let lsWorks = !!ls;
  try { id = ls && ls.getItem(DEVICE_KEY); } catch (_) { lsWorks = false; }
  if (!lsWorks) {
    // no localStorage: the cookie (if cookies work: written, then read back), else this page load only
    const known = readCookie(DEVICE_COOKIE);
    if (known) { memoryDeviceCookie = true; return (memoryDevice = known); }
    const fresh = randomId();
    if (guest) { writeCookie(DEVICE_COOKIE, fresh, 400 * 86400); memoryDeviceCookie = true; } // (kept for the next page load when cookies work)
    return (memoryDevice = fresh);
  }
  const fromCookie = id ? null : readCookie(DEVICE_COOKIE);
  let fromSession = null;
  if (!id && !fromCookie) { try { fromSession = sessionStorage.getItem(DEVICE_KEY); } catch (_) {} }
  id = id || fromCookie || fromSession || randomId();
  let saved = false;
  try { if (ls.getItem(DEVICE_KEY) !== id) ls.setItem(DEVICE_KEY, id); saved = true; } catch (_) {
    if (freeStorage(ls, keepPrefix)) { try { ls.setItem(DEVICE_KEY, id); saved = true; } catch (_) {} }
  }
  if (saved) { if (fromCookie) writeCookie(DEVICE_COOKIE, '', 0); }
  else { writeCookie(DEVICE_COOKIE, id, 400 * 86400); try { sessionStorage.setItem(DEVICE_KEY, id); } catch (_) {} }
  return (memoryDevice = id);
}

// The person's time zone (for their scheduled server functions). Intl's first answer on a page costs tens of
// milliseconds of main thread on a slow phone (it loads time zone data), so it is never worked out while the page
// starts: what this browser learnt before is used while the UTC offset is the same, and otherwise it is worked out
// some 20 s later when the browser is idle and goes with the next session (the server keeps the one it has meanwhile).
const TZ_KEY = 'liquid:tz';
let tzLearnt = null;
function knownTimezone() {
  if (tzLearnt) return tzLearnt;
  try { const c = JSON.parse(localStorage.getItem(TZ_KEY) || 'null'); if (c && typeof c.tz === 'string' && c.off === new Date().getTimezoneOffset()) return c.tz; } catch (_) {}
  return null;
}
function learnTimezone(then) {
  if (knownTimezone()) return () => {};
  const work = () => {
    let tz = null;
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (_) {}
    if (!tz) return;
    tzLearnt = tz;
    try { localStorage.setItem(TZ_KEY, stringify({ tz, off: new Date().getTimezoneOffset() })); } catch (_) {}
    then(tz);
  };
  let idleId = null;
  const timer = setTimeout(() => { idleId = typeof requestIdleCallback === 'function' ? requestIdleCallback(work, { timeout: 10000 }) : (work(), null); }, 20000);
  return () => { clearTimeout(timer); if (idleId != null && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId); };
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

// A page Chrome prerenders (speculation rules) may never be shown: Liquid applies what it has cached but says nothing
// to its server (no session, stream or health reports) until the page is actually opened.
const activation = () => (typeof document !== 'undefined' && document.prerendering ? new Promise((r) => document.addEventListener('prerenderingchange', () => r(), { once: true })) : null);

// Whether the person has typed or chosen anything in the page since it loaded, or is in a field right now: a reload
// could lose it. Values alone can't tell (React 19 sets a controlled field's defaultValue to its value on every
// update), so real input is recorded as it happens (watchTyping, from the start), and the values are checked too.
let typedSinceLoad = false;
const ownUi = (e) => { try { return (e.composedPath ? e.composedPath() : [e.target]).some((n) => n && n.nodeType === 1 && n.hasAttribute('data-liquid-ui')); } catch (_) { return false; } };
function watchTyping(listen) {
  for (const type of ['beforeinput', 'input', 'change', 'paste', 'drop']) listen(document, type, (e) => { if (!ownUi(e)) typedSinceLoad = true; }, true);
}
const inField = () => {
  const a = document.activeElement;
  return !!(a && a !== document.body && !a.hasAttribute('data-liquid-ui') && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)));
};
function typedInto() {
  if (typedSinceLoad || inField()) return true;
  try {
    for (const el of document.querySelectorAll('input, textarea, select')) {
      if (el.closest('[data-liquid-ui]')) continue;
      const t = (el.type || '').toLowerCase();
      if (el.tagName === 'SELECT') { if ([...el.options].some((o) => o.selected !== o.defaultSelected)) return true; }
      else if (t === 'checkbox' || t === 'radio') { if (el.checked !== el.defaultChecked) return true; }
      else if (t === 'file') { if (el.files && el.files.length) return true; }
      else if (!/^(hidden|submit|button|reset|image)$/.test(t) && el.value !== el.defaultValue) return true;
    }
    const a = document.activeElement;
    return !!(a && a.isContentEditable);
  } catch (_) { return true; }
}

// history.pushState / replaceState are wrapped once per page and call whichever core is running: a destroyed core is
// never held by them. destroy() puts the page's own functions back, unless the app or another tool has wrapped them
// since (then the wrappers stay, calling nothing of Liquid's).
let onHistory = null;
let historyNative = null; let historyWrappers = null;
function wrapHistory() {
  if (typeof history === 'undefined') return;
  if (historyWrappers) { for (const m of ['pushState', 'replaceState']) if (history[m] === historyNative[m]) history[m] = historyWrappers[m]; return; }
  historyNative = {}; historyWrappers = {};
  for (const m of ['pushState', 'replaceState']) {
    const orig = history[m];
    historyNative[m] = orig;
    history[m] = historyWrappers[m] = function () { const r = orig.apply(this, arguments); try { if (onHistory) onHistory(); } catch (_) {} return r; };
  }
}
function unwrapHistory() {
  if (!historyWrappers) return;
  for (const m of ['pushState', 'replaceState']) if (history[m] === historyWrappers[m]) history[m] = historyNative[m];
}
// Element.prototype.attachShadow likewise (Liquid watches shadow roots made after it started).
let attachNative = null; let attachOurs = null;
function hookAttachShadow() {
  if (typeof Element === 'undefined') return;
  const proto = Element.prototype;
  if (attachOurs) { if (proto.attachShadow === attachNative) proto.attachShadow = attachOurs; return; }
  const before = proto.attachShadow;
  patchAttachShadow((root) => observeNewShadowRoot(root));
  if (proto.attachShadow !== before) { attachNative = before; attachOurs = proto.attachShadow; }
}
function unhookAttachShadow() { if (attachOurs && typeof Element !== 'undefined' && Element.prototype.attachShadow === attachOurs) Element.prototype.attachShadow = attachNative; }

// A Trusted Types policy name can be created once per page: it is set once per name (destroy() then init() with the
// same data-trusted-types reuses it).
let ttNameSet = null;

export const domReady = () => new Promise((r) => (typeof document === 'undefined' || document.readyState !== 'loading' ? r() : document.addEventListener('DOMContentLoaded', () => r(), { once: true })));

// What Liquid left in a copy of the page someone else saved (a crawler's or prerender service's render, a CDN's or
// service worker's cached HTML, a "save page"): its nodes, its widget's host, elements it hid. Taken away when Liquid
// starts, before it applies anything, so a change that is off now never shows and nothing shows twice. (Liquid's own
// script tag may carry data-liquid: scripts are left alone.)
// While the page is still loading, the leftovers further down are only there once its HTML is in (DOMContentLoaded):
// what this page's scripts make meanwhile (Liquid's own early styles, where a browser has no adoptedStyleSheets) is
// noted as it is made, through document.createElement, so that second look never takes it for a leftover; the
// parser never goes through createElement. (A node marked with Symbol.for('liquid.own') is never a leftover either.)
const OWN_MARK = typeof Symbol === 'function' ? Symbol.for('liquid.own') : '__liquidOwn';
export function removeLeftovers() {
  if (typeof document === 'undefined') return;
  const loading = document.readyState === 'loading';
  let made = null; let stopNoting = null;
  if (loading) {
    made = new WeakSet();
    let noting = true; const restores = [];
    for (const name of ['createElement', 'createElementNS']) {
      const orig = document[name]; const own = Object.prototype.hasOwnProperty.call(document, name);
      if (typeof orig !== 'function') continue;
      const wrapper = function () { const el = orig.apply(this, arguments); if (noting) { try { made.add(el); } catch (_) {} } return el; };
      try { document[name] = wrapper; } catch (_) { continue; }
      restores.push(() => { if (document[name] !== wrapper) return; try { if (own) document[name] = orig; else delete document[name]; } catch (_) {} });
    }
    // (a reference someone took meanwhile keeps working: it calls through, noting nothing)
    stopNoting = () => { noting = false; for (const r of restores) r(); };
  }
  const ours = (el) => { for (let n = el; n && n.nodeType === 1; n = n.parentNode) { if (n[OWN_MARK] || (made && made.has(n))) return true; } return false; };
  const sweep = (late) => {
    try {
      // (one query: on a page with nothing of Liquid's in it, as nearly always, that is all)
      const found = document.querySelectorAll('[data-liquid]:not(script), liquid-widget, [data-liquid-ui], [data-liquid-hidden], [data-liquid-patched]');
      for (const el of [...found]) {
        if (late && ours(el)) continue;
        if (el.matches('[data-liquid]:not(script), liquid-widget, [data-liquid-ui]')) { el.remove(); continue; }
        if (el.hasAttribute('data-liquid-hidden')) {
          if (el.style && el.style.getPropertyValue('display') === 'none') el.style.removeProperty('display');
          el.removeAttribute('data-liquid-hidden');
          if (el.getAttribute('style') === '') el.removeAttribute('style');
        }
        el.removeAttribute('data-liquid-patched');
      }
    } catch (_) {}
  };
  sweep(false);
  if (loading) document.addEventListener('DOMContentLoaded', () => { sweep(true); stopNoting(); }, { once: true });
}

// Liquid.destroy({ forget: true }): everything Liquid keeps in this browser goes (localStorage and sessionStorage under
// "liquid:", the device cookie), for a person who withdraws consent.
export function forgetStorage() {
  for (const get of [() => window.localStorage, () => window.sessionStorage]) {
    let st = null; try { st = get(); } catch (_) {}
    if (!st) continue;
    for (const k of lsKeys(st)) { try { st.removeItem(k); } catch (_) {} }
  }
  writeCookie(DEVICE_COOKIE, '', 0);
  memoryDevice = null; memoryDeviceCookie = false;
}

export function createCore(settings, boot = {}) {
  const ev = emitter();
  const server = settings.server;
  const project = settings.project;
  const api = new LiquidApi({ server, project, credentials: settings.credentials, client: VERSION });
  setServerBase(server);
  // Everything Liquid listens to on the page, taken off again by destroy().
  const cleanups = [];
  const listen = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); cleanups.push(() => target.removeEventListener(type, fn, opts)); };
  removeLeftovers(); // (before anything of this Liquid is in the page)
  watchTyping(listen);
  let destroyed = false;
  const active = activation();
  const whenActive = () => active || Promise.resolve();
  const url = new URL(location.href);
  const safeParam = url.searchParams.get('liquid');
  if (safeParam === 'off' || safeParam === 'safe') { try { sessionStorage.setItem('liquid:safe', '1'); } catch (_) {} }
  if (safeParam === 'on') { try { sessionStorage.removeItem('liquid:safe'); } catch (_) {} }
  const safeMode = (() => { try { return sessionStorage.getItem('liquid:safe') === '1'; } catch (_) { return false; } })();

  const state = {
    settings, safeMode, user: null, owner: false, session: null, changes: [], notifications: [], online: true, runs: new Map(), ready: false, features: {}, brand: null, outdated: null, adminPause: null,
  };

  setStyleNonce(settings.nonce);
  const ttWanted = settings.trustedTypesPolicy || null;
  if (ttWanted !== ttNameSet) { setTrustedTypesPolicyName(ttWanted); ttNameSet = ttWanted; }
  hookAttachShadow();
  // data-network="false" keeps Liquid from looking at the app's API traffic at all; on routes it stays out of
  // (data-exclude) nothing is recorded.
  if (settings.network !== false) installNetworkObserver({ liquidServer: server, apiOrigins: settings.apiOrigins || [], excluded: () => excludedHere() });

  let stores = null;
  let cacheKey = `liquid:${project}`;
  const logs = [];
  const ready = hydrationReady();

  // Changes can start (from cache) before the session exists. Anything that needs the server waits
  // for the session; if it never comes, the error is marked transient so it never counts as a crash.
  const transient = (e) => { e.transient = true; return e; };
  // (a new person, Liquid.identify(), waits for their own session: the gate closes again)
  let sessionResolve; let sessionPromise;
  const closeGate = () => { sessionPromise = new Promise((r) => { sessionResolve = r; }); };
  closeGate();
  const whenSession = (ms = 15000) => (api.signedIn ? Promise.resolve() : Promise.race([sessionPromise, new Promise((_, rej) => setTimeout(() => rej(transient(new Error('Liquid is offline right now'))), ms))]));
  const isTransient = (e) => !e.status || e.status === 401 || e.status === 429 || e.status >= 502;
  const gated = (fn) => (...a) => whenSession().then(() => fn(...a)).catch((e) => { throw isTransient(e) ? transient(e) : e; });
  const gatedApi = { get: gated((p, o) => api.get(p, o)), put: gated((p, b, o) => api.put(p, b, o)), post: gated((p, b, o) => api.post(p, b, o)), del: gated((p, o) => api.del(p, o)), onStatus: (fn) => api.onStatus(fn) };
  // (stores are read when a change first uses one; several at once in one request where the server says it can)
  const getStores = () => (stores ||= createStores(gatedApi, { cacheKey: `${cacheKey}:store`, batch: () => deltaServer || !!(state.features && state.features.storeBatch === true), whenSession: () => whenSession() }));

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
    // strict pages (data-csp="strict"; data-trusted-types names the policy the page allows): the runtime goes straight
    // to what works there, without probing (each probe is a CSP violation report)
    csp: settings.csp === 'strict' ? 'strict' : null,
    trustedTypes: settings.trustedTypesPolicy || null,
  });

  // ---------- runtime events -> server + UI ----------
  const reported = new Set();
  function onRuntimeEvent(type, data) {
    if (destroyed) return;
    if (type === 'changed') { ev.emit('changes', mergedChanges()); return; }
    if (type === 'toast') { ev.emit('toast', data); return; }
    if (type === 'change-error') { ev.emit('change-error', data); return; }
    if (type === 'health' || type === 'change-crashed') {
      if (data.preview || settings.check) return; // previews report through their run; checks report themselves
      const status = type === 'change-crashed' ? 'crashed' : data.status;
      // (per layout: an "ok" at another layout is what tells the server a break is a layout variant)
      const layout = data.layout || viewportClass().layout;
      // (a report that says something about the page's setup, or about something outside overwriting the change, is its own)
      const notes = Array.isArray(data.environment) && data.environment.length ? ':env' : '';
      const over = data.overridden ? ':over' : '';
      const key = `${data.id}:${data.version}:${status}:${location.pathname}:${layout}${notes}${over}`;
      if (reported.has(key)) return;
      if (reported.size > 500) reported.clear();
      reported.add(key);
      // A change seen healthy here recently needs no "ok" report on every page view.
      const known = state.changes.find((c) => c.id === data.id);
      const markedBroken = known && ['broken', 'needs-attention'].includes(known.status); // its "ok" puts it right on the server
      if (status === 'ok' && !markedBroken && !notes && !over && recentlyOk(`${data.id}:${data.version}:${layout}`)) return;
      const body = { id: data.id, version: data.version, status, url: location.href, route: data.route || location.pathname, missing: data.missing, failedChecks: data.failedChecks, dead: data.dead, language: data.language || (document.documentElement && document.documentElement.lang) || settings.lang || navigator.language, layout, pointer: data.pointer || viewportClass().pointer, errors: data.errors || (data.error ? [data.error] : []),
        // (passed through as the runtime gives them: setup problems such as a refused Trusted Types policy, and a change
        // whose writes something outside keeps overwriting)
        ...(notes ? { environment: data.environment } : {}), ...(data.overridden ? { overridden: true, overriddenSelectors: data.overriddenSelectors } : {}) };
      if (status !== 'ok') {
        // (the page context passed through beforeSend wins for the address; the runtime knows the page's language best)
        if (settings.repairSnapshots !== false) { Object.assign(body, sendable(buildPageContext({ light: true }))); if (data.language) body.language = data.language; if (data.layout) body.layout = data.layout; if (data.pointer) body.pointer = data.pointer; } else body.url = location.origin + location.pathname;
        const title = data.title || 'A change';
        // (anchors never seen at this layout are a layout variant in the making, which the server leaves alone: no toast)
        const layoutOnly = status === 'broken' && Array.isArray(data.missing) && data.missing.length > 0 && data.missing.every((m) => m && m.established === false) && !(data.failedChecks && data.failedChecks.length);
        if (!layoutOnly) ev.emit('toast', status === 'crashed'
          ? { message: `“${title}” hit an error and was switched off. Liquid will try to fix it.`, messageKey: '“{title}” hit an error and was switched off. Liquid will try to fix it.', messageVars: { title }, tone: 'warn' }
          : { message: 'One of your changes no longer fits this page. Liquid is repairing it.', tone: 'warn' });
      }
      queueHealth(body);
      // (for the app's own monitoring: what was reported, without the page snapshot)
      ev.emit('health', { id: body.id, version: body.version, status, missing: body.missing, failedChecks: body.failedChecks, errors: body.errors, url: body.url, layout: body.layout });
    }
  }
  // Health reports from one page view go out together, in one request (a page with thirty changes for everyone
  // would otherwise send thirty).
  // (An outdated copy sends none: its runtime may be what broke, and the server can't act on its reports.)
  let healthQueue = []; let healthTimer = null;
  // leaving the page (multi-page apps navigate often) sends what is queued, with keepalive
  listen(window, 'pagehide', () => {
    if (!healthQueue.length || !api.signedIn || state.outdated) return;
    clearTimeout(healthTimer); healthTimer = null;
    const batch = healthQueue.splice(0, 50);
    try { api.beacon('/v1/health', { reports: batch }); } catch (_) {}
  });
  function queueHealth(body) {
    healthQueue.push(body);
    if (healthTimer) return;
    healthTimer = setTimeout(async () => {
      // a prerendered page reports once it is shown, with its session
      await whenActive();
      try { await whenSession(); } catch (_) { healthTimer = null; return; } // kept for pagehide or the next report
      const batch = healthQueue.splice(0, 50); healthTimer = null;
      if (destroyed || state.outdated) return;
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
  // (fails closed: an address or pattern too long to match counts as excluded)
  const excludedHere = () => Array.isArray(settings.exclude) && settings.exclude.length > 0 && matchRoute(settings.exclude, location, { unknown: true });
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
  let syncTimer = null; let lastNavAt = 0;
  function onNavigate() {
    if (destroyed) return;
    lastNavAt = Date.now();
    clearTimeout(syncTimer);
    // history.pushState runs inside the app's router (Angular's zone): the timer starts outside it.
    syncTimer = outsideZone(() => setTimeout(async () => { if (destroyed) return; await applyExclusion(); runtime.sync(); ev.emit('route', location.pathname); recheckIdentity(); syncTagIdentity(); }, 30));
  }

  // ---------- identity written into the script tag (data-token / data-user-*) ----------
  // Turbo, htmx, Livewire and pjax swap the body on navigation, signing in and out included: the new page's Liquid
  // tag carries the new person (or none), so it is read again after each such navigation.
  // (settings.identityFromTag: set by Liquid.init when the identity came from the tag, or there is none yet)
  const subOf = (t) => { try { return JSON.parse(atob(String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub || null; } catch (_) { return null; } };
  const idOf = (t) => (t.token ? subOf(t.token) || t.token : (t.user && t.user.id) || null);
  const curIdentity = () => ({ token: settings.token || null, user: settings.user || null });
  const isOwnTag = (x) => isLiquidTag(x);
  const forThisLiquid = (x) => { const t = tagTarget(x); return t.server === server && t.project === project; };
  let identityTag = boot.tag || null; // the tag the person was last read from
  // The tag that says who the person is: the one last read while it is still in the page (Turbo 8 morphs its
  // attributes in place), else the newest tag for this server and project (a body swap that brought its own).
  function readTag() {
    let tag = identityTag && identityTag.isConnected ? identityTag : null;
    if (!tag) {
      const tags = [...document.querySelectorAll('script[src], script[data-liquid]')].filter((x) => isOwnTag(x) && forThisLiquid(x));
      tag = tags[tags.length - 1] || null;
      if (tag) identityTag = tag;
    }
    return tag ? tagIdentity(tag) : null;
  }
  async function syncTagIdentity(fromTag = null) {
    if (destroyed || !settings.identityFromTag || settings.identity || settings.session) return;
    const t = fromTag || readTag();
    if (!t) return;
    if (idOf(curIdentity()) === idOf(t)) { if (t.token && t.token !== settings.token) settings.token = t.token; return; } // a fresh token for the same person
    await core.reidentify(t.user, t.token);
  }
  // Another copy of Liquid's tag ran after this one started, for this same server and project (index.js checks): the
  // next page's tag after a swap, or the same tag included twice. It speaks for the person only when it is the page's
  // tag now: the one Liquid read is gone, or the page was just swapped or navigated (never while the page is still
  // loading: both tags are in its HTML), or it names a person where there was none. A duplicate never signs someone
  // out or swaps in someone else.
  let warnedTag = false;
  function adoptTag(tag) {
    if (destroyed || !settings.identityFromTag || settings.identity || settings.session) return;
    const t = tagIdentity(tag); const ranAt = Date.now();
    const inHtml = document.readyState === 'loading';
    const decide = (late) => {
      if (destroyed) return;
      const cur = idOf(curIdentity()); const next = idOf(t);
      const swapped = !identityTag || !identityTag.isConnected || (!inHtml && lastNavAt && lastNavAt > ranAt - 5000);
      if (swapped || (!cur && next)) { identityTag = tag; syncTagIdentity(t).catch(() => {}); return; }
      if (cur === next) { if (t.token && t.token !== settings.token) settings.token = t.token; return; }
      // A swap may say so a moment after its new tag ran (a router pushing the new address after rendering).
      if (!late && !inHtml) { setTimeout(() => decide(true), 1500); return; }
      if (!warnedTag) { warnedTag = true; console.warn('[liquid] a second Liquid script tag on this page names a different person; Liquid keeps the person it started with. Pass the person once (one tag, or Liquid.identify()).'); }
    };
    decide(false);
  }

  // ---------- identity from the app (data-identity="/api/me") ----------
  // Server-rendered apps and admin panels often know the signed-in person only on the server. Liquid asks
  // a same-origin endpoint, and asks again after navigation (sign-in and sign-out happen without reloads).
  let identityCheckedAt = 0; let identityBusy = false;
  async function fetchIdentity() {
    if (!settings.identity) return null;
    try {
      const r = await (pageFetch || fetch)(new URL(settings.identity, pageBase()).href, { credentials: 'include', redirect: 'manual', headers: { Accept: 'application/json' } });
      if (!r.ok) return { anonymous: true };
      return normalizeIdentity(await r.json()) || { anonymous: true };
    } catch (_) { return null; }
  }
  async function recheckIdentity() {
    if (!settings.identity || identityBusy || settings.session || Date.now() - identityCheckedAt < 20000) return;
    identityBusy = true; identityCheckedAt = Date.now();
    try {
      const got = await fetchIdentity();
      if (!got || destroyed) return;
      const current = state.user && !settings.anonymousFromIdentity ? state.user.id : null;
      const next = got.token ? 'token' : got.user ? got.user.id : null;
      if (got.anonymous && current) { settings.anonymousFromIdentity = true; await core.reidentify(null, null); }
      else if (!got.anonymous && (next === 'token' || next !== current)) { settings.anonymousFromIdentity = false; await core.reidentify(got.user || null, got.token || null); }
    } finally { identityBusy = false; }
  }
  wrapHistory();
  onHistory = onNavigate;
  cleanups.push(() => { if (onHistory === onNavigate) onHistory = null; });
  api.onStatus((online) => { if (online && !destroyed) runtime.retryWaiting(); });
  listen(window, 'popstate', onNavigate);
  listen(window, 'hashchange', onNavigate);
  if (window.navigation && window.navigation.addEventListener) listen(window.navigation, 'navigatesuccess', onNavigate);
  for (const evName of ['turbo:load', 'htmx:afterSettle', 'htmx:historyRestore', 'astro:page-load', 'phx:page-loading-stop', 'livewire:navigated', 'pjax:end']) listen(document, evName, onNavigate);
  // a swap about to happen (its new page's Liquid tag may run before the address changes)
  for (const evName of ['turbo:visit', 'turbo:before-render', 'htmx:beforeSwap', 'astro:before-swap', 'livewire:navigate', 'pjax:send']) listen(document, evName, () => { lastNavAt = Date.now(); });
  // Turbo, htmx, Livewire and pjax keep a copy of each page for Back (htmx in localStorage too): Liquid takes its
  // changes off just before the copy is made, so a restored page never holds stale copies of them (duplicated buttons,
  // hides that can't be undone, a change that was turned off); they come back once the next page is in. (htmx,
  // Livewire and pjax take their copy at once: if no swap follows, they come back after 3 s anyway.)
  let snapshotTimer = null;
  const snapshotResume = () => { clearTimeout(snapshotTimer); snapshotTimer = null; if (cachePaused && !destroyed) { cachePaused = false; runtime.setPaused(userPaused || routePaused); } };
  const snapshotStrip = (fallbackMs) => {
    if (destroyed) return;
    cachePaused = true; runtime.stripNow(); runtime.setPaused(true);
    clearTimeout(snapshotTimer); snapshotTimer = fallbackMs ? setTimeout(snapshotResume, fallbackMs) : null;
  };
  cleanups.push(() => clearTimeout(snapshotTimer));
  listen(document, 'turbo:before-cache', () => snapshotStrip(0));
  for (const evName of ['htmx:beforeHistorySave', 'livewire:navigating', 'pjax:beforeReplace']) listen(document, evName, () => snapshotStrip(3000));
  for (const evName of ['turbo:render', 'turbo:load', 'htmx:afterSwap', 'htmx:historyRestore', 'htmx:afterSettle', 'livewire:navigated', 'pjax:end']) listen(document, evName, snapshotResume);
  listen(window, 'pageshow', (e) => { if (e.persisted) onNavigate(); });

  // An app that replaces <html> itself (document.replaceChild: some legacy loaders and test harnesses) takes the root
  // Liquid watches with it: the new root is watched too, and every change's watchers look at it again.
  if (typeof MutationObserver === 'function') {
    let docRoot = document.documentElement;
    const rootWatch = new MutationObserver(() => {
      const r = document.documentElement;
      if (!r || r === docRoot || destroyed) return;
      docRoot = r; startWatching(); observeNewShadowRoot(r);
    });
    rootWatch.observe(document, { childList: true });
    cleanups.push(() => rootWatch.disconnect());
  }

  function navigate(path) {
    // (a relative path goes where a link with it would: the page's <base href> counts)
    const u = new URL(path, pageBase());
    // (protocol and host, not origin: an app served from capacitor:// or tauri:// has an origin of "null")
    if (originKey(u) !== originKey(location)) throw new Error('ctx.navigate only goes to pages of this app');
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
  // The snapshot is built to the size the server gives the agent (its session answer's snapshotChars), so what is
  // left out is chosen here, where the page is: navigation, sidebars, headers, footers and what is far off-screen
  // shrink first; the main content, what is in view and the element the person pointed at stay.
  const snapshotBudget = () => { const n = Number(state.session && state.session.snapshotChars); return n >= 2000 ? Math.min(n, 400000) : SNAPSHOT_CHARS; };
  function buildPageContext({ picked = null, light = false } = {}) {
    const budget = snapshotBudget();
    const snap = domSnapshot({ maxChars: light ? Math.min(budget, 40000) : budget, picked });
    return pageContextOf(snap, detectFrameworks(), light ? undefined : styleProfile(), { picked, light });
  }
  // The same for a request to the agent, giving the page back between its parts (on a page of 100k+ elements they
  // would otherwise be one long task).
  async function buildPageContextSliced({ picked = null } = {}) {
    const snap = await domSnapshotSliced({ maxChars: snapshotBudget(), picked });
    await nextTask(); const frameworks = detectFrameworks();
    await nextTask(); const style = styleProfile();
    await nextTask();
    return pageContextOf(snap, frameworks, style, { picked: picked && picked.isConnected ? picked : null, light: false });
  }
  function pageContextOf(snap, frameworks, style, { picked, light }) {
    let languages = [];
    try { languages = [...(navigator.languages || [navigator.language])].filter((l) => typeof l === 'string' && l).slice(0, 5); } catch (_) {}
    return {
      url: location.href, route: location.pathname, title: document.title,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      snapshot: snap.html, snapshotTruncated: snap.truncated,
      frameworks,
      style,
      endpoints: observedEndpoints().slice(0, light ? 15 : 60),
      picked: picked ? { selector: stableSelector(picked), description: describeEl(picked) } : null,
      execStrategy: currentStrategy(),
      // which layout the page is in (phone / tablet / desktop, by width) and the kind of pointer
      ...viewportClass(),
      // the page's language (what its text is in), and the person's own (what they read and write)
      language: (document.documentElement && document.documentElement.lang) || settings.lang || navigator.language,
      languages,
    };
  }

  // ---------- sessions and changes ----------
  function identity() {
    const s = settings;
    const timezone = knownTimezone();
    // (the liquid_device cookie, where localStorage is unavailable, is only ever written for guests)
    const dev = deviceId(cacheKey, !s.token && !(s.user && s.user.id));
    if (s.token) return { token: s.token, deviceId: dev, timezone };
    if (s.user && s.user.id) return { user: defined(s.user), deviceId: dev, timezone };
    return { user: { id: dev, name: 'You', anonymous: true }, deviceId: dev, timezone };
  }

  function loadCache() {
    try { const v = JSON.parse(localStorage.getItem(`${cacheKey}:changes`) || 'null'); return Array.isArray(v) ? v : null; } catch (_) { return null; }
  }
  function saveCache(list) { try { localStorage.setItem(`${cacheKey}:changes`, stringify(list)); localStorage.setItem(`liquid:${project}:last-cache`, cacheKey); } catch (_) {} }

  let seenPruned = false;
  let tzScheduled = false;
  // the first change list from the server (what a change is, for this person, is only known from it)
  let listLoaded = false; let listReady; const firstList = new Promise((r) => { listReady = r; });
  // hint { after, change }: a refetch for a pushed change asks for the list as of that push (a server whose cached
  // list is older reads it again: the refetch may reach another server before the news did); servers that don't know
  // the parameters ignore them.
  // A server that can answer "what changed since" stamps each list: a refetch for a pushed change then asks for just
  // that (?since=<stamp>): the changes updated since, and the ids of the whole list in order. Merged into the list this
  // page has; anything it can't place (a change newly reaching the person) means the whole list after all.
  let listCursor = null;
  let pauseSeq = 0; // pause notices pushed so far
  let deltaServer = false; // (its lists carry a stamp: it also reads several stores at once)
  function mergeDelta(prev, res) {
    if (!Array.isArray(res.ids)) return null;
    const fresh = new Map(res.changes.map((c) => [c.id, c]));
    const mine = new Map(prev.map((c) => [c.id, c]));
    const out = [];
    for (const id of res.ids) { const c = fresh.get(id) || mine.get(id); if (!c) return null; out.push(c); }
    return out;
  }
  // One list request at a time: a refetch asked for while another is on its way goes once that one is in (so a delta is
  // always merged into the list it was asked against, and an older answer never lands after a newer one).
  let refreshChain = Promise.resolve();
  function refresh(hint = null) {
    const run = refreshChain.then(() => fetchList(hint), () => fetchList(hint));
    refreshChain = run.catch(() => {});
    return run;
  }
  async function fetchList(hint = null) {
    // a refetch scheduled for a pushed change is covered by this one once it succeeds (it asked after the push came);
    // if this one fails, the scheduled one still runs
    const covering = pushTimer;
    if (covering && pushHint && (!hint || Number(pushHint.after) > Number(hint.after))) hint = pushHint; // (as of the newest push)
    const since = hint && listLoaded && listCursor != null ? listCursor : null;
    const params = [];
    if (hint && hint.after != null) { params.push(`after=${encodeURIComponent(hint.after)}`); if (hint.change) params.push(`change=${encodeURIComponent(hint.change)}`); }
    if (since != null) params.push(`since=${encodeURIComponent(since)}`);
    const base = state.changes;
    const pauseAsked = pauseSeq;
    const res = await api.get(`/v1/changes${params.length ? `?${params.join('&')}` : ''}`);
    // (an answer without a list is never taken as "no changes": that would take them all off and empty the cache)
    if (!res || !Array.isArray(res.changes)) { const e = new Error('Liquid answered without the list of changes'); e.code = 'bad-response'; throw e; }
    if (covering && pushTimer === covering) { clearTimeout(pushTimer); pushTimer = null; pushHint = null; }
    if (destroyed) return state.changes;
    if (!listLoaded) { listLoaded = true; listReady(); }
    // a server that knows about pauses says in every list whether one is on (null: none)
    // (not when the pause was pushed after this list was asked for: the push is newer)
    if ('paused' in res && pauseAsked === pauseSeq) setAdminPause(res.paused);
    // (a delta is merged into the list it was asked against; anything else is the whole list)
    let list = res.changes;
    if (res.delta === true) {
      list = since != null && state.changes === base ? mergeDelta(base, res) : null;
      if (!list) { listCursor = null; return fetchList(); } // (the list moved meanwhile, or the delta can't be placed: the whole one)
    }
    listCursor = res.stamp != null ? res.stamp : null;
    if (res.stamp != null) deltaServer = true;
    state.changes = list;
    for (const c of state.changes) liveIds.add(c.id);
    if (!seenPruned) { seenPruned = true; setTimeout(() => pruneSeen(lsOrNull()), 3000); } // once a page, when it is quiet
    saveCache(state.changes);
    if (!safeMode) await runtime.setChanges(state.changes.filter((c) => c.status !== 'draft'));
    ev.emit('changes', mergedChanges());
    return state.changes;
  }

  // ---------- an admin's emergency pause ----------
  // The session answer (and a push to every browser of the project) says whether an admin paused Liquid: "everyone"
  // (changes for everyone are off) or "all" (every change is off). Liquid takes them off the page at once and forgets
  // the cached list, so a later start doesn't bring them back before the server is asked. Liquid.on('admin-pause')
  // and core.state.adminPause tell the widget and the app.
  const PAUSE_KEY = `liquid:${project}:paused`;
  function pauseSeen() { try { const v = JSON.parse(localStorage.getItem(PAUSE_KEY) || 'null'); return v && Date.now() - Number(v.at) < 10 * 60000 ? v : null; } catch (_) { return null; } }
  const forPause = (list, p) => (p === 'all' ? [] : p === 'everyone' ? list.filter((c) => c.scope !== 'global') : list);
  function setAdminPause(value) {
    const p = value === 'all' || value === 'everyone' ? value : null;
    const was = state.adminPause;
    state.adminPause = p;
    if (p !== was) listCursor = null; // (a list filtered for a pause is no base for a delta)
    try { localStorage.setItem(PAUSE_KEY, stringify({ p, at: Date.now() })); } catch (_) {}
    if (p) {
      const ls = lsOrNull();
      if (ls) for (const k of lsKeys(ls)) if (k.startsWith(`liquid:${project}:`) && k.endsWith(':changes')) { try { ls.removeItem(k); } catch (_) {} }
      const keep = forPause(state.changes, p);
      if (keep.length !== state.changes.length) {
        state.changes = keep;
        if (!safeMode) runtime.setChanges(keep.filter((c) => c.status !== 'draft')).catch(() => {});
        ev.emit('changes', mergedChanges());
      }
    }
    if (was !== p) ev.emit('admin-pause', p);
  }

  // ---------- requests that must reach the server, sooner or later ----------
  // An Undo that doesn't get through (offline, a server restarting) would let the proposal come back on the next page:
  // it waits here (localStorage, per person) and goes out when the connection is back or the next page starts, until
  // the server answers (2xx, or 404: already gone).
  const outboxKey = () => `${cacheKey}:outbox`;
  const readOutbox = () => { try { const v = JSON.parse(localStorage.getItem(outboxKey()) || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; } };
  const writeOutbox = (list) => { try { if (list.length) localStorage.setItem(outboxKey(), stringify(list.slice(-50))); else localStorage.removeItem(outboxKey()); } catch (_) {} };
  const retryable = (e) => !e.status || e.status >= 500 || e.status === 408 || e.status === 429 || e.status === 401;
  async function sendOrQueue(path, body) {
    try { return await api.post(path, body); }
    catch (e) { if (retryable(e)) { writeOutbox(readOutbox().filter((x) => x.path !== path).concat([{ path, body, at: Date.now() }])); return null; } if (e.status === 404) return null; throw e; }
  }
  let outboxBusy = null;
  function flushOutbox() {
    if (outboxBusy) return outboxBusy;
    outboxBusy = (async () => {
      const items = readOutbox(); if (!items.length || !api.signedIn) return;
      // (an Undo for a version kept meanwhile, in another tab or on another device, is dropped, not replayed: the list
      // says so once it is in)
      if (!listLoaded) await Promise.race([firstList, new Promise((r) => setTimeout(r, 5000))]);
      const kept = (it) => { const m = /^\/v1\/changes\/([^/]+)\/discard$/.exec(it.path); if (!m || !listLoaded) return false; const c = state.changes.find((x) => x.id === decodeURIComponent(m[1])); return !!(c && c.status !== 'draft' && c.version && it.body && c.version.version === it.body.version); };
      const left = [];
      for (const it of items) {
        if (kept(it)) continue;
        // (each one waits 10 s at most: a slow server never holds the others up for long)
        try { await api.post(it.path, it.body, { timeout: 10000 }); } catch (e) { if (retryable(e) && Date.now() - it.at < 7 * 86400000) left.push(it); }
      }
      const now = readOutbox(); const sent = new Set(items.map((x) => `${x.path}\n${x.at}`));
      writeOutbox(left.concat(now.filter((x) => !sent.has(`${x.path}\n${x.at}`))));
    })().catch(() => {}).finally(() => { outboxBusy = null; });
    return outboxBusy;
  }
  api.onStatus((online) => { if (online && !destroyed) flushOutbox(); });

  // ---------- a change pushed by the server ----------
  // { id, scope, version, stamp, spreadMs?, deleted? } (older servers send { id, scope }). What this page already has
  // (the same id with updatedAt === stamp: its own keep, another tab's refetch) needs nothing; a deleted change is
  // dropped here. The person's own changes are fetched at once; a change for everyone reaches every open browser at
  // once, so they refetch at a random moment within spreadMs (the server widens it as more browsers are connected;
  // 3 s from older servers), and several pushes within that window make one refetch.
  let pushTimer = null; let pushHint = null;
  function onChangesPush(data) {
    const d = data || {};
    // an admin paused or resumed Liquid for the project: what's paused comes off at once; on resume each browser asks
    // again at a random moment (the push reaches every browser of the project together)
    if (d.scope === 'project') {
      if ('paused' in d) { pauseSeq++; setAdminPause(d.paused); api.forgetSaved(); } // (a session saved before this says otherwise)
      if (!state.adminPause || state.adminPause === 'everyone') {
        if (!pushTimer) { const spread = Math.min(Math.max(Number(d.spreadMs) || 3000, 0), 60000); pushTimer = setTimeout(() => { pushTimer = null; refresh().catch(() => {}); }, Math.random() * spread); }
      }
      return;
    }
    const cur = d.id ? state.changes.find((c) => c.id === d.id) : null;
    if (d.deleted && d.id) {
      if (!cur) return;
      state.changes = state.changes.filter((c) => c.id !== d.id);
      saveCache(state.changes);
      if (!safeMode) runtime.setChanges(state.changes.filter((c) => c.status !== 'draft')).catch(() => {});
      ev.emit('changes', mergedChanges());
      return;
    }
    // (never for a push marked force: hiding for one person, an audience window opening or closing, which leave the
    // change's stamp as it was; nor when this page has it hidden)
    if (!d.force && d.stamp != null && cur && !cur.hidden && cur.updatedAt != null && String(cur.updatedAt) === String(d.stamp)) return;
    const hint = d.stamp != null ? { after: d.stamp, change: d.id } : null;
    if (d.scope !== 'global') { refresh(hint).catch(() => {}); return; }
    // (several pushes in one window: the refetch asks as of the newest)
    if (hint && (!pushHint || Number(hint.after) > Number(pushHint.after))) pushHint = hint;
    if (pushTimer) return; // one refetch is already on its way and will bring this too
    const spread = Math.min(Math.max(Number(d.spreadMs) || 3000, 0), 60000);
    pushTimer = setTimeout(() => { pushTimer = null; const h = pushHint; pushHint = null; refresh(h).catch(() => {}); }, Math.random() * spread);
  }

  let stopStream = null;
  let retryDelay = 2000; let failures = 0; let retryTimer = null; let attempt = 0;
  async function connect() {
    if (destroyed) return;
    clearTimeout(retryTimer);
    // A newer start (Liquid.identify() mid-way, a retry) or destroy() makes an older one stop where it is.
    const mine = ++attempt;
    const stale = () => destroyed || mine !== attempt;
    await applyExclusion();
    if (stale()) return;
    if (settings.session) return connectWithSession();
    if (settings.identity && !settings.token && !(settings.user && settings.user.id) && !settings.anonymousFromIdentity) {
      // While the app says who is signed in, the last person's cached changes already apply (it is almost always the
      // same person), so the page doesn't flash without them; a different person replaces them a moment later.
      // Only their styles apply (never their code, which could show that person's stored data), and nothing (the
      // store, the cache) is bound to them.
      if (!state.changes.length && !safeMode && pauseSeen() && !pauseSeen().p) {
        try {
          const last = localStorage.getItem(`liquid:${project}:last-cache`);
          const early = last ? JSON.parse(localStorage.getItem(`${last}:changes`) || 'null') : null;
          if (Array.isArray(early)) runtime.setChanges(early.filter((c) => c.status !== 'draft' && c.version && c.version.css).map((c) => ({ ...c, version: { ...c.version, version: `${c.version.version}:early`, js: '', server: [], anchors: [], checks: [] } })));
        } catch (_) {}
      }
      identityCheckedAt = Date.now();
      const got = await fetchIdentity();
      if (stale()) return;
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
    // The changes cached from the last visit apply before the server answers (no flash), but only once a session
    // answer says Liquid isn't paused by an admin (one seen in the last ten minutes counts); if no answer can be had
    // (Liquid is down, or slow), the cache applies anyway: Liquid down isn't Liquid paused.
    const cached = loadCache();
    const seen = pauseSeen();
    let cacheApplied = false;
    const applyCache = (p) => { if (cacheApplied || !cached || safeMode || stale()) return; cacheApplied = true; const list = forPause(cached, p); state.changes = list; runtime.setChanges(list.filter((c) => c.status !== 'draft')); };
    if (seen && !seen.p) applyCache(null);
    const cacheTimer = setTimeout(() => applyCache(seen ? seen.p : null), 4000);
    // a prerendered page waits until it is shown before it signs in
    if (active) { await active; if (stale()) { clearTimeout(cacheTimer); return; } }
    if (state.outdated) { clearTimeout(cacheTimer); return; }
    try {
      const sess = await api.start(ident);
      clearTimeout(cacheTimer);
      if (stale()) return;
      // (a session reused from this tab's earlier page says what the pause was then: the change list below says what it
      // is now; until it does, the last pause this browser saw decides)
      if (!sess.reused) setAdminPause(sess.paused);
      applyCache(sess.reused ? (seen ? seen.p : (sess.paused || null)) : state.adminPause);
      // (features.ask / features.approvals and brand, for the widget: the whole answer stays in state.session)
      state.session = sess; state.user = sess.user; state.owner = !!sess.owner; state.features = sess.features || {}; state.brand = sess.brand || null;
      runtime.user = { id: sess.user.id, name: sess.user.name };
      openRunChannel(sess.user.id);
      if (!knownTimezone() && !tzScheduled) { tzScheduled = true; cleanups.push(learnTimezone((tz) => { if (api.identity && !destroyed) api.identity = { ...api.identity, timezone: tz }; })); }
      if (ident.token) { try { localStorage.setItem(`liquid:${project}:token-user`, sess.user.id); } catch (_) {} }
      if (cacheKey !== `liquid:${project}:${sess.user.id}`) { cacheKey = `liquid:${project}:${sess.user.id}`; stores = null; }
      sessionResolve();
      retryDelay = 2000; failures = 0;
      ev.emit('session', sess);
      // what waited offline goes out (store writes, and Undos: the open runs are looked at once those are through, or
      // after 5 s, so a dismissed proposal doesn't come back; the change list doesn't wait for them)
      const outbox = flushOutbox();
      getStores().flush().catch(() => {});
      await refresh();
      if (stale()) return;
      startStream();
      Promise.race([outbox, new Promise((r) => setTimeout(r, 5000))]).then(() => { if (!stale()) resumeRuns(); });
      loadNotifications();
      runtime.retryWaiting();
    } catch (e) {
      clearTimeout(cacheTimer);
      if (stale() || state.outdated) return;
      applyCache(state.adminPause !== undefined && state.session ? state.adminPause : (seen ? seen.p : null));
      ev.emit('offline', e);
      // Back off (2 s doubling to a minute, with jitter) and only say so now and then, so an outage stays quiet.
      if (failures++ % 5 === 0) {
        // a request that never got an answer is often the page's own origin missing from the server's list, or the
        // page's Content-Security-Policy: say so
        let hint = '';
        if (!e.status) { let srvOrigin = server; try { srvOrigin = new URL(server).origin; } catch (_) {} hint = ` If it is running, this page's origin (${location.origin}) may be missing from "origins" in liquid.config.json (or LIQUID_ORIGINS), or the page's Content-Security-Policy may not allow ${srvOrigin} in connect-src.`; }
        console.warn(`[liquid] could not reach the Liquid server at ${server} - ${e.message}.${hint}`);
      }
      if (e.status === 401 || e.status === 403 || e.status === 400 || e.status === 404) retryDelay = Math.max(retryDelay, 30000);
      retryTimer = setTimeout(connect, retryDelay * (0.8 + Math.random() * 0.4));
      retryDelay = Math.min(retryDelay * 2, 60000);
    }
  }

  // Check mode (liquid check / CI): a pre-minted session, no widget, no health reports; exposes results.
  async function connectWithSession() {
    api.useToken(settings.session);
    state.session = { user: { id: 'check' } };
    cacheKey = `liquid:${project}:check`;
    sessionResolve();
    await refresh();
    if (destroyed) return;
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
    stopStream = null;
    if (destroyed || state.outdated) return;
    let opened = 0;
    const catchUp = () => { if (destroyed) return; refresh().catch(() => {}); loadNotifications(); };
    const handle = (type, data) => {
      if (destroyed) return;
      if (type === 'changes') onChangesPush(data);
      else if (type === 'store') stores && stores.applyRemote(data.changeId, data.key, data.value, data.version);
      else if (type === 'notification') {
        state.notifications.unshift(data); ev.emit('notifications', state.notifications);
        const shown = data.changeId && recentToasts.get(data.changeId);
        if (!(shown && Date.now() - shown < 20000)) ev.emit('toast', { message: data.title, tone: 'info' });
      }
      else if (type === 'verify') verifyRequest(data);
      else if (type === 'toast') ev.emit('toast', data);
      else if (type === 'resync') catchUp();
    };
    const open = (onEvent, { onLeaderOpen, onCatchUp, onPause, onActivity, onEnd } = {}) => api.stream('/v1/stream', onEvent, {
      // a reconnect may have missed pushes: catch up (and so do the other tabs this one serves)
      // (after a reconnect, at a random moment within 2 s: a server restart reconnects many browsers at once)
      onOpen: () => { if (opened++) setTimeout(() => { catchUp(); if (onCatchUp) onCatchUp(); }, Math.random() * 2000); if (onLeaderOpen) onLeaderOpen(); },
      pauseWhenHidden: true,
      onResume: () => setTimeout(() => { catchUp(); if (onCatchUp) onCatchUp(); }, Math.random() * 2000),
      onPause, onActivity, onEnd,
      // where event streams can't get through, check for changes now and then instead
      poll: async () => { catchUp(); if (onCatchUp) onCatchUp(); return { events: [] }; },
      pollMs: 20000,
    });
    stopStream = sharedStream(handle, open) || open(handle);
  }

  // One event stream per browser, not per tab: browsers allow only six connections per site over HTTP/1.1, which
  // a few tabs of an app serving Liquid from its own domain would use up (stalling the app's own requests). The tab
  // holding the stream (a Web Lock decides) passes events to the others over a BroadcastChannel.
  // - Only tabs someone is looking at ask for the lock; a background tab withdraws.
  // - The leader lets go whenever its stream does (a minute in the background, the back/forward cache, a frozen tab),
  //   and a leader in the background hands over to a visible tab that is waiting.
  // - The leader passes on the server's pings; a visible tab that hears nothing for 45 s (a leader that is stuck but
  //   still holds the lock) opens a stream of its own until a leader is heard again or it gets the lock.
  // - Where Web Locks are refused (sandboxed frames, opaque origins) each tab keeps its own stream.
  // settings.sharedStream = false keeps one stream per tab.
  function sharedStream(handle, open) {
    if (settings.sharedStream === false || typeof BroadcastChannel !== 'function' || !(navigator.locks && navigator.locks.request) || typeof AbortController !== 'function') return null;
    // an opaque origin (a sandboxed frame, file:// and custom schemes in some browsers) has no locks to share
    if (String(window.origin || location.origin) === 'null') return null;
    const who = state.user && state.user.id;
    if (!who) return null;
    const name = `liquid-stream:1:${settings.server}:${project}:${who}`;
    let bc = null;
    const openChannel = () => { try { bc = new BroadcastChannel(name); bc.onmessage = onMessage; return true; } catch (_) { bc = null; return false; } };
    let stopOwn = null; let release = null; let asking = null; let solo = null; let alone = false; let stopped = false;
    let leads = 0; let heard = Date.now(); let beats = 0; let lastBeat = 0; let hiddenAt = 0; let hiddenTimer = null; let watchTimer = null;
    const startedAt = Date.now();
    const visible = () => document.visibilityState !== 'hidden';
    const post = (m) => { try { if (bc) bc.postMessage(m); } catch (_) {} };
    const beat = () => { const t = Date.now(); if (t - lastBeat > 10000) { lastBeat = t; post({ type: '~alive' }); } };
    const stopSolo = () => { if (solo) { const s = solo; solo = null; s(); armWatch(); } };
    // a stream of this tab's own; it may have missed what came while no one was listening
    const startSolo = () => { if (solo || stopped || stopOwn) return; beats = 0; solo = open(handle); handle('resync'); };
    const withdraw = () => { if (asking) { const a = asking; asking = null; try { a.abort(); } catch (_) {} } };
    const stepDown = () => {
      clearTimeout(hiddenTimer);
      if (stopOwn) { const s = stopOwn; stopOwn = null; s(); }
      if (release) { const r = release; release = null; r(); }
      armWatch();
    };
    // A visible tab that follows (neither leads nor has a stream of its own) and hears nothing from the leader for 45 s
    // opens its own: one timer, due when the 45 s would be up (the leader's beats push it back), never while hidden.
    function armWatch() {
      if (stopped || watchTimer || !visible() || alone) return;
      watchTimer = setTimeout(() => {
        watchTimer = null;
        if (stopped || !visible() || stopOwn || solo) return; // (armed again when that changes)
        if (Date.now() - heard > 45000) startSolo(); else armWatch();
      }, Math.max(1000, heard + 45500 - Date.now()));
    }
    function onMessage(m) {
      const msg = (m && m.data) || {};
      if (!msg.type) return;
      if (msg.type === '~want') { if (stopOwn && !visible() && Date.now() - hiddenAt > 10000) stepDown(); return; }
      heard = Date.now(); // the leader (only it sends anything else)
      if (msg.type === '~alive') { if (solo && !alone && ++beats >= 2) stopSolo(); return; }
      if (stopOwn || solo) return;
      // (anything running in the page can post on this channel: a message to show is never taken from it,
      // notifications are fetched from the server instead, and a test request only with the server's own code)
      if (msg.type === 'toast') return;
      if (msg.type === 'notification') { loadNotifications(); return; }
      if (msg.type === 'verify') { verifyFromChannel(msg.data); return; }
      handle(msg.type, msg.data);
    }
    if (!openChannel()) return null;
    const lead = () => {
      if (stopped || stopOwn || asking || alone) return;
      const ac = new AbortController(); asking = ac;
      const asked = Date.now();
      navigator.locks.request(name, { signal: ac.signal }, () => new Promise((resolve) => {
        if (asking === ac) asking = null;
        if (stopped) { resolve(); return; }
        release = resolve; leads++;
        stopSolo();
        // A tab that waited for the lock, leads again, or leads long after it loaded may have missed pushes while no
        // one held the stream: everyone catches up, itself included.
        const catchUpAll = Date.now() - asked > 150 || leads > 1 || Date.now() - startedAt > 3000;
        let first = true;
        stopOwn = open((type, data) => { handle(type, data); post({ type, data }); }, {
          onLeaderOpen: () => { if (first) { first = false; if (catchUpAll) { post({ type: 'resync' }); handle('resync'); } } },
          onCatchUp: () => post({ type: 'resync' }),
          onActivity: beat,
          onPause: () => stepDown(),
          onEnd: () => stepDown(), // refused for good: no lock held by a tab without a stream
        });
      })).catch((e) => {
        if (asking === ac) asking = null;
        if (stopped || (e && e.name === 'AbortError')) return;
        alone = true; startSolo(); // Web Locks refused (SecurityError in a sandboxed frame): a stream of its own
      });
    };
    const onShow = () => {
      if (stopped || !visible()) return;
      clearTimeout(hiddenTimer); armWatch();
      if (!stopOwn) { lead(); post({ type: '~want' }); }
    };
    const onHide = () => {
      if (stopped) return;
      hiddenAt = Date.now(); clearTimeout(watchTimer); watchTimer = null;
      withdraw();
      if (!alone) stopSolo();
      clearTimeout(hiddenTimer);
      if (stopOwn) hiddenTimer = setTimeout(async () => {
        try { const st = await navigator.locks.query(); if (stopOwn && !visible() && (st.pending || []).some((p) => p.name === name)) stepDown(); } catch (_) {}
      }, 10000);
    };
    const onVis = () => (visible() ? onShow() : onHide());
    // A page in the back/forward cache that receives a message is thrown out of it: the channel closes while the page
    // is away and opens again when it comes back.
    const onLeave = (e) => { withdraw(); if (!alone) stopSolo(); if (e && e.type === 'pagehide' && bc) { try { bc.close(); } catch (_) {} bc = null; } };
    const onBack = (e) => { if (e && e.persisted === false) return; if (!bc) { openChannel(); heard = Date.now(); } onShow(); };
    const subs = [[document, 'visibilitychange', onVis], [window, 'pagehide', onLeave], [document, 'freeze', onLeave], [window, 'pageshow', onBack], [document, 'resume', onBack]];
    for (const [t, type, fn] of subs) t.addEventListener(type, fn);
    if (visible()) { lead(); post({ type: '~want' }); armWatch(); } else hiddenAt = Date.now();
    return () => {
      stopped = true; clearTimeout(watchTimer); clearTimeout(hiddenTimer);
      for (const [t, type, fn] of subs) t.removeEventListener(type, fn);
      withdraw(); stopSolo(); stepDown(); try { if (bc) bc.close(); } catch (_) {} bc = null;
    };
  }

  async function loadNotifications() {
    try { const r = await api.get('/v1/notifications'); if (destroyed) return; state.notifications = r.notifications || []; ev.emit('notifications', state.notifications); } catch (_) {}
  }

  // The server asks this browser to test a repaired version (the person is online on a matching page). Every tab and
  // device of theirs with a stream hears it: only a tab they are looking at, on a page the change runs on, tests it.
  // (A background tab can't render reliably, and a tab on another page can't test it at all: its "not on this page"
  // answer used to arrive first and fail the repair.)
  const recentToasts = new Map(); // changeId -> when we last told the person about it
  // A test request passed on by the tab that holds the stream (see sharedStream). Anything in the page can post on that
  // channel, so it is taken only for one of the person's changes, and only if the Liquid server serves exactly its code
  // at the version's own (signed) address: no code of the page's ever runs as a change (with its server functions and
  // store) that way.
  async function verifyFromChannel(d) {
    try {
      const ch = d && d.change; const v = ch && ch.version;
      if (!v || typeof ch.id !== 'string' || typeof d.runId !== 'string' || !state.changes.some((c) => c.id === ch.id)) return;
      const addr = typeof ch.codeUrl === 'string' ? (ch.codeUrl.startsWith('/') ? server + ch.codeUrl : ch.codeUrl) : '';
      if (!addr.startsWith(`${server}/v1/code/${encodeURIComponent(ch.id)}/${encodeURIComponent(v.version)}.mjs`)) return;
      const res = await (pageFetch || fetch)(addr, { __proto__: null, credentials: 'omit', mode: 'cors' });
      const text = res.ok ? await res.text() : '';
      if (text.endsWith(`{\n${typeof v.js === 'string' ? v.js : ''}\n}\n//# sourceURL=liquid-change-${ch.id}-v${v.version}.js`)) verifyRequest(d);
    } catch (_) {}
  }
  async function verifyRequest({ runId, change } = {}) {
    if (safeMode || destroyed || !runId || !change || !change.version) return;
    if (document.visibilityState === 'hidden' || routePaused || !matchRoute(change.version.routes, location)) return;
    const report = await runtime.preview(change);
    if (destroyed) return;
    await postWithRetry(`/v1/runs/${runId}/verify`, { report, proposalId: change.proposalId });
    if (report.ok) { runtime.keep(change.id); recentToasts.set(change.id, Date.now()); ev.emit('toast', { message: `Repaired “${change.title}” after an app update.`, messageKey: 'Repaired “{title}” after an app update.', messageVars: { title: change.title }, tone: 'ok' }); }
    else await runtime.discard(change.id);
    refresh().catch(() => {});
  }

  // ---------- runs ----------
  // A request to the agent. What the widget drives, and what Liquid.ask() hands to an app's own UI (headless):
  //   on(event, fn) → unsubscribe: fn(data, type) for one event ('*' for all; past events are replayed); on(fn) gets
  //   (type, data) for every event. keep() / undo() / reply(text) / cancel(). done: a promise of the outcome, settled
  //   when the agent finishes ({ status: 'proposal', change, report, summary } | 'answered' (text) | 'cannot'
  //   (reason, request) | 'done' | 'error' (message, code) | 'cancelled' | 'kept' | 'undone').
  class Run {
    constructor(id, meta) {
      this.id = id; this.meta = meta; this.events = []; this.listeners = new Set(); this.status = id ? 'running' : 'starting'; this.proposal = null; this.stop = null;
      this.outcome = null;
      this.done = new Promise((r) => { this.settle = r; });
    }
    on(event, fn) {
      const f = typeof event === 'function' ? event : (type, data) => { if (event === '*' || type === event) fn(data, type); };
      this.listeners.add(f);
      for (const e of this.events.slice()) { try { f(e.type, e.data); } catch (err) { console.error('[liquid]', err); } }
      return () => this.listeners.delete(f);
    }
    finish(outcome) { if (this.outcome) return; this.outcome = outcome; this.settle(outcome); }
    push(type, data) {
      this.events.push({ type, data });
      for (const fn of [...this.listeners]) { try { fn(type, data); } catch (e) { console.error(e); } }
      const d = data || {};
      if (type === 'done') this.finish(d.change || this.proposal ? { status: 'proposal', change: d.change || this.proposal, summary: d.summary, report: d.report, verified: d.verified, note: d.note } : { status: 'done', summary: d.summary });
      else if (type === 'answer') this.finish({ status: 'answered', text: d.text });
      else if (type === 'cannot') this.finish({ status: 'cannot', reason: d.reason, request: d.request });
      else if (type === 'error') this.finish({ status: 'error', message: d.message, code: d.code, messageKey: d.messageKey, messageVars: d.messageVars });
      else if (type === 'cancelled') this.finish({ status: 'cancelled' });
    }
    // a request that never got going (offline, refused by policy, a request already running)
    fail(e) {
      this.status = 'error';
      const d = (e && e.data) || {};
      this.push('error', { message: (e && e.message) || String(e), code: d.code || (e && e.code) || undefined, messageKey: d.messageKey, messageVars: d.messageVars, status: e && e.status });
    }
    // The run's own event stream: held only while the agent works (it stops once a proposal is ready to keep or undo,
    // or the run is over) and let go after a minute in a background tab (it catches up when the tab comes back).
    attach() {
      if (this.stop || destroyed) return;
      holdRun(this);
      this.stop = api.stream(`/v1/runs/${this.id}/events`, async (type, data) => {
        if (destroyed) return;
        if (type === 'proposal') {
          // (what Keep and Undo act on: taken from the stream as it arrives, before anyone else sees the proposal)
          this.keepAs = data && data.change && data.change.version ? { id: data.change.id, version: data.change.version.version, scope: data.change.scope || 'user' } : null;
          this.proposal = data.change;
          this.push('proposal', data);
          const report = await runtime.preview(data.change);
          if (destroyed) return;
          this.push('verified', { report, change: data.change });
          // The test result is sent until it gets through (1 s, 3 s, 9 s; the server takes a repeat for the same
          // proposal as the same report). If it can't be, the agent stops waiting for it by itself: that's not the
          // run's outcome, only a note.
          const sent = await postWithRetry(`/v1/runs/${this.id}/verify`, { report, proposalId: data.proposalId });
          if (sent !== true) this.push('verify-failed', { message: `Could not send the test result: ${sent.message}`, messageKey: 'Could not send the test result: {error}', messageVars: { error: sent.message } });
          return;
        }
        if (type === 'status') this.status = data.status;
        else if (type === 'question') this.status = 'waiting'; // (the agent waits for the person's answer)
        else if (type === 'reply-ack' && this.status === 'waiting') this.status = 'running';
        if (type === 'done' || type === 'cannot' || type === 'answer' || type === 'error' || type === 'cancelled') this.status = type === 'done' ? (data.status || 'ready') : type === 'answer' ? 'answered' : type;
        this.push(type, data);
        // A request that ended without a proposal waiting to be kept or undone is over: its stream stops and it leaves
        // the list of runs (which the auto-reload and Liquid.on('runs') go by). The run object still works for the app.
        const ended = type === 'answer' || type === 'cannot' || type === 'error' || type === 'cancelled' || (type === 'done' && !(data && data.change) && !this.proposal);
        if (ended) this.close();
        else if (type === 'done') this.detach(); // a proposal waits for keep or undo: nothing more comes on the stream
      }, {
        onError: (e) => { if (e.status === 404) { this.push('error', { message: 'This request expired on the server.' }); this.close(); } },
        poll: async (after) => { const r = await api.get(`/v1/runs/${encodeURIComponent(this.id)}/poll?after=${encodeURIComponent(after || 0)}`); return { events: r.events || [], done: !!r.done }; },
        pollMs: 1500,
        pauseWhenHidden: true,
      });
    }
    detach() { if (this.stop) { const s = this.stop; this.stop = null; s(); } }
    reply(text) { if (this.mirror) return this.mirror.reply(text); if (!this.id) return Promise.reject(new Error('The request has not started yet')); return api.post(`/v1/runs/${this.id}/reply`, { text }); }
    async cancel() {
      if (this.mirror) { await this.mirror.cancel(); this.finish({ status: 'cancelled' }); return; }
      if (!this.id) { this.cancelled = true; this.status = 'cancelled'; this.finish({ status: 'cancelled' }); return; } // stopped before it started
      try { await api.post(`/v1/runs/${this.id}/cancel`); } catch (_) {}
      if (this.proposal) await runtime.discard(this.proposal.id);
      this.status = 'cancelled'; this.finish({ status: 'cancelled' }); this.close();
    }
    // (the analytics events request / kept / undone come from here, so they fire with or without the widget)
    async keep() {
      if (this.mirror) { const r = await this.mirror.keep(); this.status = this.mirror.status; this.finish(this.mirror.outcome || { status: 'kept', change: this.mirror.proposal }); return r; }
      const p = this.proposal; const k = this.keepAs; if (!p || !k) return null;
      const res = await api.post(`/v1/changes/${encodeURIComponent(k.id)}/keep`, { version: k.version, runId: this.id });
      // A new version of a change for everyone that waits for approval doesn't run yet, not even here: the page goes
      // back to what everyone runs (and never treats the server's version as lagging behind this one).
      if (res && res.pending) await runtime.discard(k.id); else runtime.keep(k.id);
      this.status = 'kept'; this.finish({ status: 'kept', change: p, pending: !!(res && res.pending), approvalsNeeded: res && res.approvalsNeeded }); this.close();
      ev.emit('kept', { id: k.id, title: p.title, runId: this.id, pending: !!(res && res.pending) });
      await refresh();
      return res;
    }
    async discard() {
      if (this.mirror) { await this.mirror.discard(); this.status = this.mirror.status; this.finish({ status: 'undone' }); return; }
      const p = this.proposal; const k = this.keepAs;
      // (an Undo that can't get through now waits and is sent later: see the outbox)
      if (p && k) { await runtime.discard(k.id); try { await sendOrQueue(`/v1/changes/${encodeURIComponent(k.id)}/discard`, { version: k.version, runId: this.id }); } catch (_) {} }
      this.status = 'discarded'; this.finish({ status: 'undone' }); this.close();
      ev.emit('undone', p && k ? { id: k.id, title: p.title, runId: this.id } : { runId: this.id });
      await refresh().catch(() => {});
    }
    undo() { return this.discard(); }
    // (a run closed before it had an outcome, by Liquid.identify() or destroy(), ends as cancelled)
    close() {
      if (this.stop) this.stop(); this.stop = null;
      if (this.unhold) { const u = this.unhold; this.unhold = null; u(); }
      if (!this.outcome) this.finish({ status: 'cancelled' });
      if (state.runs.get(this.id) === this) { state.runs.delete(this.id); ev.emit('runs', [...state.runs.values()]); }
    }
  }

  // A POST that matters (a test result): tried 3 more times (1 s, 3 s, 9 s) on network errors and server errors.
  async function postWithRetry(path, body, waits = [1000, 3000, 9000]) {
    for (let i = 0; ; i++) {
      try { await api.post(path, body); return true; }
      catch (e) { if (destroyed || (e.status && e.status < 500 && e.status !== 408 && e.status !== 429) || i >= waits.length) return e; await new Promise((r) => setTimeout(r, waits[i])); }
    }
  }

  // Which tab follows a run: the one that started it (it holds a Web Lock named after the run while the run is open
  // here), else, when that tab is gone, a tab someone is looking at. Other tabs leave it alone, so a waiting proposal
  // never ties up a connection per tab (browsers allow six per site over HTTP/1.1).
  const runLock = (id) => `liquid-run:${server}:${project}:${id}`;
  const locksOk = () => !!(navigator.locks && navigator.locks.request && typeof AbortController === 'function') && String(window.origin || location.origin) !== 'null';
  // (ifAvailable: the starter, or a page back from the back/forward cache; returns whether this tab holds it now)
  function holdRun(run) {
    if (run.unhold || !locksOk()) return Promise.resolve(true);
    let release; const held = new Promise((r) => { release = r; });
    return new Promise((answer) => {
      navigator.locks.request(runLock(run.id), { ifAvailable: true }, (lock) => {
        if (!lock) { answer(false); return undefined; }
        run.unhold = () => release(); answer(true); return held;
      }).catch(() => answer(true));
    });
  }
  // A run this tab doesn't follow (another tab started it, or a page that just left still holds it): a tab in view
  // waits for the run's lock, and follows the run the moment it is free (the starter closed, or left the page). A
  // hidden tab doesn't wait: it looks again when shown.
  const runWaits = new Map(); // run id -> AbortController
  function followWhenFree(meta) {
    if (destroyed || state.runs.has(meta.id) || runWaits.has(meta.id)) return;
    const begin = (release) => {
      if (destroyed || state.runs.has(meta.id)) { if (release) release(); return; }
      const run = new Run(meta.id, meta);
      if (release) run.unhold = release;
      state.runs.set(run.id, run);
      run.attach();
      ev.emit('resume', [...state.runs.values()]);
    };
    if (!locksOk()) { if (document.visibilityState === 'hidden') waitingRuns.push(meta); else begin(null); return; }
    if (document.visibilityState === 'hidden') { waitingRuns.push(meta); return; }
    const ac = new AbortController(); runWaits.set(meta.id, ac);
    const forget = () => { if (runWaits.get(meta.id) === ac) runWaits.delete(meta.id); };
    navigator.locks.request(runLock(meta.id), { signal: ac.signal }, async () => {
      forget();
      // (the lock also frees when the run is over there, kept or undone: only a run still open is followed)
      let open = true;
      try { const r = await api.get('/v1/runs?active=1'); open = (r.runs || []).some((x) => x.id === meta.id); } catch (_) {}
      if (!open || destroyed || state.runs.has(meta.id)) return undefined;
      let release; const held = new Promise((r) => { release = r; });
      begin(() => release());
      return held;
    }).catch(forget);
  }
  // Leaving the page (or the back/forward cache taking it) lets go of the runs it follows, so the next page (or another
  // tab) can follow them at once; coming back from the cache takes them again if no one else did meanwhile.
  listen(window, 'pagehide', () => {
    for (const ac of runWaits.values()) { try { ac.abort(); } catch (_) {} }
    runWaits.clear();
    for (const run of state.runs.values()) if (run.unhold) { const u = run.unhold; run.unhold = null; run.letGo = true; u(); }
  });
  listen(window, 'pageshow', (e) => {
    if (!e.persisted || destroyed) return;
    for (const run of [...state.runs.values()]) {
      if (!run.letGo) continue;
      run.letGo = false;
      holdRun(run).then((mine) => { if (!mine) { run.detach(); state.runs.delete(run.id); ev.emit('runs', [...state.runs.values()]); followWhenFree({ id: run.id, ...(run.meta || {}) }); } });
    }
    if (document.visibilityState !== 'hidden' && waitingRuns.length) { waitingRuns = []; resumeRuns(); }
  });
  // The person's other tabs hear about a run as it starts (over a BroadcastChannel), so one in view can take it over
  // if the tab that started it closes.
  let runChannel = null;
  function openRunChannel(who) {
    if (runChannel) { try { runChannel.close(); } catch (_) {} runChannel = null; }
    if (!who || typeof BroadcastChannel !== 'function' || !locksOk()) return;
    try { runChannel = new BroadcastChannel(`liquid-runs:${server}:${project}:${who}`); } catch (_) { return; }
    runChannel.onmessage = (m) => { const d = m && m.data; if (d && d.type === 'run' && d.meta && d.meta.id && !destroyed) followWhenFree(d.meta); };
  }
  const announceRun = (run) => { try { if (runChannel) runChannel.postMessage({ type: 'run', meta: { id: run.id, prompt: run.meta && run.meta.prompt, changeId: run.meta && run.meta.changeId, status: run.status } }); } catch (_) {} };
  cleanups.push(() => { if (runChannel) { try { runChannel.close(); } catch (_) {} runChannel = null; } });

  const OUTDATED = 'Liquid has been updated. Reload the page to keep using it.';
  async function launch(run, { prompt, changeId = null, picked = null, attachments = [] }) {
    if (state.outdated) throw new Error(OUTDATED);
    if (!prompt || !String(prompt).trim()) throw new Error('Say what to change');
    ev.emit('request', { refine: !!changeId });
    try { await whenSession(20000); } catch (_) { throw new Error('Liquid is offline right now'); }
    // (features.askRoutes: the pages where this person may ask, when the policy limits them; the server checks too)
    const f = state.features || {};
    if (f.ask === false || (Array.isArray(f.askRoutes) && f.askRoutes.length && !matchRoute(f.askRoutes, location))) { const e = new Error('Asking for changes is not available to you here'); e.code = 'policy-ask'; e.status = 403; throw e; }
    const context = await buildPageContextSliced({ picked: picked && picked.nodeType === 1 && picked.isConnected ? picked : null });
    context.capabilities = await describeCapabilities();
    context.attachments = attachments;
    Object.assign(context, sendable(context));
    // A request id makes the POST safe to send again: an answer lost on the way (a phone changing networks, a proxy
    // reset) is retried, and the server answers with the run it already started instead of a second one. A run
    // already going for this person (409 run-active, another tab, a reload) is followed instead of refused.
    const requestId = run.requestId || (run.requestId = newRequestId());
    const posting = api.post('/v1/runs', { prompt: String(prompt), changeId, context, requestId }, { timeout: 30000, retries: 2 });
    launching.add(posting);
    let res;
    // (a 200 for this page's own request id, sent again after a lost answer, is just the answer: only a 409 says the
    // person already had another request going)
    try { res = { runId: (await posting).runId, existing: false }; }
    catch (e) {
      if (!(e.status === 409 && e.data && e.data.code === 'run-active' && e.data.runId)) throw e;
      res = { runId: e.data.runId, existing: true };
    } finally { launching.delete(posting); }
    const known = state.runs.get(res.runId);
    if (res.existing && known && known !== run) {
      // the person's run is already followed here (the widget's): this one mirrors it
      run.id = known.id; run.status = known.status; run.mirror = known;
      known.on((type, data) => { if (type === 'proposal' && data) run.proposal = data.change; run.push(type, data); });
      return known;
    }
    run.id = res.runId;
    if (run.cancelled || destroyed) { if (!destroyed) api.post(`/v1/runs/${encodeURIComponent(run.id)}/cancel`).catch(() => {}); run.finish({ status: 'cancelled' }); return run; }
    run.status = 'running';
    const twin = state.runs.get(run.id); if (twin && twin !== run) twin.close(); // (never two for one run)
    state.runs.set(run.id, run);
    run.push('started', { id: run.id, ...(res.existing ? { existing: true } : {}) });
    run.attach();
    announceRun(run);
    ev.emit('runs', [...state.runs.values()]);
    return run;
  }
  const newRequestId = () => 'req_' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2));
  // The widget's way in: resolves with the run once the server took the request (throws if it didn't).
  function startRun({ prompt, changeId = null, picked = null, attachments = [] }) {
    return launch(new Run(null, { prompt, changeId }), { prompt, changeId, picked, attachments });
  }
  // An app's own way in (Liquid.ask): the run at once; a request that can't start ends it with an 'error' event.
  function ask(prompt, { changeId = null, element = null, attachments = [] } = {}) {
    const run = new Run(null, { prompt, changeId });
    launch(run, { prompt, changeId, picked: element, attachments }).catch((e) => { if (destroyed) run.finish({ status: 'cancelled' }); else run.fail(e); });
    return run;
  }

  // Runs this page is starting right now (their POST /v1/runs not answered yet): the start-up's look for unfinished runs
  // waits for them, so it never makes a second Run (stream, preview, test report) for one of them.
  const launching = new Set();
  // Runs of the person's still open on the server (a reload, another tab that closed): followed by this tab only if
  // no other tab follows them and this one is in view; a hidden tab looks again when it is shown.
  let waitingRuns = [];
  async function resumeRuns() {
    try {
      const r = await api.get('/v1/runs?active=1');
      if (launching.size) await Promise.allSettled([...launching]);
      await Promise.resolve();
      if (destroyed) return;
      waitingRuns = [];
      for (const meta of r.runs || []) if (!state.runs.has(meta.id)) followWhenFree(meta);
    } catch (_) {}
  }
  listen(document, 'visibilitychange', () => {
    if (destroyed) return;
    if (document.visibilityState === 'hidden') {
      // a hidden tab stops waiting (it looks again when shown)
      for (const [id, ac] of runWaits) { try { ac.abort(); } catch (_) {} waitingRuns.push({ id }); }
      runWaits.clear();
      return;
    }
    if (!waitingRuns.length) return;
    waitingRuns = [];
    resumeRuns();
  });

  // ---------- an outdated copy of Liquid ----------
  // The server can ask for a newer Liquid than this page runs (a cached script, an app bundle not rebuilt yet). The
  // changes already applied stay; the stream stops; Liquid.on('outdated') tells the app. The page reloads itself only
  // when nobody loses anything: the tab is in the background, no request of the person's is in progress, the widget is
  // closed, and the person has typed or chosen nothing in the page since it loaded and isn't in a field (at most once
  // in ten minutes, so a cached copy can't loop). Until then the person is told when they open Liquid.
  // reloadWhenOutdated: false leaves reloading to the app.
  let widgetOpen = false;
  ev.on('open', () => { widgetOpen = true; if (state.outdated) ev.emit('toast', { message: OUTDATED, tone: 'warn', duration: 8000 }); });
  ev.on('close', () => { widgetOpen = false; });
  api.onOutdated((info) => {
    if (destroyed || state.outdated) return;
    state.outdated = info;
    clearTimeout(retryTimer);
    if (stopStream) { stopStream(); stopStream = null; }
    console.warn('[liquid]', info.error || `this page runs Liquid ${VERSION}; the Liquid server needs a newer version${info.minClient ? ` (${info.minClient})` : ''}. Reload the page to update it.`);
    ev.emit('outdated', info);
    if (settings.reloadWhenOutdated === false || settings.session) return;
    const KEY = 'liquid:reloaded';
    try { if (Date.now() - Number(sessionStorage.getItem(KEY) || 0) < 10 * 60000) return; } catch (_) { return; }
    const tryReload = () => {
      if (destroyed || document.visibilityState !== 'hidden' || widgetOpen || state.runs.size || typedInto()) return;
      try { sessionStorage.setItem(KEY, String(Date.now())); } catch (_) { return; }
      location.reload();
    };
    listen(document, 'visibilitychange', tryReload);
    tryReload();
  });

  // ---------- owner powers asked for by page code ----------
  // An owner's session can put code live for everyone: apply a change for everyone, approve or reject one, put a new
  // version or an earlier one live for everyone, delete one for everyone. The app's own UI asks for these through
  // Liquid.*, but so could anything else running in the page with it (an injected script, a change being previewed). So
  // each one asked for by page code goes through the owner first: the widget shows what will happen and goes ahead only
  // on the owner's own click (it registers that with setOwnerConfirm). Without a widget the call is refused
  // (needs-confirmation), unless the app said every script on its pages is its own (ownerApi: 'trusted', read once,
  // when Liquid starts). The widget's own buttons call the core directly: they are the owner's clicks.
  const ownerApiTrusted = settings.ownerApi === 'trusted';
  let ownerConfirm = null;
  function setOwnerConfirm(fn) { const f = typeof fn === 'function' ? fn : null; ownerConfirm = f; return () => { if (ownerConfirm === f) ownerConfirm = null; }; }
  const codeError = (message, code, status) => { const e = new Error(message); e.code = code; if (status) e.status = status; return e; };
  // → true when the owner confirmed (false: they didn't); refused (needs-confirmation) where no one can be asked
  async function confirmOwnerAction(req) {
    if (ownerApiTrusted) return true;
    const fn = ownerConfirm;
    if (!fn) throw codeError('The owner confirms this in the Liquid widget, and this page has none (see ownerApi)', 'needs-confirmation', 403);
    try { return (await fn(req)) === true; } catch (_) { return false; }
  }
  async function ownerGate(req) { if (!(await confirmOwnerAction(req))) throw codeError('The owner did not confirm this', 'declined', 403); }
  // (non-owners go straight to the server, which refuses what they may not do)
  const ownerish = () => !!(state.owner || (state.session && state.session.admin));
  const findChange = async (id) => { let c = mergedChanges().find((x) => x.id === id); if (!c) { await refresh().catch(() => {}); c = mergedChanges().find((x) => x.id === id); } return c || null; };
  // What the owner is asked (the widget shows the change itself: its pages, server functions and code).
  // (version: the one the sheet shows, fetched from the server: the one restored, kept or awaiting approval)
  const ask1 = (kind, c, id, what, version) => ownerGate({ kind, title: (c && c.title) || String(id), detail: { text: `This page's code asks to ${what}.`, changeId: id, change: c, ...(version != null ? { version: Number(version) } : null) } });
  const quoted = (c, id) => `“${(c && c.title) || id}”`;
  async function pageMakeGlobal(id, opts) {
    await whenSession();
    if (ownerish()) { const c = await findChange(id); const o = opts || {}; await ask1('make-global', c, id, `apply ${quoted(c, id)} for everyone${o.tenant ? ` (tenant ${o.tenant})` : o.audience ? ' (a rollout audience)' : ''}`); }
    return core.makeGlobal(id, opts);
  }
  // Restoring or deleting asks unless the change is known to be the owner's own personal change: one for everyone, one
  // of someone else's, or one not in their list (an admin's pause takes changes for everyone out of it) is looked up.
  const ownPersonal = (c) => !!c && c.scope === 'user' && !!state.user && c.userId === state.user.id;
  async function lookUp(id) {
    const c = mergedChanges().find((x) => x.id === id);
    if (c) return c;
    try { const r = await api.get(`/v1/admin/changes/${encodeURIComponent(id)}`); return (r && r.change) || null; } catch (_) { return null; }
  }
  const scopeWords = (c) => (c && c.scope === 'user' ? ' (someone\'s own change)' : ' for everyone');
  async function pageRestore(id, version) {
    await whenSession();
    if (ownerish()) { const c = await lookUp(id); if (!ownPersonal(c)) await ask1('restore', c, id, `put version ${version} of ${quoted(c, id)} live${scopeWords(c)}`, version); }
    return core.restore(id, version);
  }
  async function pageRemove(id) {
    await whenSession();
    if (ownerish()) { const c = await lookUp(id); if (!ownPersonal(c)) await ask1('remove', c, id, `delete ${quoted(c, id)}${scopeWords(c)}`); }
    return core.remove(id);
  }
  // (Liquid.core with debugging on: switching a change off for everyone is asked like the rest)
  async function pageSetEnabled(id, enabled) {
    await whenSession();
    if (ownerish()) { const c = await lookUp(id); if (!ownPersonal(c)) await ask1('switch', c, id, `switch ${quoted(c, id)} ${enabled ? 'on' : 'off'}${scopeWords(c)}`); }
    return core.setEnabled(id, enabled);
  }
  const approvalsList = () => whenSession().then(() => api.get('/v1/admin/approvals')).then((r) => (r && r.approvals) || []);
  async function pageDecide(action, id, opts) {
    await whenSession();
    const o = opts || {};
    if (ownerish()) {
      // (the change as the approvals list has it: another owner's change isn't in this person's list)
      const a = (await approvalsList().catch(() => [])).find((x) => x.changeId === id && (o.approvalId == null || x.approvalId === o.approvalId));
      const c = a ? { id, title: a.title, scope: a.scope, version: { version: a.version, ...(a.code || {}) } } : await findChange(id);
      await ask1(action, c, id, action === 'approve' ? `approve ${quoted(c, id)}, which can put it live for everyone` : `reject the request to put ${quoted(c, id)} live for everyone`, a ? a.version : o.version);
    }
    const r = await api.post(`/v1/admin/changes/${encodeURIComponent(id)}/${action}`, defined({ approvalId: o.approvalId, version: o.version != null ? Number(o.version) : undefined, reason: action === 'reject' && o.reason != null ? String(o.reason) : undefined }));
    await refresh().catch(() => {});
    return r;
  }
  // The runs page code is handed (Liquid.ask, Liquid.on('runs' | 'resume')): the same run, but what it shows is a
  // frozen copy (the widget's own run objects, and what Keep acts on, can't be changed through it), and keeping
  // anything but a new personal change of the person's own goes through the owner first.
  const runViews = new WeakMap();
  async function keepFromPage(run) {
    const k = run.keepAs || (run.mirror && run.mirror.keepAs) || null;
    if (k && ownerish() && (k.scope !== 'user' || state.changes.some((c) => c.id === k.id && c.scope !== 'user'))) {
      const p = run.proposal || (run.mirror && run.mirror.proposal) || { id: k.id };
      await ask1('keep-for-everyone', copyOut(p, true), k.id, `put this new version of ${quoted(p, k.id)} live for everyone`, k.version);
    }
    return run.keep();
  }
  function pageRun(run) {
    if (!run || typeof run !== 'object') return run;
    let v = runViews.get(run);
    if (v) return v;
    let done = null;
    const out = (d) => copyOut(d, true);
    v = Object.freeze({
      get id() { return run.id; }, get requestId() { return run.requestId; }, get status() { return run.status; },
      get proposal() { return out(run.proposal); }, get meta() { return out(run.meta); }, get events() { return out(run.events); },
      get outcome() { return out(run.outcome); }, get done() { return done || (done = run.done.then(out)); },
      on: (event, fn) => (typeof event === 'function' ? run.on((t, d) => event(t, out(d))) : run.on(event, (d, t) => fn(out(d), t))),
      reply: (text) => run.reply(text), cancel: () => run.cancel(),
      keep: () => keepFromPage(run), undo: () => run.discard(), discard: () => run.discard(),
    });
    runViews.set(run, v);
    return v;
  }
  // Liquid.on(): the same events, with runs handed over as above and everything else as copies.
  const forPage = (type, data) => ((type === 'runs' || type === 'resume') && Array.isArray(data) ? data.map(pageRun) : copyOut(data));
  const pageOn = (type, fn) => (type === '*' ? ev.on('*', (t, d) => fn(t, forPage(t, d))) : ev.on(type, (d) => fn(forPage(type, d))));
  const pageChanges = () => copyOut(mergedChanges());

  // What Liquid.core shows with debugging on (index.js decides when): a fresh object, never the core itself. Its owner
  // powers ask the owner like Liquid.*'s do (unless ownerApi: 'trusted'), its runs are views, its lists copies, and the
  // session token is in none of it (the dashboard link is the plain one). Requests through its api that an owner's
  // session makes count as owner powers too.
  const OWNER_WRITE = /^\/v1\/(admin\/|changes\/[^/?]+(\/(keep|restore))?(\?|$))/;
  function debugCore() {
    const call = (m) => async (path, body, o) => {
      if (m !== 'GET' && ownerish() && OWNER_WRITE.test(String(path))) await ownerGate({ kind: 'api', title: `${m} ${path}`, detail: { text: `This page's code asks to send ${m} ${path} with the owner's session.` } });
      return api.request(m, path, m === 'POST' ? body ?? {} : body, o);
    };
    const dApi = {
      get signedIn() { return api.signedIn; }, get online() { return api.online; }, get streamsHeld() { return api.streamsHeld; },
      get clientHeader() { return api.clientHeader; }, set clientHeader(v) { api.clientHeader = !!v; },
      useToken: (t) => api.useToken(t), onStatus: (fn) => api.onStatus(fn),
      get: (p, o) => call('GET')(p, undefined, o), post: call('POST'), put: call('PUT'), patch: call('PATCH'), del: (p, o) => call('DELETE')(p, undefined, o),
    };
    return {
      VERSION, logs, execUsed, runtime, settings, api: dApi,
      get state() {
        return { settings, safeMode: state.safeMode, user: copyOut(state.user), owner: state.owner, session: copyOut(state.session), changes: copyOut(state.changes), notifications: copyOut(state.notifications), online: state.online, runs: new Map([...state.runs].map(([id, r]) => [id, Object.freeze({ __proto__: pageRun(r), push: (t, d) => r.push(t, copyOut(d)) })])), ready: state.ready, features: copyOut(state.features), brand: copyOut(state.brand), outdated: copyOut(state.outdated), adminPause: state.adminPause };
      },
      get user() { return copyOut(state.user); }, get owner() { return state.owner; }, get excluded() { return routePaused; }, get paused() { return runtime.paused; }, get destroyed() { return destroyed; },
      ev: { on: pageOn, emit: (type, data) => { if (type !== 'runs' && type !== 'resume') ev.emit(type, copyOut(data)); } }, on: pageOn,
      buildPageContext, refresh: () => refresh().then(() => pageChanges()), changes: pageChanges, ask: core.ask, startRun: (o) => startRun(o).then(pageRun),
      makeGlobal: pageMakeGlobal, restore: pageRestore, remove: pageRemove, setEnabled: pageSetEnabled,
      promote: async (id) => { await whenSession(); if (ownerish()) await ask1('promote', await lookUp(id), id, `turn ${quoted(await lookUp(id), id)} into a code change on a branch`); return core.promote(id); },
      approvals: approvalsList, approve: core.approve, reject: core.reject, confirmOwnerAction,
      toggle: core.toggle, setHidden: core.setHidden, rename: core.rename, versions: core.versions, suggest: core.suggest, sendRequest: core.sendRequest,
      notifications: core.notifications, markRead: core.markRead, pause: core.pause, setSafeMode: core.setSafeMode, expose,
      start: connect, destroy: core.destroy, reidentify: core.reidentify, syncTagIdentity, adoptTag,
      dashboardUrl: () => `${server}/dashboard`,
    };
  }

  // ---------- public core ----------
  const core = {
    VERSION, settings, state, api, runtime, ev, on: ev.on, logs, execUsed,
    get user() { return state.user; },
    get owner() { return state.owner; },
    buildPageContext, startRun, refresh,
    changes: mergedChanges,
    // (Liquid.ask: the run as page code gets it)
    ask: (prompt, opts) => pageRun(ask(prompt, opts)),
    // owner powers asked for by page code (see ownerGate); the widget registers how it asks the owner
    setOwnerConfirm, confirmOwnerAction, pageOn, pageRun, pageChanges, debugCore,
    get pageSession() { return copyOut(state.session, true); },
    pageMakeGlobal, pageRestore, pageRemove, approvals: approvalsList, approve: (id, opts) => pageDecide('approve', id, opts), reject: (id, opts) => pageDecide('reject', id, opts),
    async setEnabled(id, enabled) { await whenSession(); await api.patch(`/v1/changes/${encodeURIComponent(id)}`, { enabled }); await runtime.setEnabled(id, enabled); await refresh(); },
    // Liquid.setEnabled: on or off for this person (a change for everyone is hidden or shown just for them).
    // What the change is decides what "off" means, so the server's list is waited for first (deciding from a list not
    // loaded yet, an owner's "off" would switch a change for everyone off for everyone).
    async toggle(id, enabled) {
      await whenSession();
      if (!listLoaded) await Promise.race([firstList, new Promise((r) => setTimeout(r, 15000))]);
      let c = state.changes.find((x) => x.id === id);
      if (!c || !listLoaded) { await refresh(); c = state.changes.find((x) => x.id === id); }
      if (!c) throw new Error('That change is not in this person\'s list');
      if (c.scope === 'global') return core.setHidden(id, !enabled);
      return core.setEnabled(id, enabled);
    },
    async setHidden(id, hidden) { await whenSession(); await api.patch(`/v1/changes/${encodeURIComponent(id)}`, { hidden }); await refresh(); },
    async rename(id, title) { await whenSession(); await api.patch(`/v1/changes/${encodeURIComponent(id)}`, { title }); await refresh(); },
    async remove(id) { await whenSession(); await api.del(`/v1/changes/${encodeURIComponent(id)}`); runtime.remove(id); await refresh(); },
    versions: (id) => whenSession().then(() => api.get(`/v1/changes/${encodeURIComponent(id)}/versions`)),
    async restore(id, version) {
      await whenSession();
      const res = await api.post(`/v1/changes/${encodeURIComponent(id)}/restore`, { version });
      // (the runtime ignores an older version than one kept here a moment ago, as a lagging server; this one is wanted)
      const e = runtime.entries.get(id); if (e && !(res && res.pending)) e.keptVersion = null;
      await refresh();
      return res;
    },
    suggest: (id, note) => whenSession().then(() => api.post(`/v1/changes/${encodeURIComponent(id)}/suggest`, note != null ? { note: String(note) } : {})),
    sendRequest: (text, runId) => whenSession().then(() => api.post('/v1/requests', { text, runId: runId || null, url: location.href })),
    // the person's notifications as the server has them now (Liquid.on('notifications') follows them)
    async notifications() { await whenSession(); const r = await api.get('/v1/notifications'); if (!destroyed) { state.notifications = (r && r.notifications) || []; ev.emit('notifications', state.notifications); } return state.notifications; },
    // one id or several
    async markRead(ids) {
      await whenSession();
      const list = (Array.isArray(ids) ? ids : [ids]).filter((x) => x != null).map(String);
      await Promise.all(list.map((id) => api.post(`/v1/notifications/${encodeURIComponent(id)}/read`)));
      for (const n of state.notifications) if (list.includes(n.id)) n.read = true;
      ev.emit('notifications', state.notifications);
    },
    async pause(p) { userPaused = !!p; await runtime.setPaused(userPaused || routePaused || cachePaused); ev.emit('changes', mergedChanges()); },
    get excluded() { return routePaused; },
    get paused() { return runtime.paused; },
    setSafeMode(on) { try { if (on) sessionStorage.setItem('liquid:safe', '1'); else sessionStorage.removeItem('liquid:safe'); } catch (_) {} const u = new URL(location.href); u.searchParams.delete('liquid'); location.replace(u.toString()); },
    // ({ tenant?, audience? } for owners who target one tenant or a rollout audience)
    makeGlobal: (id, opts) => whenSession().then(() => api.post(`/v1/admin/changes/${encodeURIComponent(id)}/global`, opts && typeof opts === 'object' ? defined(opts) : undefined)).then(async (r) => { await refresh().catch(() => {}); return r; }),
    promote: (id) => api.post(`/v1/admin/changes/${encodeURIComponent(id)}/promote`),
    // Owners open the dashboard with their own session (no shared admin token needed); it lasts as long as the session.
    // (for the widget's own trusted click: the debug view of the core gives the plain address)
    dashboardUrl: () => (state.owner && api.signedIn ? withSession(api, `${server}/dashboard`) : `${server}/dashboard`),
    openDashboard() { const url = core.dashboardUrl(); if (openWindow) openWindow.call(window, url, '_blank', 'noopener'); else window.open(url, '_blank', 'noopener'); },
    expose,
    start: connect,
    // Everything stops, including what is still on its way (a session or change list in flight, a retry, a stream
    // about to open): micro-frontends unmount Liquid at any moment, start-up included.
    // The page's fetch, XHR, history and attachShadow get their own functions back (where nothing wrapped them since);
    // { forget: true } also clears what Liquid keeps in this browser.
    async destroy(opts = {}) {
      if (destroyed) { if (opts && opts.forget) forgetStorage(); return; }
      destroyed = true;
      clearTimeout(retryTimer); clearTimeout(api.renewTimer); clearTimeout(healthTimer); clearTimeout(syncTimer); clearTimeout(pushTimer);
      api.close();
      if (stopStream) { stopStream(); stopStream = null; }
      for (const r of [...state.runs.values()]) r.close();
      for (const fn of cleanups.splice(0)) { try { fn(); } catch (_) {} }
      uninstallNetworkObserver(); unwrapHistory(); unhookAttachShadow();
      await runtime.setChanges([]);
      runtime.destroy();
      if (opts && opts.forget) forgetStorage();
    },
    get destroyed() { return destroyed; },
    syncTagIdentity, adoptTag,
    async reidentify(user, token) {
      if (destroyed) return;
      settings.user = user || null; settings.token = token || null;
      if (stopStream) { stopStream(); stopStream = null; }
      // the last person's requests in progress are stopped on the server too (with their session), then closed here
      for (const r of [...state.runs.values()]) { if (r.id && !r.outcome) api.post(`/v1/runs/${encodeURIComponent(r.id)}/cancel`).catch(() => {}); r.close(); }
      api.endSession(); state.session = null; closeGate(); // (nothing renews the last person meanwhile)
      state.changes = []; state.notifications = []; listCursor = null;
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
// (Origins compare by protocol and host: an app served from capacitor://localhost or tauri://localhost has the
// origin "null", like every other page on such a scheme.)
function makeAppApi(settings) {
  const own = originKey(location);
  const allowed = new Set([own, ...(settings.apiOrigins || []).map((o) => { try { return originKey(new URL(o)); } catch (_) { return o; } })]);
  const request = async (method, path, body, opts = {}) => {
    const u = new URL(path, pageBase()); // (like the app's own fetch('api/…'): against the page's <base href>)
    const key = originKey(u); const same = key === own;
    if (!allowed.has(key)) throw new Error(`ctx.api can only call this app's own API (${own}); ${key} is not allowed`);
    // apiHeaders: what the app's own requests carry, e.g. a bearer token from its sign-in SDK:
    // Liquid.init({ apiHeaders: async () => ({ Authorization: `Bearer ${await getAccessToken()}` }) })
    let extra = {};
    try { extra = typeof settings.apiHeaders === 'function' ? (await settings.apiHeaders(u.toString())) || {} : settings.apiHeaders || {}; } catch (e) { console.warn('[liquid] apiHeaders failed', e); }
    const headers = { Accept: 'application/json', ...(method !== 'GET' && method !== 'HEAD' && same && settings.csrf !== false ? csrfHeaders() : {}), ...extra, ...(opts.headers || {}) };
    let payload = body;
    if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') { headers['Content-Type'] = 'application/json'; payload = stringify(body); }
    const res = await window.fetch(u.toString(), { method, headers, body: payload, credentials: same ? 'same-origin' : 'include' });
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
