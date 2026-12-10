// The framework adapters' state hooks in a real browser: useliquid/react (useLiquidSession, useLiquidChanges,
// useLiquidRun in a React 19 app bundled with esbuild), useliquid/vue's composables (against a minimal stand-in for
// vue's shallowRef / computed / effect scopes: Vue itself isn't installed here) and useliquid/svelte's stores (the
// store contract needs no Svelte). BROWSER=firefox|webkit runs it there. ADAPTERS_PORT=<n> uses ports n and n+1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { launchBrowser, BROWSER } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const quiet = { log() {}, warn() {}, error() {}, event() {} };
const BASE = Number(process.env.ADAPTERS_PORT || 0);
let n = 0;
const t = async (name, fn) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

const request = (prompt) => ((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '').toLowerCase();
const mock = async ({ prompt, call }) => {
  const r = request(prompt);
  if (r.includes('ask me')) await call('ask_user', { question: 'Which colour?', options: ['Red', 'Blue'] });
  const out = await call('submit_change', { title: 'Tint the heading', summary: 'Tints the heading.', routes: ['**'], css: 'h1 { color: rgb(9, 8, 7); }', js: "ctx.watch('h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-mark', text: 'marked' })));", anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: '.lq-mark' }] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-adapters-'));
const cfg = resolveConfig({ project: 'ad', origins: ['http://127.0.0.1:*', 'http://localhost:*'], identity: { mode: 'open' }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(BASE || 0, '127.0.0.1');
const RUN = Date.now().toString(36);

// A minimal vue: refs that notify, computed getters, effect scopes the test opens and disposes.
const VUE_SHIM = `
let scope = null;
export const getCurrentScope = () => scope;
export const onScopeDispose = (fn) => { if (scope) scope.cleanups.push(fn); };
export const onBeforeUnmount = (fn) => onScopeDispose(fn);
export function shallowRef(v) { return { _v: v, get value() { return this._v; }, set value(x) { this._v = x; } }; }
export function computed(get) { return { get value() { return get(); } }; }
export function effectScope() { const s = { cleanups: [], run(fn) { const prev = scope; scope = s; try { return fn(); } finally { scope = prev; } }, stop() { for (const f of s.cleanups.splice(0)) f(); } }; return s; }
`;
const ENTRY = `
import { createRoot } from 'react-dom/client';
import { LiquidProvider, useLiquidChanges, useLiquidSession, useLiquidRun } from '../src/adapters/react.js';
import * as vue from '../src/adapters/vue.js';
import * as svelte from '../src/adapters/svelte.js';
import { effectScope } from 'vue';
function Panel() {
  const changes = useLiquidChanges();
  const session = useLiquidSession();
  const req = useLiquidRun();
  window.__req = req;
  return (
    <div>
      <p id="who">{session ? session.user.id : 'none'}</p>
      <p id="count">{changes.length}</p>
      <p id="status">{req.status}</p>
      <p id="question">{req.question ? req.question.question : ''}</p>
      <p id="proposal">{req.proposal ? req.proposal.title : ''}</p>
      <button id="ask" onClick={() => req.ask('tint the heading')}>ask</button>
      <button id="askq" onClick={() => req.ask('ask me first')}>ask me</button>
      <button id="reply" onClick={() => req.reply('Blue')}>reply</button>
      <button id="keep" onClick={() => req.keep()}>keep</button>
      <button id="undo" onClick={() => req.undo()}>undo</button>
    </div>
  );
}
const params = new URLSearchParams(location.search);
createRoot(document.getElementById('root')).render(
  <LiquidProvider server={params.get('server')} project="ad" user={{ id: params.get('as'), name: 'Ada' }} widget={false}><Panel /></LiquidProvider>
);
window.__vue = { vue, effectScope };
window.__svelte = svelte;
`;
const bundle = await build({
  stdin: { contents: ENTRY, resolveDir: path.join(ROOT, 'test'), loader: 'jsx', sourcefile: 'adapters-entry.jsx' },
  bundle: true, write: false, format: 'esm', jsx: 'automatic', target: ['es2020'], define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error',
  plugins: [{ name: 'vue-shim', setup(b) { b.onResolve({ filter: /^vue$/ }, () => ({ path: 'vue', namespace: 'vue-shim' })); b.onLoad({ filter: /.*/, namespace: 'vue-shim' }, () => ({ contents: VUE_SHIM, loader: 'js' })); } }],
});
const JS = bundle.outputFiles[0].text;
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/bundle.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(JS); return; }
  if (u.pathname === '/react') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Adapters</title></head><body><h1>Adapters</h1><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>'); return; }
  res.writeHead(404); res.end();
});
const APP = await new Promise((r) => app.listen(BASE ? BASE + 1 : 0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));
const browser = await launchBrowser();
const open = async (as) => { const ctx = await browser.newContext(); const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message)); await p.goto(`${APP}/react?as=${as}&server=${encodeURIComponent(LIQ)}`); return { ctx, p, errs }; };
const text = (p, id, want) => p.waitForFunction(([id, want]) => document.getElementById(id) && document.getElementById(id).textContent === want, [id, want], { timeout: 20000 });

