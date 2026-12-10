// Model-agnostic providers and live AI settings: the chat-completions engine against a scripted fake
// server (tool loop, bad JSON, truncation, retries, auth errors, pricing, Gemini's schema subset), and the
// dashboard settings API (save, encrypted key, live switch with no restart, test, model list, reset, access).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { z } from 'zod';
import { createProvider, resolveAi, sanitizeSchema, testProvider, listModels, PROVIDERS } from '../src/server/agent/providers.js';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { signJwt } from '../src/server/auth.js';

let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', String(e.stack || e.message).split('\n').slice(0, 4).join('\n  ')); process.exitCode = 1; } };

// ---------- a fake OpenAI-compatible server ----------
const seen = [];
let script = [];
let failNext = [];
const fake = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const json = body ? JSON.parse(body) : null;
  seen.push({ url: req.url, auth: req.headers.authorization || null, apiKeyHeader: req.headers['api-key'] || null, extra: req.headers['x-extra'] || null, body: json });
  const send = (code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
  if (req.url.endsWith('/models')) return send(200, { object: 'list', data: [{ id: 'fake-large' }, { id: 'models/fake-small' }] });
  if (!req.url.endsWith('/chat/completions')) return send(404, { error: { message: 'no route' } });
  if (failNext.length) { const f = failNext.shift(); return send(f.status, { error: { message: f.message || 'nope' } }, f.headers || {}); }
  const keyOk = req.headers.authorization === 'Bearer sk-good' || req.headers['api-key'] === 'sk-good' || req.headers.authorization === 'Bearer sk-saved';
  if (!keyOk) return send(401, { error: { message: 'Incorrect API key provided' } });
  const step = script.shift() || { content: 'done' };
  const msg = { role: 'assistant', content: step.content ?? null };
  if (step.calls) msg.tool_calls = step.calls.map((c, i) => ({ id: c.id === undefined ? `call_${i}` : c.id, type: 'function', function: { name: c.name, arguments: c.args } }));
  send(200, { id: 'x', choices: [{ index: 0, message: msg, finish_reason: step.finish || (step.calls ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: 1000, completion_tokens: 200 } });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const FAKE = `http://127.0.0.1:${fake.address().port}/v1`;

const echoTools = (log) => [
  { name: 'add', description: 'Add two numbers', shape: { a: z.number(), b: z.number() }, handler: async ({ a, b }) => { log.push(['add', a, b]); return String(a + b); } },
  { name: 'note', description: 'Save a note', shape: { text: z.string(), meta: z.any().optional() }, handler: async ({ text }) => { log.push(['note', text]); return 'saved'; } },
];

await t('engine: a multi-step tool loop with parallel calls, results returned per call id', async () => {
  seen.length = 0; const log = [];
  script = [{ calls: [{ name: 'add', args: '{"a":2,"b":3}' }, { name: 'note', args: '{"text":"hi"}' }] }, { content: 'All done: 5' }];
  const p = createProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-good', model: 'fake-large' });
  const steps = [];
  const r = await p.run({ system: 'sys', prompt: 'go', tools: echoTools(log), model: 'fake-large', onStep: (s) => steps.push(s) });
  assert.equal(r.error, null); assert.equal(r.finalText, 'All done: 5'); assert.equal(r.turns, 2);
  assert.deepEqual(log, [['add', 2, 3], ['note', 'hi']]);
  const second = seen[1].body.messages;
  assert.deepEqual(second.slice(0, 2).map((m) => m.role), ['system', 'user']);
  assert.equal(second[2].role, 'assistant'); assert.equal(second[2].tool_calls.length, 2);
  assert.deepEqual(second.slice(3).map((m) => [m.role, m.tool_call_id, m.content]), [['tool', 'call_0', '5'], ['tool', 'call_1', 'saved']]);
  assert.equal(seen[0].auth, 'Bearer sk-good');
  assert.equal(seen[0].body.tools[0].type, 'function'); assert.equal(seen[0].body.tools[0].function.parameters.type, 'object');
  assert.deepEqual(r.usage, { input: 2000, output: 400 }); assert.equal(r.costUsd, 0, 'unknown prices: tokens only');
});

await t('engine: bad JSON, unknown tools, missing ids and truncated calls are reported back, not crashed on', async () => {
  seen.length = 0; const log = [];
  script = [
    { calls: [{ name: 'add', args: '{"a":2,' }, { name: 'nope', args: '{}' }, { name: 'add', args: '{"a":"x","b":1}', id: null }] },
    { calls: [{ name: 'note', args: '{"text":"cut' }], finish: 'length' },
    { content: 'ok' },
  ];
  const r = await createProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-good' }).run({ system: 's', prompt: 'p', tools: echoTools(log), model: 'm' });
  assert.equal(r.error, null); assert.equal(log.length, 0, 'nothing ran with bad input');
  const tm = seen[1].body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(tm[0], /not valid JSON/); assert.match(tm[1], /Unknown tool nope/); assert.match(tm[2], /Invalid input for add/);
  assert.ok(seen[1].body.messages.find((m) => m.role === 'assistant').tool_calls.every((c) => c.id), 'missing ids are filled in');
  assert.match(seen[2].body.messages.filter((m) => m.role === 'tool').pop().content, /cut off/);
});

await t('engine: rate limits and server errors are retried; auth errors and missing settings are explained', async () => {
  seen.length = 0;
  failNext = [{ status: 429, headers: { 'retry-after': '0' } }, { status: 503 }];
  script = [{ content: 'after retries' }];
  const r = await createProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-good' }).run({ system: 's', prompt: 'p', tools: [], model: 'm' });
  assert.equal(r.finalText, 'after retries'); assert.equal(seen.length, 3);
  const bad = await createProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-wrong' }).run({ system: 's', prompt: 'p', tools: [], model: 'm' });
  assert.match(bad.error, /rejected the API key/);
  assert.match((await createProvider({ provider: 'openai', apiKey: 'k' }).run({ system: 's', prompt: 'p', tools: [], model: '' })).error, /Choose a model for OpenAI/);
  assert.match((await createProvider({ provider: 'openai', model: 'x' }).run({ system: 's', prompt: 'p', tools: [], model: 'x' })).error, /needs an API key/);
  assert.match((await createProvider({ provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' }).run({ system: 's', prompt: 'p', tools: [], model: 'm' })).error, /Could not reach/);
  const persistent = await (async () => { failNext = Array.from({ length: 5 }, () => ({ status: 503, headers: { 'retry-after': '0' } })); return createProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-good' }).run({ system: 's', prompt: 'p', tools: [], model: 'm' }); })();
  assert.match(persistent.error, /503/); assert.equal(persistent.transient, true, 'a persistent 503 is marked transient so the run can retry');
});

await t('engine: prices give a cost; headers, key header styles, max tokens and extra fields are sent', async () => {
  seen.length = 0; script = [{ content: 'x' }];
  const r = await createProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-good', authHeader: 'api-key', headers: { 'x-extra': 'yes' }, maxTokens: 4096, extraBody: { reasoning_effort: 'low' }, prices: { input: 1, output: 4 } }).run({ system: 's', prompt: 'p', tools: [], model: 'm' });
  assert.equal(r.costUsd, (1000 * 1 + 200 * 4) / 1e6);
  assert.equal(seen[0].apiKeyHeader, 'sk-good'); assert.equal(seen[0].auth, null); assert.equal(seen[0].extra, 'yes');
  assert.equal(seen[0].body.max_tokens, 4096); assert.equal(seen[0].body.reasoning_effort, 'low');
  seen.length = 0; script = [{ content: 'y' }];
  await createProvider({ provider: 'openai', baseUrl: FAKE, apiKey: 'sk-good', maxTokens: 2048 }).run({ system: 's', prompt: 'p', tools: [], model: 'm' });
  assert.equal(seen[0].body.max_completion_tokens, 2048, 'OpenAI takes max_completion_tokens');
});

await t('presets and Gemini: endpoints filled in, env keys picked up, schema reduced to what Gemini accepts', async () => {
  assert.equal(resolveAi({ provider: 'gemini' }).baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  process.env.GROQ_API_KEY = 'env-groq';
  assert.equal(resolveAi({ provider: 'groq' }).apiKey, 'env-groq');
  delete process.env.GROQ_API_KEY;
  assert.equal(resolveAi({ provider: 'anthropic' }).model, 'claude-opus-5-5', 'Claude providers default to Opus 5.5');
  assert.equal(resolveAi({ provider: 'openai', model: 'claude-opus-5-5' }).model, '', 'a Claude id is not sent to OpenAI');
  assert.equal(resolveAi({ provider: 'openrouter', model: 'anthropic/claude-opus-5-5' }).model, 'anthropic/claude-opus-5-5');
  const schema = sanitizeSchema(z.toJSONSchema(z.object({ a: z.string(), any: z.any(), nested: z.object({ b: z.number() }) })), true);
  assert.equal(JSON.stringify(schema).includes('additionalProperties'), false);
  assert.equal(JSON.stringify(schema).includes('$schema'), false);
  assert.ok(Array.isArray(schema.properties.any.anyOf) && schema.properties.any.anyOf.some((x) => x.type === 'string') && schema.properties.any.anyOf.some((x) => x.type === 'object'), 'an untyped value is described by the types it may take, not as an object');
  seen.length = 0; script = [{ content: 'z' }];
  await createProvider({ provider: 'gemini', baseUrl: FAKE, apiKey: 'sk-good' }).run({ system: 's', prompt: 'p', tools: echoTools([]), model: 'gemini-x' });
  assert.equal(JSON.stringify(seen[0].body.tools).includes('additionalProperties'), false);
  assert.ok(PROVIDERS.length >= 12 && PROVIDERS.every((p) => p.id && p.label && p.engine));
});

await t('testProvider and listModels: a real tool call proves the setup; model ids are cleaned up', async () => {
  script = [{ calls: [{ name: 'report_status', args: '{"status":"ok"}' }] }, { content: 'done' }];
  const ok = await testProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-good', model: 'fake-large' });
  assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.toolCalled, true);
  script = [{ content: 'I cannot use tools' }];
  const noTools = await testProvider({ provider: 'custom', baseUrl: FAKE, apiKey: 'sk-good', model: 'fake-large' });
  assert.equal(noTools.ok, false); assert.match(noTools.error, /supports tool calling/);
  assert.deepEqual((await listModels({ provider: 'custom', baseUrl: FAKE })).models, ['fake-large', 'fake-small']);
});

// ---------- live settings through the server ----------
await t('settings API: save a provider in the dashboard, used on the next request with no restart; key encrypted and never shown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-ai-'));
  const SECRET = 'ai-secret';
  const mockCalls = [];
  const cfg = resolveConfig({ project: 'app', identity: { mode: 'signed', secret: SECRET, owners: ['boss'] }, origins: ['http://localhost:*'], ai: { provider: 'mock', mock: async () => { mockCalls.push(1); return 'from mock'; } } }, { cwd: dir, env: {} });
  const app = await createLiquidServer(cfg, { log: { log() {}, warn() {}, error() {} } });
  const base = await app.listen(0, '127.0.0.1');
  const call = async (method, p, body, token) => { const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, data: await res.json().catch(() => null) }; };
  const admin = (method, p, body) => call(method, `${p}${p.includes('?') ? '&' : '?'}project=app`, body, app.adminToken);
  const sess = async (sub) => (await call('POST', '/v1/session', { project: 'app', token: signJwt({ sub, name: sub }, SECRET) })).data.session;
  const waitRun = async (id) => { for (let i = 0; i < 100; i++) { const r = await admin('GET', `/v1/admin/runs/${id}`); if (['answered', 'error', 'ready', 'cannot'].includes(r.data.status)) return r.data; await new Promise((x) => setTimeout(x, 100)); } throw new Error('run never finished'); };
  try {
    const before = await admin('GET', '/v1/admin/ai');
    assert.equal(before.data.effective.provider, 'mock'); assert.equal(before.data.effective.source, 'config file');
    const user = await sess('ann');
    const r1 = await call('POST', '/v1/runs', { prompt: 'hello', context: { url: 'http://localhost:3000/' } }, user);
    assert.equal((await waitRun(r1.data.runId)).status, 'answered'); assert.equal(mockCalls.length, 1);
    // Switch to an OpenAI-compatible provider from the dashboard.
    const saved = await admin('PUT', '/v1/admin/ai', { provider: 'custom', baseUrl: FAKE, model: 'fake-large', apiKey: 'sk-saved', prices: { input: 2, output: 8 }, budgetPerUserPerDayUsd: 5 });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.effective.provider, 'custom'); assert.equal(saved.data.effective.source, 'dashboard');
    assert.equal(saved.data.saved.project.keyHint, '…aved'); assert.ok(!JSON.stringify(saved.data).includes('sk-saved'), 'the key never comes back');
    const raw = (await app.db.all('SELECT value FROM settings')).map((r) => r.value).join(' ');
    assert.ok(!raw.includes('sk-saved') && raw.includes('enc:v1:'), 'stored encrypted');
    seen.length = 0;
    script = [{ calls: [{ name: 'inspect_page', args: '{"selector":"h1"}' }] }, { content: 'Here is what I found.' }];
    const r2 = await call('POST', '/v1/runs', { prompt: 'look at the heading', context: { url: 'http://localhost:3000/', snapshot: '<main><h1>Orders</h1></main>' } }, user);
    const done = await waitRun(r2.data.runId);
    assert.equal(done.status, 'answered', JSON.stringify(done.error)); assert.equal(mockCalls.length, 1, 'the mock was not used again');
    assert.equal(seen[0].auth, 'Bearer sk-saved');
    assert.ok(seen[0].body.tools.some((x) => x.function.name === 'submit_change'), "Liquid's own tools were offered");
    assert.match(seen[1].body.messages.find((m) => m.role === 'tool').content, /<h1>Orders<\/h1>/, 'the inspect_page result went back to the model');
    assert.equal(done.provider, 'custom'); assert.equal(done.inputTokens, 2000); assert.equal(done.costUsd, (2000 * 2 + 400 * 8) / 1e6); // (camelCase admin shapes since round 7)
    // Test and model list use the saved key when the form leaves it blank.
    script = [{ calls: [{ name: 'report_status', args: '{"status":"ok"}' }] }, { content: 'done' }];
    assert.equal((await admin('POST', '/v1/admin/ai/test', { provider: 'custom', baseUrl: FAKE, model: 'fake-large' })).data.ok, true);
    assert.deepEqual((await admin('POST', '/v1/admin/ai/models', { provider: 'custom', baseUrl: FAKE })).data.models, ['fake-large', 'fake-small']);
    // A different provider never inherits the saved key.
    const other = await admin('POST', '/v1/admin/ai/test', { provider: 'openai', model: 'gpt-x' });
    assert.equal(other.data.ok, false); assert.match(other.data.error, /needs an API key/);
    // Validation.
    assert.equal((await admin('PUT', '/v1/admin/ai', { provider: 'nope' })).status, 400);
    assert.equal((await admin('PUT', '/v1/admin/ai', { provider: 'custom', baseUrl: 'ftp://x' })).status, 400);
    assert.equal((await admin('PUT', '/v1/admin/ai', { provider: 'custom' })).status, 400, 'custom needs a base URL');
    assert.equal((await admin('PUT', '/v1/admin/ai', { effort: 'extreme' })).status, 400);
    assert.equal((await admin('PUT', '/v1/admin/ai', { prices: { input: -1, output: 2 } })).status, 400);
    assert.equal((await admin('PUT', '/v1/admin/ai', { extraBody: [1] })).status, 400);
    // Access: people cannot read or change it; owners with signed identity can.
    assert.equal((await call('GET', '/v1/admin/ai?project=app', undefined, user)).status, 403);
    assert.equal((await call('PUT', '/v1/admin/ai?project=app', { model: 'x' }, user)).status, 403);
    const boss = await sess('boss');
    assert.equal((await call('PUT', '/v1/admin/ai?project=app', { model: 'fake-small' }, boss)).status, 200);
    assert.equal((await admin('GET', '/v1/admin/ai')).data.effective.model, 'fake-small');
    // Remove the key only; then reset to the config file.
    const noKey = await admin('PUT', '/v1/admin/ai', { apiKey: null });
    assert.equal(noKey.data.saved.project.keySet, false); assert.equal(noKey.data.saved.project.provider, 'custom');
    const reset = await admin('DELETE', '/v1/admin/ai');
    assert.equal(reset.data.effective.provider, 'mock'); assert.equal(reset.data.saved.project, null);
    const r3 = await call('POST', '/v1/runs', { prompt: 'again', context: { url: 'http://localhost:3000/' } }, user);
    assert.equal((await waitRun(r3.data.runId)).status, 'answered'); assert.equal(mockCalls.length, 2, 'back on the config file provider');
    // Server-wide settings apply to projects without their own.
    await admin('PUT', '/v1/admin/ai', { scope: 'server', provider: 'custom', baseUrl: FAKE, model: 'fake-large', apiKey: 'sk-saved' });
    assert.equal((await admin('GET', '/v1/admin/ai')).data.effective.provider, 'custom');
    assert.equal((await admin('GET', '/v1/admin/ai')).data.saved.server.provider, 'custom');
  } finally { await app.close(); }
});

await t('settings survive a restart and a changed LIQUID_SETTINGS_KEY fails safe', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-ai2-'));
  const mk = async () => createLiquidServer(resolveConfig({ project: 'app', ai: { provider: 'mock', mock: async () => 'm' } }, { cwd: dir, env: {} }), { log: { log() {}, warn() {}, error() {} } });
  process.env.LIQUID_SETTINGS_KEY = 'the-first-key';
  let app = await mk();
  await app.settings.setAi('app', { provider: 'custom', baseUrl: FAKE, model: 'fake-large', apiKey: 'sk-saved' });
  await app.close();
  app = await mk();
  assert.equal(app.settings.ai('app').apiKey, 'sk-saved', 'decrypted after restart');
  await app.close();
  // a different key that does not list the old one (LIQUID_SETTINGS_KEYS=new,old would re-encrypt instead)
  process.env.LIQUID_SETTINGS_KEY = 'a-different-key';
  app = await mk();
  const ai = app.settings.ai('app');
  assert.equal(ai.provider, 'custom'); assert.equal(ai.apiKey, undefined, 'an undecryptable key is treated as missing, not leaked or crashed on');
  await app.close();
  delete process.env.LIQUID_SETTINGS_KEY;
});

fake.close();
console.log(`ai: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
