// Model providers. All take the same tool list and return { finalText, costUsd, turns, error, usage }.
//  - agent-sdk: Claude Agent SDK (the Claude Code sign-in on the server machine; for local use)
//  - anthropic: Claude through the Messages API with an API key (for deployed servers)
//  - openai engine: any model behind an OpenAI-style chat-completions API with tool calling: OpenAI,
//    Google Gemini, OpenRouter, Mistral, Groq, DeepSeek, xAI, Together, Ollama, LM Studio or a custom URL
//  - mock: a scripted function, for tests and offline demos
import { z } from 'zod';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { stepFor } from './tools.js';
import { VERSION } from '../../version.js';
import { wellFormed } from '../../shared/text.js';
import crypto from 'node:crypto';
import { processMetric } from '../metrics.js';

export { wellFormed };

const CLIENT_APP = `useliquid/${VERSION}`;

async function callTool(t, args, onStep) {
  const step = stepFor(t.name, args);
  if (step) onStep(step);
  const parsed = z.object(t.shape).safeParse(args ?? {});
  if (!parsed.success) return { text: `Invalid input for ${t.name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`, isError: true };
  try { return { text: String(await t.handler(parsed.data)) }; }
  catch (e) { return { text: `Error: ${e && e.message ? e.message : String(e)}`, isError: true }; }
}

function agentSdkProvider(cfg) {
  let sdk = null;
  return {
    name: 'agent-sdk',
    async run({ system, prompt, tools, model, effort, maxTurns = 40, signal, onStep = () => {}, onDebug = () => {}, breaker = null }) {
      sdk ||= await import('@anthropic-ai/claude-agent-sdk');
      const { query, tool, createSdkMcpServer } = sdk;
      const sdkTools = tools.map((t) => tool(t.name, t.description, t.shape, async (args) => {
        const r = await callTool(t, args, onStep);
        return { content: [{ type: 'text', text: wellFormed(r.text) }], ...(r.isError ? { isError: true } : {}) };
      }));
      const server = createSdkMcpServer({ name: 'liquid', version: VERSION, tools: sdkTools, alwaysLoad: true });
      const allowed = tools.map((t) => `mcp__liquid__${t.name}`);
      // An empty working directory: the agent's only file access is through Liquid's gated code tools.
      const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-agent-'));
      const abortController = new AbortController();
      const onAbort = () => abortController.abort();
      if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      let finalText = ''; let costUsd = 0; let turns = 0; let error = null; const usage = { input: 0, output: 0 };
      try {
        const q = query({
          prompt: wellFormed(prompt),
          options: {
            model, effort: effortOf(effort) || undefined, systemPrompt: wellFormed(system), cwd: workdir, tools: [], mcpServers: { liquid: server }, allowedTools: allowed,
            maxTurns, persistSession: false, settingSources: [], abortController,
            ...(claudeExecutable() ? { pathToClaudeCodeExecutable: claudeExecutable() } : {}),
            env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP },
            stderr: (d) => onDebug(String(d)),
          },
        });
        for await (const m of q) {
          if (m.type === 'assistant') {
            for (const b of m.message.content || []) if (b.type === 'text' && b.text.trim()) finalText = b.text.trim();
            if (m.error) error = humanSdkError(m.error); else if (breaker) breaker.ok();
          } else if (m.type === 'result') {
            costUsd = m.total_cost_usd || 0; turns = m.num_turns || 0;
            if (m.usage) { usage.input = (m.usage.input_tokens || 0) + (m.usage.cache_read_input_tokens || 0) + (m.usage.cache_creation_input_tokens || 0); usage.output = m.usage.output_tokens || 0; }
            if (m.subtype === 'success') { if (m.result && String(m.result).trim()) finalText = String(m.result).trim(); }
            else error = error || (m.subtype === 'error_max_turns' ? 'The agent ran out of turns.' : `${m.subtype}${m.errors && m.errors.length ? `: ${m.errors.join('; ')}` : ''}`);
          }
        }
      } catch (e) {
        if (abortController.signal.aborted) error = 'cancelled';
        else error = humanSdkError(e && e.message ? e.message : String(e));
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
        fs.rm(workdir, { recursive: true, force: true }, () => {});
      }
      return { finalText, costUsd, turns, error, usage, transient: isTransient(error) };
    },
  };
}

// Errors worth retrying (or handing to the fallback provider): the service is busy, still starting, unreachable or
// the network blipped.
export function isTransient(error) {
  if (!error || error === 'cancelled') return false;
  return /still loading|loading model|overloaded|rate.?limit|\b(429|500|502|503|504|524|529)\b|ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|UND_ERR|socket hang up|could not reach|connection error|fetch failed|temporarily|try again|timed? ?out/i.test(String(error));
}