await t('React: useLiquidSession, useLiquidChanges and useLiquidRun follow the session, the list and a request (question, reply, proposal, keep)', async () => {
  const { ctx, p, errs } = await open(`react_${RUN}`);
  await text(p, 'who', `react_${RUN}`);
  await text(p, 'count', '0');
  assert.equal(await p.textContent('#status'), 'idle');
  await p.click('#askq');
  await text(p, 'question', 'Which colour?');
  assert.equal(await p.textContent('#status'), 'waiting');
  await p.click('#reply');
  await text(p, 'proposal', 'Tint the heading');
  assert.equal(await p.textContent('#question'), '', 'the question is answered');
  await p.click('#keep');
  await text(p, 'status', 'kept');
  await text(p, 'count', '1');
  // undo a second one: the run's state follows, the list doesn't grow
  await p.click('#ask');
  await text(p, 'proposal', 'Tint the heading');
  await p.waitForFunction(() => window.__req.outcome && window.__req.outcome.status === 'proposal', null, { timeout: 20000 });
  await p.click('#undo');
  await text(p, 'status', 'discarded');
  await text(p, 'count', '1');
  assert.deepEqual(errs, []);
  await ctx.close();
});

await t('Vue composables: refs that follow the list and the session, a request with keep; their listeners go when the scope does', async () => {
  const { ctx, p, errs } = await open(`vue_${RUN}`);
  await text(p, 'who', `vue_${RUN}`);
  const out = await p.evaluate(async () => {
    const { vue, effectScope } = window.__vue;
    const scope = effectScope();
    const { changes, session, req } = scope.run(() => ({ changes: vue.useLiquidChanges(), session: vue.useLiquidSession(), req: vue.useLiquidRun() }));
    const first = { who: session.value && session.value.user.id, count: changes.value.length, status: req.status.value };
    req.ask('tint the heading');
    await req.run.value.done;
    const proposal = req.proposal.value && req.proposal.value.title;
    await req.keep();
    await new Promise((r) => { const w = () => (changes.value.length === 1 ? r() : setTimeout(w, 50)); w(); });
    const after = { status: req.status.value, count: changes.value.length };
    scope.stop();
    window.Liquid.core.ev.emit('changes', []);
    return { first, proposal, after, stopped: changes.value.length };
  });
  assert.deepEqual(out, { first: { who: `vue_${RUN}`, count: 0, status: 'idle' }, proposal: 'Tint the heading', after: { status: 'kept', count: 1 }, stopped: 1 });
  assert.deepEqual(errs, []);
  await ctx.close();
});

await t('Svelte stores: $liquidChanges and $liquidSession follow Liquid; liquidRun() is a store with ask / keep', async () => {
  const { ctx, p, errs } = await open(`svelte_${RUN}`);
  await text(p, 'who', `svelte_${RUN}`);
  const out = await p.evaluate(async () => {
    const s = window.__svelte;
    const seen = { changes: [], who: null, runs: [] };
    const offs = [s.liquidChanges.subscribe((v) => seen.changes.push(v.length)), s.liquidSession.subscribe((v) => { seen.who = v && v.user.id; })];
    const req = s.liquidRun();
    offs.push(req.subscribe((v) => seen.runs.push(v.status)));
    const run = req.ask('tint the heading');
    await run.done;
    await req.keep();
    await new Promise((r) => { const w = () => (seen.changes[seen.changes.length - 1] === 1 ? r() : setTimeout(w, 50)); w(); });
    for (const off of offs) off();
    return { who: seen.who, first: seen.changes[0], last: seen.changes[seen.changes.length - 1], firstRun: seen.runs[0], lastRun: seen.runs[seen.runs.length - 1], same: s.useLiquidChanges() === s.liquidChanges };
  });
  assert.deepEqual(out, { who: `svelte_${RUN}`, first: 0, last: 1, firstRun: 'idle', lastRun: 'kept', same: true });
  assert.deepEqual(errs, []);
  await ctx.close();
});

await browser.close();
app.closeAllConnections && app.closeAllConnections();
await new Promise((r) => app.close(r));
await liquid.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`adapters (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
