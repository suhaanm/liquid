// Per-person server functions, run in a QuickJS WebAssembly sandbox with memory, CPU-time, network
// and output limits. Only JSON strings cross the boundary. The guest gets a small ctx API:
//   ctx.fetch (allowlisted hosts), ctx.store, ctx.app (the host app's server capabilities),
//   ctx.notify, ctx.email (to the person themselves only), ctx.db (data connectors, same policy as the
//   browser), ctx.user, ctx.now(), ctx.log, ctx.sleep
import os from 'node:os';
import v8 from 'node:v8';
import nodeVm from 'node:vm';
import { newQuickJSWASMModule, shouldInterruptAfterDeadline } from 'quickjs-emscripten';

// QuickJS runs in a WebAssembly instance whose memory only ever grows: with one shared instance, 24 functions running
// at once at 26 MB each left the server 660 MB bigger for good. So each run borrows an instance of its own from a
// small pool; an instance whose memory grew past RECYCLE_BYTES is dropped after its run (the garbage collector gives
// that memory back), and only a few small idle ones are kept warm (a new one takes a few milliseconds).
const MB = 1024 * 1024;
const RECYCLE_BYTES = 32 * MB;
const IDLE_KEEP = 2;
const idle = [];
const wasmBytes = (m) => { try { return m.getWasmMemory().buffer.byteLength; } catch (_) { return Infinity; } };
async function borrowModule() { return idle.pop() || newQuickJSWASMModule(); }
// A dropped instance is only freed by a garbage collection, and V8 doesn't count WebAssembly memory as pressure: an
// idle server would keep it forever. So one collection is asked for a moment after instances are dropped (one for a
// whole burst), with the same switch as node --expose-gc.
let gcFn; let gcTimer = null;
function collectSoon() {
  if (gcTimer) return;
  gcTimer = setTimeout(() => {
    gcTimer = null;
    try { if (gcFn === undefined) { v8.setFlagsFromString('--expose-gc'); gcFn = globalThis.gc || nodeVm.runInNewContext('gc'); } if (gcFn) gcFn(); } catch (_) { gcFn = null; }
  }, 2000);
  gcTimer.unref?.();
}
// An instance is kept only after a clean finish (a run that ran out of memory or hit a WebAssembly fault may leave it in
// a state the next run shouldn't inherit).
function returnModule(m, r) {
  // No result at all means the run itself threw (outside the guest's own errors): don't trust the instance either.
  const clean = !!r && (r.ok || !/memory|abort|RuntimeError|unreachable|out of bounds/i.test(String(r.error || '')));
  if (clean && idle.length < IDLE_KEEP && wasmBytes(m) <= RECYCLE_BYTES) idle.push(m); else if (!clean || wasmBytes(m) > RECYCLE_BYTES) collectSoon();
}

// Runs at once are bounded by memory: each reserves its memory limit (plus the instance's own overhead) against half of
// what this process may use (process.constrainedMemory(), the container's limit, or the machine's memory), or
// LIQUID_SANDBOX_MEMORY_MB, so a burst of scheduled functions waits its turn instead of running a small container out
// of memory.
const OVERHEAD_MB = 18;
export function sandboxBudgetMB() {
  const set = Number(process.env.LIQUID_SANDBOX_MEMORY_MB);
  if (set > 0) return set;
  const c = typeof process.constrainedMemory === 'function' ? Number(process.constrainedMemory()) : 0;
  const total = os.totalmem();
  const limit = c > 0 && c < total ? c : total;
  return Math.max(64, Math.floor(limit / MB / 2));
}
let reservedMB = 0; let running = 0; const queue = [];
function reserve(mb, waitMs) {
  const budget = sandboxBudgetMB();
  if (running === 0 || reservedMB + mb <= budget) { reservedMB += mb; running++; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const entry = { mb, resolve, timer: null };
    entry.timer = setTimeout(() => { const i = queue.indexOf(entry); if (i >= 0) queue.splice(i, 1); reject(new SandboxError(`the server is busy running other functions (memory for ${Math.floor(budget / mb)} at a time); try again in a moment`)); }, waitMs);
    entry.timer.unref?.();
    queue.push(entry);
  });
}
function release(mb) {
  reservedMB -= mb; running--;
  const budget = sandboxBudgetMB();
  while (queue.length && (running === 0 || reservedMB + queue[0].mb <= budget)) { const e = queue.shift(); clearTimeout(e.timer); reservedMB += e.mb; running++; e.resolve(); }
}