// ---------- text from models that don't follow the protocol exactly ----------
// Lone UTF-16 surrogates (half an emoji, cut by a careless slice anywhere upstream) make providers reject the whole
// request body; NUL characters break some gateways. Everything sent is made well formed first.
export function wellFormedDeep(v) {
  if (typeof v === 'string') return wellFormed(v);
  if (Array.isArray(v)) return v.map(wellFormedDeep);
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = wellFormedDeep(x); return o; }
  return v;
}
// Reasoning that some models (DeepSeek-R1 distills, QwQ, Qwen3 without a reasoning parser) print inline.
// (One pass with indexOf, linear in the reply's length: a reply full of tags can't stall the server.)
export function stripReasoning(text) {
  let t = String(text || '');
  let lower = t.toLowerCase();
  const opens = ['<think>', '<thinking>', '<reasoning>'];
  // each tag's next position is remembered, so the text is scanned once per tag overall (no rescans to the end)
  let pos = {};
  const nextOpen = (from) => {
    let best = -1; let tag = null;
    for (const o of opens) {
      if (pos[o] === undefined || (pos[o] >= 0 && pos[o] < from)) pos[o] = lower.indexOf(o, from);
      const k = pos[o];
      if (k >= 0 && (best < 0 || k < best)) { best = k; tag = o; }
    }
    return [best, tag];
  };
  // the opening tag was in the prompt template: everything up to a closing tag that comes before any opening one is reasoning
  const firstClose = lower.search(/<\/(think|thinking|reasoning)>/);
  if (firstClose >= 0 && (nextOpen(0)[0] < 0 || firstClose < nextOpen(0)[0])) { t = t.slice(t.indexOf('>', firstClose) + 1); lower = t.toLowerCase(); pos = {}; }
  let out = ''; let i = 0;
  for (;;) {
    const [k, tag] = nextOpen(i);
    if (k < 0) { out += t.slice(i); break; }
    out += t.slice(i, k);
    const closeTag = `</${tag.slice(1)}`;
    const end = lower.indexOf(closeTag, k + tag.length);
    if (end < 0) break; // cut off while still reasoning: the rest is reasoning
    i = end + closeTag.length;
  }
  return out.trim();
}
const MAX_CALL_CHARS = 200000; // one tool call's JSON (a whole change, CSS and JS included, fits well within this)
function jsonAt(s, from) {
  const open = s[from]; const close = open === '{' ? '}' : ']';
  let depth = 0; let inStr = false; let esc = false;
  for (let i = from, end = Math.min(s.length, from + MAX_CALL_CHARS); i < end; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') { depth--; if (depth === 0) { if (ch !== close) return null; try { return { value: JSON.parse(s.slice(from, i + 1)), end: i + 1 }; } catch (_) { return null; } } }
  }
  return null;
}
// Tool calls a model wrote as text instead of using the protocol: Hermes/Qwen <tool_call>{…}</tool_call>, Llama
// <function=name>{…}</function>, Mistral [TOOL_CALLS] [...], a fenced or bare JSON object or array. Only calls that
// name one of Liquid's tools count. Returns [{ name, arguments }] or null.
export function parseTextToolCalls(text, toolNames) {
  // bounded work whatever the reply: a reply is read up to 1 MB, and at most 20 candidate calls are tried
  const s = String(text || '').slice(0, 1000000);
  if (!s.includes('{')) return null;
  let tries = 0;
  const known = new Set(toolNames);
  const asCall = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const f = v.function && typeof v.function === 'object' ? v.function : v;
    const name = f.name || f.tool || f.tool_name || v.recipient_name;
    if (typeof name !== 'string' || !known.has(name.replace(/^functions\./, ''))) return null;
    let args = f.arguments ?? f.parameters ?? f.args ?? f.input ?? f.tool_input ?? {};
    if (typeof args === 'string') { try { args = args.trim() ? JSON.parse(args) : {}; } catch (_) { return null; } }
    return { name: name.replace(/^functions\./, ''), arguments: args && typeof args === 'object' ? args : {} };
  };
  const collect = (v) => (Array.isArray(v) ? v.map(asCall) : [asCall(v)]).filter(Boolean);
  const calls = [];
  // <function=name>{…}</function>
  for (const m of s.matchAll(/<function=([\w.-]+)>/g)) {
    if (++tries > 20) break;
    const at = s.indexOf('{', m.index); const j = at >= 0 ? jsonAt(s, at) : null;
    if (j && known.has(m[1])) calls.push({ name: m[1], arguments: j.value });
  }
  if (calls.length) return calls;
  // tagged blocks, [TOOL_CALLS] and fenced code
  for (const m of s.matchAll(/<tool_call>|<\|tool_call\|>|<\|python_tag\|>|\[TOOL_CALLS\]|```(?:json|tool_call|tool)?\s*/gi)) {
    if (++tries > 20) break;
    let at = m.index + m[0].length; while (at < s.length && /\s/.test(s[at])) at++;
    if (s[at] !== '{' && s[at] !== '[') continue;
    const j = jsonAt(s, at); if (j) calls.push(...collect(j.value));
  }
  if (calls.length) return calls;
  // the whole reply is JSON
  const t = s.trim();
  if (t[0] === '{' || t[0] === '[') { const j = jsonAt(t, 0); if (j && !t.slice(j.end).trim()) calls.push(...collect(j.value)); }
  return calls.length ? calls : null;
}
// The reply mentions a tool next to something JSON-like, but no call could be read from it.
const looksLikeBrokenCall = (text, toolNames) => /[{[]/.test(text) && toolNames.some((n) => text.includes(n));

function humanSdkError(e) {
  const s = String(e);
  if (/authentication_failed|not logged in|login|401/i.test(s)) return 'Liquid could not sign in to Claude Code on this machine. Choose an AI provider and add its API key in the dashboard (Settings → AI provider), or run `claude` once here and log in.';
  if (/rate_limit|429/i.test(s)) return 'Claude is rate-limited right now. Try again in a minute.';
  if (/overloaded|529/i.test(s)) return 'Claude is overloaded right now. Try again shortly.';
  if (/ENOENT|spawn/i.test(s)) return 'Claude Code is not available on this server. Choose an AI provider and add its API key in the dashboard (Settings → AI provider).';
  return s.slice(0, 500);
}

// Claude list prices per million tokens [input, output] (first-party API rates), for cost tracking.
// Other providers' prices are entered in Settings; without them Liquid tracks tokens only.
// (Claude Mythos is priced as the Fable of the same version. Opus 4.5 and Sonnet 4.5, deprecated and on Amazon Bedrock
// only, at their published list prices. A Claude model not listed here is unpriced, like any other model: its
// requests count $0 and Liquid says the budgets aren't enforced, until ai.prices gives its prices.)
export const CLAUDE_PRICES = {
  'claude-fable-5-2': [8, 40], 'claude-fable-5-1': [10, 50], 'claude-fable-5': [10, 50],
  'claude-mythos-5-2': [8, 40], 'claude-mythos-5-1': [10, 50], 'claude-mythos-5': [10, 50],
  'claude-opus-5-5': [4, 20], 'claude-opus-5': [5, 25], 'claude-opus-4-8': [5, 25], 'claude-opus-4-7': [5, 25], 'claude-opus-4-6': [5, 25], 'claude-opus-4-5': [5, 25],
  'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10], 'claude-sonnet-4-6': [3, 15], 'claude-sonnet-4-5': [3, 15],
  'claude-haiku-5-5': [0.1, 0.5], 'claude-haiku-4-5': [1, 5],
};
// Prompt-cache prices per million tokens [read, write] (first-party rates; Liquid's cache entries use the default
// 5-minute lifetime). Writes are 1.25x the input price on every model; reads are 0.1x, except Claude Opus 5.5 and
// Sonnet 5.5 (0.05x) and Claude Fable 5.1 and 5.2 (0.025x).
export const CLAUDE_CACHE_PRICES = {
  'claude-fable-5-2': [0.2, 10], 'claude-fable-5-1': [0.25, 12.5], 'claude-fable-5': [1, 12.5],
  'claude-mythos-5-2': [0.2, 10], 'claude-mythos-5-1': [0.25, 12.5], 'claude-mythos-5': [1, 12.5],
  'claude-opus-5-5': [0.2, 5], 'claude-opus-5': [0.5, 6.25], 'claude-opus-4-8': [0.5, 6.25], 'claude-opus-4-7': [0.5, 6.25], 'claude-opus-4-6': [0.5, 6.25], 'claude-opus-4-5': [0.5, 6.25],
  'claude-sonnet-5-5': [0.1, 2.5], 'claude-sonnet-5': [0.2, 2.5], 'claude-sonnet-4-6': [0.3, 3.75], 'claude-sonnet-4-5': [0.3, 3.75],
  'claude-haiku-5-5': [0.01, 0.125], 'claude-haiku-4-5': [0.1, 1.25],
};
export const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
// The Claude model an id names, as the price table spells it: { id, fast } or null. Lower case; region and provider
// prefixes go (us.anthropic.claude-…, global.anthropic.…, anthropic/…, models/…), and so do a Vertex "@20250929", a
// dated snapshot's "-20251001", Bedrock's "-v1:0", a context suffix like "[1m]", and "-fast" (Foundry's fast-mode
// deployments: fast mode costs twice the standard rates).
export function claudeModelId(model) {
  let m = String(model || '').trim().toLowerCase();
  const at = m.indexOf('claude-');
  if (at < 0) return null;
  m = m.slice(at).replace(/\[[^\]]*\]$/, '').replace(/@\d{8}$/, '').replace(/:\d+$/, '').replace(/-v\d+$/, '');
  const fast = /-fast$/.test(m);
  if (fast) m = m.slice(0, -5);
  m = m.replace(/-\d{8}$/, '');
  return { id: m, fast };
}
// A Claude model's list rates [input, output, cache read, cache write] per million tokens, or null when it isn't in the
// table (an unknown Claude id is unpriced: never charged as some other model).
export function claudeRates(model) {
  const c = claudeModelId(model);
  const p = c && CLAUDE_PRICES[c.id]; const k = c && CLAUDE_CACHE_PRICES[c.id];
  if (!p || !k) return null;
  const f = c.fast ? 2 : 1;
  return [p[0] * f, p[1] * f, k[0] * f, k[1] * f];
}
// Models whose list price is higher for long prompts: over `over` tokens in one call (the cached part included), every
// rate is `factor` times the table's (Claude Haiku 5.5: $0.50 / $2.50 above 100K tokens). Not with your own ai.prices.
export const CLAUDE_LONG_PROMPT = { 'claude-haiku-5-5': { over: 100000, factor: 5 } };
export function longPromptFactor(model, promptTokens) {
  const c = claudeModelId(model); const l = c && CLAUDE_LONG_PROMPT[c.id];
  return l && promptTokens > l.over ? l.factor : 1;
}
// a price in ai.prices: a number (or a number as text) of 0 or more; null and '' mean not set
const givenPrice = (v) => v != null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 0;
// [input, output] per million: ai.prices when it gives both, else the Claude table, else null (unpriced). ai.prices
// with an input or output left empty (null, '') is not a price of $0.
function pricesFor(cfg, model) {
  if (cfg.prices && givenPrice(cfg.prices.input) && givenPrice(cfg.prices.output)) return [Number(cfg.prices.input), Number(cfg.prices.output)];
  const listed = claudeRates(model);
  return listed ? listed.slice(0, 2) : null;
}
// What one request's tokens cost, per million: [input, output, cache read, cache write]. With ai.prices: its input and
// output, and its cacheRead / cacheWrite when set; otherwise the cache prices keep the model's own ratios to its input
// price (Claude models: the table above; any other model: 0.1x and 1.25x). null when the model can't be priced.
export function costRates(cfg = {}, model) {
  const listed = claudeRates(model);
  const own = !!(cfg.prices && givenPrice(cfg.prices.input) && givenPrice(cfg.prices.output));
  if (!own) return listed;
  const [pin, pout] = [Number(cfg.prices.input), Number(cfg.prices.output)];
  const ratio = (i) => (listed ? listed[2 + i] / listed[0] : [0.1, 1.25][i]);
  const rate = (i, key) => (givenPrice(cfg.prices[key]) ? Number(cfg.prices[key]) : pin * ratio(i));
  return [pin, pout, rate(0, 'cacheRead'), rate(1, 'cacheWrite')];
}

// Models Liquid can't price (no ai.prices, not a Claude model it knows): requests with them cost $0 in its books, so the
// daily budgets and the per-request cost cap do nothing for them. For a whole configuration (its ai, each project's
// and the fallbacks) or one project's. Claude Code (the agent SDK) reports its own cost, so it never counts.
export function unpricedModels(cfg = {}) {
  const ais = [];
  const add = (ai) => { if (!ai) return; ais.push(ai); if (ai.fallback && ai.fallback.provider) ais.push({ ...ai.fallback, fallback: undefined }); };
  add(cfg.ai || null);
  for (const p of Object.values(cfg.projects || {})) if (p && p.ai) add({ ...(cfg.ai || {}), ...p.ai });
  const out = new Set();
  for (const ai of ais) {
    let r; try { r = resolveAi(ai); } catch (_) { continue; }
    const preset = presetFor(r.provider);
    if (r.provider === 'mock' || !preset || preset.engine === 'agent-sdk' || !r.model) continue;
    if (!pricesFor({ prices: ai.prices || r.prices }, r.model)) out.add(r.model);
  }
  return Array.from(out);
}
export const unpricedWarning = (models) => (models.length ? `AI budgets are not enforced: Liquid has no prices for model${models.length > 1 ? 's' : ''} ${models.map((m) => `"${m}"`).join(', ')}. Enter them in Settings → AI provider → Advanced and limits (ai.prices).` : null);

// Claude through Anthropic's API, a gateway that speaks it (baseUrl, headers), or a cloud: Amazon Bedrock, Google
// Vertex AI, Microsoft Foundry or Claude Platform on AWS. The cloud clients are separate packages, loaded only when
// chosen (the Docker image includes them; elsewhere `npm install` the one you use).
const CLOUD_SDK = {
  bedrock: { pkg: '@anthropic-ai/bedrock-sdk', name: 'AnthropicBedrock', opts: (c) => ({ ...(c.region ? { awsRegion: c.region } : {}) }) },
  vertex: { pkg: '@anthropic-ai/vertex-sdk', name: 'AnthropicVertex', opts: (c) => ({ ...(c.region ? { region: c.region } : {}), ...(c.projectId ? { projectId: c.projectId } : {}) }) },
  foundry: { pkg: '@anthropic-ai/foundry-sdk', name: 'AnthropicFoundry', opts: (c) => ({ ...(c.apiKey ? { apiKey: c.apiKey } : {}), ...(c.resource ? { resource: c.resource } : {}) }) },
  aws: { pkg: '@anthropic-ai/aws-sdk', name: 'default', opts: () => ({}) },
};
// Every chunk of a reply counts as activity for the stall watchdog, keep-alive pings included (the SDK drops ping
// events, so a long silent stretch before the first token on a huge context would otherwise look like a stall).
// A call passes its callback as fetchOptions.liquidActivity; the SDK spreads fetchOptions into fetch's init.
export async function activityFetch(url, init = {}) {
  const { liquidActivity, ...rest } = init || {};
  const res = await fetch(url, rest);
  if (typeof liquidActivity !== 'function' || !res.body) return res;
  const touch = () => { try { liquidActivity(); } catch (_) {} };
  touch();
  const body = res.body.pipeThrough(new TransformStream({ transform(chunk, c) { touch(); c.enqueue(chunk); } }));
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
export async function anthropicClient(cfg) {
  const preset = presetFor(cfg.provider) || {};
  // (with a fallback provider the first gets one retry at most: the fallback is the better retry)
  const common = { maxRetries: Number.isInteger(cfg._retries) ? cfg._retries : 3, ...(cfg.requestTimeoutMs ? { timeout: Number(cfg.requestTimeoutMs) } : {}), defaultHeaders: { 'User-Agent': CLIENT_APP, ...(cfg.headers || {}) } };
  if (preset.cloud) {
    const sdk = CLOUD_SDK[preset.cloud];
    let mod;
    try { mod = await import(sdk.pkg); } catch (_) { throw new Error(`${preset.label} needs the ${sdk.pkg} package on this server: npm install ${sdk.pkg} (the Docker image includes it)`); }
    const Client = sdk.name === 'default' ? (mod.default || mod.AnthropicAws) : mod[sdk.name];
    return new Client({ ...sdk.opts(cfg), ...common });
  }
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const opts = { ...common, fetch: activityFetch }; // (cloud clients sign their own requests: they keep the SDK's fetch)
  if (cfg.baseUrl) opts.baseURL = cfg.baseUrl;
  // Gateways differ in how they take the key: x-api-key (Anthropic's own), Authorization: Bearer, or api-key.
  if (cfg.apiKey) {
    if ((cfg.authHeader || 'x-api-key') === 'authorization') { opts.authToken = cfg.apiKey; opts.apiKey = null; }
    else if (cfg.authHeader === 'api-key') { opts.apiKey = null; opts.defaultHeaders = { ...opts.defaultHeaders, 'api-key': cfg.apiKey }; }
    else opts.apiKey = cfg.apiKey;
  }
  return new Anthropic(opts);
}

// ---------- shared by the engines ----------
// How long a provider asks us to wait: retry-after-ms, Retry-After in seconds or as a date; capped at a minute.
export function retryDelayMs(headers, attempt) {
  const get = (k) => (headers && typeof headers.get === 'function' ? headers.get(k) : headers && headers[k]);
  const ms = Number(get('retry-after-ms'));
  if (ms > 0) return Math.min(ms, 60000);
  const ra = get('retry-after');
  if (ra != null && ra !== '') {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0) * 1000, 60000);
    const at = Date.parse(ra);
    if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), 60000);
  }
  return Math.min(2000 * 2 ** attempt, 30000) + Math.floor(Math.random() * 500);
}
// The wait a busy service asked for (retry-after-ms, Retry-After as seconds or a date), uncapped; null when none.
export function givenRetryMs(headers) {
  const get = (k) => (headers && typeof headers.get === 'function' ? headers.get(k) : headers && headers[k]);
  const ms = Number(get('retry-after-ms'));
  if (ms > 0) return ms;
  const ra = get('retry-after');
  if (ra == null || ra === '') return null;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return secs > 0 ? secs * 1000 : null;
  const at = Date.parse(ra);
  return Number.isFinite(at) && at > Date.now() ? at - Date.now() : null;
}
export const CONTEXT_OVERFLOW = /prompt is too long|context.{0,20}(length|window|limit|size)|maximum context|too many (input )?tokens|input is too long|reduce the length|exceeds the (available )?context|maximum number of tokens|reduce your message size|context_length_exceeded|request too large|request entity too large|prompt.{0,20}too (long|large)|longer than the model/i;
export const isOverflow = (status, message) => status === 413 || ((status === 400 || status === 422 || status === 500) && CONTEXT_OVERFLOW.test(String(message || '')));
export const overflowMessage = (cfg = {}) => `The request is larger than this model's context window${cfg.contextTokens ? ` (${cfg.contextTokens} tokens, as configured)` : ''}. Set Context window in Settings → AI provider to the model's real size so Liquid sends less${cfg.provider === 'ollama' ? ', and raise Ollama\'s own limit (OLLAMA_CONTEXT_LENGTH=32768 on the Ollama server; 32k or more works best)' : ''}, or use a model with a larger window.`;
// When even the latest turn is too big, the page snapshot in the first message is what can give: cut it in half.
export function shrinkSnapshotIn(messages) {
  const m = messages.find((x) => x.role === 'user' && typeof x.content === 'string' && x.content.includes('<snapshot'));
  if (!m) return false;
  const start = m.content.indexOf('>', m.content.indexOf('<snapshot')) + 1; const end = m.content.indexOf('</snapshot>', start);
  if (start <= 0 || end < 0 || end - start < 3000) return false;
  const inner = m.content.slice(start, end); const keep = Math.floor(inner.length / 2);
  m.content = `${m.content.slice(0, start)}${wellFormed(inner.slice(0, keep))}\n<!-- snapshot shortened to fit the model's context; use inspect_page / find_elements to see more -->\n${m.content.slice(end)}`;
  return true;
}
// Tool output from earlier turns is the bulk of a long run; when a run outgrows the model's context (or gets large),
// older results are replaced by a note, keeping the most recent ones whole.
const ELIDED = '[earlier tool output removed to save space; call the tool again if you need it]';
export function compactHistory(messages, { keep = 4, toolResult, setToolResult }) {
  let seen = 0; let changed = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const r = toolResult(messages[i]);
    if (r == null) continue;
    if (seen++ < keep) continue;
    if (r !== ELIDED && r.length > 200) { setToolResult(messages[i], ELIDED); changed = true; }
  }
  return changed;
}
const historySize = (messages) => { let n = 0; for (const m of messages) n += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length; return n; };
const MAX_HISTORY_CHARS = 600000;
// Effort is an Anthropic option some models (and older gateways) don't take; "none" or an empty value sends none.
const effortOf = (effort) => (effort && effort !== 'none' ? effort : null);

