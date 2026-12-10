// Liquid browser entry. Drop in with a script tag, or `import { Liquid } from 'useliquid/client'`.
import { createCore, VERSION, serverFromScriptSrc, isLiquidTag, OWN_SRC, tagTarget, tagIdentity, removeLeftovers, forgetStorage, domReady } from './core.js';
import { mountWidget } from './widget/widget.js';
import { expose } from './capabilities.js';
import { outsideZone } from './zone.js';

const browser = typeof window !== 'undefined' && typeof document !== 'undefined';

// Liquid's own script tag. document.currentScript is only trusted when it is Liquid's (its src, or a data-liquid /
// data-project attribute): when Liquid is bundled into an app's own script, currentScript is the app's bundle.
function findScript() {
  if (!browser) return null;
  if (isLiquidTag(document.currentScript)) return document.currentScript;
  return [...document.querySelectorAll('script[src]')].find((s) => OWN_SRC.test(s.src)) || null;
}
const currentScript = findScript();
// Where the settings are written. Script re-inserters (Cloudflare Rocket Loader, some consent managers and tag
// managers) neutralise the page's tag and run a bare copy, <script src> without its data-* attributes: that copy is the
// one running, but the original, still in the page with the same src, carries the project, the person and the rest.
const hasConfig = (t) => Object.keys(t.dataset || {}).some((k) => k !== 'cfasync');
function configTag(tag) {
  if (!tag || hasConfig(tag) || !tag.src) return tag;
  return [...document.querySelectorAll('script[data-project]')].find((t) => t !== tag && t.src === tag.src) || tag;
}
const scriptTag = browser ? configTag(currentScript) : null;

export { serverFromScriptSrc };

function fromScript() {
  if (!scriptTag) return {};
  const d = scriptTag.dataset;
  const out = {};
  const bool = (v) => v !== 'false' && v !== '0' && v !== 'off';
  const fromSrc = serverFromScriptSrc(scriptTag.src);
  if (fromSrc) out.server = fromSrc;
  if (d.server) out.server = d.server;
  if (d.project) out.project = d.project;
  if (d.token) out.token = d.token;
  if (d.userId) out.user = { id: d.userId, name: d.userName || d.userId, email: d.userEmail || undefined, tenant: d.userTenant || undefined };
  if (d.position) out.position = d.position;
  if (d.theme) out.theme = d.theme;
  if (d.shortcut) out.shortcut = d.shortcut;
  if (d.widget) out.widget = bool(d.widget);
  if (d.orb) out.orb = bool(d.orb);
  if (d.apiOrigins) out.apiOrigins = d.apiOrigins.split(',').map((s) => s.trim()).filter(Boolean);
  if (d.auto) out.auto = bool(d.auto);
  if (d.identity) out.identity = d.identity;
  if (d.fonts) out.fonts = bool(d.fonts);
  if (d.credentials) out.credentials = d.credentials;
  if (d.accent) out.accent = d.accent;
  if (d.lang) out.lang = d.lang;
  if (d.dir) out.dir = d.dir;
  if (d.zIndex) out.zIndex = Number(d.zIndex);
  if (d.exclude) out.exclude = d.exclude.split(',').map((s) => s.trim()).filter(Boolean);
  if (d.network) out.network = bool(d.network);
  if (d.repairSnapshots) out.repairSnapshots = bool(d.repairSnapshots);
  if (d.trustedTypes) out.trustedTypesPolicy = d.trustedTypes;
  if (d.frames) out.frames = bool(d.frames);
  if (d.lockPosition) out.lockPosition = bool(d.lockPosition);
  if (d.csrf) out.csrf = bool(d.csrf);
  if (d.reloadWhenOutdated) out.reloadWhenOutdated = bool(d.reloadWhenOutdated);
  if (d.container) out.container = d.container;
  if (d.labels) { try { out.labels = JSON.parse(d.labels); } catch (_) { console.warn('[liquid] data-labels must be JSON'); } }
  // (data-disabled and data-recordable work as bare attributes too)
  if (d.disabled !== undefined) out.disabled = bool(d.disabled);
  if (d.bots) out.bots = d.bots;
  if (d.csp) out.csp = d.csp;
  if (d.recordable !== undefined) out.recordable = bool(d.recordable);
  if (d.debug !== undefined) out.debug = bool(d.debug);
  if (d.ownerApi) out.ownerApi = d.ownerApi;
  if (scriptTag.nonce) out.nonce = scriptTag.nonce;
  return out;
}

