// Liquid browser entry. Drop in with a script tag, or `import { Liquid } from 'useliquid/client'`.
import { createCore, VERSION } from './core.js';
import { mountWidget } from './widget/widget.js';
import { expose } from './capabilities.js';

const currentScript = typeof document !== 'undefined' ? (document.currentScript || Array.from(document.querySelectorAll('script[src]')).find((s) => /\/liquid(\.min)?\.js(\?|$)/.test(s.src))) : null;

function fromScript() {
  if (!currentScript) return {};
  const d = currentScript.dataset;
  const out = {};
  try { out.server = new URL(currentScript.src, location.href).origin; } catch (_) {}
  if (d.server) out.server = d.server;
  if (d.project) out.project = d.project;
  if (d.token) out.token = d.token;
  if (d.userId) out.user = { id: d.userId, name: d.userName || d.userId, email: d.userEmail || undefined };
  if (d.position) out.position = d.position;
  if (d.theme) out.theme = d.theme;
  if (d.shortcut) out.shortcut = d.shortcut;
  if (d.widget === 'false') out.widget = false;
  if (d.apiOrigins) out.apiOrigins = d.apiOrigins.split(',').map((s) => s.trim()).filter(Boolean);
  if (d.auto) out.auto = d.auto !== 'false';
  if (d.identity) out.identity = d.identity;
  if (d.fonts) out.fonts = d.fonts !== 'false';
  if (currentScript.nonce) out.nonce = currentScript.nonce;
  return out;
}

let core = null;
let widget = null;
const pending = [];

const Liquid = {
  version: VERSION,
  init(opts = {}) {
    if (core) return Liquid;
    const settings = {
      server: 'http://localhost:4400',
      project: location.host,
      position: 'bottom-right',
      theme: 'dark',
      shortcut: 'alt+l',
      ...fromScript(),
      ...(typeof window !== 'undefined' && window.liquidSettings ? window.liquidSettings : {}),
      ...opts,
    };
    settings.server = String(settings.server).replace(/\/$/, '');
    core = createCore(settings);
    if (settings.widget !== false) {
      try { widget = mountWidget(core); } catch (e) { console.error('[liquid] the widget failed to start; changes still apply', e); }
    }
    core.start();
    while (pending.length) { const [m, args] = pending.shift(); Liquid[m](...args); }
    return Liquid;
  },
  identify(user, token) { if (!core) { pending.push(['identify', [user, token]]); return Liquid; } core.reidentify(user, token); return Liquid; },
  expose(name, def) { return expose(name, def); },
  open(prompt) { if (!widget) { pending.push(['open', [prompt]]); return; } widget.open(prompt); },
  close() { widget && widget.close(); },
  pause() { return core && core.pause(true); },
  resume() { return core && core.pause(false); },
  on(type, fn) { if (!core) { pending.push(['on', [type, fn]]); return () => {}; } return core.on(type, fn); },
  get changes() { return core ? core.changes() : []; },
  get core() { return core; },
};

if (typeof window !== 'undefined') {
  if (window.Liquid && window.Liquid.version) {
    console.warn('[liquid] loaded twice; keeping the first copy');
  } else {
    window.Liquid = Liquid;
    const q = Array.isArray(window.liquidQueue) ? window.liquidQueue : [];
    window.liquidQueue = { push: ([m, ...args]) => (typeof Liquid[m] === 'function' ? Liquid[m](...args) : undefined) };
    for (const [m, ...args] of q) if (typeof Liquid[m] === 'function') { if (m === 'init') Liquid.init(...args); else pending.push([m, args]); }
    const s = fromScript();
    const auto = s.auto !== false && (s.project || (window.liquidSettings && window.liquidSettings.project) || currentScript);
    if (auto && !core && currentScript) Liquid.init();
  }
}

export { Liquid };
export default Liquid;
