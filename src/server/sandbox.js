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
  let cpuDeadline = started + L.cpuMs;
  // CPU time only counts while guest code runs; waiting on host calls (fetch) extends the deadline.
  let hostWaitStarted = 0;
  const interrupt = () => (hostWaitStarted ? false : Date.now() > cpuDeadline);
  runtime.setInterruptHandler(interrupt);
  const vm = runtime.newContext();
  const logs = [];
  let disposed = false;
  let fetches = 0;
  let queries = 0;
  let pendingHost = 0;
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
    pendingHost++;
    if (pendingHost === 1) hostWaitStarted = Date.now();
    const handler = hostOps[op];
    Promise.resolve()
      .then(() => { if (!handler) throw new SandboxError(`unknown operation ${op}`); return handler(args || {}); })
      .then((value) => JSON.stringify({ value: value === undefined ? null : value }), (e) => JSON.stringify({ error: String((e && e.message) || e) }))
      .then((json) => {
        pendingHost--;
        if (pendingHost === 0 && hostWaitStarted) { cpuDeadline += Date.now() - hostWaitStarted; hostWaitStarted = 0; }
        if (disposed) return;
        const s = vm.newString(json);
        deferred.resolve(s);
        s.dispose();
      });
    deferred.settled.then(() => { deferreds.delete(deferred); deferred.dispose(); if (!disposed) { try { runtime.executePendingJobs(); } catch (_) {} } });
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
    const pre = vm.evalCode(PRELUDE, 'liquid-prelude.js');
    if (pre.error) { const err = vm.dump(pre.error); pre.error.dispose(); throw new SandboxError(`prelude failed: ${JSON.stringify(err)}`); }
    pre.value.dispose();
    const src = `(async () => {
  const __fn = async function ${/^[A-Za-z_$][\w$]*$/.test(name) ? name : 'handler'}(input, ctx) {
${code}
  };
  const __out = await __fn(${JSON.stringify(input ?? null)}, __ctx(${JSON.stringify(user)}, ${JSON.stringify(change)}));
  return JSON.stringify(__out === undefined ? null : __out);
})()`;
    const result = vm.evalCode(src, `liquid-fn-${name}.js`);
    if (result.error) {
      const err = vm.dump(result.error); result.error.dispose();
      throw new SandboxError(formatGuestError(err));
    }
    const promiseHandle = result.value;
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new SandboxError(`timed out after ${L.timeoutMs} ms`)), L.timeoutMs));
    const settled = vm.resolvePromise(promiseHandle);
    try { runtime.executePendingJobs(); } catch (_) {}
    let out;
    try { out = await Promise.race([settled, timeout]); } finally { promiseHandle.dispose(); }
    if (out.error) { const err = vm.dump(out.error); out.error.dispose(); throw new SandboxError(formatGuestError(err)); }
    const json = vm.getString(out.value); out.value.dispose();
    if (json.length > L.maxResultBytes) throw new SandboxError(`result is ${json.length} bytes; the limit is ${L.maxResultBytes}`);
    return { ok: true, result: JSON.parse(json), logs, ms: Date.now() - started };
  } catch (e) {
    let message = e && e.message ? e.message : String(e);
    if (/interrupted/i.test(message)) message = `used more than ${L.cpuMs} ms of CPU time (infinite loop?)`;
    if (/out of memory/i.test(message)) message = `ran out of memory (limit ${L.memoryMB} MB)`;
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
