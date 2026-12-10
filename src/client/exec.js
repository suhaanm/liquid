// Turns a change's code (the body of an async function receiving `ctx`) into a callable.
// Strategy is picked once per page: Function (fast) -> blob module -> module served by the Liquid server
// (the last two keep working under strict Content-Security-Policies that forbid eval). The answer is remembered
// per origin, so a strict page isn't probed (and doesn't log a CSP violation report) on every visit.
const KEY = 'liquid:exec-strategy';
let strategy = null;
export const used = { last: null, count: {} };
const mark = (s) => { used.last = s; used.count[s] = (used.count[s] || 0) + 1; };
let serverBase = '';
export function setServerBase(base) { serverBase = base.replace(/\/$/, ''); }
// A page that declares a strict Content-Security-Policy (data-csp="strict" / liquidSettings.csp = 'strict') is taken
// at its word: no eval probe (which would log a violation on every fresh profile), straight to modules.
let cspMode = null;
export function setCspMode(mode) { cspMode = mode === 'strict' ? 'strict' : null; if (cspMode && strategy === 'function') strategy = null; }
const remember = (s) => { strategy = s; try { localStorage.setItem(KEY, s); } catch (_) {} };

function detect() {
  if (strategy) return strategy;
  try { const s = localStorage.getItem(KEY); if ((s === 'function' && !cspMode) || s === 'blob' || s === 'server') { strategy = s; return s; } } catch (_) {}
  if (cspMode === 'strict') { strategy = 'blob'; return strategy; }
  try { new Function('return 1')(); remember('function'); } catch (_) { remember('blob'); }
  return strategy;
}

// The change's code is the body of an async function. Besides ctx it receives Liquid's guarded timers under the
// global names, so `setTimeout(fn)` in a change is the change's own (its errors are the change's errors, never the
// app's error tracker's, and it is cleared when the change is turned off). The server serves modules with the same
// parameters (app.js /v1/code); a module served without them simply uses the page's timers.
export const PARAMS = ['ctx', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask'];
const fnSource = (code, id, version) => `"use strict";\nreturn (async function liquidChange(${PARAMS.join(', ')}) {\n${code}\n});\n//# sourceURL=liquid-change-${id}-v${version}.js`;
const modSource = (code, id, version) => `export default async function liquidChange(${PARAMS.join(', ')}) {\n${code}\n}\n//# sourceURL=liquid-change-${id}-v${version}.js`;
const transient = (e) => { const x = e instanceof Error ? e : new Error(String(e)); x.transient = true; return x; };

// codeUrl: the address the server gave for this version (change objects carry it: a version that isn't live is only
// served at a signed address); without it, the plain one.
function codeAddress(id, version, codeUrl) {
  const plain = `${serverBase}/v1/code/${encodeURIComponent(id)}/${encodeURIComponent(version)}.mjs`;
  const u = typeof codeUrl === 'string' ? codeUrl : '';
  if (u.startsWith('/v1/code/')) return serverBase + u;
  if (u.startsWith(`${serverBase}/v1/code/`)) return u;
  return plain;
}

export async function compile(code, id, version, codeUrl = null) {
  const src = String(code || '');
  if (!src.trim()) return async () => {};
  const s = detect();
  if (s === 'function') {
    try { const f = new Function(fnSource(src, id, version))(); mark('function'); return f; }
    catch (e) { if (!(e instanceof EvalError) && !/unsafe-eval|Trusted|sink type|content security/i.test(String(e && e.message))) throw e; remember('blob'); }
  }
  if (strategy === 'blob') {
    const url = URL.createObjectURL(new Blob([modSource(src, id, version)], { type: 'text/javascript' }));
    try { const m = await import(/* @vite-ignore */ /* webpackIgnore: true */ url); mark('blob'); return m.default; }
    catch (e) { if (e instanceof SyntaxError) throw e; remember('server'); }
    finally { URL.revokeObjectURL(url); }
  }
  if (!serverBase) { const e = new Error('This page blocks dynamic code and no Liquid server URL is known'); e.environment = 'csp'; throw e; }
  // The server copy needs the network: a failure here (offline, server restarting) is not the change's fault, so it
  // is marked transient and tried again later instead of switching the change off.
  let timer;
  try {
    const m = await Promise.race([
      import(/* @vite-ignore */ /* webpackIgnore: true */ codeAddress(id, version, codeUrl)),
      new Promise((_, rej) => { timer = setTimeout(() => rej(transient(new Error('the Liquid server did not send the change code in time'))), 15000); }),
    ]);
    mark('server');
    return m.default;
  } catch (e) {
    if (e instanceof SyntaxError) throw e;
    throw transient(e);
  } finally { clearTimeout(timer); }
}

export function currentStrategy() { return detect(); }