function anthropicProvider(cfg) {
  let client = null;
  const preset = presetFor(cfg.provider) || {};
  // Eager tool-input streaming is an Anthropic API option; clouds, gateways and older deployments may reject it.
  let eager = cfg.eagerInputStreaming != null ? !!cfg.eagerInputStreaming : (!preset.cloud && !cfg.baseUrl);
  let effortRejected = false;
  return {
    name: cfg.provider || 'anthropic',
    async run({ system, systemParts = null, prompt, tools, model, effort, maxTurns = 40, signal, onStep = () => {}, maxCostUsd = null, historyChars = MAX_HISTORY_CHARS, breaker = null }) {
      if (!client) { try { client = await anthropicClient(cfg); } catch (e) { return { finalText: '', costUsd: 0, turns: 0, error: e.message, usage: { input: 0, output: 0 } }; } }
      const defsFor = () => tools.map((t) => {
        const schema = z.toJSONSchema(z.object(t.shape));
        delete schema.$schema;
        return { name: t.name, description: t.description, input_schema: schema, ...(eager ? { eager_input_streaming: true } : {}) };
      });
      let toolDefs = defsFor();
      // The system prompt as cache blocks: the stable part (Liquid's instructions and the owner's fixed ones) carries a
      // cache breakpoint, so runs for other people and pages reuse it (with the tools before it); the per-run part (rules
      // for this person and page) follows uncached. Without systemParts, the whole system prompt is one cached block.
      const parts = Array.isArray(systemParts) && systemParts[0] ? systemParts.filter((x) => x && String(x).trim()) : [system];
      const systemBlocks = parts.map((text, i) => ({ type: 'text', text: wellFormed(text), ...(i === 0 ? { cache_control: { type: 'ephemeral' } } : {}) }));
      const messages = [{ role: 'user', content: wellFormed(prompt) }];
      let finalText = ''; let turns = 0; let costUsd = 0; let error = null; let jsonRetries = 0; let retried = false; const usage = { input: 0, output: 0 };
      // an unpriced model (no ai.prices, not in Liquid's table) counts $0, as the dashboard and unpricedModels say
      const [pin, pout, pread, pwrite] = costRates(cfg, model) || [0, 0, 0, 0];
      // anthropic tool results live in user messages as { type: 'tool_result', content }
      const trOf = (m) => (m.role === 'user' && Array.isArray(m.content) && m.content[0] && m.content[0].type === 'tool_result' ? m.content.map((b) => String(b.content || '')).join('') : null);
      const setTr = (m, text) => { m.content = m.content.map((b) => ({ ...b, content: text })); };
      let overflows = 0; let busy = 0; let stalls = 0;
      // The SDK's own timeout stops at the response headers: a stream that then goes quiet (a proxy that holds it, a
      // stuck upstream) would hang the request for as long as the connection stays open. Each call gets an idle
      // watchdog (ai.streamIdleMs, 120 s; 0: off) and a deadline for the whole call, body included (ai.requestTimeoutMs);
      // either counts as a timeout, retried once.
      const idleMs = cfg.streamIdleMs === 0 || cfg.streamIdleMs === '0' ? 0 : Number(cfg.streamIdleMs) || 120000;
      const deadlineMs = Number(cfg.requestTimeoutMs) || 0;
      while (turns < maxTurns) {
        if (signal && signal.aborted) { error = 'cancelled'; break; }
        if (historySize(messages) > historyChars) compactHistory(messages, { toolResult: trOf, setToolResult: setTr });
        let msg;
        const eff = effortRejected ? null : effortOf(effort);
        const call = new AbortController(); let stalled = null; let idleTimer = null; let deadlineTimer = null;
        const onOuter = () => call.abort(signal.reason);
        if (signal) { if (signal.aborted) call.abort(signal.reason); else signal.addEventListener('abort', onOuter, { once: true }); }
        const stall = (why) => { if (!stalled) { stalled = why; call.abort(new Error(`stalled: ${why}`)); } };
        const resetIdle = () => { if (!idleMs) return; clearTimeout(idleTimer); idleTimer = setTimeout(() => stall('idle'), idleMs); idleTimer.unref?.(); };
        const settle = () => { clearTimeout(idleTimer); clearTimeout(deadlineTimer); if (signal) signal.removeEventListener('abort', onOuter); };
        if (deadlineMs) { deadlineTimer = setTimeout(() => stall('deadline'), deadlineMs); deadlineTimer.unref?.(); }
        try {
          // The system prompt and the conversation so far are cached: each turn pays full price only for what is new.
          const last = messages[messages.length - 1];
          const lastContent = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
          const sent = [...messages.slice(0, -1), { ...last, content: lastContent.map((b, i) => (i === lastContent.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b)) }];
          const params = {
            model, max_tokens: Number(cfg.maxTokens) || 32000,
            system: systemBlocks,
            tools: toolDefs, messages: sent,
            ...(eff ? { output_config: { effort: eff } } : {}),
            ...(cfg.extraBody && typeof cfg.extraBody === 'object' ? cfg.extraBody : {}),
          };
          // Anthropic's server-side fallback exists on its own API only, not through clouds or gateways.
          const fallbackable = !preset.cloud && !cfg.baseUrl && /^claude-(opus-5|fable-5|sonnet-5-5)/.test(model);
          resetIdle();
          const stream = fallbackable
            ? client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal: call.signal, fetchOptions: { liquidActivity: resetIdle } })
            : client.messages.stream(params, { signal: call.signal, fetchOptions: { liquidActivity: resetIdle } });
          if (typeof stream.on === 'function') stream.on('streamEvent', resetIdle);
          msg = await stream.finalMessage();
          settle();
          if (breaker) breaker.ok(); // the provider answers (a half-open breaker closes here, not at the run's end)
          jsonRetries = 0;
        } catch (e) {
          settle();
          if (signal && signal.aborted) { error = 'cancelled'; break; }
          if (stalled) {
            if (stalls++ < 1) continue; // once: a stall is usually one bad connection
            error = stalled === 'idle' ? `The AI service timed out: its reply stopped for ${Math.round(idleMs / 1000)} s (ai.streamIdleMs).` : `The AI service timed out: the call took longer than ${Math.round(deadlineMs / 1000)} s (ai.requestTimeoutMs).`;
            retried = true;
            break;
          }
          const isApi = e && typeof e.status === 'number';
          if (!isApi && jsonRetries++ < 2) continue; // unparseable streamed tool input or dropped connection: re-issue the turn
          const text = String((e && e.message) || '');
          // Options this model or deployment does not take: drop them and send the turn again.
          if (isApi && e.status === 400 && eager && /eager_input_streaming/i.test(text)) { eager = false; toolDefs = defsFor(); continue; }
          if (isApi && e.status === 400 && eff && /effort|output_config/i.test(text)) { effortRejected = true; continue; }
          // Outgrew the model's context: drop older tool output, then shorten the page snapshot, and carry on.
          if (isApi && isOverflow(e.status, text)) {
            if (overflows++ < 6 && (compactHistory(messages, { keep: overflows > 1 ? 1 : 2, toolResult: trOf, setToolResult: setTr }) || shrinkSnapshotIn(messages))) continue;
            error = overflowMessage(cfg); break;
          }
          // the service said how long to wait (429/503/529 with Retry-After): the breaker opens for new requests; this
          // one, if it has already done work, still waits as asked and retries (stop is only true at its first call)
          const stop = isApi && breaker ? breaker.busy(e.status, givenRetryMs(e.headers), turns > 0) : false;
          // Busy or rate limited in the middle of a run: wait as asked and retry this turn instead of losing the work.
          if (isApi && RETRY_STATUS.has(e.status) && turns > 0 && !stop && busy++ < 4) { await new Promise((r) => setTimeout(r, retryDelayMs(e.headers, busy - 1))); continue; }
          // the SDK already retried busy and network errors itself
          retried = isApi || /connection|timed? ?out/i.test(text);
          error = isApi && e.status === 401 ? `The ${preset.label || 'Anthropic'} credentials are missing or invalid (${preset.cloud ? 'check the server\'s cloud credentials' : 'add the key in Settings → AI provider, or set ANTHROPIC_API_KEY'}).` : (text || String(e));
          break;
        }
        turns++;
        const u = msg.usage || {};
        usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0); usage.output += u.output_tokens || 0;
        const promptTokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        const tier = cfg.prices && givenPrice(cfg.prices.input) && givenPrice(cfg.prices.output) ? 1 : longPromptFactor(model, promptTokens);
        costUsd += tier * ((u.input_tokens || 0) * pin + (u.cache_creation_input_tokens || 0) * pwrite + (u.cache_read_input_tokens || 0) * pread + (u.output_tokens || 0) * pout) / 1e6;
        busy = 0;
        if (msg.stop_reason === 'refusal') { error = 'Claude declined this request.'; break; }
        if (maxCostUsd && costUsd >= maxCostUsd) { error = `This request reached its cost limit ($${maxCostUsd}).`; break; }
        messages.push({ role: 'assistant', content: msg.content });
        const uses = msg.content.filter((b) => b.type === 'tool_use');
        const texts = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (texts) finalText = texts;
        if (msg.stop_reason === 'pause_turn') continue;
        if (!uses.length) break;
        const truncated = msg.stop_reason === 'max_tokens';
        const results = await Promise.all(uses.map(async (tu) => {
          if (truncated) return { type: 'tool_result', tool_use_id: tu.id, content: 'Your output was cut off before this tool input finished. Send it again, shorter if needed.', is_error: true };
          const t = tools.find((x) => x.name === tu.name);
          if (!t) return { type: 'tool_result', tool_use_id: tu.id, content: `Unknown tool ${tu.name}`, is_error: true };
          const r = await callTool(t, tu.input, onStep);
          return { type: 'tool_result', tool_use_id: tu.id, content: wellFormed(r.text), ...(r.isError ? { is_error: true } : {}) };
        }));
        messages.push({ role: 'user', content: results });
      }
      if (!error && turns >= maxTurns) error = 'The agent ran out of turns.';
      return { finalText, costUsd, turns, error, usage, transient: isTransient(error), retried };
    },
  };
}