const DEFAULTS = { memoryMB: 32, timeoutMs: 5000, cpuMs: 2000, maxFetches: 8, maxFetchBytes: 1_000_000, fetchTimeoutMs: 8000, maxResultBytes: 200_000, maxLogLines: 100, maxQueries: 25, maxAppCalls: 25, maxQueueMs: 30000 };
// A capability call may hold the function past timeoutMs (up to its own timeoutMs), but never more than this in all.
const MAX_STRETCH_MS = 120000;

const PRELUDE = `
const __call = async (op, args) => {
  const raw = await __host(op, JSON.stringify(args === undefined ? null : args));
  const r = JSON.parse(raw);
  if (r && r.error) throw new Error(r.error);
  return r ? r.value : undefined;
};
const __fmt = (a) => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (e) { return String(a); } };
globalThis.console = {
  log: (...a) => __log('log', a.map(__fmt).join(' ')),
  info: (...a) => __log('log', a.map(__fmt).join(' ')),
  warn: (...a) => __log('warn', a.map(__fmt).join(' ')),
  error: (...a) => __log('error', a.map(__fmt).join(' ')),
};
const __ctx = (user, meta) => ({
  user,
  change: meta,
  now: () => new Date().toISOString(),
  log: (...a) => console.log(...a),
  sleep: (ms) => __call('sleep', { ms }),
  fetch: async (url, opts) => {
    const r = await __call('fetch', { url: String(url), opts: opts || {} });
    const headers = Object.assign(Object.create({ get(k) { const v = this[String(k).toLowerCase()]; return v === undefined ? null : v; }, has(k) { return String(k).toLowerCase() in this; } }), r.headers || {});
    return { ok: r.ok, status: r.status, headers, url: r.url, text: async () => r.body, json: async () => JSON.parse(r.body) };
  },
  store: {
    get: (key, fallback) => __call('store.get', { key: String(key) }).then((v) => (v === undefined || v === null ? (fallback === undefined ? null : fallback) : v)),
    set: (key, value) => __call('store.set', { key: String(key), value }),
    delete: (key) => __call('store.delete', { key: String(key) }),
    list: (prefix) => __call('store.list', { prefix: prefix || '' }),
  },
  app: {
    get: (name, params) => __call('app.get', { name, params: params || {} }),
    call: (name, args) => __call('app.call', { name, args: args || {} }),
    list: () => __call('app.list', {}),
  },
  notify: (title, body) => __call('notify', { title: String(title), body: body == null ? '' : String(body) }),
  email: (msg) => __call('email', msg || {}),
  db: (name) => ({
    tables: () => __call('db', { name, kind: 'tables' }).then((r) => r.tables),
    describe: (table) => __call('db', { name, kind: 'describe', table }),
    select: (q) => __call('db', Object.assign({}, q || {}, { name, kind: 'select' })),
    sql: (text, params) => __call('db', { name, kind: 'sql', sql: String(text), params: params || [] }),
    insert: (table, rows) => __call('db', { name, kind: 'insert', table, rows: [].concat(rows) }),
    update: (table, where, patch) => __call('db', { name, kind: 'update', table, where, patch }),
    delete: (table, where) => __call('db', { name, kind: 'delete', table, where }),
  }),
});
`;

export class SandboxError extends Error {}

// host: { fetch(url, opts), store: {get,set,delete,list}, app: {get, call, list}, notify(title, body), email(msg) }
export async function runFunction(opts) {
  const L = { ...DEFAULTS, ...(opts.limits || {}) };
  const mb = Math.max(1, Number(L.memoryMB) || 32) + OVERHEAD_MB;
  const queued = Date.now();
  try { await reserve(mb, Math.max(0, Number(L.maxQueueMs) || 0)); } catch (e) { return { ok: false, error: e.message, logs: [], ms: Date.now() - queued }; }
  let QuickJS = null; let r = null;
  try { QuickJS = await borrowModule(); r = await runIn(QuickJS, opts, L); return r; } finally { if (QuickJS) returnModule(QuickJS, r); release(mb); }
}

