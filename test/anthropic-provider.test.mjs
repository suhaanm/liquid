// Exercises the Messages API provider's tool loop against a fake Anthropic endpoint (no key needed):
// streaming SSE, tool_use with streamed JSON input, tool_result round trip, end_turn, cost accounting.
import http from 'node:http';
import assert from 'node:assert/strict';
import { z } from 'zod';

const calls = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const j = JSON.parse(body);
  calls.push({ url: req.url, headers: req.headers, body: j });
  const turn = calls.length;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const msg = { id: `msg_${turn}`, type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  send('message_start', { type: 'message_start', message: msg });
  if (turn === 1) {
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Looking at the table.' } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    const input = JSON.stringify({ title: 'Big orders', summary: 'Tints rows.', routes: ['/orders'], css: 'tr{color:red}' });
    send('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'submit_change', input: {} } });
    for (let i = 0; i < input.length; i += 20) send('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: input.slice(i, i + 20) } });
    send('content_block_stop', { type: 'content_block_stop', index: 1 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 200 } });
  } else {
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Big orders are now tinted.' } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
  }
  send('message_stop', { type: 'message_stop' });
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
process.env.ANTHROPIC_API_KEY = 'test-key';

const { createProvider } = await import('../src/server/agent/providers.js');
const submitted = [];
const tools = [{
  name: 'submit_change', description: 'Submit',
  shape: { title: z.string(), summary: z.string(), routes: z.array(z.string()), css: z.string().optional() },
  handler: async (args) => { submitted.push(args); return 'PASSED in the browser'; },
}];
const steps = [];
const r = await createProvider({ provider: 'anthropic' }).run({ system: 'sys', prompt: 'make big orders red', tools, model: 'claude-opus-5-5', effort: 'medium', maxTurns: 5, onStep: (s) => steps.push(s) });
server.close();

assert.equal(r.error, null, r.error);
assert.equal(r.finalText, 'Big orders are now tinted.');
assert.equal(r.turns, 2);
assert.equal(submitted.length, 1);
assert.equal(submitted[0].title, 'Big orders');
assert.deepEqual(submitted[0].routes, ['/orders']);
const first = calls[0].body;
assert.equal(first.model, 'claude-opus-5-5');
assert.deepEqual(first.output_config, { effort: 'medium' });
assert.equal(first.fallbacks, 'default');
assert.match(String(calls[0].headers['anthropic-beta'] || ''), /server-side-fallback-2026-07-01/);
assert.equal(first.tools[0].name, 'submit_change');
assert.equal(first.tools[0].input_schema.type, 'object');
assert.equal(first.tools[0].eager_input_streaming, true);
assert.equal(first.system[0].cache_control.type, 'ephemeral');
const second = calls[1].body;
const last = second.messages[second.messages.length - 1];
assert.equal(last.role, 'user');
assert.equal(last.content[0].type, 'tool_result');
assert.equal(last.content[0].tool_use_id, 'toolu_1');
assert.match(last.content[0].content, /PASSED/);
assert.ok(r.costUsd > 0);
console.log(`anthropic provider: tool loop ok (2 turns, $${r.costUsd.toFixed(4)} estimated)`);

// A stream that goes quiet after its headers (a proxy holding it, a stuck upstream) no longer hangs the request: the
// idle watchdog (ai.streamIdleMs) and the whole-call deadline (ai.requestTimeoutMs) count as a timeout, retried once.
{
  let mode = 'stall-then-ok'; let n = 0; const open = new Set();
  const quiet = http.createServer(async (req, res) => {
    for await (const _ of req) { /* read the body */ }
    n++; open.add(res); res.on('close', () => open.delete(res));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('message_start', { type: 'message_start', message: { id: `m${n}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    if (mode === 'trickle') { // text that never ends
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      const t = setInterval(() => { try { send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '.' } }); } catch (_) {} }, 100);
      res.on('close', () => clearInterval(t)); return;
    }
    if (mode === 'stall' || (mode === 'stall-then-ok' && n === 1)) return; // nothing more, connection left open
    if (mode === 'pings') { // a long silent stretch with keep-alive pings only (a huge context's prefill), then the reply
      const t = setInterval(() => { try { send('ping', { type: 'ping' }); } catch (_) {} }, 300);
      await new Promise((r) => setTimeout(r, 2500)); clearInterval(t);
    }
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
    send('message_stop', { type: 'message_stop' });
    res.end();
  });
  await new Promise((r) => quiet.listen(0, '127.0.0.1', r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${quiet.address().port}`;
  const ask = (ai) => createProvider({ provider: 'anthropic', ...ai }).run({ system: 's', prompt: 'p', tools, model: 'claude-opus-5-5', maxTurns: 3 });
  let t0 = Date.now();
  let res = await ask({ streamIdleMs: 1000 });
  assert.equal(res.error, null, res.error); assert.equal(res.finalText, 'done'); assert.equal(n, 2, 'one stalled call, retried once');
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  mode = 'stall'; n = 0; t0 = Date.now();
  res = await ask({ streamIdleMs: 1000 });
  assert.match(res.error, /timed out: its reply stopped for 1 s/); assert.equal(n, 2, 'a stall is retried once, not more'); assert.equal(res.retried, true);
  assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
  mode = 'trickle'; n = 0; t0 = Date.now();
  res = await ask({ streamIdleMs: 1000, requestTimeoutMs: 1500 });
  assert.match(res.error, /timed out: the call took longer than 2 s/); assert.equal(n, 2);
  assert.ok(Date.now() - t0 < 7000, `took ${Date.now() - t0} ms`);
  mode = 'pings'; n = 0;
  res = await ask({ streamIdleMs: 1000 });
  assert.equal(res.error, null, res.error); assert.equal(res.finalText, 'done'); assert.equal(n, 1, 'pings keep a quiet reply alive: no stall, no retry');
  for (const r of open) r.destroy();
  quiet.close();
  console.log('anthropic provider: keep-alive pings count as activity');
  console.log('anthropic provider: a silent or endless stream times out (idle watchdog and whole-call deadline), retried once');
}

// Prompt caching across runs (review L5): the system prompt goes as two blocks, the stable part (Liquid's instructions
// and the owner's fixed ones) with the cache breakpoint and the rules for this person and page after it, so runs for
// other people and pages share the cached prefix; within a run the conversation is still cached turn by turn. And the
// cache is priced per model (L6): Opus 5.5 reads at $0.20/M, Opus 4.8 at $0.50/M, Fable 5.2 at $0.20/M; writes 1.25x.
{
  const bodies = [];
  const fake = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const j = JSON.parse(body); bodies.push(j);
    const toolTurn = j.messages.length === 1 && j.tools.some((t) => t.name === 'inspect_page');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('message_start', { type: 'message_start', message: { id: `m${bodies.length}`, type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 10000, cache_creation_input_tokens: 10000 } } });
    if (toolTurn) {
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_i', name: 'inspect_page', input: {} } });
      send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"selector":"h1"}' } });
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 0 } });
    } else {
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Here is how.' } });
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } });
    }
    send('message_stop', { type: 'message_stop' }); res.end();
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
  const { openDb } = await import('../src/server/db.js');
  const { createRuns } = await import('../src/server/runs.js');
  const { createChangeStore } = await import('../src/server/changes.js');
  const { resolveConfig } = await import('../src/server/config.js');
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'anthropic', model: 'claude-opus-5-5', budgetPerUserPerDayUsd: null }, context: { instructions: 'Use the brand colour #0a7.', rules: [{ routes: ['/orders'], instructions: 'On the orders page, amounts are in cents.' }, { when: { claim: 'team', equals: 'support' }, instructions: 'Support staff see refund buttons.' }] } }, { cwd: '/tmp', env: {} });
  const runs = createRuns({ db, changes: createChangeStore(db), functions: { invoke: async () => ({ ok: true }) }, providerFor: () => createProvider(cfg.ai), cfgFor: () => cfg, pushUser: () => {}, hasStream: () => false, log: { log() {}, info() {}, warn() {}, error() {} } });
  await db.run("INSERT INTO users (project, id, name, claims) VALUES ('p', 'sam', 'Sam', '{\"team\":\"support\"}')");
  const ask = async (id, url) => { const { run } = await runs.startRun({ project: 'p', user: { id, name: id }, prompt: 'How do I export?', context: { url } }); for (let i = 0; i < 200 && !run.finalized; i++) await new Promise((r) => setTimeout(r, 10)); return run; };
  const a = await ask('ann', 'http://app.test/orders'); const nA = bodies.length;
  const b = await ask('bob', 'http://app.test/about'); const nB = bodies.length;
  const c = await ask('sam', 'http://app.test/about');
  fake.close();
  for (const r of [a, b, c]) assert.ok(r.finalized && r.status !== 'error', `${r.status} ${r.error} ${JSON.stringify(r.events.find((e) => e.type === 'error'))}`);
  const first = (i) => bodies[i].system;
  // the stable block: identical for all three, with the breakpoint; the owner's fixed instructions are in it
  assert.equal(first(0)[0].cache_control.type, 'ephemeral'); assert.match(first(0)[0].text, /brand colour #0a7/);
  assert.equal(first(nA)[0].text, first(0)[0].text); assert.equal(first(nB)[0].text, first(0)[0].text);
  assert.deepEqual(bodies[nA].tools, bodies[0].tools, 'the same tools: the cached prefix is shared');
  // the per-run rules after it, uncached, and only where they apply
  assert.match(first(0)[1].text, /amounts are in cents/); assert.equal(first(0)[1].cache_control, undefined); assert.doesNotMatch(first(0)[0].text, /amounts are in cents|refund buttons/);
  assert.equal(first(nA).length, 1, 'no rule for bob on /about: one block');
  assert.match(first(nB)[1].text, /Support staff see refund buttons/); assert.doesNotMatch(first(nB)[1].text, /cents/);
  // within a run: the second turn sends the same system blocks and moves the breakpoint to its last message
  assert.equal(nA, 2, 'ann\'s run took two turns');
  assert.deepEqual(bodies[1].system, bodies[0].system);
  const lastOf = (body) => body.messages[body.messages.length - 1].content.at(-1);
  assert.equal(lastOf(bodies[0]).cache_control.type, 'ephemeral'); assert.equal(lastOf(bodies[1]).cache_control.type, 'ephemeral');
  assert.equal(bodies[1].messages[0].content.at(-1).cache_control, undefined, 'only the newest message carries the breakpoint');
  // cost of bob's two turns, each 100 input, 10k cache reads and 10k cache writes on Opus 5.5: 2 x ($0.0004 + $0.002 + $0.05)
  assert.ok(Math.abs(b.costUsd - 2 * (100 * 4 + 10000 * 0.2 + 10000 * 5) / 1e6) < 1e-12, String(b.costUsd));
  await db.close();
  console.log('anthropic provider: the stable system prompt is one cached block shared across people and pages; per-run rules follow it; turns stay cached');
}
{
  const { costRates, CLAUDE_CACHE_PRICES, CLAUDE_PRICES } = await import('../src/server/agent/providers.js');
  assert.deepEqual(costRates({}, 'claude-opus-5-5'), [4, 20, 0.2, 5]);
  assert.deepEqual(costRates({}, 'claude-fable-5-2'), [8, 40, 0.2, 10], 'Fable 5.2 reads at 0.025x');
  assert.deepEqual(costRates({}, 'claude-fable-5-1'), [10, 50, 0.25, 12.5]);
  assert.deepEqual(costRates({}, 'claude-opus-4-8'), [5, 25, 0.5, 6.25], 'Opus 4.8 reads at 0.1x (was counted at 0.05x)');
  assert.deepEqual(costRates({}, 'claude-sonnet-5-5'), [2, 10, 0.1, 2.5]);
  assert.deepEqual(costRates({}, 'global.anthropic.claude-haiku-4-5-v1:0'), [1, 5, 0.1, 1.25], 'cloud ids price as the bare model');
  for (const m of Object.keys(CLAUDE_PRICES)) { assert.ok(CLAUDE_CACHE_PRICES[m], `${m} has cache prices`); assert.equal(CLAUDE_CACHE_PRICES[m][1], CLAUDE_PRICES[m][0] * 1.25, `${m}: writes are 1.25x`); }
  // ai.prices: its own cache prices when given; otherwise the model's ratios (or 0.1x / 1.25x for other models)
  assert.deepEqual(costRates({ prices: { input: 8, output: 40 } }, 'claude-opus-5-5'), [8, 40, 0.4, 10]);
  assert.deepEqual(costRates({ prices: { input: 1, output: 2 } }, 'my-model'), [1, 2, 0.1, 1.25]);
  assert.deepEqual(costRates({ prices: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } }, 'my-model'), [1, 2, 0.5, 0]);
  assert.equal(costRates({}, 'my-model'), null);
  // Claude ids as clouds, gateways and snapshots spell them price as the model (review S4); an unknown one is unpriced
  const { claudeModelId, unpricedModels, longPromptFactor } = await import('../src/server/agent/providers.js');
  for (const [id, want] of [['claude-haiku-4-5-20251001', 'claude-haiku-4-5'], ['claude-sonnet-4-5@20250929', 'claude-sonnet-4-5'], ['us.anthropic.claude-opus-4-5-20251101-v1:0', 'claude-opus-4-5'], ['anthropic/claude-sonnet-5-5', 'claude-sonnet-5-5'], ['Claude-Opus-5-5', 'claude-opus-5-5'], ['claude-opus-5-5[1m]', 'claude-opus-5-5'], ['global.anthropic.claude-fable-5-2', 'claude-fable-5-2']]) assert.equal(claudeModelId(id).id, want, id);
  assert.deepEqual(costRates({}, 'claude-haiku-4-5-20251001'), [1, 5, 0.1, 1.25]);
  assert.deepEqual(costRates({}, 'claude-opus-5-5-fast'), [8, 40, 0.4, 10], 'fast mode: twice the rates');
  assert.deepEqual(costRates({}, 'claude-mythos-5-2'), [8, 40, 0.2, 10]); assert.deepEqual(costRates({}, 'claude-mythos-5'), [10, 50, 1, 12.5]);
  assert.equal(costRates({}, 'claude-mythos-preview'), null); assert.equal(costRates({}, 'claude-opus-9'), null);
  assert.equal(costRates({ prices: { input: null, output: null } }, 'gpt-x'), null, 'ai.prices left empty is not $0');
  assert.deepEqual(unpricedModels({ ai: { provider: 'anthropic', model: 'claude-opus-9' } }), ['claude-opus-9']);
  assert.deepEqual(unpricedModels({ ai: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' } }), []);
  assert.deepEqual(unpricedModels({ ai: { provider: 'openai', model: 'gpt-x', prices: { input: null, output: null } } }), ['gpt-x']);
  assert.equal(longPromptFactor('claude-haiku-5-5', 150000), 5); assert.equal(longPromptFactor('claude-haiku-5-5', 100000), 1); assert.equal(longPromptFactor('claude-opus-5-5', 900000), 1);
  {
    const srv = http.createServer(async (req, res) => { for await (const _ of req) { /* body */ } res.writeHead(200, { 'Content-Type': 'text/event-stream' }); const send = (e, d) => res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`); send('message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 0 } } }); send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }); send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }); send('content_block_stop', { type: 'content_block_stop', index: 0 }); send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 100 } }); send('message_stop', { type: 'message_stop' }); res.end(); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${srv.address().port}`;
    const unknown = await createProvider({ provider: 'anthropic' }).run({ system: 's', prompt: 'p', tools, model: 'claude-opus-9', maxTurns: 3 });
    const dated = await createProvider({ provider: 'anthropic' }).run({ system: 's', prompt: 'p', tools, model: 'claude-haiku-4-5-20251001', maxTurns: 3 });
    srv.close();
    assert.equal(unknown.error, null); assert.equal(unknown.costUsd, 0, 'an unknown Claude id counts $0 (unpriced), never Opus 5.5 rates');
    assert.ok(Math.abs(dated.costUsd - (1000 * 1 + 100 * 5) / 1e6) < 1e-12, String(dated.costUsd));
  }
  console.log('anthropic provider: cache reads and writes priced per model (Fable 5.1/5.2 0.025x, Opus/Sonnet 5.5 0.05x, others 0.1x; writes 1.25x), ai.prices.cacheRead/cacheWrite');
}
