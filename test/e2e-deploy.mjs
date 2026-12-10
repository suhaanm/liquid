// A deployed Liquid, end to end, with a model that is not Claude.
//
// Starts Liquid the way a server would run it: its own process, listening on 0.0.0.0, signed identity, no Claude
// Code on the PATH, no API keys in the environment, an empty home directory. The owner then sets the AI provider
// from the dashboard API, and a person makes, previews, keeps and reloads a change through it. The provider is
// switched live (no restart), and the server is restarted to show the encrypted setting survives.
//
// The "model" is a small OpenAI-compatible server that speaks the real wire format (tools, tool_calls, tool
// results, usage) and plays a scripted agent. Usage: node test/e2e-deploy.mjs
import { launchBrowser } from './helpers.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signJwt } from '../src/server/auth.js';
import { W, ready, ask, waitResult, keep } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src/cli/index.js');
const SECRET = 'deploy-test-secret-0123456789abcdef';
const SETTINGS_KEY = 'deploy-test-settings-key';
const ADMIN = 'deploy-admin-token';
let passed = 0; let failed = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); passed++; console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); }
  catch (e) { failed++; console.log(`  ✕ ${name}\n      ${String(e.stack || e.message).split('\n').slice(0, 8).join('\n      ')}`); }
}
const freePort = () => new Promise((res) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// ---- the model: two OpenAI-compatible endpoints (/a and /b) with different keys ----
const seen = []; // { endpoint, auth, body }
const KEYS = { a: 'sk-endpoint-a-1111', b: 'sk-endpoint-b-2222' };
const model = http.createServer(async (req, res) => {
  let raw = ''; for await (const ch of req) raw += ch;
  const endpoint = req.url.startsWith('/b/') ? 'b' : 'a';
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.headers.authorization !== `Bearer ${KEYS[endpoint]}`) return send(401, { error: { message: 'Incorrect API key provided' } });
  if (req.method === 'GET' && req.url.endsWith('/models')) return send(200, { data: [{ id: `house-${endpoint}` }, { id: `house-${endpoint}-mini` }] });
  const body = JSON.parse(raw || '{}');
  seen.push({ endpoint, body });
  const usage = { prompt_tokens: 1200, completion_tokens: 150 };
  const reply = (message) => send(200, { id: 'x', object: 'chat.completion', model: body.model, choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage });
  const last = body.messages[body.messages.length - 1];
  const tools = (body.tools || []).map((t) => t.function.name);
  if (last.role === 'tool') return reply({ role: 'assistant', content: tools.includes('report_status') ? 'done' : `Added a note under the title (endpoint ${endpoint}).` });
  if (tools.includes('report_status')) return reply({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'report_status', arguments: '{"status":"ok"}' } }] });
  const text = JSON.stringify(body.messages).match(/note (\w+)/i);
  const label = `${text ? text[1] : 'x'} via ${endpoint}`;
  const change = {
    title: `Note ${text ? text[1] : ''}`.trim(), summary: 'Adds a short note under the page title.', routes: ['/'],
    css: '.lq-note { color: rgb(20, 120, 60); font-weight: 600; }',
    js: `ctx.watch('h1', (el) => ctx.inject(el, 'after', ctx.create('p', { class: 'lq-note lq-note-${endpoint}', text: ${JSON.stringify(label)} })));`,
    anchors: [{ selector: 'h1', description: 'page title' }],
    checks: [{ type: 'exists', selector: `.lq-note-${endpoint}` }],
  };
  return reply({ role: 'assistant', content: null, tool_calls: [{ id: `call_${seen.length}`, type: 'function', function: { name: 'submit_change', arguments: JSON.stringify(change) } }] });
});
const MODEL_PORT = await freePort();
await new Promise((r) => model.listen(MODEL_PORT, '127.0.0.1', r));
const MODEL = `http://127.0.0.1:${MODEL_PORT}`;

