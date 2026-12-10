// Models as organisations really run them: local servers that write tool calls as text or print their reasoning,
// endpoints without a system role or tool parser, streaming, Gemini's signed tool calls, small context windows,
// providers that are down (fallback), slow replies (no retry storms), Bedrock ARNs, and options a model rejects.
import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';
import { createProvider, resolveAi, aiSetupProblem, parseTextToolCalls, stripReasoning, isTransient, toolSchemaChars, resetBreakers } from '../src/server/agent/providers.js';
import { userMessage, contextBudget, fitSnapshot, systemPrompt } from '../src/server/agent/prompt.js';
import { cut, wellFormed } from '../src/shared/text.js';

let n = 0;
// (each test starts with every provider's circuit breaker closed: they share one fake endpoint)
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); resetBreakers(); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', String(e.stack || e.message).split('\n').slice(0, 5).join('\n  ')); process.exitCode = 1; } };

// A fake OpenAI-style server whose behaviour each test sets.
let handler = null; const seen = [];
const fake = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const json = body ? JSON.parse(body) : null;
  seen.push({ url: req.url, body: json, raw: body });
  const send = (code, obj, headers = {}) => { if (res.writableEnded) return; res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
  await handler(json, send, res, req);
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${fake.address().port}/v1`;
const reply = (msg, finish = 'stop', usage = { prompt_tokens: 10, completion_tokens: 5 }) => ({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', ...msg }, finish_reason: finish }], usage });
const tools = (log) => [
  { name: 'submit_change', description: 'Submit', shape: { title: z.string(), css: z.string().optional() }, handler: async (a) => { log.push(['submit', a]); return 'Passed every check.'; } },
  { name: 'inspect_page', description: 'Inspect', shape: { selector: z.string() }, handler: async (a) => { log.push(['inspect', a.selector]); return '<table>…</table>'; } },
];
const provider = (extra = {}) => createProvider({ provider: 'custom', baseUrl: BASE, model: 'local-model', ...extra });
const run = (p, log, extra = {}) => p.run({ system: 'You are Liquid.', prompt: 'make it red', tools: tools(log), model: 'local-model', ...extra });

await t('text tool calls (Hermes/Qwen tags, Llama function tags, Mistral, fenced and bare JSON) are parsed and run', async () => {
  const names = ['submit_change', 'inspect_page'];
  assert.deepEqual(parseTextToolCalls('<tool_call>\n{"name": "inspect_page", "arguments": {"selector": "table"}}\n</tool_call>', names), [{ name: 'inspect_page', arguments: { selector: 'table' } }]);
  assert.deepEqual(parseTextToolCalls('<function=inspect_page>{"selector": "h1"}</function>', names), [{ name: 'inspect_page', arguments: { selector: 'h1' } }]);
  assert.deepEqual(parseTextToolCalls('[TOOL_CALLS] [{"name": "submit_change", "arguments": {"title": "Red"}}]', names), [{ name: 'submit_change', arguments: { title: 'Red' } }]);
  assert.deepEqual(parseTextToolCalls('Sure:\n```json\n{"name":"submit_change","parameters":{"title":"A {b}"}}\n```', names), [{ name: 'submit_change', arguments: { title: 'A {b}' } }]);
  assert.deepEqual(parseTextToolCalls('{"function": {"name": "inspect_page", "arguments": "{\\"selector\\": \\"p\\"}"}}', names), [{ name: 'inspect_page', arguments: { selector: 'p' } }]);
  assert.equal(parseTextToolCalls('{"name": "rm_rf", "arguments": {}}', names), null, 'only Liquid\'s tools');
  assert.equal(parseTextToolCalls('The total is {about} 5.', names), null);
  // end to end: no tool_calls field at all, results go back as text, the run submits
  seen.length = 0; const log = [];
  const script = [
    reply({ content: '<tool_call>{"name": "inspect_page", "arguments": {"selector": "table"}}</tool_call>' }),
    reply({ content: '```json\n{"name": "submit_change", "arguments": {"title": "Red rows"}}\n```' }),
    reply({ content: 'Done: the rows are red.' }),
  ];
  handler = (body, send) => send(200, script.shift());
  const r = await run(provider(), log);
  assert.equal(r.error, null); assert.equal(r.finalText, 'Done: the rows are red.');
  assert.deepEqual(log, [['inspect', 'table'], ['submit', { title: 'Red rows' }]]);
  const second = seen[1].body.messages;
  assert.equal(second[second.length - 1].role, 'user'); assert.match(second[second.length - 1].content, /<tool_response name="inspect_page">\n<table>/);
  assert.ok(!second.some((m) => m.role === 'tool'), 'no tool-role messages for a model without a tool protocol');
});

await t('inline reasoning (<think>) never reaches the person; cut-off and empty replies are retried, then explained', async () => {
  assert.equal(stripReasoning('<think>\nThe system prompt says…</think>\n\nYou already have this.'), 'You already have this.');
  assert.equal(stripReasoning('reasoning without an opening tag</think>Answer'), 'Answer');
  assert.equal(stripReasoning('<think>still thinking when the output limit hit'), '');
  const log = [];
  let script = [reply({ content: '<think>Let me look. The person wants red.</think>You already have red rows.' })];
  handler = (b, send) => send(200, script.shift());
  let r = await run(provider(), log);
  assert.equal(r.finalText, 'You already have red rows.');
  // cut off with no call: nudged, then the call comes through
  seen.length = 0;
  script = [reply({ content: '<tool_call>{"name": "submit_change", "argu' }, 'length'), reply({ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'submit_change', arguments: '{"title":"Red"}' } }] }, 'tool_calls'), reply({ content: 'Done.' })];
  r = await run(provider(), log);
  assert.equal(r.error, null); assert.equal(r.finalText, 'Done.');
  assert.match(seen[1].body.messages.at(-1).content, /cut off at the output limit/);
  // empty after the work is done: how some models stop, not an error
  script = [reply({ tool_calls: [{ id: 'c2', type: 'function', function: { name: 'submit_change', arguments: '{"title":"Red"}' } }] }, 'tool_calls'), reply({ content: '' })];
  r = await run(provider(), log);
  assert.equal(r.error, null);
  // always empty: a clear error instead of "finished without proposing a change"
  script = [reply({ content: '' }), reply({ content: '' }), reply({ content: '' })];
  r = await run(provider(), log);
  assert.match(r.error, /empty reply/);
  // always cut off
  script = [reply({ content: 'Partial' }, 'length'), reply({ content: 'Partial' }, 'length'), reply({ content: 'Partial' }, 'length')];
  r = await run(provider(), log);
  assert.match(r.error, /output limit/);
});

await t('Gemini thought signatures and reasoning_content are echoed back with the tool call', async () => {
  seen.length = 0; const log = [];
  const script = [
    reply({ content: null, reasoning_content: 'I should inspect first.', tool_calls: [{ id: 'g1', type: 'function', function: { name: 'inspect_page', arguments: '{"selector":"table"}' }, extra_content: { google: { thought_signature: 'sig-abc' } } }] }, 'tool_calls'),
    reply({ content: 'ok' }),
  ];
  handler = (b, send) => send(200, script.shift());
  const r = await run(provider(), log);
  assert.equal(r.error, null);
  const echoed = seen[1].body.messages.find((m) => m.role === 'assistant');
  assert.equal(echoed.tool_calls[0].extra_content.google.thought_signature, 'sig-abc');
  assert.equal(echoed.reasoning_content, 'I should inspect first.');
});

await t('endpoints without a system role, legacy function_call replies, and a configurable max-tokens field', async () => {
  seen.length = 0; const log = [];
  const script = [reply({ content: null, function_call: { name: 'submit_change', arguments: '{"title":"Red"}' } }, 'function_call'), reply({ content: 'Done.' })];
  handler = (b, send) => { if (b.messages.some((m) => m.role === 'system')) return send(400, { error: { message: 'System role not supported' } }); send(200, script.shift()); };
  const r = await run(provider({ systemRole: 'user', maxTokens: 900, maxTokensParam: 'max_completion_tokens' }), log);
  assert.equal(r.error, null); assert.deepEqual(log, [['submit', { title: 'Red' }]]);
  assert.match(seen[0].body.messages[0].content, /^You are Liquid\.[\s\S]*make it red$/);
  assert.equal(seen[0].body.max_completion_tokens, 900); assert.equal(seen[0].body.max_tokens, undefined);
});

await t('streaming: content and tool-call deltas are assembled, usage counted; an endpoint that refuses streams falls back', async () => {
  seen.length = 0; const log = [];
  const sse = (res, chunks) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`); res.end('data: [DONE]\n\n'); };
  let turn = 0;
  handler = (b, send, res) => {
    assert.equal(b.stream, true); assert.deepEqual(b.stream_options, { include_usage: true });
    if (turn++ === 0) return sse(res, [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 's1', type: 'function', function: { name: 'submit_change', arguments: '' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"title":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Streamed"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
    ]);
    sse(res, [{ choices: [{ index: 0, delta: { content: 'Do' } }] }, { choices: [{ index: 0, delta: { content: 'ne.' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 120, completion_tokens: 2 } }]);
  };
  let r = await run(provider({ stream: true }), log);
  assert.equal(r.error, null); assert.equal(r.finalText, 'Done.'); assert.deepEqual(log, [['submit', { title: 'Streamed' }]]);
  assert.deepEqual(r.usage, { input: 220, output: 22 });
  // refuses stream_options: plain requests from then on
  seen.length = 0;
  handler = (b, send) => (b.stream ? send(400, { error: { message: 'Unrecognized request argument: stream_options' } }) : send(200, reply({ content: 'plain' })));
  r = await run(provider({ stream: true }), []);
  assert.equal(r.finalText, 'plain'); assert.equal(seen.length, 2); assert.equal(seen[1].body.stream, undefined);
  // a stream that stalls is cut by the idle limit (and retried once), not after ten minutes
  seen.length = 0;
  let closed = 0;
  handler = (b, send, res, req) => { res.on('close', () => closed++); res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hm' } }] })}\n\n`); };
  const t0 = Date.now();
  r = await run(provider({ stream: true, streamIdleMs: 300 }), []);
  assert.match(r.error, /no data from the model/); assert.ok(Date.now() - t0 < 5000); assert.equal(seen.length, 2);
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(closed, 2, 'each stalled stream is closed upstream, not left generating behind the retry');
});

await t('slow replies are not multiplied: a whole-request timeout and a gateway 504 are each retried once', async () => {
  seen.length = 0;
  handler = () => {}; // never answers
  let r = await run(provider({ requestTimeoutMs: 300 }), []);
  assert.match(r.error, /timed out/); assert.equal(seen.length, 2, 'one retry, not four'); assert.equal(r.retried, true);
  seen.length = 0;
  handler = (b, send) => send(504, { error: { message: 'Gateway Timeout' } });
  r = await run(provider(), []);
  assert.match(r.error, /504/); assert.equal(seen.length, 2);
});

await t('a provider that is down hands over to the fallback (connection refused, unknown host)', async () => {
  assert.ok(isTransient('Could not reach Ollama at http://localhost:1: ECONNREFUSED'));
  assert.ok(isTransient('Connection error.')); assert.ok(isTransient('fetch failed'));
  handler = (b, send) => send(200, reply({ content: 'from the fallback' }));
  const p = createProvider({ provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', fallback: { provider: 'custom', baseUrl: BASE, model: 'local-model' } });
  const r = await run(p, []);
  assert.equal(r.finalText, 'from the fallback'); assert.equal(r.fellBack, 'custom');
});

await t('context overflows: older output is dropped every time, then the snapshot shortens; llama.cpp, Gemini and Groq wordings count', async () => {
  const snapshot = '<div>' + 'x'.repeat(40000) + '</div>';
  const prompt = userMessage({ prompt: 'make it red', context: { url: 'http://app/x', snapshot } });
  for (const msg of ['the request exceeds the available context size, try increasing it', 'The input token count exceeds the maximum number of tokens allowed', 'Please reduce your message size and try again']) {
    seen.length = 0; let calls = 0;
    handler = (b, send) => { calls++; const size = JSON.stringify(b.messages).length; if (size > 25000) return send(calls === 1 && /reduce/.test(msg) ? 413 : 400, { error: { message: msg } }); send(200, reply({ content: 'fits now' })); };
    const r = await createProvider({ provider: 'custom', baseUrl: BASE, model: 'm' }).run({ system: 's', prompt, tools: tools([]), model: 'm' });
    assert.equal(r.finalText, 'fits now', msg);
    assert.match(seen.at(-1).body.messages[1].content, /snapshot shortened to fit/);
  }
  // nothing left to shorten: a clear message naming the setting
  handler = (b, send) => send(400, { error: { message: 'maximum context length is 2048 tokens' } });
  const r = await createProvider({ provider: 'ollama', model: 'qwen3', baseUrl: BASE }).run({ system: 's', prompt: 'tiny', tools: tools([]), model: 'qwen3' });
  assert.match(r.error, /context window/); assert.match(r.error, /OLLAMA_CONTEXT_LENGTH/);
});

await t('budgets from ai.contextTokens: page context sized to the model, too-small windows refused with the size needed', async () => {
  const sys = systemPrompt({});
  const fixed = sys.length + toolSchemaChars(tools([]));
  assert.deepEqual(contextBudget({}, fixed).snapshot, 45000, 'no window: defaults');
  const b32 = contextBudget({ contextTokens: 32768 }, fixed);
  assert.ok(b32.snapshot > 10000 && b32.snapshot < 45000, JSON.stringify(b32)); assert.ok(b32.toolChars >= 2000 && b32.historyChars < 600000);
  const b16 = contextBudget({ contextTokens: 16384 }, fixed);
  assert.ok(!b16.tooSmall && b16.snapshot < b32.snapshot);
  const tiny = contextBudget({ contextTokens: 4096 }, fixed);
  assert.equal(tiny.tooSmall, true); assert.ok(tiny.needTokens > 4096);
  const msg = userMessage({ prompt: 'p', context: { snapshot: 'y'.repeat(100000), endpoints: Array.from({ length: 40 }, (_, i) => ({ method: 'GET', path: `/api/${i}`, status: 200 })) }, budget: b16 });
  assert.ok(msg.length < b16.snapshot + 20000, `${msg.length}`);
});

await t('big pages: the part around the element the person picked survives the cut', async () => {
  const snap = `<header>${'h'.repeat(5000)}</header>\n<nav>${'n'.repeat(60000)}</nav>\n<main><table data-l-picked><th>Invoice total</th></table></main>\n<footer>${'f'.repeat(20000)}</footer>`;
  const fitted = fitSnapshot(snap, 20000);
  assert.ok(fitted.length < 21000); assert.match(fitted, /Invoice total/); assert.match(fitted, /^<header>/); assert.match(fitted, /left out here to fit/);
});

await t('the agent is told the person\'s languages and to answer in them', async () => {
  assert.match(systemPrompt({}), /in the language of their request/);
  const m = userMessage({ prompt: 'Zeilen rot färben', context: { language: 'en', languages: ['de-DE', 'de', 'en'] } });
  assert.match(m, /page-language="en"/); assert.match(m, /browser-languages="de-DE, de, en"/);
});

await t('half emoji and NUL characters never reach a provider; cuts never split an emoji', async () => {
  assert.equal(cut('ab😀cd', 3), 'ab'); assert.equal(wellFormed('a\ud83d\u0000'), 'a��');
  seen.length = 0;
  handler = (b, send) => send(200, reply({ content: 'ok' }));
  await provider().run({ system: 'sys \ud83d', prompt: `page ${'👏'.repeat(3)}\ud83d…\u0000`, tools: tools([]), model: 'local-model' });
  assert.ok(!/\\ud83d(?!\\ude)/i.test(seen[0].raw), 'no lone surrogate escapes in the request body');
  assert.ok(!seen[0].raw.includes('\\u0000'));
  // the page context is cut on whole characters
  const m = userMessage({ prompt: '😀'.repeat(5000), context: {} });
  assert.equal(wellFormed(m), m);
});

await t('model ids: Bedrock ARNs are kept, a Claude id is never sent to OpenRouter, Liquid\'s default is for Claude only', async () => {
  const arn = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123';
  assert.equal(resolveAi({ provider: 'bedrock', model: arn }).model, arn);
  assert.equal(resolveAi({ provider: 'bedrock', model: 'arn:aws:bedrock:us-east-1:1:provisioned-model/xyz' }).model, 'arn:aws:bedrock:us-east-1:1:provisioned-model/xyz');
  assert.equal(resolveAi({ provider: 'bedrock', model: 'gpt-4o' }).model, 'global.anthropic.claude-opus-5-5', 'a leftover id from another provider is replaced');
  assert.equal(resolveAi({ provider: 'openrouter', apiKey: 'k', model: 'claude-opus-5-5' }).model, '');
  assert.match(aiSetupProblem({ provider: 'openrouter', apiKey: 'k' }), /Choose a model/);
  assert.equal(resolveAi({ provider: 'anthropic', apiKey: 'k' }).model, 'claude-opus-5-5');
  assert.equal(resolveAi({ provider: 'custom', baseUrl: BASE, model: 'claude-opus-5-5' }).model, 'claude-opus-5-5', 'a gateway may name Claude this way');
});

await t('Anthropic: effort and eager tool streaming are dropped when a model or gateway rejects them', async () => {
  const bodies = [];
  const anth = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c; const b = JSON.parse(body); bodies.push(b);
    const err = (m) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: m } })); };
    if (b.tools.some((x) => x.eager_input_streaming)) return err('tools.0.eager_input_streaming: Extra inputs are not permitted');
    if (b.output_config) return err('This model does not support the effort parameter.');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    ev('message_stop', {}); res.end();
  });
  await new Promise((r) => anth.listen(0, '127.0.0.1', r));
  try {
    const p = createProvider({ provider: 'anthropic-compatible', baseUrl: `http://127.0.0.1:${anth.address().port}`, apiKey: 'k', model: 'claude-haiku-4-5', eagerInputStreaming: true });
    const r = await p.run({ system: 's', prompt: 'p', tools: tools([]), model: 'claude-haiku-4-5', effort: 'medium' });
    assert.equal(r.error, null); assert.equal(r.finalText, 'ok');
    assert.equal(bodies.length, 3); assert.equal(bodies[2].output_config, undefined); assert.ok(!bodies[2].tools.some((x) => x.eager_input_streaming));
    // a gateway (base URL) gets no eager streaming unless asked, and "none" sends no effort
    bodies.length = 0;
    const p2 = createProvider({ provider: 'anthropic-compatible', baseUrl: `http://127.0.0.1:${anth.address().port}`, apiKey: 'k', model: 'claude-haiku-4-5' });
    await p2.run({ system: 's', prompt: 'p', tools: tools([]), model: 'claude-haiku-4-5', effort: 'none' });
    assert.equal(bodies.length, 1);
  } finally { anth.close(); }
});