// Search engines, link previews and prerender services render pages to index or cache them: a person's changes and the
// widget must never end up in their copy (a visitor would get them baked in, twice). Liquid stays off for them unless
// data-bots="run". Plain HeadlessChrome is not one of them (tests and liquid check use it).
export const CRAWLER_UA = /Googlebot|Google-InspectionTool|GoogleOther|Storebot-Google|AdsBot-Google|Mediapartners-Google|FeedFetcher-Google|bingbot|BingPreview|msnbot|adidxbot|DuckDuckBot|DuckAssistBot|Baiduspider|YandexBot|YandexRenderResourcesBot|YandexMobileBot|Applebot|facebookexternalhit|facebookcatalog|meta-externalagent|Twitterbot|LinkedInBot|Slackbot|Slack-ImgProxy|Discordbot|TelegramBot|Pinterestbot|redditbot|Embedly|Iframely|SkypeUriPreview|vkShare|SeznamBot|Sogou (?:web|inst|Pic|News|Video|Orion|blog) spider|Sogou-Test-Spider|Exabot|PetalBot|Bytespider|GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-SearchBot|Claude-User|PerplexityBot|Amazonbot|CCBot|SemrushBot|AhrefsBot|MJ12bot|DotBot|ia_archiver|archive\.org_bot|prerender|Rendertron/i;
// Why Liquid stays off on this page entirely (no widget, session, stream, storage or observers), or null:
// data-disabled / liquidSettings.disabled, liquid=disabled in the address (query or hash: tests, Lighthouse,
// screenshots), or a crawler.
// A liquid check run (liquidSettings.check, which wins over the tag) is never turned off by any of these.
function disabledBy(settings) {
  if (settings.check) return null;
  if (settings.disabled === true || settings.disabled === 'true') return 'settings';
  try { if (/(?:^|[?&#])liquid=disabled(?:$|[&#])/.test(`${location.search}${location.hash}`)) return 'address'; } catch (_) {}
  try { if (settings.bots !== 'run' && CRAWLER_UA.test(navigator.userAgent || '')) return 'crawler'; } catch (_) {}
  return null;
}

// Only keys that were actually given: { server: undefined } from an adapter must not wipe out the script's server.
const defined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));
const trimServer = (s) => String(s).replace(/\/$/, '');

// Another copy of Liquid (this window's, or a parent frame's) tells which Liquid it runs through a non-enumerable,
// registered symbol (shared by frames of one origin), never through Liquid.core: { project, server, identityFromTag,
// adoptTag, syncTagIdentity }, nothing more. An older copy still has its core.
const INTERNAL = typeof Symbol === 'function' ? Symbol.for('liquid.internal') : '__liquidInternal';
function handleOf(L) {
  try {
    if (!L) return null;
    if (typeof L[INTERNAL] === 'function') return L[INTERNAL]();
    const c = L.core;
    return c && c.settings ? { project: c.settings.project, server: c.settings.server, identityFromTag: c.settings.identityFromTag, adoptTag: c.adoptTag, syncTagIdentity: c.syncTagIdentity } : null;
  } catch (_) { return null; }
}
// A running copy of Liquid (any version), not something else of the page's that happens to be called Liquid.
const isLiquid = (L) => !!L && (typeof L === 'object' || typeof L === 'function') && typeof L.version === 'string' && typeof L.init === 'function' && (INTERNAL in L || 'core' in L);
// The copy of Liquid a window runs: window.Liquid, or (where another library has that name) the one registered under
// a registered symbol.
const RUNNING = typeof Symbol === 'function' ? Symbol.for('liquid.running') : '__liquidRunning';
function copyIn(win) { try { if (isLiquid(win.Liquid)) return win.Liquid; if (isLiquid(win[RUNNING])) return win[RUNNING]; } catch (_) {} return null; }

// Inside an iframe whose parent page already runs this same Liquid (the same app embedding itself), the frame applies
// changes but shows no second orb. An app embedded in someone else's page (cross-origin parent), or in a same-origin
// portal that runs another Liquid project, keeps its widget.
function parentHasLiquid(settings) {
  try {
    if (window.top === window || !window.parent || !copyIn(window.parent)) return false;
    const c = handleOf(copyIn(window.parent));
    return !!(c && c.project === settings.project && trimServer(c.server) === settings.server);
  } catch (_) { return false; }
}

// Debugging (liquidSettings.debug / data-debug, or liquid=debug in the address) puts a view of the running core on
// Liquid.core for tests and the console (see debugCore in core.js: owner powers through it still ask the owner, unless
// ownerApi: 'trusted'; the session token is in none of it). Also:
// - it is read once, at the page's first start: a later Liquid.init() (after destroy(), from anything in the page) can
//   neither turn it on nor set ownerApi: 'trusted';
// - from the address (a link anyone can send) it never opens for an owner's or an admin's session (undefined then,
//   and until the session is known). Owners debug with liquidSettings.debug.
const DEBUG_ADDRESS = /(?:^|[?&#])liquid=debug(?:$|[&#])/;
const RANK = { null: 0, address: 1, code: 2 };
let firstStart = null; // { debug, ownerApi } as the page's first start had them
let debugMode = null;  // null | 'address' | 'code'
const ownerishOf = (c) => !!(c && c.state && (c.state.owner || (c.state.session && c.state.session.admin) || (c.state.session && c.state.session.ownerAway)));
let debugViewOf = null; let debugViewCore = null;
function debugView(c) {
  if (debugMode === 'address' && (!c.state.session || ownerishOf(c))) { warnOnce('debug-owner', 'liquid=debug in the address does not open Liquid.core for an owner (or until the session is known); set liquidSettings.debug = true in your own code to debug as an owner'); return undefined; }
  if (debugViewCore !== c) { debugViewCore = c; debugViewOf = c.debugCore(); }
  return debugViewOf;
}

let core = null;
let widget = null;
let widgetWait = null; // settles once the planned widget is mounted (or failed to): owner powers asked for first wait for it
let widgetPlanned = false; // false: data-widget="false", a frame inside the same Liquid, or the widget failed to start
let disabled = null; // why Liquid is off on this page entirely (see disabledBy), or null
const warnedOnce = new Set();
const warnOnce = (key, msg) => { if (!warnedOnce.has(key)) { warnedOnce.add(key); console.warn(`[liquid] ${msg}`); } };
const NOT_STARTED = 'Liquid has not started on this page (call Liquid.init first)';
const DISABLED = 'Liquid is turned off on this page';
// What Liquid.ask() returns when the request can't even be made: a run that has already ended with an error.
function failedRun(message, code) {
  const outcome = { status: 'error', message, ...(code ? { code } : {}) };
  return { id: null, status: 'error', proposal: null, done: Promise.resolve(outcome), on(event, fn) { if (typeof event === 'function') event('error', { message }); else if (event === 'error' || event === '*') fn({ message }, 'error'); return () => {}; }, keep: () => Promise.reject(new Error(message)), undo: () => Promise.resolve(), reply: () => Promise.reject(new Error(message)), cancel: () => Promise.resolve() };
}
// What Liquid.configure() changes at runtime (the widget applies them); anything else is set when Liquid starts.
const RUNTIME_OPTIONS = new Set(['theme', 'accent', 'labels', 'lang', 'dir', 'orb', 'position', 'shortcut', 'container']);
let deferred = null; // init options waiting for a prerendered page to be shown
let preIdentity = null; // Liquid.identify() before Liquid started: who the person is when it does
let heldBack = false; // Liquid.destroy() before Liquid started (consent withdrawn): the tag doesn't start it; init() does
const pending = []; // calls made before Liquid started, run once it has: [method, args] or a function from liquidQueue
const widgetPending = [];
const noop = () => {};

// When two copies of Liquid end up on a page (the script tag and a bundled adapter), the second hands every call to
// the first, so there is one core, one widget, one stream. The first may be an older version without a newer method:
// that call does nothing (and says so once) rather than throw inside the app.
const other = () => { const c = browser ? copyIn(window) : null; return c && c !== Liquid ? c : null; };
const warned = new Set();
function delegate(o, method, args, fallback) {
  if (typeof o[method] === 'function') return o[method](...args);
  if (!warned.has(method)) { warned.add(method); console.warn(`[liquid] Liquid ${o.version} is already on this page and has no ${method}(); this copy (${VERSION}) hands its calls to it, so ${method}() does nothing. Load one version of Liquid.`); }
  return fallback;
}
const sameIdentity = (s, user, token) => (token ? token === s.token : !s.token && ((user && user.id) || null) === ((s.user && s.user.id) || null));
// A call that needs the running core: refused before Liquid started, nothing (an empty answer) when it is turned off.
function started(empty) { if (disabled) return { value: Promise.resolve(empty) }; if (!core) return { value: Promise.reject(new Error(NOT_STARTED)) }; return null; }
// An owner power asked for by page code: the owner confirms it in the widget (see ownerGate in core.js), so a widget
// still being built is waited for (10 s at most).
function ownerPower(empty, fn) {
  const n = started(empty); if (n) return n.value;
  const c = core;
  const wait = widgetPlanned && !widget && widgetWait ? Promise.race([widgetWait, new Promise((r) => setTimeout(r, 10000))]) : Promise.resolve();
  return wait.then(() => (core === c ? fn(c) : Promise.reject(new Error(NOT_STARTED))));
}
// Options Liquid.configure() never touches, whatever it is given.
const FIXED_OPTIONS = new Set(['debug', 'ownerApi', 'session', 'check', 'server', 'project']);

const Liquid = {
  version: VERSION,
  init(opts = {}) {
    if (!browser) return Liquid; // server rendering: nothing to do
    const o = other(); if (o) { delegate(o, 'init', [opts]); return Liquid; }
    heldBack = false;
    if (core) return joinRunning(opts);
    if (disabled) return Liquid;
    // A page Chrome prerenders may never be shown: Liquid starts when it is.
    if (document.prerendering) {
      if (!deferred) document.addEventListener('prerenderingchange', () => { const d = deferred; deferred = null; if (d) Liquid.init(d); }, { once: true });
      deferred = { ...(deferred || {}), ...opts };
      return Liquid;
    }
    const settings = {
      server: 'http://localhost:4400',
      project: location.host,
      position: 'bottom-right',
      theme: 'dark',
      shortcut: 'alt+l',
      ...defined(fromScript()),
      ...defined(window.liquidSettings),
      ...defined(preIdentity),
      ...defined(opts),
    };
    settings.server = trimServer(settings.server);
    // (debug and ownerApi: as the page's first start had them, never raised later; see debugView)
    let fromAddress = false; try { fromAddress = DEBUG_ADDRESS.test(`${location.search}${location.hash}`); } catch (_) {}
    const wantDebug = settings.debug === true || settings.debug === 'true' || settings.check ? 'code' : fromAddress && settings.debug !== false ? 'address' : null;
    const wantOwnerApi = settings.ownerApi === 'trusted' ? 'trusted' : null;
    if (!firstStart) firstStart = { debug: wantDebug, ownerApi: wantOwnerApi };
    debugMode = RANK[firstStart.debug] < RANK[wantDebug] ? firstStart.debug : wantDebug;
    settings.debug = !!debugMode;
    if (firstStart.ownerApi !== 'trusted' || !wantOwnerApi) delete settings.ownerApi; else settings.ownerApi = 'trusted';
    // Who the person is follows the script tag (re-read after Turbo/htmx/Livewire page swaps) only when the tag is
    // where it came from: not when the app passes it in code (window.liquidSettings, init options, identify()) or
    // through data-identity.
    const fromCode = { ...defined(window.liquidSettings), ...defined(preIdentity), ...defined(opts) };
    settings.identityFromTag = !settings.identity && !('token' in fromCode) && !('user' in fromCode);
    preIdentity = null;
    // Turned off on this page: nothing starts; what Liquid left in a cached copy of the page is still taken away.
    const why = disabledBy(settings);
    if (why) {
      disabled = why; pending.length = 0; widgetPending.length = 0;
      removeLeftovers();
      if (why !== 'crawler') console.info(`[liquid] Liquid is turned off on this page (${why === 'address' ? 'liquid=disabled in the address' : 'data-disabled / liquidSettings.disabled'})`);
      return Liquid;
    }
    outsideZone(() => {
      core = createCore(settings, { tag: scriptTag });
      core.start();
      // Changes apply first; the widget is built when the browser is idle (soon after load, once the page's HTML is in),
      // so it never delays the page's first paint or the app's own start-up.
      widgetPlanned = settings.widget !== false && !(parentHasLiquid(settings) && settings.frames !== true);
      if (widgetPlanned) {
        const mine = core;
        let mounted; widgetWait = new Promise((r) => { mounted = r; });
        const mount = () => {
          if (!core || core !== mine || widget) { mounted(); return; }
          try { widget = mountWidget(core, { src: (scriptTag && scriptTag.src) || '' }); } catch (e) { widgetPlanned = false; widgetPending.length = 0; mounted(); console.error('[liquid] the widget failed to start; changes still apply', e); return; }
          mounted();
          while (widgetPending.length) { const [m, args] = widgetPending.shift(); try { widget[m](...args); } catch (_) {} }
        };
        domReady().then(() => {
          if (settings.widgetNow || typeof window.requestIdleCallback !== 'function') setTimeout(mount, 0);
          else window.requestIdleCallback(mount, { timeout: 1500 });
        });
      }
    });
    flushPending();
    return Liquid;
  },
  identify(user, token) {
    const o = other(); if (o) return delegate(o, 'identify', [user, token], Liquid);
    if (disabled) return Liquid;
    // (before Liquid starts, the person it starts with: no second session for them)
    if (!core) { preIdentity = { user: user || null, token: token || null }; return Liquid; }
    core.settings.identityFromTag = false; core.reidentify(user, token); return Liquid;
  },
  expose(name, def) { const o = other(); if (o) return delegate(o, 'expose', [name, def], noop); if (disabled) return noop; return expose(name, def); },
  open(prompt) {
    const o = other(); if (o) return delegate(o, 'open', [prompt]);
    if (disabled) return;
    if (!core) { pending.push(['open', [prompt]]); return; }
    if (!widgetPlanned) { warnOnce('open', 'Liquid.open() does nothing here: there is no widget on this page (data-widget="false", or a frame inside the same Liquid). Use Liquid.ask() from your own UI.'); return; }
    if (widget) widget.open(prompt); else widgetPending.push(['open', [prompt]]);
  },
  close() { const o = other(); if (o) return delegate(o, 'close', []); if (widget) widget.close(); else { const i = widgetPending.findIndex(([m]) => m === 'open'); if (i >= 0) widgetPending.splice(i, 1); const j = pending.findIndex(([m]) => m === 'open'); if (j >= 0) pending.splice(j, 1); } },
  pause() { const o = other(); if (o) return delegate(o, 'pause', []); if (disabled) return Promise.resolve(); if (!core) { pending.push(['pause', []]); return undefined; } return core.pause(true); },
  resume() { const o = other(); if (o) return delegate(o, 'resume', []); if (disabled) return Promise.resolve(); if (!core) { pending.push(['resume', []]); return undefined; } return core.pause(false); },
  // Change how the widget looks and where it is at runtime: { theme, accent, labels, lang, dir, orb, position, shortcut,
  // container }. Other keys are set when Liquid starts (init options, data-* attributes): they warn.
  configure(opts = {}) {
    const o = other(); if (o) return delegate(o, 'configure', [opts], Liquid);
    if (disabled) return Liquid;
    for (const k of Object.keys(opts || {})) if (!RUNTIME_OPTIONS.has(k)) warnOnce(`configure:${k}`, `Liquid.configure() can't change "${k}" while Liquid runs (it takes ${[...RUNTIME_OPTIONS].join(', ')}); set it in Liquid.init() or on the script tag.`);
    if (!core) { pending.push(['configure', [opts]]); return Liquid; }
    for (const [k, v] of Object.entries(opts || {})) if (!FIXED_OPTIONS.has(k)) core.settings[k] = v;
    if (widget && widget.configure) widget.configure(opts); else if (!widget && widgetPlanned) widgetPending.push(['configure', [opts]]);
    return Liquid;
  },
  // Headless: a request to the agent from the app's own UI, with or without the widget (data-widget="false"). Returns
  // the run at once: run.on('proposal' | 'verified' | 'question' | 'done' | 'answer' | 'cannot' | 'error' | …, fn),
  // run.keep(), run.undo(), run.reply(text), run.cancel(), and run.done (a promise of the outcome).
  ask(prompt, opts = {}) {
    const o = other(); if (o) return delegate(o, 'ask', [prompt, opts], failedRun(`Liquid ${o.version} on this page has no ask()`));
    if (disabled) return failedRun(DISABLED, 'disabled');
    if (!core) return failedRun(NOT_STARTED);
    return core.ask(prompt, { changeId: opts.changeId || null, element: opts.element || null, attachments: opts.attachments || [] });
  },
  // The person's changes from the app's own UI: on/off for them (a change for everyone is hidden or shown just for
  // them), delete, rename, go back to an earlier version, suggest one for everyone.
  setEnabled(changeId, enabled) { const o = other(); if (o) return delegate(o, 'setEnabled', [changeId, enabled], Promise.resolve()); const n = started(undefined); if (n) return n.value; return core.toggle(changeId, !!enabled); },
  // (deleting a change for everyone, or putting an earlier version live for everyone, is an owner power: see ownerPower)
  remove(changeId) { const o = other(); if (o) return delegate(o, 'remove', [changeId], Promise.resolve()); return ownerPower(undefined, (c) => c.pageRemove(changeId)); },
  restore(changeId, version) { const o = other(); if (o) return delegate(o, 'restore', [changeId, version], Promise.resolve()); return ownerPower({}, (c) => c.pageRestore(changeId, Number(version))); },
  useVersion(changeId, version) { return Liquid.restore(changeId, version); },
  rename(changeId, title) { const o = other(); if (o) return delegate(o, 'rename', [changeId, title], Promise.resolve()); const n = started(undefined); if (n) return n.value; return core.rename(changeId, String(title)); },
  versions(changeId) { const o = other(); if (o) return delegate(o, 'versions', [changeId], Promise.resolve([])); const n = started([]); if (n) return n.value; return core.versions(changeId).then((r) => (r && r.versions) || []); },
  suggest(changeId, note) { const o = other(); if (o) return delegate(o, 'suggest', [changeId, note], Promise.resolve()); const n = started(undefined); if (n) return n.value; return core.suggest(changeId, note).then(() => undefined); },
  // A request for the app's developers (what the agent could not do), with the run it came from.
  sendRequest(text, opts = {}) { const o = other(); if (o) return delegate(o, 'sendRequest', [text, opts], Promise.resolve()); const n = started(undefined); if (n) return n.value; return core.sendRequest(String(text), (opts && opts.runId) || null).then(() => undefined); },
  // The person's notifications (newest first; Liquid.on('notifications') follows them), and marking them read.
  notifications() { const o = other(); if (o) return delegate(o, 'notifications', [], Promise.resolve([])); const n = started([]); if (n) return n.value; return core.notifications(); },
  markRead(ids) { const o = other(); if (o) return delegate(o, 'markRead', [ids], Promise.resolve()); const n = started(undefined); if (n) return n.value; return core.markRead(ids); },
  // Owners: a kept change of theirs for everyone ({ tenant?, audience? }); through approvals where the project has them.
  // (asked for by page code, the owner confirms it in the widget first; without one: needs-confirmation)
  makeGlobal(changeId, opts) { const o = other(); if (o) return delegate(o, 'makeGlobal', [changeId, opts], Promise.resolve({})); return ownerPower({}, (c) => c.pageMakeGlobal(changeId, opts)); },
  // Owners: what waits for approval (with its code), and deciding it: { approvalId } from that list (or { version }).
  approvals() { const o = other(); if (o) return delegate(o, 'approvals', [], Promise.resolve([])); const n = started([]); if (n) return n.value; return core.approvals(); },
  approve(changeId, opts = {}) { const o = other(); if (o) return delegate(o, 'approve', [changeId, opts], Promise.resolve({})); return ownerPower({}, (c) => c.approve(changeId, opts)); },
  reject(changeId, opts = {}) { const o = other(); if (o) return delegate(o, 'reject', [changeId, opts], Promise.resolve({})); return ownerPower({}, (c) => c.reject(changeId, opts)); },
  on(type, fn) {
    const o = other(); if (o) return delegate(o, 'on', [type, fn], noop);
    if (disabled) return noop;
    if (core) return core.pageOn(type, fn);
    // (before Liquid starts: kept until it does; unsubscribing meanwhile, or after, works either way)
    let off = null; let gone = false;
    const item = [() => { if (!gone && core) off = core.pageOn(type, fn); }];
    pending.push(item);
    return () => { gone = true; const i = pending.indexOf(item); if (i >= 0) pending.splice(i, 1); if (off) { off(); off = null; } };
  },
  // Remove Liquid from the page entirely: widget, changes, streams, timers, the hooks it put on fetch, XHR, history and
  // attachShadow (also while it is still starting). { forget: true } also clears what it keeps in this browser
  // (storage, its device cookie): for a person who withdraws consent.
  async destroy(opts = {}) {
    const o = other(); if (o) return delegate(o, 'destroy', [opts]);
    if (!core) heldBack = true; // (before it started: it stays off until Liquid.init(), whatever the tag says)
    deferred = null; pending.length = 0; preIdentity = null;
    if (widget && widget.destroy) widget.destroy();
    widget = null; widgetPending.length = 0; widgetPlanned = false; widgetWait = null; debugViewCore = null; debugViewOf = null;
    const c = core; core = null;
    if (c) await c.destroy(opts);
    else if (opts && opts.forget) forgetStorage();
  },
  /** True when Liquid is turned off on this page (data-disabled, liquidSettings.disabled, liquid=disabled, a crawler). */
  get disabled() { const o = other(); if (o) return !!o.disabled; return !!disabled; },
  get changes() { const o = other(); if (o) return o.changes || []; return core ? core.pageChanges() : []; },
  /** The server's session answer (who the person is, owner, features, brand, paused), without the session token; null before. */
  get session() { const o = other(); if (o) return o.session || null; return core ? core.pageSession : null; },
  /** An admin's emergency pause: null, 'everyone' or 'all'. */
  get adminPause() { const o = other(); if (o) return o.adminPause || null; return core ? core.state.adminPause : null; },
  /** The running core: only with debugging on (liquidSettings.debug, data-debug, liquid=debug in the address). */
  get core() { const o = other(); if (o) return o.core; if (!debugMode) return undefined; return core ? debugView(core) : null; },
};
// (non-enumerable: what another copy of Liquid, or a frame, needs to know about this one; see handleOf)
Object.defineProperty(Liquid, INTERNAL, { enumerable: false, configurable: false, writable: false, value: () => (core ? { project: core.settings.project, server: trimServer(core.settings.server), identityFromTag: !!core.settings.identityFromTag, adoptTag: core.adoptTag, syncTagIdentity: core.syncTagIdentity } : null) });

function flushPending() {
  while (pending.length && core) {
    const [m, args] = pending.shift();
    try { if (typeof m === 'function') m(Liquid); else Liquid[m](...args); } catch (e) { console.error('[liquid] a call made before Liquid started failed', e); }
  }
}

// Liquid.init() while Liquid already runs (a script tag plus an adapter's init): the same project takes the person the
// code names; another project or server can't share the page and is refused with a warning.
function joinRunning(opts) {
  const s = core.settings;
  const project = opts.project !== undefined ? opts.project : s.project;
  const server = opts.server !== undefined ? trimServer(opts.server) : s.server;
  if (project !== s.project || server !== s.server) {
    console.warn(`[liquid] Liquid already runs on this page for project "${s.project}" (${s.server}); Liquid.init for project "${project}" (${server}) is ignored. One page runs one Liquid project.`);
    return Liquid;
  }
  const user = opts.user !== undefined ? opts.user : undefined; const token = opts.token !== undefined ? opts.token : undefined;
  if ((user !== undefined || token !== undefined) && !sameIdentity(s, user, token)) Liquid.identify(user || null, token || null);
  return Liquid;
}

// A second copy of Liquid's script tag ran while one already runs. Another project or server can't share the page:
// it is ignored with a warning (it used to take over who the person was). The same Liquid's tag is the next page's
// after a body swap (Turbo, htmx, Livewire), or the same tag included twice: the running copy decides whether it
// speaks for the person (see adoptTag in core.js).
function secondTag(running, tag) {
  const c = handleOf(running);
  if (!c) return;
  const t = tagTarget(tag);
  if (t.project !== c.project || t.server !== trimServer(c.server)) {
    console.warn(`[liquid] Liquid already runs on this page for project "${c.project}" (${c.server}); a second Liquid script tag for project "${t.project}" (${t.server}) is ignored. One page runs one Liquid project: embed the other app in an iframe, or use one project.`);
    return;
  }
  if (typeof c.adoptTag === 'function') c.adoptTag(tag);
  else if (typeof c.syncTagIdentity === 'function' && c.identityFromTag) c.syncTagIdentity(tagIdentity(tag)).catch(() => {}); // an older running copy
}

// window.liquidQueue: how app code calls Liquid before it has loaded (an async tag, a blocked script, a consent
// manager holding it back) without ever throwing:
//   window.liquidQueue = window.liquidQueue || [];
//   window.liquidQueue.push(['expose', 'cart', { get: () => cart }]);
// Each item is [method, ...args] or a function given Liquid. Once Liquid is here, a push runs at once; a call that
// needs Liquid started (ask, identify, on, …) waits until it has. Nothing happens when Liquid never loads.
const STARTLESS = new Set(['init', 'expose', 'identify', 'configure', 'destroy']);
function queued(item) {
  try {
    if (typeof item === 'function') { if (core || disabled) item(Liquid); else pending.push([item]); return; }
    if (!Array.isArray(item) || typeof item[0] !== 'string') { warnOnce('queue', 'window.liquidQueue takes [method, ...args] arrays, or functions given Liquid'); return; }
    const [m, ...args] = item;
    if (typeof Liquid[m] !== 'function') { warnOnce(`queue:${m}`, `window.liquidQueue: Liquid has no ${m}()`); return; }
    if (core || disabled || STARTLESS.has(m)) Liquid[m](...args); else pending.push([m, args]);
  } catch (e) { console.error('[liquid] a call from window.liquidQueue failed', e); }
}
function installQueue() {
  const before = window.liquidQueue;
  const api = { push(...items) { for (const it of items) queued(it); return 0; } };
  // (an app that sets window.liquidQueue = [...] again later still has its calls run)
  try { Object.defineProperty(window, 'liquidQueue', { configurable: true, get: () => api, set: (v) => { if (Array.isArray(v)) for (const it of v.splice(0)) queued(it); } }); } catch (_) { window.liquidQueue = api; }
  if (Array.isArray(before)) for (const it of before.splice(0)) queued(it);
}

if (browser) {
  const running = copyIn(window);
  if (running) {
    if (currentScript && currentScript === document.currentScript) secondTag(running, scriptTag);
  } else {
    try { Object.defineProperty(window, RUNNING, { value: Liquid, configurable: true, enumerable: false, writable: true }); } catch (_) {}
    // Something else of the page's is called Liquid (another library's global): Liquid still starts, without taking
    // the name (window.liquidQueue and the module import still reach it).
    if (window.Liquid != null) console.warn('[liquid] window.Liquid is already something else on this page (not Liquid), so Liquid runs without that name: call it through window.liquidQueue (or import { Liquid } from \'useliquid/client\'), or rename the other global.');
    else window.Liquid = Liquid;
    installQueue();
    const s = fromScript(); const ls = window.liquidSettings || {};
    // data-auto="false" / liquidSettings.auto = false: nothing starts until Liquid.init() (after consent, say)
    const auto = ls.auto !== undefined ? ls.auto !== false : s.auto !== false;
    if (currentScript && auto && !core && !disabled && !heldBack) Liquid.init();
  }
}

export { Liquid };
export default Liquid;
