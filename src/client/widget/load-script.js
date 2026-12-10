// How the script tag's liquid.js gets the widget's panel the first time it opens: a second file, dist/liquid.panel.js
// (scripts/build.mjs swaps load.js for this file in dist/liquid.js).
// - Where: next to liquid.js's own src (a self-hosted dist/, a CDN), else on the Liquid server (settings.server).
// - Pinned: its Subresource Integrity hash is built into liquid.js, so a liquid.js pinned with integrity="…" pins the
//   panel too, and its address changes with its content (?v=<hash>), so it can be cached for good. A copy that doesn't
//   match (an older or newer server, a proxy that rewrote it) is refused by the browser and never runs.
// - Strict pages: the page's nonce goes on the script element; under Trusted Types its address goes through Liquid's
//   policy (dom.js), which makes script URLs only for these addresses.
// - Page scripts can't step in: the script element is made and set through built-ins taken when liquid.js loaded, and
//   the panel hands itself over through window.__liquidPanel, which can't be replaced or redefined and takes only a call
//   made while that very script element runs. The panel's code runs only then, and gets the owner-click check's
//   built-ins (also taken when liquid.js loaded) as an argument, so a page script can neither give Liquid a panel of its
//   own nor swap what the panel is given.
import { grab, SAFE } from './safe.js';
import { trustedScriptURL } from '../dom.js';

// { file, integrity, tag }, from the build
const PANEL = typeof __LIQUID_PANEL__ === 'object' && __LIQUID_PANEL__ ? __LIQUID_PANEL__ : null;
const HOOK = '__liquidPanel';
const setter = (o, k) => { const d = o && Object.getOwnPropertyDescriptor(o, k); return d && typeof d.set === 'function' ? Function.prototype.call.bind(d.set) : null; };
const C = (() => {
  try {
    const S = HTMLScriptElement.prototype;
    const c = {
      make: grab(Document.prototype, 'createElement'), current: grab(Document.prototype, 'currentScript'),
      src: setter(S, 'src'), integrity: setter(S, 'integrity'), cors: setter(S, 'crossOrigin'), nonce: setter(HTMLElement.prototype, 'nonce'),
      attr: grab(Element.prototype, 'setAttribute'), add: grab(Node.prototype, 'appendChild'), remove: grab(Element.prototype, 'remove'),
    };
    return c.make && c.current && c.src && c.integrity && c.cors && c.add && c.remove && SAFE && SAFE.on ? c : null;
  } catch (_) { return null; }
})();

let loading = null; // the script element now loading: { el, factory }
// The hook the panel calls. Defined once per page, not configurable and not writable: a page script can neither take it
// over nor define it first without Liquid noticing (then the panel never loads: see fetchPanel).
const hooked = (() => {
  if (!C || typeof window === 'undefined') return false;
  try {
    Object.defineProperty(window, HOOK, {
      configurable: false, enumerable: false, writable: false,
      value: (factory) => { const now = loading; if (now && !now.factory && typeof factory === 'function' && C.current(document) === now.el) now.factory = factory; },
    });
    return true;
  } catch (_) { return false; }
})();

// The addresses to try, in order: next to liquid.js, then on the Liquid server.
function addresses(src, server) {
  const out = [];
  const add = (base) => {
    try {
      const u = new URL(PANEL.file, new URL(base, location.href));
      u.search = `?v=${PANEL.tag}`; u.hash = '';
      if (/^https?:$/.test(u.protocol) && !out.includes(u.href)) out.push(u.href);
    } catch (_) { /* not a URL (a data: or blob: liquid.js): skipped */ }
  };
  if (src) add(src);
  if (server) add(`${String(server).replace(/\/$/, '')}/`);
  return out;
}

function fromScript(url, nonce) {
  return new Promise((resolve, reject) => {
    let el;
    try {
      el = C.make(document, 'script');
      C.cors(el, 'anonymous'); C.integrity(el, PANEL.integrity);
      if (nonce) { if (C.nonce) C.nonce(el, nonce); else C.attr(el, 'nonce', nonce); }
      trustedScriptURL(url, (v) => C.src(el, v));
    } catch (e) { reject(e); return; }
    const me = { el, factory: null };
    let over = false;
    const end = (ok) => {
      if (over) return; over = true;
      clearTimeout(timer); if (loading === me) loading = null;
      try { C.remove(el); } catch (_) {}
      if (!ok) { reject(new Error(`it didn't load from ${url}`)); return; }
      let mount = null;
      try { if (me.factory) me.factory((m) => { if (!mount && typeof m === 'function') mount = m; }); } catch (e) { reject(e); return; }
      if (mount) resolve(mount); else reject(new Error(`${url} is not Liquid's panel`));
    };
    SAFE.on(el, 'load', () => end(true)); SAFE.on(el, 'error', () => end(false));
    const timer = setTimeout(() => end(false), 20000);
    loading = me;
    try { C.add(document.head || document.documentElement, el); } catch (e) { end(false); }
  });
}

let mounter = null; // the panel's mount function, once it has loaded (kept for a later Liquid.init on this page)
let pending = null;
// → a promise of the panel's mount function. opts: { src (liquid.js's address), server, nonce }.
export function fetchPanel(opts = {}) {
  if (mounter) return Promise.resolve(mounter);
  if (pending) return pending;
  pending = (async () => {
    if (!PANEL || !C) throw new Error('this browser lacks what loading the panel needs');
    if (!hooked) throw new Error(`window.${HOOK} was already taken by something else on this page`);
    let last = null;
    for (const url of addresses(opts.src, opts.server)) {
      try { mounter = await fromScript(url, opts.nonce); return mounter; } catch (e) { last = e; }
    }
    throw last || new Error('no address to load it from');
  })();
  const done = () => { pending = null; };
  pending.then(done, done);
  return pending;
}