async function runIn(QuickJS, { code, name = 'handler', input = null, user = {}, change = {}, host }, L) {
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(L.memoryMB * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  const started = Date.now();
  // The wall clock: timeoutMs, stretched only while a capability call that may take longer is in flight (its own
  // timeoutMs decides, so a 30-second POST isn't cut off at 5 seconds, reported as failed, and then retried while it
  // committed). When the last such call settles the deadline goes back to timeoutMs, or, if that has passed, a moment
  // to handle the answer (a quick call must not buy the function a minute of anything else).
  const base = started + L.timeoutMs;
  const hardStop = base + MAX_STRETCH_MS;
  const GRACE_MS = Math.min(1000, L.timeoutMs);
  let deadline = base;
  const inflight = new Map(); let callSeq = 0;
  let onDeadline = null; // re-arms the run's timeout timer whenever the deadline moves
  const setDeadline = (d) => { deadline = Math.min(hardStop, d); if (onDeadline) onDeadline(); };
  const recompute = () => { let d = base; for (const until of inflight.values()) d = Math.max(d, until); return d; };
  const capCall = () => {
    const id = ++callSeq;
    const stretch = (ms) => { inflight.set(id, Date.now() + Math.max(0, Math.min(Number(ms) || 0, 62000))); setDeadline(recompute()); };
    const settle = () => { if (!inflight.delete(id)) return; const d = recompute(); setDeadline(inflight.size || Date.now() < d ? d : Math.max(d, Date.now() + GRACE_MS)); };
    return { stretch, settle };
  };
  // CPU time counts only while guest code runs on this thread (each evalCode / executePendingJobs slice); waiting on
  // host calls (fetch, sleep) is free. Guest code that keeps running while a host call is pending is still guest code,
  // and nothing runs past the wall-clock timeout: the interrupt handler is the only thing that can stop a guest loop
  // (timers cannot fire while it holds the event loop).
  let cpuUsed = 0; let sliceStart = 0;
  const interrupt = () => {
    const t = Date.now();
    if (t > deadline) return true;
    return cpuUsed + (sliceStart ? t - sliceStart : 0) > L.cpuMs;
  };
  runtime.setInterruptHandler(interrupt);
  const guest = (fn) => {
    if (sliceStart) return fn(); // nested (a host function called back into the guest)
    sliceStart = Date.now();
    try { return fn(); } finally { cpuUsed += Date.now() - sliceStart; sliceStart = 0; }
  };
  const pump = () => { if (!disposed) { try { guest(() => runtime.executePendingJobs()); } catch (_) {} } };
  const vm = runtime.newContext();
  const logs = [];
  let disposed = false;
  let fetches = 0;
  let queries = 0;
  let appCalls = 0;
  const appCall = (fn) => {
    if (++appCalls > L.maxAppCalls) throw new SandboxError(`app call limit reached (${L.maxAppCalls} per run)`);
    const c = capCall();
    return Promise.resolve().then(() => fn({ maxBytes: L.maxFetchBytes, stretch: c.stretch })).finally(c.settle);
  };
  const deferreds = new Set();

  const log = vm.newFunction('__log', (lvl, msg) => {
    if (logs.length < L.maxLogLines) logs.push({ level: vm.getString(lvl), text: vm.getString(msg).slice(0, 2000), at: Date.now() - started });
  });
  vm.setProp(vm.global, '__log', log); log.dispose();

  const hostOps = {
    sleep: async ({ ms }) => { await new Promise((r) => setTimeout(r, Math.max(0, Math.min(Number(ms) || 0, 2000)))); return true; },
    fetch: async ({ url, opts }) => {
      if (++fetches > L.maxFetches) throw new SandboxError(`fetch limit reached (${L.maxFetches} per run)`);
      return host.fetch(url, opts || {}, { maxBytes: L.maxFetchBytes, timeoutMs: L.fetchTimeoutMs });
    },
    'store.get': ({ key }) => host.store.get(key),
    'store.set': ({ key, value }) => host.store.set(key, value),
    'store.delete': ({ key }) => host.store.delete(key),
    'store.list': ({ prefix }) => host.store.list(prefix),
    'app.get': ({ name: n, params }) => appCall((o) => host.app.get(n, params, o)),
    'app.call': ({ name: n, args }) => appCall((o) => host.app.call(n, args, o)),
    'app.list': () => host.app.list(),
    notify: ({ title, body }) => host.notify(title, body),
    email: (msg) => host.email(msg),
    db: ({ name: conn, ...op }) => {
      if (++queries > L.maxQueries) throw new SandboxError(`data query limit reached (${L.maxQueries} per run)`);
      if (!host.db) throw new SandboxError('data connectors are not available here');
      return host.db(conn, op);
    },
  };

  const hostFn = vm.newFunction('__host', (opH, argsH) => {
    const op = vm.getString(opH);
    let args = null;
    try { args = JSON.parse(vm.getString(argsH)); } catch (_) { args = null; }
    const deferred = vm.newPromise();
    deferreds.add(deferred);
    const handler = hostOps[op];
    Promise.resolve()
      .then(() => { if (!handler) throw new SandboxError(`unknown operation ${op}`); return handler(args || {}); })
      .then((value) => JSON.stringify({ value: value === undefined ? null : value }), (e) => JSON.stringify({ error: String((e && e.message) || e) }))
      .then((json) => {
        if (disposed) return;
        const s = vm.newString(json);
        deferred.resolve(s);
        s.dispose();
      });
    deferred.settled.then(() => { deferreds.delete(deferred); if (!disposed) deferred.dispose(); pump(); });
    return deferred.handle;
  });
  vm.setProp(vm.global, '__host', hostFn); hostFn.dispose();

  const timedOut = () => (deadline > base ? `timed out after ${Date.now() - started} ms (waiting on an app capability)` : `timed out after ${L.timeoutMs} ms`);
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    for (const d of deferreds) { try { d.dispose(); } catch (_) {} }
    try { vm.dispose(); } catch (_) {}
    try { runtime.dispose(); } catch (_) {}
  };

  try {
    const pre = guest(() => vm.evalCode(PRELUDE, 'liquid-prelude.js'));
    if (pre.error) { const err = guest(() => vm.dump(pre.error)); pre.error.dispose(); throw new SandboxError(`prelude failed: ${JSON.stringify(err)}`); }
    pre.value.dispose();
    const src = `(async () => {
  const __fn = async function ${/^[A-Za-z_$][\w$]*$/.test(name) ? name : 'handler'}(input, ctx) {
${code}
  };
  const __out = await __fn(${JSON.stringify(input ?? null)}, __ctx(${JSON.stringify(user)}, ${JSON.stringify(change)}));
  return JSON.stringify(__out === undefined ? null : __out);
})()`;
    const result = guest(() => vm.evalCode(src, `liquid-fn-${name}.js`));
    if (result.error) {
      // dumping a value runs guest code (toJSON, getters): it counts as guest time too
      const err = guest(() => vm.dump(result.error)); result.error.dispose();
      throw new SandboxError(formatGuestError(err));
    }
    const promiseHandle = result.value;
    let timer;
    const timeout = new Promise((_, reject) => {
      const tick = () => { clearTimeout(timer); const left = deadline - Date.now(); if (left <= 0) reject(new SandboxError(timedOut())); else timer = setTimeout(tick, left); };
      onDeadline = tick;
      tick();
    });
    const settled = guest(() => vm.resolvePromise(promiseHandle));
    pump();
    let out;
    try { out = await Promise.race([settled, timeout]); } finally { onDeadline = null; clearTimeout(timer); promiseHandle.dispose(); }
    if (out.error) { const err = guest(() => vm.dump(out.error)); out.error.dispose(); throw new SandboxError(formatGuestError(err)); }
    const json = guest(() => vm.getString(out.value)); out.value.dispose();
    if (json.length > L.maxResultBytes) throw new SandboxError(`result is ${json.length} bytes; the limit is ${L.maxResultBytes}`);
    return { ok: true, result: JSON.parse(json), logs, ms: Date.now() - started };
  } catch (e) {
    let message = e && e.message ? e.message : String(e);
    // QuickJS checks the interrupt handler only every so many operations, so a heavy loop can overshoot both limits
    // before it is stopped: code that used up its CPU budget is reported as such, waiting past the deadline as a timeout.
    const overCpu = cpuUsed > L.cpuMs; const overTime = Date.now() > deadline;
    if (/out of memory/i.test(message)) message = `ran out of memory (limit ${L.memoryMB} MB)`;
    else if (overCpu) message = `used more than ${L.cpuMs} ms of CPU time (infinite loop?)`;
    else if (overTime) message = timedOut();
    else if (/interrupted/i.test(message)) message = `used more than ${L.cpuMs} ms of CPU time (infinite loop?)`;
    return { ok: false, error: message, logs, ms: Date.now() - started };
  } finally {
    cleanup();
  }
}

function formatGuestError(err) {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  const msg = err.message || err.name || JSON.stringify(err);
  const stack = typeof err.stack === 'string' ? err.stack.split('\n').filter((l) => l.includes('liquid-fn')).slice(0, 2).join(' ') : '';
  if (/interrupted/i.test(msg)) return 'interrupted';
  return stack ? `${msg} (${stack.trim()})` : msg;
}

export { shouldInterruptAfterDeadline };
