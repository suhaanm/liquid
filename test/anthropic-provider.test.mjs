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