function mockProvider(cfg) {
  return {
    name: 'mock',
    async run(opts) {
      const fn = typeof cfg.mock === 'function' ? cfg.mock : (await import(pathToFileURL(path.resolve(cfg.mock)).href)).default;
      const call = async (name, args) => { const t = opts.tools.find((x) => x.name === name); if (!t) throw new Error(`no tool ${name}`); const r = await callTool(t, args, opts.onStep || (() => {})); return r.text; };
      try { const finalText = await fn({ ...opts, call }); return { finalText: finalText || '', costUsd: 0, turns: 1, error: null, usage: { input: 0, output: 0 } }; }
      catch (e) { return { finalText: '', costUsd: 0, turns: 1, error: e.message, usage: { input: 0, output: 0 } }; }
    },
  };
}


// ---------- any model: OpenAI-style chat completions with tool calling ----------
// One engine covers every provider that speaks this protocol; presets fill in the endpoint and key.
export const PROVIDERS = [
  { id: 'agent-sdk', label: 'Claude Code sign-in', group: 'Claude', engine: 'agent-sdk', needsKey: false, effort: true, note: 'Uses the Claude Code login on the machine running Liquid. Good for local use; deployed servers need an API key.' },
  { id: 'anthropic', label: 'Anthropic API', group: 'Claude', engine: 'anthropic', needsKey: true, effort: true, keyEnv: 'ANTHROPIC_API_KEY', keyHint: 'sk-ant-…', keyUrl: 'https://platform.claude.com/settings/keys' },
  { id: 'bedrock', label: 'Amazon Bedrock', group: 'Claude', engine: 'anthropic', cloud: 'bedrock', needsKey: false, effort: true, fields: ['region'], defaultModel: 'global.anthropic.claude-opus-5-5', note: 'Uses this server\'s AWS credentials (IAM role, environment variables or profile). Model ids look like global.anthropic.claude-sonnet-5-5.' },
  { id: 'vertex', label: 'Google Vertex AI', group: 'Claude', engine: 'anthropic', cloud: 'vertex', needsKey: false, effort: true, fields: ['region', 'projectId'], note: 'Uses this server\'s Google credentials (workload identity, GOOGLE_APPLICATION_CREDENTIALS). Region and project can also come from CLOUD_ML_REGION and ANTHROPIC_VERTEX_PROJECT_ID.' },
  { id: 'foundry', label: 'Microsoft Foundry', group: 'Claude', engine: 'anthropic', cloud: 'foundry', needsKey: true, effort: true, keyEnv: 'ANTHROPIC_FOUNDRY_API_KEY', fields: ['resource'], note: 'Claude on Azure: your resource, e.g. my-resource.azure.anthropic.com, and its key.' },
  { id: 'claude-aws', label: 'Claude Platform on AWS', group: 'Claude', engine: 'anthropic', cloud: 'aws', needsKey: false, effort: true, note: 'Anthropic\'s API through AWS (IAM and AWS billing). Set AWS_REGION and ANTHROPIC_AWS_WORKSPACE_ID on the server.' },
  { id: 'anthropic-compatible', label: 'Any Anthropic-compatible API', group: 'Claude', engine: 'anthropic', custom: true, needsKey: false, effort: true, note: 'A gateway that speaks Anthropic\'s Messages API (LiteLLM, Portkey, Cloudflare AI Gateway, a company proxy). Set its base URL and how it takes the key.' },
  { id: 'openai', label: 'OpenAI', group: 'Other models', engine: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true, keyEnv: 'OPENAI_API_KEY', keyHint: 'sk-…', keyUrl: 'https://platform.openai.com/api-keys', maxTokensParam: 'max_completion_tokens' },
  { id: 'gemini', label: 'Google Gemini', group: 'Other models', engine: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true, keyEnv: 'GEMINI_API_KEY', keyUrl: 'https://aistudio.google.com/apikey', strictSchema: true },
  { id: 'openrouter', label: 'OpenRouter', group: 'Other models', engine: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, keyEnv: 'OPENROUTER_API_KEY', keyUrl: 'https://openrouter.ai/keys', note: 'One key for hundreds of models from many labs.' },
  { id: 'mistral', label: 'Mistral', group: 'Other models', engine: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true, keyEnv: 'MISTRAL_API_KEY', toolMessageName: true },
  { id: 'groq', label: 'Groq', group: 'Other models', engine: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, keyEnv: 'GROQ_API_KEY' },
  { id: 'deepseek', label: 'DeepSeek', group: 'Other models', engine: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true, keyEnv: 'DEEPSEEK_API_KEY' },
  { id: 'xai', label: 'xAI', group: 'Other models', engine: 'openai', baseUrl: 'https://api.x.ai/v1', needsKey: true, keyEnv: 'XAI_API_KEY' },
  { id: 'azure-openai', label: 'Azure OpenAI', group: 'Other models', engine: 'openai', baseUrl: '', needsKey: true, keyEnv: 'AZURE_OPENAI_API_KEY', authHeader: 'api-key', custom: true, maxTokensParam: 'max_completion_tokens', fields: ['apiVersion'], note: 'Base URL https://<resource>.openai.azure.com/openai/v1 with your deployment name as the model, or a deployment URL plus an API version.' },
  { id: 'together', label: 'Together AI', group: 'Other models', engine: 'openai', baseUrl: 'https://api.together.xyz/v1', needsKey: true, keyEnv: 'TOGETHER_API_KEY' },
  { id: 'ollama', label: 'Ollama', group: 'On your own machines', engine: 'openai', baseUrl: 'http://localhost:11434/v1', needsKey: false, note: 'Open models running locally or on your own server. Pick one that supports tool calling. Ollama gives models a small context unless told otherwise: set OLLAMA_CONTEXT_LENGTH=32768 (or more) on the Ollama server, and the same number as Context window under Advanced. Turn on streaming for slow hardware.' },
  { id: 'lmstudio', label: 'LM Studio', group: 'On your own machines', engine: 'openai', baseUrl: 'http://localhost:1234/v1', needsKey: false, note: 'Load the model with a context length of 32768 or more, and enter the same number as Context window under Advanced.' },
  { id: 'custom', label: 'Any OpenAI-compatible API', group: 'On your own machines', engine: 'openai', baseUrl: '', needsKey: false, custom: true, note: 'vLLM, llama.cpp, LiteLLM, Azure OpenAI (choose the api-key header), a company gateway, or any other endpoint with /chat/completions. Models served without a tool-call parser still work: Liquid reads tool calls written as text. Under Advanced, set the context window and, for endpoints with no system role, send instructions as user.' },
];
export const presetFor = (id) => PROVIDERS.find((p) => p.id === id) || null;

