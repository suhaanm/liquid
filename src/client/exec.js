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
const remember = (s) => { strategy = s; try { localStorage.setItem(KEY, s); } catch (_) {} };

function detect() {
  if (strategy) return strategy;
  try { const s = localStorage.getItem(KEY); if (s === 'function' || s === 'blob' || s === 'server') { strategy = s; return s; } } catch (_) {}
  try { new Function('return 1')(); remember('function'); } catch (_) { remember('blob'); }
  return strategy;
}

const fnSource = (code, id, version) => `"use strict";\nreturn (async function liquidChange(ctx) {\n${code}\n});\n//# sourceURL=liquid-change-${id}-v${version}.js`;
const modSource = (code, id, version) => `export default async function liquidChange(ctx) {\n${code}\n}\n//# sourceURL=liquid-change-${id}-v${version}.js`;
const transient = (e) => { const x = e instanceof Error ? e : new Error(String(e)); x.transient = true; return x; };

export async function compile(code, id, version) {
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
  if (!serverBase) throw new Error('This page blocks dynamic code and no Liquid server URL is known');
  // The server copy needs the network: a failure here (offline, server restarting) is not the change's fault, so it
  // is marked transient and tried again later instead of switching the change off.
  let timer;
  try {
    const m = await Promise.race([
      import(/* @vite-ignore */ /* webpackIgnore: true */ `${serverBase}/v1/code/${encodeURIComponent(id)}/${encodeURIComponent(version)}.mjs`),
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
