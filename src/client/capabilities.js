// What the host app chooses to expose to changes: data (get) and actions (call), with descriptions
// the agent reads. Liquid.expose('holdings', { description, get: () => state.holdings })
import { sampleOf, shapeOf } from './network.js';

const caps = new Map();
const listeners = new Set();

export function expose(name, def) {
  if (!name || typeof name !== 'string') throw new Error('Liquid.expose(name, definition): name must be a string');
  if (typeof window === 'undefined') return () => {}; // server rendering: nothing to expose to
  let d;
  if (typeof def === 'function') d = { get: def };
  else if (def && typeof def === 'object' && ('get' in def || 'call' in def || 'description' in def || 'value' in def)) d = { ...def };
  else d = { value: def };
  if ('value' in d && !d.get) { const v = d.value; d.get = () => v; }
  d.kind = d.call ? (d.get ? 'data+action' : 'action') : 'data';
  caps.set(name, d);
  for (const fn of listeners) try { fn(); } catch (_) {}
  return () => { if (caps.get(name) === d) { caps.delete(name); for (const fn of listeners) try { fn(); } catch (_) {} } };
}

export function onCapabilitiesChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export const appApi = {
  list: () => Array.from(caps.keys()),
  has: (name) => caps.has(name),
  async get(name, args) {
    const c = caps.get(name);
    if (!c) throw new Error(`The app does not expose "${name}". Available: ${Array.from(caps.keys()).join(', ') || 'none'}`);
    if (!c.get) throw new Error(`"${name}" is an action; use ctx.app.call("${name}", args)`);
    return await c.get(args);
  },
  async call(name, args) {
    const c = caps.get(name);
    if (!c) throw new Error(`The app does not expose "${name}". Available: ${Array.from(caps.keys()).join(', ') || 'none'}`);
    if (!c.call) throw new Error(`"${name}" is data; use ctx.app.get("${name}")`);
    return await c.call(args);
  },
  subscribe(name, fn) {
    const c = caps.get(name);
    if (c && typeof c.subscribe === 'function') return c.subscribe(fn);
    return () => {};
  },
};

// For the agent: names, descriptions, argument schemas and a redacted sample of each data capability.
export async function describeCapabilities() {
  const out = [];
  for (const [name, c] of caps) {
    const item = { name, kind: c.kind, description: c.description || '', args: c.args || c.schema || undefined, subscribable: typeof c.subscribe === 'function' };
    if (c.get && c.sample !== false) {
      try {
        const v = await Promise.race([Promise.resolve(c.get()), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 600))]);
        item.shape = shapeOf(v); item.sample = sampleOf(v);
      } catch (e) { item.sampleError = String(e.message || e); }
    }
    out.push(item);
  }
  return out;
}
