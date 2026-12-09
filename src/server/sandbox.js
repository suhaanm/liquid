// Per-person server functions, run in a QuickJS WebAssembly sandbox with memory, CPU-time, network
// and output limits. Only JSON strings cross the boundary. The guest gets a small ctx API:
//   ctx.fetch (allowlisted hosts), ctx.store, ctx.app (the host app's server capabilities),
//   ctx.notify, ctx.email (to the person themselves only), ctx.db (data connectors, same policy as the
//   browser), ctx.user, ctx.now(), ctx.log, ctx.sleep
import { getQuickJS, shouldInterruptAfterDeadline } from 'quickjs-emscripten';

let modulePromise = null;
const getModule = () => (modulePromise ||= getQuickJS());

const DEFAULTS = { memoryMB: 32, timeoutMs: 5000, cpuMs: 2000, maxFetches: 8, maxFetchBytes: 1_000_000, fetchTimeoutMs: 8000, maxResultBytes: 200_000, maxLogLines: 100, maxQueries: 25 };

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
    return { ok: r.ok, status: r.status, headers: r.headers, url: r.url, text: async () => r.body, json: async () => JSON.parse(r.body) };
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
export async function runFunction({ code, name = 'handler', input = null, user = {}, change = {}, host, limits = {} }) {
  const L = { ...DEFAULTS, ...limits };
  const QuickJS = await getModule();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(L.memoryMB * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  const started = Date.now();
  // CPU time counts only while guest code runs on this thread (each evalCode / executePendingJobs slice); waiting on
  // host calls (fetch, sleep) is free. Guest code that keeps running while a host call is pending is still guest code,
  // and nothing runs past the wall-clock timeout: the interrupt handler is the only thing that can stop a guest loop
  // (timers cannot fire while it holds the event loop).
  let cpuUsed = 0; let sliceStart = 0;
  const interrupt = () => {
    const t = Date.now();
    if (t - started > L.timeoutMs) return true;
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
    'app.get': ({ name: n, params }) => host.app.get(n, params),
    'app.call': ({ name: n, args }) => host.app.call(n, args),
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
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new SandboxError(`timed out after ${L.timeoutMs} ms`)), Math.max(0, L.timeoutMs - (Date.now() - started))); });
    const settled = guest(() => vm.resolvePromise(promiseHandle));
    pump();
    let out;
    try { out = await Promise.race([settled, timeout]); } finally { clearTimeout(timer); promiseHandle.dispose(); }
    if (out.error) { const err = guest(() => vm.dump(out.error)); out.error.dispose(); throw new SandboxError(formatGuestError(err)); }
    const json = guest(() => vm.getString(out.value)); out.value.dispose();
    if (json.length > L.maxResultBytes) throw new SandboxError(`result is ${json.length} bytes; the limit is ${L.maxResultBytes}`);
    return { ok: true, result: JSON.parse(json), logs, ms: Date.now() - started };
  } catch (e) {
    let message = e && e.message ? e.message : String(e);
    // QuickJS checks the interrupt handler only every so many operations, so a heavy loop can overshoot both limits
    // before it is stopped: code that used up its CPU budget is reported as such, waiting past the deadline as a timeout.
    const overCpu = cpuUsed > L.cpuMs; const overTime = Date.now() - started > L.timeoutMs;
    if (/out of memory/i.test(message)) message = `ran out of memory (limit ${L.memoryMB} MB)`;
    else if (overCpu) message = `used more than ${L.cpuMs} ms of CPU time (infinite loop?)`;
    else if (overTime) message = `timed out after ${L.timeoutMs} ms`;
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