// Gemini and some gateways accept only a subset of JSON Schema in tool parameters.
export function sanitizeSchema(node, strict = false) {
  if (Array.isArray(node)) return node.map((n) => sanitizeSchema(n, strict));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === '$schema') continue;
    if (strict && (k === 'additionalProperties' || k === 'default' || k === 'examples' || k === '$id')) continue;
    out[k] = typeof v === 'object' ? sanitizeSchema(v, strict) : v;
  }
  // an "any" value: say so with the types Gemini-style schemas accept, instead of claiming it is an object
  if (strict && !out.type && !out.anyOf && !out.oneOf && !out.enum && !out.$ref && !out.const) return { ...out, anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'object' }, { type: 'array', items: { type: 'string' } }] };
  return out;
}

// How many characters the tool definitions add to every request (for sizing the rest to a model's context window).
export function toolSchemaChars(tools) {
  let n = 0;
  for (const t of tools) { try { n += JSON.stringify({ name: t.name, description: t.description, parameters: z.toJSONSchema(z.object(t.shape)) }).length; } catch (_) { n += 600; } }
  return n;
}

const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

// base + "/chat/completions", keeping any query string on the base and adding ?api-version= (Azure deployments).
export function endpointUrl(base, suffix, apiVersion) {
  if (!base) return '';
  const u = new URL(base);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}${suffix}`;
  if (apiVersion) u.searchParams.set('api-version', apiVersion);
  return u.toString();
}

// A streamed chat completion (server-sent events) assembled into the same shape as a plain response.
// A provider's reply (streamed or not) is read up to this size: a broken or hostile endpoint can't fill the memory.
const MAX_REPLY_BYTES = 8e6;
async function readStream(res, { idleMs, signal }) {
  const reader = res.body.getReader(); const dec = new TextDecoder();
  let buf = ''; const parts = []; let received = 0; const msg = { role: 'assistant', content: '' }; const calls = []; let finish = null; let usage = null; let reasoning = '';
  const read = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error(`timed out: no data from the model for ${Math.round(idleMs / 1000)} s`), { idle: true })), idleMs);
    reader.read().then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
  try {
    for (;;) {
      if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
      const { value, done } = await read();
      if (done) break;
      // pieces without a newline wait in a list and are joined once a line ends: a long line costs one join, not a rescan
      // (and a re-flatten of the whole buffer) per chunk
      const piece = dec.decode(value, { stream: true });
      received += value.length;
      if (piece.indexOf('\n') < 0) { parts.push(piece); if (received > MAX_REPLY_BYTES) throw Object.assign(new Error(`the model's reply was larger than ${MAX_REPLY_BYTES / 1e6} MB`), { status: 502 }); continue; }
      if (parts.length) { buf += parts.join('') + piece; parts.length = 0; } else buf += piece;
      if (received > MAX_REPLY_BYTES) throw Object.assign(new Error(`the model's reply was larger than ${MAX_REPLY_BYTES / 1e6} MB`), { status: 502 });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, ''); buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let chunk; try { chunk = JSON.parse(data); } catch (_) { continue; }
        if (chunk.error) throw Object.assign(new Error(String(chunk.error.message || chunk.error)), { status: Number(chunk.error.code) || 500 });
        if (chunk.usage) usage = chunk.usage;
        for (const ch of chunk.choices || []) {
          const d = ch.delta || ch.message || {};
          if (typeof d.content === 'string') msg.content += d.content;
          if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
          if (d.function_call) { msg.function_call = msg.function_call || { name: '', arguments: '' }; if (d.function_call.name) msg.function_call.name += d.function_call.name; if (d.function_call.arguments) msg.function_call.arguments += d.function_call.arguments; }
          for (const [n, tc] of (d.tool_calls || []).entries()) {
            const i = Number.isInteger(tc.index) ? tc.index : calls.length > n && !tc.id ? n : calls.length;
            if (i < 0 || i > calls.length + 64) continue; // a nonsense index (4294967294) must not make a sparse array of billions
            const cur = calls[i] || (calls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } });
            if (tc.id) cur.id = tc.id;
            if (tc.function) {
              if (tc.function.name) cur.function.name = cur.function.name && !cur.function.name.endsWith(tc.function.name) ? cur.function.name + tc.function.name : tc.function.name;
              if (tc.function.arguments != null) cur.function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
            }
            for (const [k, v] of Object.entries(tc)) if (!['index', 'id', 'type', 'function'].includes(k)) cur[k] = v; // e.g. Gemini's extra_content
          }
          if (ch.finish_reason) finish = ch.finish_reason;
        }
      }
    }
  } catch (e) { try { await reader.cancel(); } catch (_) {} throw e; } finally { try { reader.releaseLock(); } catch (_) {} }
  if (calls.length) msg.tool_calls = calls.filter(Boolean);
  if (reasoning) msg.reasoning_content = reasoning;
  return { choices: [{ message: msg, finish_reason: finish }], usage: usage || {} };
}

