import { runFunction } from '../src/server/sandbox.js';
import assert from 'node:assert/strict';
const store = new Map();
const host = {
  fetch: async (url) => { if (!url.startsWith('https://api.test/')) throw new Error(`host not allowed: ${new URL(url).host}`); return { ok: true, status: 200, headers: {}, url, body: JSON.stringify({ rates: { GBP: 0.79 } }) }; },
  store: { get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); return true; }, delete: async (k) => store.delete(k), list: async (p) => [...store].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })) },
  app: { get: async (n) => ({ name: n, items: [1, 2] }), call: async () => ({ ok: true }), list: async () => ['orders'] },
  notify: async (t, b) => ({ id: 'n1', t, b }), email: async (m) => ({ queued: true, subject: m.subject }),
};
const t = async (label, args, check) => { const r = await runFunction({ host, user: { id: 'u1' }, ...args }); try { check(r); console.log('PASS', label, `${r.ms}ms`); } catch (e) { console.log('FAIL', label, JSON.stringify(r)); process.exitCode = 1; } };
await t('basic return', { code: 'return { sum: input.a + input.b, who: ctx.user.id };', input: { a: 2, b: 3 } }, (r) => assert.deepEqual(r.result, { sum: 5, who: 'u1' }));
await t('fetch + json', { code: 'const r = await ctx.fetch("https://api.test/fx"); const j = await r.json(); return j.rates.GBP;' }, (r) => assert.equal(r.result, 0.79));
await t('fetch blocked host', { code: 'await ctx.fetch("https://evil.example/x"); return 1;' }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /not allowed/); });
await t('store roundtrip', { code: 'await ctx.store.set("k", {n: 1}); const v = await ctx.store.get("k"); const missing = await ctx.store.get("nope", 7); return [v.n, missing];' }, (r) => assert.deepEqual(r.result, [1, 7]));
await t('notify + email + app', { code: 'const a = await ctx.app.get("orders"); await ctx.notify("Hi", "there"); const e = await ctx.email({subject: "S", text: "T"}); return [a.items.length, e.subject];' }, (r) => assert.deepEqual(r.result, [2, 'S']));
await t('infinite loop is stopped', { code: 'while (true) {}', limits: { cpuMs: 300 } }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /CPU time/); });
await t('memory bomb is stopped', { code: 'const a = []; while (true) a.push("x".repeat(100000));', limits: { memoryMB: 8, cpuMs: 4000 } }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /memory|CPU/); });
await t('thrown error surfaces', { code: 'throw new Error("boom")' }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /boom/); });
await t('syntax error surfaces', { code: 'return (' }, (r) => { assert.equal(r.ok, false); });
await t('no node globals', { code: 'return [typeof require, typeof process, typeof fetch, typeof setTimeout];' }, (r) => assert.deepEqual(r.result, ['undefined', 'undefined', 'undefined', 'undefined']));
await t('console logs captured', { code: 'console.log("hello", {a: 1}); return 1;' }, (r) => assert.equal(r.logs[0].text, 'hello {"a":1}'));
await t('fetch limit', { code: 'for (let i = 0; i < 20; i++) await ctx.fetch("https://api.test/x"); return 1;', limits: { maxFetches: 3 } }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /limit/); });
await t('wall timeout with slow host', { code: 'await ctx.sleep(2000); await ctx.sleep(2000); return 1;', limits: { timeoutMs: 1500 } }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /timed out/); });
await t('async waits do not count as cpu', { code: 'for (let i = 0; i < 3; i++) await ctx.sleep(300); return "ok";', limits: { cpuMs: 200, timeoutMs: 4000 } }, (r) => assert.equal(r.result, 'ok'));
// A loop that runs while a host call is pending is still guest CPU: it must stop, and never hold the server's event loop.
{
  let worst = 0; let last = Date.now();
  const tick = setInterval(() => { const n = Date.now(); worst = Math.max(worst, n - last); last = n; }, 20);
  await t('a loop while a host call is pending is stopped', { code: 'ctx.sleep(1); while (true) {}', limits: { cpuMs: 300, timeoutMs: 3000 } }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /CPU time/); assert.ok(r.ms < 1500, `ran ${r.ms}ms`); });
  await t('a loop in a callback after a host call is stopped', { code: 'await ctx.sleep(10); ctx.store.get("k"); for (;;) {}', limits: { cpuMs: 300, timeoutMs: 3000 } }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /CPU time/); });
  await t('the wall-clock limit also stops guest code', { code: 'for (let i = 0; i < 40; i++) { await ctx.sleep(50); const e = Date.now() + 60; while (Date.now() < e) {} }', limits: { cpuMs: 100000, timeoutMs: 1200 } }, (r) => { assert.equal(r.ok, false); assert.match(r.error, /timed out/); assert.ok(r.ms < 2000, `ran ${r.ms}ms`); });
  await t('a thrown value whose toJSON loops is stopped too', { code: 'throw { toJSON() { for (;;) {} } };', limits: { cpuMs: 300, timeoutMs: 4000 } }, (r) => { assert.equal(r.ok, false); assert.ok(r.ms < 1500, `ran ${r.ms}ms`); });
  clearInterval(tick);
  try { assert.ok(worst < 700, `the event loop was blocked for ${worst}ms`); console.log('PASS the event loop stays responsive', `${worst}ms`); } catch (e) { console.log('FAIL the event loop stays responsive', e.message); process.exitCode = 1; }
}
// A capability call may stretch the wall clock to its own timeout, but only while it is in flight.
{
  const capHost = (delay) => ({ ...host, app: { ...host.app, get: async (n, p, o) => { o.stretch(5000); await new Promise((r) => setTimeout(r, delay)); return { ok: 1 }; } } });
  const quick = await runFunction({ host: capHost(10), code: "await ctx.app.get('quick'); for (let i = 0; i < 10; i++) await ctx.sleep(400); return 1;", limits: { timeoutMs: 1200 } });
  try { assert.equal(quick.ok, false); assert.match(quick.error, /timed out after 1200 ms/); assert.ok(quick.ms < 1800, `ran ${quick.ms}ms`); console.log('PASS a quick capability call does not stretch the clock for the rest of the run', `${quick.ms}ms`); } catch (e) { console.log('FAIL a quick capability call does not stretch the clock', JSON.stringify(quick)); process.exitCode = 1; }
  const slow = await runFunction({ host: capHost(1500), code: "const a = await ctx.app.get('slow'); return a.ok;", limits: { timeoutMs: 600 } });
  try { assert.equal(slow.result, 1); console.log('PASS a slow capability call is waited for past timeoutMs', `${slow.ms}ms`); } catch (e) { console.log('FAIL a slow capability call is waited for', JSON.stringify(slow)); process.exitCode = 1; }
  const after = await runFunction({ host: capHost(1500), code: "await ctx.app.get('slow'); await ctx.sleep(2000); await ctx.sleep(2000); return 1;", limits: { timeoutMs: 600 } });
  try { assert.equal(after.ok, false); assert.ok(after.ms < 2800, `ran ${after.ms}ms`); console.log('PASS after a slow call, only a moment is left', `${after.ms}ms`); } catch (e) { console.log('FAIL after a slow call, only a moment is left', JSON.stringify(after)); process.exitCode = 1; }
}
await t('date works', { code: 'return typeof ctx.now() === "string" && new Date().getFullYear() > 2000;' }, (r) => assert.equal(r.result, true));
const many = await Promise.all(Array.from({ length: 8 }, (_, i) => runFunction({ host, code: `return ${i} * 2;` })));
assert.deepEqual(many.map((r) => r.result), [0, 2, 4, 6, 8, 10, 12, 14]); console.log('PASS concurrent runs');
