// Per-person, per-change data that survives reloads and devices: cached locally, synced to the server,
// writable by the change's server functions too (pushed back over the event stream).
import { stringify } from './json.js';
const MAX_VALUE_BYTES = 100_000;

export function createStores(api, { cacheKey }) {
  const caches = new Map();     // changeId -> { data: Map, loaded: Promise, subs: Map<key|*, Set<fn>> }
  const pendingKey = `${cacheKey}:pending`;

  const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, stringify(v)); } catch (_) {} };

  function cacheFor(id) {
    let c = caches.get(id);
    if (c) return c;
    const local = lsGet(`${cacheKey}:${id}`) || {};
    c = { data: new Map(Object.entries(local)), subs: new Map(), loaded: null };
    c.loaded = api.get(`/v1/store/${encodeURIComponent(id)}`).then((res) => {
      const remote = (res && res.entries) || {};
      const pending = (lsGet(pendingKey) || []).filter((p) => p.id === id);
      const pendingKeys = new Set(pending.map((p) => p.key));
      for (const [k, v] of Object.entries(remote)) if (!pendingKeys.has(k)) setLocal(id, k, v, false);
      for (const k of Array.from(c.data.keys())) if (!(k in remote) && !pendingKeys.has(k)) setLocal(id, k, undefined, false);
      persist(id);
    }).catch(() => {});
    caches.set(id, c);
    return c;
  }

  function persist(id) { const c = caches.get(id); if (c) lsSet(`${cacheKey}:${id}`, Object.fromEntries(c.data)); }

  function notify(id, key, value) {
    const c = caches.get(id); if (!c) return;
    for (const k of [key, '*']) for (const fn of c.subs.get(k) || []) { try { fn(value, key); } catch (e) { console.error('[liquid] store subscriber', e); } }
  }

  function setLocal(id, key, value, doPersist = true) {
    const c = cacheFor(id);
    const before = stringify(c.data.get(key));
    if (value === undefined) c.data.delete(key); else c.data.set(key, value);
    if (doPersist) persist(id);
    if (before !== stringify(value)) notify(id, key, value);
  }

  async function flush() {
    const pending = lsGet(pendingKey) || [];
    if (!pending.length) return;
    const left = [];
    for (const p of pending) {
      try {
        if (p.op === 'del') await api.del(`/v1/store/${encodeURIComponent(p.id)}/${encodeURIComponent(p.key)}`);
        else await api.put(`/v1/store/${encodeURIComponent(p.id)}/${encodeURIComponent(p.key)}`, { value: p.value });
      } catch (e) { if (!e.status || e.status >= 500) left.push(p); }
    }
    lsSet(pendingKey, left);
  }

  function queue(op) {
    const pending = (lsGet(pendingKey) || []).filter((p) => !(p.id === op.id && p.key === op.key));
    pending.push(op);
    lsSet(pendingKey, pending);
  }

  api.onStatus((online) => { if (online) flush(); });

  function storeFor(id) {
    const c = cacheFor(id);
    const write = async (key, value, op) => {
      const k = String(key);
      if (op !== 'del') {
        const size = stringify(value ?? null).length;
        if (size > MAX_VALUE_BYTES) throw new Error(`store value for "${k}" is ${size} bytes; the limit is ${MAX_VALUE_BYTES}`);
      }
      setLocal(id, k, op === 'del' ? undefined : value);
      try {
        if (op === 'del') await api.del(`/v1/store/${encodeURIComponent(id)}/${encodeURIComponent(k)}`);
        else await api.put(`/v1/store/${encodeURIComponent(id)}/${encodeURIComponent(k)}`, { value });
      } catch (e) {
        if (!e.status || e.status >= 500) queue({ id, key: k, value, op: op || 'put' });
        else throw e;
      }
    };
    return {
      get: async (key, fallback) => { await c.loaded; return c.data.has(String(key)) ? c.data.get(String(key)) : fallback; },
      peek: (key, fallback) => (c.data.has(String(key)) ? c.data.get(String(key)) : fallback),
      set: (key, value) => write(key, value, 'put'),
      update: async (key, fn, fallback) => { await c.loaded; const next = fn(c.data.has(String(key)) ? c.data.get(String(key)) : fallback); await write(key, next, 'put'); return next; },
      delete: (key) => write(key, undefined, 'del'),
      list: async (prefix = '') => { await c.loaded; return Array.from(c.data.entries()).filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); },
      all: async () => { await c.loaded; return Object.fromEntries(c.data); },
      subscribe: (key, fn) => {
        const k = typeof key === 'function' ? '*' : String(key ?? '*');
        const f = typeof key === 'function' ? key : fn;
        if (!c.subs.has(k)) c.subs.set(k, new Set());
        c.subs.get(k).add(f);
        return () => c.subs.get(k) && c.subs.get(k).delete(f);
      },
      ready: () => c.loaded,
    };
  }

  return {
    storeFor,
    applyRemote: (id, key, value) => { if (caches.has(id)) setLocal(id, key, value); },
    flush,
  };
}