await t('a hostile or broken endpoint can\'t stall the server: absurd stream indexes, huge or pathological replies', async () => {
  const sse = (res, chunks) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`); res.end('data: [DONE]\n\n'); };
  handler = (b, send, res) => sse(res, [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 4294967294, id: 'x', type: 'function', function: { name: 'inspect_page', arguments: '{}' } }] }, finish_reason: 'stop' }] }]);
  let t0 = Date.now();
  let r = await run(provider({ stream: true }), []);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  handler = (b, send) => send(200, reply({ content: '[TOOL_CALLS]{'.repeat(40000) + '<think>'.repeat(20000) }));
  t0 = Date.now(); r = await run(provider(), []);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  // a long stretch with no newline, streamed in small chunks, is parsed in linear time
  handler = (b, send, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); for (let i = 0; i < 3000; i++) res.write('x'.repeat(1024)); res.end(`\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'fine' }, finish_reason: 'stop' }] })}\n\n`); };
  t0 = Date.now(); r = await run(provider({ stream: true }), []);
  assert.equal(r.finalText, 'fine'); assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  handler = (b, send, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(reply({ content: 'x'.repeat(9e6) }))); };
  r = await run(provider(), []);
  assert.match(r.error, /larger than 8 MB/);
});

fake.close();
console.log(`models: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
