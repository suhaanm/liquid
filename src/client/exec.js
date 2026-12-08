// Turns a change's code (the body of an async function receiving `ctx`) into a callable.
// Strategy is picked once per page: Function (fast) -> blob module -> module served by the Liquid server
// (the last two keep working under strict Content-Security-Policies that forbid eval).
let strategy = null;
export const used = { last: null, count: {} };
const mark = (s) => { used.last = s; used.count[s] = (used.count[s] || 0) + 1; };
let serverBase = '';
export function setServerBase(base) { serverBase = base.replace(/\/$/, ''); }

function detect() {
  if (strategy) return strategy;
  try { new Function('return 1')(); strategy = 'function'; } catch (_) { strategy = 'blob'; }
  return strategy;
}

const fnSource = (code, id, version) => `"use strict";\nreturn (async function liquidChange(ctx) {\n${code}\n});\n//# sourceURL=liquid-change-${id}-v${version}.js`;
const modSource = (code, id, version) => `export default async function liquidChange(ctx) {\n${code}\n}\n//# sourceURL=liquid-change-${id}-v${version}.js`;

export async function compile(code, id, version) {
  const src = String(code || '');
  if (!src.trim()) return async () => {};
  const s = detect();
  if (s === 'function') {
    try { const f = new Function(fnSource(src, id, version))(); mark('function'); return f; }
    catch (e) { if (!(e instanceof EvalError)) throw e; strategy = 'blob'; }
  }
  if (strategy === 'blob') {
    const url = URL.createObjectURL(new Blob([modSource(src, id, version)], { type: 'text/javascript' }));
    try { const m = await import(/* @vite-ignore */ /* webpackIgnore: true */ url); mark('blob'); return m.default; }
    catch (e) { if (e instanceof SyntaxError) throw e; strategy = 'server'; }
    finally { URL.revokeObjectURL(url); }
  }
  if (!serverBase) throw new Error('This page blocks dynamic code and no Liquid server URL is known');
  const m = await import(/* @vite-ignore */ /* webpackIgnore: true */ `${serverBase}/v1/code/${encodeURIComponent(id)}/${encodeURIComponent(version)}.mjs`);
  mark('server');
  return m.default;
}

export function currentStrategy() { return detect(); }
