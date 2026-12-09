// Liquid browser entry. Drop in with a script tag, or `import { Liquid } from 'useliquid/client'`.
import { createCore, VERSION } from './core.js';
import { mountWidget } from './widget/widget.js';
import { expose } from './capabilities.js';
import { outsideZone } from './zone.js';

const browser = typeof window !== 'undefined' && typeof document !== 'undefined';
const OWN_SRC = /\/liquid(\.min)?\.m?js(\?|#|$)/;

// Liquid's own script tag. document.currentScript is only trusted when it is Liquid's (its src, or a data-liquid /
// data-project attribute): when Liquid is bundled into an app's own script, currentScript is the app's bundle.
function findScript() {
  if (!browser) return null;
  const own = (s) => s && (OWN_SRC.test(s.src || '') || s.hasAttribute('data-liquid') || (s.hasAttribute('data-project') && /liquid/i.test(s.src || '')));
  if (own(document.currentScript)) return document.currentScript;
  return Array.from(document.querySelectorAll('script[src]')).find((s) => OWN_SRC.test(s.src)) || null;
}
const currentScript = findScript();

// The server is the folder the script came from, so Liquid can live under a prefix on the app's own domain
// (https://app.example.com/liquid/liquid.js → https://app.example.com/liquid).
export function serverFromScriptSrc(src, base = browser ? location.href : undefined) {
  try { const u = new URL(src, base); return u.href.slice(0, u.href.length - u.pathname.length - u.search.length - u.hash.length) + u.pathname.replace(/\/[^/]*$/, ''); } catch (_) { return null; }
}

function fromScript() {
  if (!currentScript) return {};
  const d = currentScript.dataset;
  const out = {};
  const bool = (v) => v !== 'false' && v !== '0' && v !== 'off';
  const fromSrc = serverFromScriptSrc(currentScript.src);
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
  if (d.labels) { try { out.labels = JSON.parse(d.labels); } catch (_) { console.warn('[liquid] data-labels must be JSON'); } }
  if (currentScript.nonce) out.nonce = currentScript.nonce;
  return out;
}

// Only keys that were actually given: { server: undefined } from an adapter must not wipe out the script's server.
const defined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

// Inside an iframe whose parent page already runs Liquid (the same app embedding itself), the frame applies changes
// but shows no second orb. An app embedded in someone else's page (cross-origin parent) keeps its widget.
function parentHasLiquid() {
  try { return window.top !== window && !!(window.parent && window.parent.Liquid && window.parent.Liquid.core); } catch (_) { return false; }
}

let core = null;
let widget = null;
const pending = [];
const widgetPending = [];

// When two copies of Liquid end up on a page (the script tag and a bundled adapter), the second hands every call to
// the first, so there is one core, one widget, one stream.
const other = () => (browser && window.Liquid && window.Liquid !== Liquid && window.Liquid.version ? window.Liquid : null);

const Liquid = {
  version: VERSION,
  init(opts = {}) {
    if (!browser) return Liquid; // server rendering: nothing to do
    const o = other(); if (o) { o.init(opts); return Liquid; }
    if (core) return Liquid;
    const settings = {
      server: 'http://localhost:4400',
      project: location.host,
      position: 'bottom-right',
      theme: 'dark',
      shortcut: 'alt+l',
      ...defined(fromScript()),
      ...defined(window.liquidSettings),
      ...defined(opts),
    };
    settings.server = String(settings.server).replace(/\/$/, '');
    // Who the person is follows the script tag (re-read after Turbo/htmx/Livewire page swaps) only when the tag is
    // where it came from: not when the app passes it in code (window.liquidSettings, init options, identify()) or
    // through data-identity.
    const fromCode = { ...defined(window.liquidSettings), ...defined(opts) };
    settings.identityFromTag = !settings.identity && !('token' in fromCode) && !('user' in fromCode);
    outsideZone(() => {
      core = createCore(settings);
      core.start();
      // Changes apply first; the widget is built when the browser is idle (soon after load), so it never delays the
      // page's first paint or the app's own start-up.
      if (settings.widget !== false && !(parentHasLiquid() && settings.frames !== true)) {
        const mount = () => {
          if (!core || widget) return;
          try { widget = mountWidget(core); } catch (e) { console.error('[liquid] the widget failed to start; changes still apply', e); return; }
          while (widgetPending.length) { const [m, args] = widgetPending.shift(); try { widget[m](...args); } catch (_) {} }
        };
        if (settings.widgetNow || typeof window.requestIdleCallback !== 'function') setTimeout(mount, 0);
        else window.requestIdleCallback(mount, { timeout: 1500 });
      }
    });
    while (pending.length) { const [m, args] = pending.shift(); Liquid[m](...args); }
    return Liquid;
  },
  identify(user, token) { const o = other(); if (o) return o.identify(user, token); if (!core) { pending.push(['identify', [user, token]]); return Liquid; } core.settings.identityFromTag = false; core.reidentify(user, token); return Liquid; },
  expose(name, def) { const o = other(); if (o) return o.expose(name, def); return expose(name, def); },
  open(prompt) { const o = other(); if (o) return o.open(prompt); if (!core) { pending.push(['open', [prompt]]); return; } if (widget) widget.open(prompt); else widgetPending.push(['open', [prompt]]); },
  close() { const o = other(); if (o) return o.close(); if (widget) widget.close(); else { const i = widgetPending.findIndex(([m]) => m === 'open'); if (i >= 0) widgetPending.splice(i, 1); } },
  pause() { const o = other(); if (o) return o.pause(); if (!core) { pending.push(['pause', []]); return undefined; } return core.pause(true); },
  resume() { const o = other(); if (o) return o.resume(); if (!core) { pending.push(['resume', []]); return undefined; } return core.pause(false); },
  // Change how the widget looks at runtime: { theme: 'light' | 'dark' | 'auto', accent: '#4f46e5' }.
  configure(opts = {}) { const o = other(); if (o) return o.configure(opts); if (!core) { pending.push(['configure', [opts]]); return Liquid; } Object.assign(core.settings, opts); if (widget && widget.configure) widget.configure(opts); else if (!widget) widgetPending.push(['configure', [opts]]); return Liquid; },
  on(type, fn) { const o = other(); if (o) return o.on(type, fn); if (!core) { pending.push(['on', [type, fn]]); return () => {}; } return core.on(type, fn); },
  // Remove Liquid from the page entirely: widget, changes, streams, timers.
  async destroy() {
    const o = other(); if (o) return o.destroy();
    if (widget && widget.destroy) widget.destroy();
    widget = null; widgetPending.length = 0;
    if (core) await core.destroy();
    core = null;
  },
  get changes() { const o = other(); if (o) return o.changes; return core ? core.changes() : []; },
  get core() { const o = other(); if (o) return o.core; return core; },
};

if (browser) {
  if (window.Liquid && window.Liquid.version) {
    // A second copy of the tag is usually a body swap (Turbo, htmx, Livewire): the running copy stays, but the new
    // tag's person (or no person: a sign-out) is taken over.
    if (currentScript && OWN_SRC.test(currentScript.src || '')) {
      const d = currentScript.dataset;
      const c = window.Liquid.core;
      if (c && typeof c.syncTagIdentity === 'function' && c.settings.identityFromTag) {
        c.syncTagIdentity({ token: d.token || null, user: d.userId ? { id: d.userId, name: d.userName || d.userId, email: d.userEmail || undefined, tenant: d.userTenant || undefined } : null }).catch(() => {});
      }
    }
  } else {
    window.Liquid = Liquid;
    const q = Array.isArray(window.liquidQueue) ? window.liquidQueue : [];
    window.liquidQueue = { push: ([m, ...args]) => (typeof Liquid[m] === 'function' ? Liquid[m](...args) : undefined) };
    for (const [m, ...args] of q) if (typeof Liquid[m] === 'function') { if (m === 'init') Liquid.init(...args); else pending.push([m, args]); }
    const s = fromScript();
    if (currentScript && s.auto !== false && !core) Liquid.init();
  }
}

export { Liquid };
export default Liquid;