// The body as text, refusing (and cancelling) past max bytes.
async function readCapped(res, max) {
  const len = Number(res.headers.get('content-length'));
  if (len > max) { try { await res.body?.cancel(); } catch (_) {} throw Object.assign(new Error(`the model's reply was larger than ${max / 1e6} MB`), { status: 502 }); }
  if (!res.body || !res.body.getReader) return res.text();
  const reader = res.body.getReader(); const chunks = []; let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { try { await reader.cancel(); } catch (_) {} throw Object.assign(new Error(`the model's reply was larger than ${max / 1e6} MB`), { status: 502 }); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function openAIProvider(cfg) {
  const preset = presetFor(cfg.provider) || presetFor('custom');
  const baseUrl = String(cfg.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
  const authHeader = cfg.authHeader || preset.authHeader || 'authorization';
  const maxTokensParam = cfg.maxTokensParam || preset.maxTokensParam || 'max_tokens';
  // "system" (default), "developer" (OpenAI reasoning models accept either) or "user" for endpoints whose chat template
  // has no system role (some Gemma and Mistral templates on vLLM).
  const systemRole = cfg.systemRole || preset.systemRole || 'system';
  let stream = cfg.stream === true || cfg.stream === 'true';
  const headersFor = () => {
    const h = { 'Content-Type': 'application/json', 'User-Agent': CLIENT_APP };
    if (cfg.apiKey) { if (authHeader === 'api-key') h['api-key'] = cfg.apiKey; else h.Authorization = `Bearer ${cfg.apiKey}`; }
    for (const [k, v] of Object.entries(cfg.headers || {})) if (k && v != null) h[k] = String(v);
    return h;
  };
  return {
    name: cfg.provider || 'custom',
    async run({ system, prompt, tools, model, maxTurns = 40, signal, onStep = () => {}, maxCostUsd = null, historyChars = MAX_HISTORY_CHARS, breaker = null }) {
      const usage = { input: 0, output: 0 };
      // with a fallback provider: one retry at most, and none for a reply that timed out (the fallback is the retry)
      const retryCap = Number.isInteger(cfg._retries) ? cfg._retries : null;
      if (!baseUrl) return { finalText: '', costUsd: 0, turns: 0, usage, error: 'No API address is set for this provider (Settings → AI provider → Base URL).' };
      if (!model) return { finalText: '', costUsd: 0, turns: 0, usage, error: `Choose a model for ${preset.label} in Settings → AI provider.` };
      if (preset.needsKey && !cfg.apiKey) return { finalText: '', costUsd: 0, turns: 0, usage, error: `${preset.label} needs an API key (Settings → AI provider).` };
      const toolDefs = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: sanitizeSchema(z.toJSONSchema(z.object(t.shape)), !!(cfg.strictSchema ?? preset.strictSchema)) } }));
      const toolNames = tools.map((t) => t.name);
      const messages = systemRole === 'user'
        ? [{ role: 'user', content: wellFormed(`${system}\n\n---\n\n${prompt}`) }]
        : [{ role: systemRole, content: wellFormed(system) }, { role: 'user', content: wellFormed(prompt) }];
      const prices = pricesFor(cfg, model);
      let finalText = ''; let turns = 0; let error = null; let retried = false;
      const post = async (body) => {
        let timeouts = 0;
        for (let attempt = 0; ; attempt++) {
          if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
          let res;
          const streaming = stream;
          const sent = streaming ? { ...body, stream: true, stream_options: { include_usage: true } } : body;
          // Streaming waits as long as tokens keep coming (an idle limit between chunks); a plain request has one limit
          // for the whole reply.
          const total = AbortSignal.timeout(Number(cfg.requestTimeoutMs) || (streaming ? 30 : 10) * 60 * 1000);
          // this attempt's own switch: a stalled stream is abandoned for real (the model stops generating and billing),
          // not left running behind the retry
          const attemptCtl = new AbortController();
          try {
            res = await fetch(endpointUrl(baseUrl, '/chat/completions', cfg.apiVersion), { method: 'POST', headers: headersFor(), body: JSON.stringify(sent), signal: AbortSignal.any([attemptCtl.signal, total, ...(signal ? [signal] : [])]) });
          } catch (e) {
            if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
            const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
            // A whole reply that took too long is retried once at most: each retry repeats all of that work.
            if (timedOut ? timeouts++ < (retryCap != null ? 0 : 1) : attempt < (retryCap != null ? retryCap : 3)) { retried = true; await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
            throw new Error(timedOut ? `${preset.label} timed out after ${Math.round((Number(cfg.requestTimeoutMs) || 600000) / 1000)} s (raise the request timeout in Settings → AI provider${streaming ? '' : ', or turn on streaming'})` : `Could not reach ${preset.label} at ${baseUrl}: ${e.cause && e.cause.code ? e.cause.code : e.message}`);
          }
          if (res.ok && streaming && /event-stream/i.test(res.headers.get('content-type') || '')) {
            try { const streamed = await readStream(res, { idleMs: Number(cfg.streamIdleMs) || 120000, signal }); if (breaker) breaker.ok(); return streamed; }
            catch (e) {
              attemptCtl.abort();
              if (e.cancelled || (signal && signal.aborted)) throw Object.assign(new Error('cancelled'), { cancelled: true });
              if (e.status) throw Object.assign(new Error(`${preset.label} returned ${e.status}: ${e.message}`.slice(0, 600)), { status: e.status });
              if (timeouts++ < (retryCap != null ? 0 : 1)) { retried = true; continue; }
              throw new Error(`${preset.label}: ${e.message}`);
            }
          }
          const text = await readCapped(res, MAX_REPLY_BYTES);
          let data = null; try { data = JSON.parse(text); } catch (_) {}
          if (res.ok && data) { if (breaker) breaker.ok(); return data; }
          const msg = (data && (data.error && (data.error.message || data.error) || data.message || data.detail)) || text.slice(0, 300) || res.statusText;
          const msgText = typeof msg === 'string' ? msg : JSON.stringify(msg);
          // An endpoint that can't stream (or doesn't take stream_options): fall back to plain requests for good.
          if (streaming && (res.status === 400 || res.status === 422) && /stream/i.test(msgText)) { stream = false; continue; }
          // Gateway timeouts mean the reply took too long somewhere upstream: retrying repeats all of it, so only once.
          const gatewayTimeout = res.status === 504 || res.status === 524;
          // a service that says how long to wait (429/503/529 with Retry-After) opens the breaker for new requests; this
          // request stops retrying only at its first call (the fallback, or ai-unavailable, at once): in the middle of a
          // run it waits as asked and retries, as before
          const stop = breaker && RETRY_STATUS.has(res.status) ? breaker.busy(res.status, givenRetryMs(res.headers), turns > 0) : false;
          if (RETRY_STATUS.has(res.status) && !stop && (gatewayTimeout ? timeouts++ < (retryCap != null ? 0 : 1) : attempt < (retryCap != null ? retryCap : 4)) && !isOverflow(res.status, msgText)) { retried = true; await new Promise((r) => setTimeout(r, retryDelayMs(res.headers, attempt))); continue; }
          throw Object.assign(new Error(`${preset.label} returned ${res.status}: ${msgText}`.slice(0, 600)), { status: res.status });
        }
      };
      const textResults = new WeakSet(); // tool results sent back as plain text (models without a tool protocol)
      const trOf = (m) => (m.role === 'tool' || textResults.has(m) ? String(m.content || '') : null);
      const setTr = (m, text) => { m.content = text; };
      let overflows = 0; let nudges = 0; let textMode = false; let usedTools = false;
      const nudge = (assistantText, note) => { messages.push({ role: 'assistant', content: assistantText || '…' }); messages.push({ role: 'user', content: note }); };
      while (turns < maxTurns) {
        if (signal && signal.aborted) { error = 'cancelled'; break; }
        if (historySize(messages) > historyChars) compactHistory(messages, { toolResult: trOf, setToolResult: setTr });
        const body = { model, messages, tools: toolDefs, ...(cfg.maxTokens ? { [maxTokensParam]: Number(cfg.maxTokens) } : {}), ...(cfg.extraBody && typeof cfg.extraBody === 'object' ? cfg.extraBody : {}) };
        let data;
        try { data = await post(body); } catch (e) {
          if (!e.cancelled && isOverflow(e.status, e.message)) {
            if (overflows++ < 6 && (compactHistory(messages, { keep: overflows > 1 ? 1 : 2, toolResult: trOf, setToolResult: setTr }) || shrinkSnapshotIn(messages))) continue;
            error = overflowMessage(cfg); break;
          }
          error = e.cancelled ? 'cancelled' : (e.status === 401 || e.status === 403 ? `${preset.label} rejected the API key (${e.message.split(': ').slice(1).join(': ').slice(0, 160)})` : e.message); break; }
        turns++;
        const u = data.usage || {};
        usage.input += u.prompt_tokens || u.input_tokens || 0; usage.output += u.completion_tokens || u.output_tokens || 0;
        if (maxCostUsd && prices && (usage.input * prices[0] + usage.output * prices[1]) / 1e6 >= maxCostUsd) { error = `This request reached its cost limit ($${maxCostUsd}).`; break; }
        const choice = (data.choices || [])[0];
        if (!choice || !choice.message) { error = `${preset.label} returned no message${data.error ? `: ${data.error.message || data.error}` : ''}`; break; }
        const msg = choice.message;
        const raw = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((c) => c.text || '').join('') : '';
        const content = stripReasoning(raw);
        let calls = (msg.tool_calls || []).filter((c) => c && c.function && c.function.name);
        // the legacy single function_call form
        if (!calls.length && msg.function_call && msg.function_call.name) calls = [{ id: '', type: 'function', function: msg.function_call }];
        let fromText = false;
        if (!calls.length && content) {
          const parsed = parseTextToolCalls(content, toolNames);
          if (parsed) { fromText = true; textMode = true; calls = parsed.map((c, i) => ({ id: `call_${turns}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })); }
        }
        if (!calls.length) {
          const truncated = choice.finish_reason === 'length';
          // (an empty reply after the work is done is how some models stop: that is fine)
          if (truncated || (!content && !usedTools) || looksLikeBrokenCall(content, toolNames)) {
            if (nudges++ < 2) {
              nudge(content, truncated ? 'Your reply was cut off at the output limit. If you were calling a tool, call it again with shorter input; otherwise finish in one short sentence.'
                : !content ? 'Your reply was empty. Call one of the tools, or answer in one short sentence.'
                  : `Your tool call could not be read. Call the tool again with valid JSON${textMode ? ', written exactly as <tool_call>{"name": "…", "arguments": {…}}</tool_call>' : ''}.`);
              continue;
            }
            error = truncated ? `${preset.label}'s replies were cut off by its output limit (raise Max output tokens in Settings → AI provider).` : !content ? `${preset.label} returned an empty reply.` : 'The model did not call Liquid\'s tools in a form it could read. Use a model (or server setting) with tool calling.';
            break;
          }
          if (content) finalText = content;
          break;
        }
        if (content && !fromText) finalText = content;
        calls.forEach((c, i) => { if (!c.id) c.id = `call_${turns}_${i}`; if (!c.type) c.type = 'function'; });
        usedTools = true;
        if (fromText) messages.push({ role: 'assistant', content: content });
        else {
          // Echo the call as the provider sent it: Gemini signs its reasoning into extra_content, and thinking models
          // (DeepSeek, Kimi) expect their reasoning back during a tool loop.
          const echoed = { role: 'assistant', content: content || '', tool_calls: calls.map((c) => ({ ...c, function: { ...c.function, arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments || {}) } })) };
          for (const k of ['reasoning_content', 'reasoning_details', 'reasoning']) if (msg[k] != null && msg[k] !== '') echoed[k] = msg[k];
          messages.push(echoed);
        }
        const truncated = choice.finish_reason === 'length';
        const outputs = [];
        for (const c of calls) {
          let text; let args = c.function.arguments;
          if (truncated && !fromText) text = 'Your output was cut off before this tool call finished. Send it again, shorter if needed.';
          else {
            if (typeof args === 'string') { try { args = args.trim() ? JSON.parse(args) : {}; } catch (_) { args = undefined; } }
            const t = tools.find((x) => x.name === c.function.name);
            if (!t) text = `Unknown tool ${c.function.name}`;
            else if (args === undefined) text = `The arguments for ${c.function.name} were not valid JSON. Send the call again with valid JSON.`;
            else text = (await callTool(t, args, onStep)).text;
          }
          outputs.push({ c, text: wellFormed(text) });
        }
        if (fromText) {
          // the endpoint has no tool protocol for this model: results go back as text
          const m = { role: 'user', content: `${outputs.map(({ c, text }) => `<tool_response name="${c.function.name}">\n${text}\n</tool_response>`).join('\n')}\nContinue. To call a tool, reply with only <tool_call>{"name": "…", "arguments": {…}}</tool_call>.` };
          textResults.add(m); messages.push(m);
        } else {
          for (const { c, text } of outputs) messages.push({ role: 'tool', tool_call_id: c.id, content: text, ...((cfg.toolMessageName ?? preset.toolMessageName) ? { name: c.function.name } : {}) });
        }
        nudges = 0;
      }
      if (!error && turns >= maxTurns) error = 'The agent ran out of turns.';
      const costUsd = prices ? (usage.input * prices[0] + usage.output * prices[1]) / 1e6 : 0;
      return { finalText, costUsd, turns, error, usage, priced: !!prices, transient: isTransient(error), retried };
    },
  };
}

function findOnPath(bin) {
  const names = process.platform === 'win32' ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    for (const name of names) { const f = path.join(dir, name); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch (_) {} }
  }
  return null;
}
function onPath(bin) { return !!findOnPath(bin); }

// The Agent SDK runs Claude Code from an optional per-platform package. When that package isn't installed
// (`npm install --omit=optional`, or a platform it doesn't ship for), use the `claude` on PATH instead: it has
// the same sign-in. LIQUID_CLAUDE_PATH points at a specific binary.
let bundled;
function bundledClaude() {
  if (bundled !== undefined) return bundled;
  bundled = null;
  try {
    const req = createRequire(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
    const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
    const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
    for (const pkg of process.platform === 'linux' ? [base, `${base}-musl`] : [base]) {
      try { const f = req.resolve(`${pkg}/${exe}`); if (fs.existsSync(f)) { bundled = f; break; } } catch (_) {}
    }
  } catch (_) {}
  return bundled;
}
// The binary to hand the SDK, or undefined to let it use its bundled one.
export function claudeExecutable() {
  if (process.env.LIQUID_CLAUDE_PATH) return process.env.LIQUID_CLAUDE_PATH;
  if (bundledClaude()) return undefined;
  const found = findOnPath('claude');
  // An npm install on Windows puts a claude.cmd shim on PATH, which can't be started without a shell; the SDK can run
  // the JavaScript it points at directly.
  if (found && process.platform === 'win32' && /\.cmd$/i.test(found)) {
    const js = path.join(path.dirname(found), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    if (fs.existsSync(js)) return js;
  }
  return found || undefined;
}

// "auto": Claude Code if this machine has it, otherwise the first provider with a key in the environment.
export function resolveProviderName(ai = {}) {
  if (ai.provider && ai.provider !== 'auto') return ai.provider;
  if (onPath('claude')) return 'agent-sdk';
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  for (const p of PROVIDERS) if (p.engine === 'openai' && p.keyEnv && process.env[p.keyEnv]) return p.id;
  return 'agent-sdk';
}

// ---------- where keys may go ----------
// A key (or header set) from the configuration or the environment goes only to the endpoint it was configured for:
// config.js records each configured ai section (top level, every project, fallbacks) with its provider and base URL.
// A saved setting that changes the base URL or provider (the dashboard) never takes such a key along, even if what
// merges the settings forgot to drop it. Keys typed in the dashboard (not configured values) go where they were saved.
const configuredFor = new Map(); // a configured key, "env:NAME" reference or header set -> endpoints (provider|baseUrl)
const endpointSig = (provider, baseUrl) => `${provider}|${String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase()}`;
const headersSig = (h) => (h && typeof h === 'object' && !Array.isArray(h) && Object.keys(h).length ? `headers:${JSON.stringify(Object.entries(h).map(([k, v]) => [String(k).toLowerCase(), String(v)]).sort())}` : null);
export function noteConfiguredAi(ai) {
  if (!ai || typeof ai !== 'object') return;
  for (const a of [ai, ai.fallback && typeof ai.fallback === 'object' && ai.fallback.provider ? ai.fallback : null]) {
    if (!a) continue;
    let provider; try { provider = resolveProviderName(a); } catch (_) { continue; }
    const preset = presetFor(provider);
    const sig = endpointSig(provider, a.baseUrl || (preset && preset.baseUrl) || '');
    for (const v of [typeof a.apiKey === 'string' && a.apiKey ? a.apiKey : null, headersSig(a.headers)]) {
      if (!v) continue;
      if (!configuredFor.has(v)) configuredFor.set(v, new Set());
      configuredFor.get(v).add(sig);
    }
  }
}

// Fills in what a provider needs from its preset and the environment: endpoint, key, default model.
export function resolveAi(ai = {}) {
  const provider = resolveProviderName(ai);
  const preset = presetFor(provider);
  const out = { ...ai, provider };
  const sig = endpointSig(provider, ai.baseUrl || (preset && preset.baseUrl) || '');
  // A key from the environment only ever goes to that provider's own address, never to a base URL someone changed.
  const ownEndpoint = !ai.baseUrl || (!!preset && !!preset.baseUrl && String(ai.baseUrl).replace(/\/+$/, '') === preset.baseUrl.replace(/\/+$/, ''));
  // a configured key (or header set) on an endpoint it wasn't configured for is left out
  if (typeof out.apiKey === 'string' && configuredFor.has(out.apiKey) && !configuredFor.get(out.apiKey).has(sig)) out.apiKey = '';
  const hs = headersSig(out.headers);
  if (hs && configuredFor.has(hs) && !configuredFor.get(hs).has(sig)) out.headers = {};
  // "apiKey": "env:MY_KEY" in liquid.config.json keeps the key itself out of the file. A reference the configuration
  // didn't make (one saved in the dashboard) reads only the provider's own variable, and only at its own address:
  // it can't send any other environment variable anywhere.
  const ref = typeof out.apiKey === 'string' && out.apiKey.match(/^env:([A-Za-z_][A-Za-z0-9_]*)$/);
  if (ref) {
    const name = ref[1];
    const allowed = configuredFor.has(out.apiKey) || (ownEndpoint && preset && (name === preset.keyEnv || (provider === 'gemini' && name === 'GOOGLE_API_KEY')));
    out.apiKey = allowed ? process.env[name] || '' : '';
  }
  if (!out.apiKey && ownEndpoint && preset && preset.keyEnv && process.env[preset.keyEnv]) out.apiKey = process.env[preset.keyEnv];
  if (!out.apiKey && ownEndpoint && provider === 'gemini' && process.env.GOOGLE_API_KEY) out.apiKey = process.env.GOOGLE_API_KEY;
  if (!out.baseUrl && preset && preset.baseUrl) out.baseUrl = preset.baseUrl;
  const claude = preset && (preset.engine === 'agent-sdk' || preset.engine === 'anthropic');
  // Claude model ids: bare (claude-opus-5-5), or Bedrock's prefixed form; a custom Anthropic-compatible gateway may
  // use its own names.
  // Clouds take their own forms too: Bedrock inference-profile and provisioned-throughput ARNs, regional profiles.
  const claudeLike = (m) => /claude/i.test(m) || (!!preset.cloud && /^arn:|anthropic/i.test(m));
  if (claude && !preset.custom && (!out.model || !claudeLike(out.model))) out.model = preset.defaultModel || 'claude-opus-5-5';
  if (claude && preset.cloud === 'bedrock' && /^claude-/.test(out.model)) out.model = `global.anthropic.${out.model}`;
  if (claude && preset.custom && !out.model) out.model = 'claude-opus-5-5';
  // A Claude model id left behind when switching to another provider means nothing there (OpenRouter names it
  // anthropic/…): it is cleared, so the owner is asked to pick one. Liquid's own default applies to Claude providers only.
  if (!claude && out.model && /^claude-/.test(out.model) && provider !== 'custom') out.model = '';
  return out;
}

// Why requests cannot work yet with these settings, for the owner (null when nothing is obviously wrong).
export function aiSetupProblem(ai = {}) {
  const r = resolveAi(ai);
  if (r.provider === 'mock') return null;
  const preset = presetFor(r.provider);
  if (!preset) return `Unknown AI provider "${r.provider}"`;
  if (preset.engine === 'agent-sdk' && !onPath('claude') && !process.env.LIQUID_CLAUDE_PATH && !(process.env.ANTHROPIC_API_KEY && bundledClaude())) return 'No AI provider is set up on this server. Choose one and add its API key.';
  if (preset.cloud) { const pkg = CLOUD_SDK[preset.cloud].pkg; try { createRequire(import.meta.url).resolve(pkg); } catch (_) { return `${preset.label} needs the ${pkg} package on this server (npm install ${pkg}).`; } }
  if (preset.needsKey && !r.apiKey) return `${preset.label} needs an API key.`;
  if (preset.engine === 'openai' && !r.model) return `Choose a model for ${preset.label}.`;
  if (preset.custom && !r.baseUrl) return 'The custom provider needs a base URL.';
  return null;
}

const hasFallback = (ai) => !!(ai && ai.fallback && typeof ai.fallback === 'object' && ai.fallback.provider);
export function createProvider(ai = {}) {
  const fallbackOn = hasFallback(ai);
  // with a fallback the first provider gets one retry at most (internal: read by the engines)
  const r = { ...resolveAi(ai), ...(fallbackOn ? { _retries: 1 } : {}) };
  if (r.provider === 'mock') return masked(mockProvider(r), [r]);
  const preset = presetFor(r.provider);
  if (!preset) throw new Error(`Unknown AI provider "${ai.provider}" (use one of: ${PROVIDERS.map((p) => p.id).join(', ')})`);
  const primary = withBreaker(preset.engine === 'agent-sdk' ? agentSdkProvider(r) : preset.engine === 'anthropic' ? anthropicProvider(r) : openAIProvider(r), r, preset);
  return masked(fallbackOn ? withFallback(primary, ai.fallback) : primary, [r, fallbackOn ? resolveAi(ai.fallback) : null]);
}

// A second provider for when the first is down or rate-limited: used only if the first failed with a transient
// error before any tool ran (so nothing the agent did is repeated), and at once while the first one's breaker is open.
function withFallback(primary, fallbackAi) {
  let fallback = null;
  return {
    name: primary.name,
    async run(opts) {
      let steps = 0;
      const r = await primary.run({ ...opts, onStep: (s) => { steps++; (opts.onStep || (() => {}))(s); } });
      if (!r.error || !r.transient || steps || (opts.signal && opts.signal.aborted)) return r;
      if (!fallback) fallback = createProvider({ ...fallbackAi, fallback: undefined });
      const fr = resolveAi(fallbackAi);
      const r2 = await fallback.run({ ...opts, model: fr.model || opts.model });
      return { ...r2, costUsd: (r.costUsd || 0) + (r2.costUsd || 0), fellBack: fr.provider, primaryError: r.error };
    },
  };
}

// ---------- secrets in provider errors ----------
// What a provider answers can echo the request (a gateway that prints the Authorization header it refused): the
// key, header values and anything that looks like a token are masked before an error is stored, returned or logged.
const TOKEN_PATTERNS = [
  [/\b(sk-(?:ant-(?:api\d+-)?|proj-|or-v1-|or-)?)[A-Za-z0-9_-]{8,}/g, '$1…'],
  [/(\b(?:Bearer|Basic|Token)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1…'],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza…'],
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, '[token]'],
  [/((?:x-)?api[-_]?key|authorization|access[-_]?token|secret)(["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic|Token)\b)([^\s"',;}{]{6,})/gi, '$1$2…'],
];
export function maskSecrets(text, ...ais) {
  if (text == null) return text;
  let out = String(text);
  const values = new Set();
  for (const a of ais.flat()) {
    if (!a || typeof a !== 'object') continue;
    for (const v of [a.apiKey, ...Object.values(a.headers && typeof a.headers === 'object' ? a.headers : {})]) if (typeof v === 'string' && v.trim().length >= 6) values.add(v.trim());
  }
  for (const v of Array.from(values).sort((x, y) => y.length - x.length)) out = out.split(v).join(`[secret …${v.slice(-2)}]`);
  for (const [re, to] of TOKEN_PATTERNS) out = out.replace(re, to);
  return out;
}
function masked(provider, ais) {
  return {
    ...provider,
    async run(opts) {
      const r = await provider.run(opts);
      if (r && r.error) r.error = maskSecrets(r.error, ais);
      if (r && r.primaryError) r.primaryError = maskSecrets(r.primaryError, ais);
      return r;
    },
  };
}

// ---------- circuit breaker ----------
// One per provider + base URL + model + credentials (a short hash of the key, auth headers and cloud location), for the
// whole process (and shared with the other servers through kv ai_breaker:<hash>, read at most every 10 s). It opens
// after `failures` passing failures (5xx, 429, 529, timeouts, connection errors) within `windowMs`, or at once when the
// service answers 429/503/529 with Retry-After (until then, at most maxOpenMs). While open, new requests don't reach
// the provider: they go to the fallback if one is configured, or fail at once with code ai-unavailable (new requests
// get 503 + Retry-After from runs.js). A request already under way when it opens keeps waiting as asked and retrying
// (only a request's first call stops at once). After the wait one request is let through (half-open) and decides with
// its first answer from the provider: it closes the breaker, a failure opens it again for twice as long (at most
// maxOpenMs). ai.breaker: { failures: 3, windowMs: 60000, maxOpenMs: 300000 }, or false to turn it off.
const breakers = new Map();
const breakerStores = new Set(); // { get(key), set(key, value) }: kv of each open database (runs.js registers them)
export function useBreakerStore(store) { if (store) breakerStores.add(store); return () => breakerStores.delete(store); }
export function breakerOptions(ai = {}) {
  const b = ai && ai.breaker;
  if (b === false || b === 'off') return null;
  const o = b && typeof b === 'object' ? b : {};
  const n = (v, d, min) => (Number.isFinite(Number(v)) && Number(v) >= min && v !== '' && v !== null && typeof v !== 'boolean' ? Number(v) : d);
  return { failures: n(o.failures, 3, 1), windowMs: n(o.windowMs, 60000, 1000), maxOpenMs: n(o.maxOpenMs, 300000, 1000) };
}
// (the credentials count too, as a short hash: one project's key being rate-limited says nothing about another's)
const credentialsOf = (r) => crypto.createHash('sha256').update(JSON.stringify([r.apiKey || '', r.authHeader || '', r.headers && typeof r.headers === 'object' ? Object.entries(r.headers).map(([k, v]) => [String(k).toLowerCase(), String(v)]).sort() : [], r.region || '', r.projectId || '', r.resource || ''])).digest('hex').slice(0, 12);
const breakerKeyOf = (r, model) => `${r.provider}|${String(r.baseUrl || '').replace(/\/+$/, '')}|${model || r.model || ''}|${credentialsOf(r)}`;
// a half-open breaker's probe decides on its first answer from the provider; one that hasn't answered in this long
// (a hung connection) no longer holds everyone else back: the next request probes instead
const PROBE_MS = 60000;
const kvKey = (key) => `ai_breaker:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
function breakerState(key, provider) {
  let s = breakers.get(key);
  if (!s) { s = { key, provider, fails: [], openUntil: 0, openMs: 0, probing: 0, checkedAt: 0, source: null, reason: null }; breakers.set(key, s); if (breakers.size > 500) breakers.delete(breakers.keys().next().value); }
  return s;
}
function shareBreaker(s) {
  const value = JSON.stringify({ openUntil: s.openUntil, reason: s.reason, at: Date.now() });
  for (const st of breakerStores) Promise.resolve().then(() => st.set(kvKey(s.key), value)).catch(() => {});
}
// What the other servers found, at most every 10 s (the newest store that answers; a closed one is skipped). The
// first look at a provider is waited for (briefly); later ones run in the background and apply to the next request.
async function readShared(key) {
  for (const st of Array.from(breakerStores).reverse()) { try { return await st.get(kvKey(key)); } catch (_) { /* the next one */ } }
  return null;
}
function syncBreaker(s) {
  if (!breakerStores.size || Date.now() - s.checkedAt < 10000) return null;
  s.checkedAt = Date.now();
  return readShared(s.key).then((raw) => {
    let v = null; try { v = raw ? JSON.parse(raw) : null; } catch (_) { v = null; }
    if (!v) return;
    if (Number(v.openUntil) > Date.now() && Number(v.openUntil) > s.openUntil) { s.openUntil = Number(v.openUntil); s.source = 'shared'; s.reason = v.reason || 'reported by another server'; s.openMs = s.openMs || Math.min(30000, s.openUntil - Date.now()); }
    else if (!Number(v.openUntil) && s.openUntil && s.source === 'shared') { s.openUntil = 0; s.openMs = 0; s.fails = []; s.source = null; }
  }).catch(() => {});
}
function openBreaker(s, ms, opts, reason) {
  s.openMs = Math.min(Math.max(1000, ms), opts.maxOpenMs);
  s.openUntil = Date.now() + s.openMs; s.probing = 0; s.fails = []; s.source = 'local'; s.reason = reason;
  shareBreaker(s);
}
// For runs.js: is this project's provider refusing requests now? { open, retryAfterMs, fallback } or null (off).
export function breakerStatus(ai = {}) {
  const opts = breakerOptions(ai);
  if (!opts) return null;
  let r; try { r = resolveAi(ai); } catch (_) { return null; }
  if (r.provider === 'mock') return null;
  const s = breakerState(breakerKeyOf(r, r.model), r.provider);
  syncBreaker(s);
  const open = !!(s.openUntil && (s.openUntil > Date.now() || (s.probing && Date.now() - s.probing < PROBE_MS)));
  return { open, retryAfterMs: open ? Math.max(1000, s.openUntil - Date.now()) : 0, fallback: hasFallback(ai), reason: s.reason };
}
// forget every breaker's state (tests; a "Test connection" that works closes its own breaker anyway)
export function resetBreakers() { breakers.clear(); }
export const breakersOpen = () => Array.from(breakers.values()).filter((s) => s.openUntil > 0).map((s) => ({ provider: s.provider, until: s.openUntil, reason: s.reason }));
processMetric('liquid_ai_breaker_open', 'gauge', '1 while an AI provider\'s circuit breaker is open (requests skip it), by provider', () => {
  const by = new Map();
  for (const s of breakers.values()) by.set(s.provider, (by.get(s.provider) || 0) || (s.openUntil > 0 ? 1 : 0));
  return Array.from(by, ([provider, value]) => ({ labels: { provider }, value }));
});
function withBreaker(engine, r, preset) {
  return {
    name: engine.name,
    async run(opts) {
      const conf = breakerOptions(r);
      if (!conf) return engine.run(opts);
      const s = breakerState(breakerKeyOf(r, opts.model), r.provider);
      const first = !s.checkedAt;
      const sync = syncBreaker(s);
      if (first && sync) await Promise.race([sync, new Promise((res) => { const tm = setTimeout(res, 300); tm.unref?.(); })]);
      const nowMs = Date.now();
      let probe = false;
      if (s.openUntil) {
        if (s.openUntil > nowMs || (s.probing && nowMs - s.probing < PROBE_MS)) {
          const secs = Math.max(1, Math.ceil((s.openUntil - nowMs) / 1000));
          return { finalText: '', costUsd: 0, turns: 0, usage: { input: 0, output: 0 }, error: `${preset.label} is unavailable right now (${s.reason || 'it failed several times in a row'}); Liquid tries it again in ${secs} s.`, transient: true, code: 'ai-unavailable', breakerOpen: true, retryAfterMs: Math.max(1000, s.openUntil - nowMs) };
        }
        s.probing = nowMs; probe = true; // half-open: this request finds out, with its first call
      }
      const close = () => { const was = s.openUntil; s.fails = []; s.openUntil = 0; s.openMs = 0; s.probing = 0; s.source = null; s.reason = null; if (was) shareBreaker(s); };
      let opened = false; let answered = false;
      // the engine heard back from the provider: a half-open breaker closes now (not after the whole run, which may wait
      // minutes for the person's browser or answer), and passing failures before it no longer count
      const ok = () => { if (answered) return; answered = true; if (probe || s.openUntil || s.fails.length) close(); probe = false; };
      // 429/503/529 with Retry-After: open for new requests; true (stop retrying) only for this request's first call
      const busy = (status, waitMs, midRun = false) => {
        if (!(status === 429 || status === 503 || status === 529) || !(waitMs > 0)) return false;
        openBreaker(s, waitMs, conf, `it answered ${status} and asked to wait ${Math.round(waitMs / 1000)} s`);
        opened = true; probe = false;
        return !midRun;
      };
      let res;
      try { res = await engine.run({ ...opts, breaker: { busy, ok } }); } catch (e) { if (probe) s.probing = 0; throw e; }
      if ((opts.signal && opts.signal.aborted) || res.error === 'cancelled') { if (probe) s.probing = 0; return res; }
      const failed = !!res.error && (res.transient ?? isTransient(res.error));
      if (opened && failed) return { ...res, code: res.code || 'ai-unavailable', retryAfterMs: Math.max(1000, s.openUntil - Date.now()) };
      if (!failed) { if (s.openUntil || s.fails.length || probe) close(); return res; }
      if (probe) { openBreaker(s, s.openMs ? s.openMs * 2 : 30000, conf, 'it is still failing'); return res; }
      s.fails = s.fails.filter((t) => Date.now() - t < conf.windowMs);
      s.fails.push(Date.now());
      if (s.fails.length >= conf.failures) openBreaker(s, 30000, conf, `${s.fails.length} failures within ${Math.round(conf.windowMs / 1000)} s`);
      return res;
    },
  };
}

// Model ids the provider offers, for the Settings picker. (Errors are masked: a gateway may echo the key back.)
export async function listModels(ai = {}) {
  try { return await listModelsOf(ai); } catch (e) { let r = null; try { r = resolveAi(ai); } catch (_) {} e.message = maskSecrets(e.message, r, ai); throw e; }
}
async function listModelsOf(ai) {
  const r = resolveAi(ai);
  const preset = presetFor(r.provider);
  if (!preset || preset.engine === 'agent-sdk') return { models: CLAUDE_MODELS };
  if (preset.engine === 'anthropic') {
    if (preset.cloud) return { models: preset.cloud === 'bedrock' ? CLAUDE_MODELS.map((m) => `global.anthropic.${m}`) : CLAUDE_MODELS };
    const client = await anthropicClient(r);
    const models = [];
    for await (const m of client.models.list()) models.push(m.id);
    return { models };
  }
  const base = String(r.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Set the base URL first');
  const headers = { Accept: 'application/json' };
  if (r.apiKey) { if ((r.authHeader || 'authorization') === 'api-key') headers['api-key'] = r.apiKey; else headers.Authorization = `Bearer ${r.apiKey}`; }
  for (const [k, v] of Object.entries(r.headers || {})) if (k && v != null) headers[k] = String(v);
  const res = await fetch(endpointUrl(base, '/models', r.apiVersion), { headers, signal: AbortSignal.timeout(20000) });
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch (_) {}
  if (!res.ok) { const m = (data && data.error && (data.error.message || data.error)) || text.slice(0, 200); throw Object.assign(new Error(maskSecrets(`${preset.label} returned ${res.status}: ${typeof m === 'string' ? m : JSON.stringify(m)}`, r)), { status: res.status }); }
  const list = Array.isArray(data) ? data : (data && (data.data || data.models)) || [];
  const ids = list.map((m) => String(m.id || m.name || '').replace(/^models\//, '')).filter(Boolean);
  return { models: Array.from(new Set(ids)).sort() };
}

// A tiny real request that must call a tool: proves the key, the model and tool calling all work.
export async function testProvider(ai = {}) {
  const provider = createProvider(ai);
  const r = resolveAi(ai);
  let called = null;
  const tools = [{ name: 'report_status', description: 'Report the result of the connection check.', shape: { status: z.string().describe('the word ok') }, handler: async ({ status }) => { called = status; return 'Recorded. Now reply with the single word: done.'; } }];
  const t0 = Date.now();
  const res = await provider.run({ system: 'You are checking a connection. Call the report_status tool once with status "ok", then reply with the word done.', prompt: 'Run the connection check now.', tools, model: r.model, effort: 'low', maxTurns: 3, signal: AbortSignal.timeout(120000) });
  const ok = !res.error && /ok/i.test(String(called || ''));
  return { ok, toolCalled: called !== null, ms: Date.now() - t0, model: r.model, provider: r.provider, error: res.error || (called === null ? 'The model answered but did not call the tool. Liquid needs a model that supports tool calling.' : null), reply: String(res.finalText || '').slice(0, 200), usage: res.usage, costUsd: res.costUsd };
}
