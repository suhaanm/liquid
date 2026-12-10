// Per-person, per-change data that survives reloads and devices: cached locally, synced to the server,
// writable by the change's server functions too (pushed back over the event stream).
//
// Writes made offline wait in a queue and go out when the connection is back or the next page starts. A queued write
// says which version of the value it replaces (baseVersion, the last one the server gave for that key): a server that
// has a newer value meanwhile answers 409 "stale-write", and the late write is dropped in favour of what the server
// has, so an old offline write never overwrites a newer one from another device. Writes made online go straight
// through (the last one wins, as always); each answer's version is kept for the next offline write.
//
// A change's store is read from the server only when the change first uses it (get, peek, subscribe, a write): a page
// whose changes never touch their stores asks for none. Stores first used together are fetched in one request where the
// server can (`GET /v1/store?changes=a,b,…`: servers whose change lists carry a stamp, or say `features.storeBatch`),
// else one each.
import { stringify } from './json.js';
const MAX_VALUE_BYTES = 100_000;
const BATCH_MAX = 100;

// batch(): whether the server takes several stores in one request (asked once the session is there: whenSession())
export function createStores(api, { cacheKey, batch = () => false, whenSession = () => Promise.resolve() }) {
  const caches = new Map();     // changeId -> { data: Map, versions: Map, loaded: Promise|null, dirty: Set, subs: Map<key|*, Set<fn>> }
  const pendingKey = `${cacheKey}:pending`;

  const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, stringify(v)); } catch (_) {} };
  const path = (id, key) => `/v1/store/${encodeURIComponent(id)}${key == null ? '' : `/${encodeURIComponent(key)}`}`;
  const isVersion = (v) => typeof v === 'number' || (typeof v === 'string' && v !== '');

  // What the server has for a change's store, taken in (keys waiting to go out, or written here since the read began,
  // keep this page's value).
  function apply(id, c, res) {
    const dirty = c.dirty;
    const remote = (res && res.entries) || {};
    const versions = (res && res.versions) || {};
    const pending = (lsGet(pendingKey) || []).filter((p) => p.id === id);
    const keep = new Set([...pending.map((p) => p.key), ...dirty]);
    for (const [k, v] of Object.entries(remote)) if (!keep.has(k)) setLocal(id, k, v, false);
    for (const k of [...c.data.keys()]) if (!(k in remote) && !keep.has(k)) setLocal(id, k, undefined, false);
    // (the server's versions as they are now: a key it no longer has has no version)
    const next = new Map(Object.entries(versions).filter(([, v]) => isVersion(v)));
    for (const k of keep) { if (c.versions.has(k)) next.set(k, c.versions.get(k)); else next.delete(k); }
    c.versions = next;
    c.dirty = new Set();
    persist(id);
  }
  const loadOne = (id, c) => api.get(path(id)).then((res) => apply(id, c, res), () => {});

  // Stores asked for in the same moment go out together.
  let wanted = null; // Map id -> resolve
  let batchRefused = false; // (a server that answered the batch with an error: one at a time from then on)
  function load(id) {
    if (!wanted) { wanted = new Map(); setTimeout(fetchWanted, 0); }
    return new Promise((resolve) => { const prev = wanted.get(id); wanted.set(id, prev ? () => { prev(); resolve(); } : resolve); });
  }
  async function fetchWanted() {
    const ids = wanted; wanted = null;
    const one = async (id) => { const c = caches.get(id); if (c) await loadOne(id, c); };
    try { await whenSession(); } catch (_) {}
    const list = [...ids.keys()];
    if (list.length > 1 && !batchRefused && batch()) {
      for (let i = 0; i < list.length; i += BATCH_MAX) {
        const part = list.slice(i, i + BATCH_MAX);
        let res = null;
        try { res = await api.get(`/v1/store?changes=${part.map(encodeURIComponent).join(',')}`); } catch (e) { res = null; if (e && (e.status === 404 || e.status === 400 || e.status === 405)) batchRefused = true; }
        const stores = res && res.stores && typeof res.stores === 'object' ? res.stores : null;
        await Promise.all(part.map(async (id) => {
          const c = caches.get(id);
          // (a store the answer leaves out, or a server that didn't take the batch, is read on its own)
          if (c && stores && Object.prototype.hasOwnProperty.call(stores, id)) apply(id, c, stores[id] || {});
          else await one(id);
          ids.get(id)();
        }));
      }
      return;
    }
    await Promise.all(list.map(async (id) => { await one(id); ids.get(id)(); }));
  }

  // The local copy is read when a change first uses its store; the server's, then too (once).
  function cacheFor(id) {
    let c = caches.get(id);
    if (c) return c;
    const local = lsGet(`${cacheKey}:${id}`) || {};
    c = { data: new Map(Object.entries(local)), versions: new Map(Object.entries(lsGet(`${cacheKey}:${id}:v`) || {})), subs: new Map(), loaded: null, dirty: new Set() };
    caches.set(id, c);
    return c;
  }
  function used(id) {
    const c = cacheFor(id);
    if (!c.loaded) c.loaded = load(id);
    return c;
  }

  function persist(id) {
    const c = caches.get(id); if (!c) return;
    lsSet(`${cacheKey}:${id}`, Object.fromEntries(c.data));
    lsSet(`${cacheKey}:${id}:v`, Object.fromEntries(c.versions));
  }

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

  // what the server answered for a write: its new version, or (409 stale-write) its newer value, which wins
  // (answers can arrive out of order: a version never goes back; a delete without a version forgets the key's)
  function settle(id, key, res, op) {
    const c = caches.get(id); if (!c) return;
    const v = res && res.version; const cur = c.versions.get(key);
    if (isVersion(v)) { if (!(typeof v === 'number' && typeof cur === 'number' && v < cur)) c.versions.set(key, v); }
    else if (op === 'del') c.versions.delete(key);
    else return;
    persist(id);
  }
  const isStale = (e) => e && e.status === 409 && e.data && e.data.code === 'stale-write';
  function takeServers(id, key, e) {
    const cur = e && e.data && e.data.current;
    const c = cacheFor(id);
    if (cur && typeof cur === 'object' && 'value' in cur) { setLocal(id, key, cur.deleted ? undefined : cur.value); if (isVersion(cur.version)) c.versions.set(key, cur.version); persist(id); }
    c.loaded = loadOne(id, c); // and everything else this change keeps, as the server has it now
  }

  function send(p) {
    const base = isVersion(p.baseVersion) ? p.baseVersion : undefined;
    if (p.op === 'del') return api.del(`${path(p.id, p.key)}${base !== undefined ? `?baseVersion=${encodeURIComponent(base)}` : ''}`);
    return api.put(path(p.id, p.key), base !== undefined ? { value: p.value, baseVersion: base } : { value: p.value });
  }

  let flushing = null;
  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      const pending = lsGet(pendingKey) || [];
      if (!pending.length) return;
      const left = [];
      for (const p of pending) {
        try { settle(p.id, p.key, await send(p), p.op); }
        catch (e) {
          if (isStale(e)) { takeServers(p.id, p.key, e); continue; } // a newer value was written elsewhere: it wins
          if (!e.status || e.status >= 500 || e.status === 408 || e.status === 429) left.push(p);
        }
      }
      // (writes queued while this ran stay queued)
      const now = lsGet(pendingKey) || [];
      const sent = new Set(pending.map((p) => `${p.id}\n${p.key}\n${p.at || ''}`));
      lsSet(pendingKey, left.concat(now.filter((p) => !sent.has(`${p.id}\n${p.key}\n${p.at || ''}`))));
    })().finally(() => { flushing = null; });
    return flushing;
  }

  function queue(op) {
    const pending = (lsGet(pendingKey) || []).filter((p) => !(p.id === op.id && p.key === op.key));
    pending.push({ ...op, at: Date.now() });
    lsSet(pendingKey, pending);
  }

  api.onStatus((online) => { if (online) flush(); });

  // (nothing is read, locally or from the server, until the change first uses it)
  function storeFor(id) {
    const write = async (key, value, op) => {
      const c = used(id);
      const k = String(key);
      if (op !== 'del') {
        const size = stringify(value ?? null).length;
        if (size > MAX_VALUE_BYTES) throw new Error(`store value for "${k}" is ${size} bytes; the limit is ${MAX_VALUE_BYTES}`);
      }
      // online: no baseVersion (the person's own writes in a row, or from two tabs, must all go through); the version
      // the server had for the key is kept with the write in case it has to wait offline
      const p = { id, key: k, value, op: op || 'put' };
      const base = c.versions.get(k);
      c.dirty.add(k); // (a read of the server's copy still on its way doesn't undo this)
      setLocal(id, k, op === 'del' ? undefined : value);
      if (op === 'del') { c.versions.delete(k); persist(id); }
      try { settle(id, k, await send(p), p.op); }
      catch (e) {
        if (!e.status || e.status >= 500 || e.status === 408 || e.status === 429) queue({ ...p, baseVersion: base });
        else throw e;
      }
    };
    const read = async () => { const c = used(id); await c.loaded; return c; };
    return {
      get: async (key, fallback) => { const c = await read(); return c.data.has(String(key)) ? c.data.get(String(key)) : fallback; },
      // (what this browser has now; the server's copy is read in the background)
      peek: (key, fallback) => { const c = used(id); return c.data.has(String(key)) ? c.data.get(String(key)) : fallback; },
      set: (key, value) => write(key, value, 'put'),
      update: async (key, fn, fallback) => { const c = await read(); const next = fn(c.data.has(String(key)) ? c.data.get(String(key)) : fallback); await write(key, next, 'put'); return next; },
      delete: (key) => write(key, undefined, 'del'),
      list: async (prefix = '') => { const c = await read(); return [...c.data.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); },
      all: async () => { const c = await read(); return Object.fromEntries(c.data); },
      subscribe: (key, fn) => {
        const c = used(id);
        const k = typeof key === 'function' ? '*' : String(key ?? '*');
        const f = typeof key === 'function' ? key : fn;
        if (!c.subs.has(k)) c.subs.set(k, new Set());
        c.subs.get(k).add(f);
        return () => c.subs.get(k) && c.subs.get(k).delete(f);
      },
      ready: () => used(id).loaded,
    };
  }

  return {
    storeFor,
    // a value a server function wrote (pushed over the event stream), with its version when the server sends one
    applyRemote: (id, key, value, version) => { if (!caches.has(id)) return; setLocal(id, key, value); if (isVersion(version)) { caches.get(id).versions.set(key, version); persist(id); } },
    flush,
  };
}