// ---- the app being personalised ----
const APP_PORT = await freePort(); const LIQ_PORT = await freePort();
const APP = `http://127.0.0.1:${APP_PORT}`; const LIQ = `http://127.0.0.1:${LIQ_PORT}`;
const app = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><html><head><title>Shop</title></head><body><h1>Orders</h1><p>Welcome back.</p>
<script src="${LIQ}/liquid.js" data-project="shop" async></script></body></html>`);
});
await new Promise((r) => app.listen(APP_PORT, '127.0.0.1', r));

// ---- Liquid, as a server would run it ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-deploy-'));
const home = path.join(dir, 'home'); fs.mkdirSync(home);
fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'shop', host: '0.0.0.0', port: LIQ_PORT, origins: [APP], dataDir: path.join(dir, 'data'), identity: { mode: 'signed', owners: ['u_owner'] }, ai: { provider: 'auto' } }, null, 2));
const env = { PATH: '/usr/bin:/bin', HOME: home, LIQUID_SECRET: SECRET, LIQUID_SETTINGS_KEY: SETTINGS_KEY, LIQUID_ADMIN_TOKEN: ADMIN, TMPDIR: os.tmpdir() };
let server; let serverLog = '';
async function startServer() {
  server = spawn(process.execPath, [CLI, 'start'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (d) => { serverLog += d; }); server.stderr.on('data', (d) => { serverLog += d; });
  for (let i = 0; i < 100; i++) { try { const r = await fetch(`${LIQ}/health`); if (r.ok) return server.pid; } catch (_) {} await new Promise((r) => setTimeout(r, 150)); }
  throw new Error(`Liquid did not start:\n${serverLog}`);
}
async function stopServer() { if (!server || server.exitCode !== null) return; server.kill('SIGTERM'); await new Promise((r) => server.once('exit', r)); }
const admin = async (p, opts = {}) => {
  const r = await fetch(`${LIQ}${p}${p.includes('?') ? '&' : '?'}project=shop`, { ...opts, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json(); if (!r.ok) throw new Error(`${p} → ${r.status} ${JSON.stringify(data)}`); return data;
};

const browser = await launchBrowser({ headless: !process.env.HEADED });
async function person(id, name) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const token = signJwt({ sub: id, name }, SECRET, { expiresIn: 3600 });
  await ctx.addInitScript(({ server, token }) => { window.liquidSettings = { server, project: 'shop', token }; }, { server: LIQ, token });
  const page = await ctx.newPage(); page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  return { ctx, page };
}

console.log(`\nLiquid deployed with a non-Claude model · app ${APP} · Liquid ${LIQ} (0.0.0.0) · model ${MODEL}\n`);
let pid;
try {
  await step('a fresh server starts with no Claude Code, no keys and an empty home', async () => {
    let onPath = true; try { execFileSync('/usr/bin/which', ['claude'], { env, stdio: 'ignore' }); } catch (_) { onPath = false; }
    assert.equal(onPath, false, 'claude is not on the PATH Liquid sees');
    pid = await startServer();
    const ai = await admin('/v1/admin/ai');
    assert.equal(ai.effective.source, 'config file');
    assert.equal(ai.effective.keySet, false);
    assert.equal(ai.settingsKeyFromEnv, true);
    assert.match(ai.effective.problem, /No AI provider is set up/);
    assert.match((await admin('/v1/admin/overview')).aiProblem, /No AI provider is set up/);
  });

  await step('the dashboard Overview tells the owner to set up the AI, and links to it', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const dash = await ctx.newPage();
    if (process.env.NETLOG) { dash.on('requestfinished', async (r) => console.log('      req', (await r.response())?.status(), r.url().replace(LIQ, ''))); dash.on('requestfailed', (r) => console.log('      failed', r.url().replace(LIQ, ''), r.failure()?.errorText)); }
    dash.on('pageerror', (e) => console.log('      dash error:', e.message)); dash.on('console', (m) => { if (m.type() === 'error') console.log('      dash console:', m.text()); });
    await dash.goto(`${LIQ}/dashboard#token=${ADMIN}`);
    await dash.locator('.card.setup').waitFor({ timeout: 10000 });
    assert.match(await dash.locator('.card.setup').textContent(), /Requests can’t run yet.*No AI provider/);
    assert.match(await dash.locator('.rail-foot').innerText(), /AI not set up/);
    if (process.env.OUT) await dash.screenshot({ path: path.join(process.env.OUT, 'overview-setup.png') });
    await dash.locator('.card.setup').click();
    await dash.locator('.card.ai .ai-warn').waitFor();
    await ctx.close();
  });

  const { page } = await person(`u_dana_${Date.now().toString(36)}`, 'Dana');
  await step('before any setup a request fails politely; the owner sees why', async () => {
    await page.goto(APP); await ready(page);
    await ask(page, 'add a note alpha');
    await W(page, '[data-el=error]').waitFor({ timeout: 90000 });
    const shown = await W(page, '[data-el=error]').textContent();
    // refused before anything is queued (503 ai-not-set-up): a person who isn't an owner reads who must act, no internals
    assert.match(shown, /isn['’]t ready yet: the app['’]s owner still has to choose an AI model/); assert.doesNotMatch(shown, /claude|login|api key/i, 'no internals shown to people');
    const runs = (await admin('/v1/admin/runs')).runs || [];
    assert.ok(!runs.some((r) => /alpha/.test(r.prompt || '')), 'nothing was queued');
    const cfgView = await admin('/v1/admin/config');
    assert.ok(cfgView.aiProblem && cfgView.aiProblem.length > 5, `the owner gets the real reason: ${JSON.stringify(cfgView.aiProblem)}`);
  });

  await step('the owner sets the provider in the dashboard: load models, test, save', async () => {
    const draft = { provider: 'custom', baseUrl: `${MODEL}/a/v1`, apiKey: KEYS.a };
    const bad = await admin('/v1/admin/ai/test', { method: 'POST', body: { ...draft, model: 'house-a', apiKey: 'sk-wrong' } });
    assert.equal(bad.ok, false); assert.match(bad.error, /Incorrect API key|rejected the API key/);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const dash = await ctx.newPage(); const errs = [];
    dash.on('pageerror', (e) => errs.push(e.message)); dash.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
    await dash.goto(`${LIQ}/dashboard#token=${ADMIN}`); await dash.locator('.card.setup').waitFor();
    await dash.goto(`${LIQ}/dashboard#/settings`); await dash.locator('.card.ai').waitFor();
    await dash.locator('.card.ai select.in').first().selectOption('custom');
    await dash.locator('.card.ai .field', { hasText: 'Base URL' }).locator('input').fill(draft.baseUrl);
    await dash.locator('.card.ai input[type=password]').fill(KEYS.a);
    await dash.getByRole('button', { name: 'Load models' }).click();
    await dash.waitForFunction(() => document.querySelectorAll('#lq-models option').length === 2);
    await dash.locator('.card.ai input[list=lq-models]').fill('house-a');
    await dash.locator('.card.ai details.adv summary').click();
    await dash.locator('.card.ai .field', { hasText: 'Price per 1M input' }).locator('input').fill('1');
    await dash.locator('.card.ai .field', { hasText: 'Price per 1M output' }).locator('input').fill('4');
    await dash.getByRole('button', { name: 'Test connection' }).click();
    await dash.locator('.ai-status .pill.ok').waitFor({ timeout: 10000 });
    await dash.getByRole('button', { name: 'Save' }).click();
    await dash.locator('.card.ai .card-h', { hasText: 'Set here' }).waitFor();
    assert.equal(await dash.locator('.card.ai .ai-warn').count(), 0, 'the warning is gone');
    assert.equal(await dash.locator('.rail-foot .live.off').count(), 0, 'the sidebar dot is green again');
    assert.match(await dash.locator('.rail-foot').innerText(), /house-a/);
    if (process.env.OUT) await dash.screenshot({ path: path.join(process.env.OUT, 'deploy-settings-saved.png'), fullPage: true });
    await dash.goto(`${LIQ}/dashboard#/overview`); await dash.locator('.kpis').waitFor();
    assert.equal(await dash.locator('.card.setup').count(), 0, 'the Overview banner is gone');
    assert.deepEqual(errs, []);
    await ctx.close();
    const ai = await admin('/v1/admin/ai');
    assert.equal(ai.effective.source, 'dashboard'); assert.equal(ai.effective.model, 'house-a'); assert.equal(ai.effective.keySet, true);
    assert.equal(ai.effective.problem, null);
    assert.ok(!JSON.stringify(ai).includes(KEYS.a), 'the key never comes back');
  });

  await step('the person presses Try again: the same request now works through that model (no restart)', async () => {
    await W(page, '[data-el=retry]').click();
    await waitResult(page, 'Note alpha', 60000);
    assert.equal(await page.locator('.lq-note-a').textContent(), 'alpha via a');
    await keep(page);
    await page.reload(); await ready(page);
    await page.locator('.lq-note-a').waitFor({ timeout: 10000 });
    const first = seen.find((s) => s.endpoint === 'a' && !s.body.tools.some((t) => t.function.name === 'report_status'));
    assert.equal(first.body.model, 'house-a');
    assert.ok(first.body.tools.some((t) => t.function.name === 'submit_change'), "Liquid's tools were sent");
    const runs = (await admin('/v1/admin/runs')).runs;
    const run = runs.find((r) => r.status === 'proposed' || r.status === 'kept' || r.status === 'done') || runs[0];
    const detail = await admin(`/v1/admin/runs/${run.id}`);
    const r = detail.run || detail;
    assert.equal(r.provider, 'custom');
    assert.ok(r.input_tokens >= 1200 || r.inputTokens >= 1200, `tokens recorded: ${JSON.stringify({ i: r.input_tokens ?? r.inputTokens })}`);
    assert.ok((r.cost_usd ?? r.costUsd) > 0, 'cost from the prices set in the dashboard');
  });

  await step('switching provider applies to the next request, same process', async () => {
    await admin('/v1/admin/ai', { method: 'DELETE' });
    await admin('/v1/admin/ai', { method: 'PUT', body: { scope: 'server', provider: 'custom', baseUrl: `${MODEL}/b/v1`, apiKey: KEYS.b, model: 'house-b' } });
    const before = seen.filter((s) => s.endpoint === 'a').length;
    await ask(page, 'add a note charlie');
    await waitResult(page, 'Note charlie', 60000);
    assert.equal(await page.locator('.lq-note-b').textContent(), 'charlie via b');
    assert.equal(seen.filter((s) => s.endpoint === 'a').length, before, 'endpoint a got nothing new');
    await keep(page);
    assert.equal(server.pid, pid); assert.equal(server.exitCode, null, 'never restarted');
  });

  await step('the saved key is encrypted in the database', async () => {
    const dbFile = path.join(dir, 'data', 'liquid.db');
    const bytes = Buffer.concat([dbFile, `${dbFile}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)));
    assert.ok(!bytes.includes(KEYS.b) && !bytes.includes(KEYS.a), 'no key in plain text');
    assert.ok(bytes.includes('enc:v1:'));
  });

  await step('after a restart (a redeploy of Liquid itself) everything is still there', async () => {
    await stopServer(); pid = await startServer();
    const ai = await admin('/v1/admin/ai');
    assert.equal(ai.effective.model, 'house-b'); assert.equal(ai.effective.keySet, true); assert.equal(ai.saved.server.keyHint, '…2222');
    await page.reload(); await ready(page);
    await page.locator('.lq-note-a').waitFor({ timeout: 10000 }); await page.locator('.lq-note-b').waitFor({ timeout: 10000 });
    await ask(page, 'add a note delta');
    await waitResult(page, 'Note delta', 60000);
  });

  await step('liquid doctor on the server reports the dashboard setting', async () => {
    const r = spawnSync(process.execPath, [CLI, 'doctor'], { cwd: dir, env, encoding: 'utf8' });
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 0, `doctor reported a problem:\n${out}`);
    assert.match(out, /AI: Any OpenAI-compatible API · house-b \(set in the dashboard for every project\)/);
    assert.match(out, /API key present/);
  });

  await step('no page errors', async () => { assert.deepEqual(page.errors, []); });
} finally {
  await browser.close(); await stopServer(); model.close(); app.close();
  if (failed) console.log(`\n--- Liquid log ---\n${serverLog.split('\n').slice(-30).join('\n')}`);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
