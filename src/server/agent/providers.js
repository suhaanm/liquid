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
import { stepFor } from './tools.js';
import { VERSION } from '../../version.js';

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
    async run({ system, prompt, tools, model, effort, maxTurns = 40, signal, onStep = () => {}, onDebug = () => {} }) {
      sdk ||= await import('@anthropic-ai/claude-agent-sdk');
      const { query, tool, createSdkMcpServer } = sdk;
      const sdkTools = tools.map((t) => tool(t.name, t.description, t.shape, async (args) => {
        const r = await callTool(t, args, onStep);
        return { content: [{ type: 'text', text: r.text }], ...(r.isError ? { isError: true } : {}) };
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
          prompt,
          options: {
            model, effort, systemPrompt: system, cwd: workdir, tools: [], mcpServers: { liquid: server }, allowedTools: allowed,
            maxTurns, persistSession: false, settingSources: [], abortController,
            ...(claudeExecutable() ? { pathToClaudeCodeExecutable: claudeExecutable() } : {}),
            env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP },
            stderr: (d) => onDebug(String(d)),
          },
        });
        for await (const m of q) {
          if (m.type === 'assistant') {
            for (const b of m.message.content || []) if (b.type === 'text' && b.text.trim()) finalText = b.text.trim();
            if (m.error) error = humanSdkError(m.error);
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

// Errors worth retrying: the service is busy or still starting, or the network blipped.
export function isTransient(error) {
  if (!error || error === 'cancelled') return false;
  return /still loading|overloaded|rate.?limit|\b(429|500|502|503|504|529)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|temporarily|try again|timed? ?out/i.test(String(error));
}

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
export const CLAUDE_PRICES = {
  'claude-fable-5-2': [8, 40], 'claude-fable-5-1': [10, 50], 'claude-fable-5': [10, 50],
  'claude-opus-5-5': [4, 20], 'claude-opus-5': [5, 25], 'claude-opus-4-8': [5, 25], 'claude-opus-4-7': [5, 25], 'claude-opus-4-6': [5, 25],
  'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10], 'claude-sonnet-4-6': [3, 15],
  'claude-haiku-5-5': [0.1, 0.5], 'claude-haiku-4-5': [1, 5],
};
export const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
// Bedrock and gateway ids (global.anthropic.claude-opus-5-5, anthropic/claude-…-v1:0) price as the bare model.
const bareClaude = (m) => String(m || '').replace(/^.*?(claude-[a-z0-9.-]+?)(-v\d+(:\d+)?)?$/i, '$1');
const pricesFor = (cfg, model) => (cfg.prices && Number(cfg.prices.input) >= 0 && Number(cfg.prices.output) >= 0 && cfg.prices.input !== '' ? [Number(cfg.prices.input), Number(cfg.prices.output)] : CLAUDE_PRICES[model] || CLAUDE_PRICES[bareClaude(model)] || null);

// Claude through Anthropic's API, a gateway that speaks it (baseUrl, headers), or a cloud: Amazon Bedrock, Google
// Vertex AI, Microsoft Foundry or Claude Platform on AWS. The cloud clients are separate packages, loaded only when
// chosen (the Docker image includes them; elsewhere `npm install` the one you use).
const CLOUD_SDK = {
  bedrock: { pkg: '@anthropic-ai/bedrock-sdk', name: 'AnthropicBedrock', opts: (c) => ({ ...(c.region ? { awsRegion: c.region } : {}) }) },
  vertex: { pkg: '@anthropic-ai/vertex-sdk', name: 'AnthropicVertex', opts: (c) => ({ ...(c.region ? { region: c.region } : {}), ...(c.projectId ? { projectId: c.projectId } : {}) }) },
  foundry: { pkg: '@anthropic-ai/foundry-sdk', name: 'AnthropicFoundry', opts: (c) => ({ ...(c.apiKey ? { apiKey: c.apiKey } : {}), ...(c.resource ? { resource: c.resource } : {}) }) },
  aws: { pkg: '@anthropic-ai/aws-sdk', name: 'default', opts: () => ({}) },
};
export async function anthropicClient(cfg) {
  const preset = presetFor(cfg.provider) || {};
  const common = { maxRetries: 3, ...(cfg.requestTimeoutMs ? { timeout: Number(cfg.requestTimeoutMs) } : {}), defaultHeaders: { 'User-Agent': CLIENT_APP, ...(cfg.headers || {}) } };
  if (preset.cloud) {
    const sdk = CLOUD_SDK[preset.cloud];
    let mod;
    try { mod = await import(sdk.pkg); } catch (_) { throw new Error(`${preset.label} needs the ${sdk.pkg} package on this server: npm install ${sdk.pkg} (the Docker image includes it)`); }
    const Client = sdk.name === 'default' ? (mod.default || mod.AnthropicAws) : mod[sdk.name];
    return new Client({ ...sdk.opts(cfg), ...common });
  }
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const opts = { ...common };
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
export const CONTEXT_OVERFLOW = /prompt is too long|context.{0,20}(length|window|limit)|maximum context|too many (input )?tokens|input is too long|reduce the length/i;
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

function anthropicProvider(cfg) {
  let client = null;
  const preset = presetFor(cfg.provider) || {};
  return {
    name: cfg.provider || 'anthropic',
    async run({ system, prompt, tools, model, effort, maxTurns = 40, signal, onStep = () => {}, maxCostUsd = null }) {
      if (!client) { try { client = await anthropicClient(cfg); } catch (e) { return { finalText: '', costUsd: 0, turns: 0, error: e.message, usage: { input: 0, output: 0 } }; } }
      const toolDefs = tools.map((t) => {
        const schema = z.toJSONSchema(z.object(t.shape));
        delete schema.$schema;
        return { name: t.name, description: t.description, input_schema: schema, eager_input_streaming: true };
      });
      const messages = [{ role: 'user', content: prompt }];
      let finalText = ''; let turns = 0; let costUsd = 0; let error = null; let jsonRetries = 0; const usage = { input: 0, output: 0 };
      const [pin, pout] = pricesFor(cfg, model) || CLAUDE_PRICES['claude-opus-5-5'];
      // anthropic tool results live in user messages as { type: 'tool_result', content }
      const trOf = (m) => (m.role === 'user' && Array.isArray(m.content) && m.content[0] && m.content[0].type === 'tool_result' ? m.content.map((b) => String(b.content || '')).join('') : null);
      const setTr = (m, text) => { m.content = m.content.map((b) => ({ ...b, content: text })); };
      let compacted = false; let busy = 0;
      while (turns < maxTurns) {
        if (signal && signal.aborted) { error = 'cancelled'; break; }
        if (historySize(messages) > MAX_HISTORY_CHARS) compactHistory(messages, { toolResult: trOf, setToolResult: setTr });
        let msg;
        try {
          // The system prompt and the conversation so far are cached: each turn pays full price only for what is new.
          const last = messages[messages.length - 1];
          const lastContent = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
          const sent = [...messages.slice(0, -1), { ...last, content: lastContent.map((b, i) => (i === lastContent.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b)) }];
          const params = {
            model, max_tokens: Number(cfg.maxTokens) || 32000,
            system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
            tools: toolDefs, messages: sent,
            ...(effort ? { output_config: { effort } } : {}),
            ...(cfg.extraBody && typeof cfg.extraBody === 'object' ? cfg.extraBody : {}),
          };
          // Anthropic's server-side fallback exists on its own API only, not through clouds or gateways.
          const fallbackable = !preset.cloud && !cfg.baseUrl && /^claude-(opus-5|fable-5|sonnet-5-5)/.test(model);
          const stream = fallbackable
            ? client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
            : client.messages.stream(params, { signal });
          msg = await stream.finalMessage();
          jsonRetries = 0;
        } catch (e) {
          if (signal && signal.aborted) { error = 'cancelled'; break; }
          const isApi = e && typeof e.status === 'number';
          if (!isApi && jsonRetries++ < 2) continue; // unparseable streamed tool input or dropped connection: re-issue the turn
          // Outgrew the model's context: drop older tool output once and carry on.
          if (isApi && e.status === 400 && CONTEXT_OVERFLOW.test(e.message || '') && !compacted) { compacted = true; if (compactHistory(messages, { keep: 2, toolResult: trOf, setToolResult: setTr })) continue; }
          // Busy or rate limited in the middle of a run: wait as asked and retry this turn instead of losing the work.
          if (isApi && RETRY_STATUS.has(e.status) && turns > 0 && busy++ < 4) { await new Promise((r) => setTimeout(r, retryDelayMs(e.headers, busy - 1))); continue; }
          error = isApi && e.status === 401 ? `The ${preset.label || 'Anthropic'} credentials are missing or invalid (${preset.cloud ? 'check the server\'s cloud credentials' : 'add the key in Settings → AI provider, or set ANTHROPIC_API_KEY'}).` : (e.message || String(e));
          break;
        }
        turns++;
        const u = msg.usage || {};
        usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0); usage.output += u.output_tokens || 0;
        costUsd += ((u.input_tokens || 0) * pin + (u.cache_creation_input_tokens || 0) * pin * 1.25 + (u.cache_read_input_tokens || 0) * pin * 0.05 + (u.output_tokens || 0) * pout) / 1e6;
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
          return { type: 'tool_result', tool_use_id: tu.id, content: r.text, ...(r.isError ? { is_error: true } : {}) };
        }));
        messages.push({ role: 'user', content: results });
      }
      if (!error && turns >= maxTurns) error = 'The agent ran out of turns.';
      return { finalText, costUsd, turns, error, usage, transient: isTransient(error) };
    },
  };
}

function mockProvider(cfg) {
  return {
    name: 'mock',
    async run(opts) {
      const fn = typeof cfg.mock === 'function' ? cfg.mock : (await import(path.resolve(cfg.mock))).default;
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
  { id: 'ollama', label: 'Ollama', group: 'On your own machines', engine: 'openai', baseUrl: 'http://localhost:11434/v1', needsKey: false, note: 'Open models running locally or on your own server. Pick one that supports tool calling.' },
  { id: 'lmstudio', label: 'LM Studio', group: 'On your own machines', engine: 'openai', baseUrl: 'http://localhost:1234/v1', needsKey: false },
  { id: 'custom', label: 'Any OpenAI-compatible API', group: 'On your own machines', engine: 'openai', baseUrl: '', needsKey: false, custom: true, note: 'vLLM, LiteLLM, Azure OpenAI (choose the api-key header), a company gateway, or any other endpoint with /chat/completions and tools.' },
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
  if (strict && !out.type && !out.anyOf && !out.oneOf && !out.enum && !out.$ref) out.type = 'object'; // "any" value
  return out;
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

function openAIProvider(cfg) {
  const preset = presetFor(cfg.provider) || presetFor('custom');
  const baseUrl = String(cfg.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
  const authHeader = cfg.authHeader || preset.authHeader || 'authorization';
  const headersFor = () => {
    const h = { 'Content-Type': 'application/json', 'User-Agent': CLIENT_APP };
    if (cfg.apiKey) { if (authHeader === 'api-key') h['api-key'] = cfg.apiKey; else h.Authorization = `Bearer ${cfg.apiKey}`; }
    for (const [k, v] of Object.entries(cfg.headers || {})) if (k && v != null) h[k] = String(v);
    return h;
  };
  return {
    name: cfg.provider || 'custom',
    async run({ system, prompt, tools, model, maxTurns = 40, signal, onStep = () => {}, maxCostUsd = null }) {
      const usage = { input: 0, output: 0 };
      if (!baseUrl) return { finalText: '', costUsd: 0, turns: 0, usage, error: 'No API address is set for this provider (Settings → AI provider → Base URL).' };
      if (!model) return { finalText: '', costUsd: 0, turns: 0, usage, error: `Choose a model for ${preset.label} in Settings → AI provider.` };
      if (preset.needsKey && !cfg.apiKey) return { finalText: '', costUsd: 0, turns: 0, usage, error: `${preset.label} needs an API key (Settings → AI provider).` };
      const toolDefs = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: sanitizeSchema(z.toJSONSchema(z.object(t.shape)), !!(cfg.strictSchema ?? preset.strictSchema)) } }));
      const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }];
      const prices = pricesFor(cfg, model);
      let finalText = ''; let turns = 0; let error = null;
      const post = async (body) => {
        for (let attempt = 0; ; attempt++) {
          if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
          let res;
          try {
            const timeout = AbortSignal.timeout(cfg.requestTimeoutMs || 10 * 60 * 1000);
            res = await fetch(endpointUrl(baseUrl, '/chat/completions', cfg.apiVersion), { method: 'POST', headers: headersFor(), body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
          } catch (e) {
            if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
            if (attempt < 3) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
            throw new Error(`Could not reach ${preset.label} at ${baseUrl}: ${e.cause && e.cause.code ? e.cause.code : e.message}`);
          }
          const text = await res.text();
          let data = null; try { data = JSON.parse(text); } catch (_) {}
          if (res.ok && data) return data;
          if (RETRY_STATUS.has(res.status) && attempt < 4) { await new Promise((r) => setTimeout(r, retryDelayMs(res.headers, attempt))); continue; }
          const msg = (data && (data.error && (data.error.message || data.error) || data.message || data.detail)) || text.slice(0, 300) || res.statusText;
          throw Object.assign(new Error(`${preset.label} returned ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`.slice(0, 600)), { status: res.status });
        }
      };
      const trOf = (m) => (m.role === 'tool' ? String(m.content || '') : null);
      const setTr = (m, text) => { m.content = text; };
      let compacted = false;
      while (turns < maxTurns) {
        if (signal && signal.aborted) { error = 'cancelled'; break; }
        if (historySize(messages) > MAX_HISTORY_CHARS) compactHistory(messages, { toolResult: trOf, setToolResult: setTr });
        const body = { model, messages, tools: toolDefs, ...(cfg.maxTokens ? { [preset.maxTokensParam || 'max_tokens']: Number(cfg.maxTokens) } : {}), ...(cfg.extraBody && typeof cfg.extraBody === 'object' ? cfg.extraBody : {}) };
        let data;
        try { data = await post(body); } catch (e) {
          if (e.status === 400 && CONTEXT_OVERFLOW.test(e.message || '') && !compacted) { compacted = true; if (compactHistory(messages, { keep: 2, toolResult: trOf, setToolResult: setTr })) continue; }
          error = e.cancelled ? 'cancelled' : (e.status === 401 || e.status === 403 ? `${preset.label} rejected the API key (${e.message.split(': ').slice(1).join(': ').slice(0, 160)})` : e.message); break; }
        turns++;
        const u = data.usage || {};
        usage.input += u.prompt_tokens || u.input_tokens || 0; usage.output += u.completion_tokens || u.output_tokens || 0;
        if (maxCostUsd && prices && (usage.input * prices[0] + usage.output * prices[1]) / 1e6 >= maxCostUsd) { error = `This request reached its cost limit ($${maxCostUsd}).`; break; }
        const choice = (data.choices || [])[0];
        if (!choice || !choice.message) { error = `${preset.label} returned no message${data.error ? `: ${data.error.message || data.error}` : ''}`; break; }
        const msg = choice.message;
        const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((c) => c.text || '').join('') : '';
        if (content.trim()) finalText = content.trim();
        const calls = (msg.tool_calls || []).filter((c) => c && c.function && c.function.name);
        if (!calls.length) break;
        calls.forEach((c, i) => { if (!c.id) c.id = `call_${turns}_${i}`; if (!c.type) c.type = 'function'; });
        messages.push({ role: 'assistant', content: content || '', tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.function.name, arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments || {}) } })) });
        const truncated = choice.finish_reason === 'length';
        for (const c of calls) {
          let text; let args = c.function.arguments;
          if (truncated) text = 'Your output was cut off before this tool call finished. Send it again, shorter if needed.';
          else {
            if (typeof args === 'string') { try { args = args.trim() ? JSON.parse(args) : {}; } catch (_) { args = undefined; } }
            const t = tools.find((x) => x.name === c.function.name);
            if (!t) text = `Unknown tool ${c.function.name}`;
            else if (args === undefined) text = `The arguments for ${c.function.name} were not valid JSON. Send the call again with valid JSON.`;
            else text = (await callTool(t, args, onStep)).text;
          }
          messages.push({ role: 'tool', tool_call_id: c.id, content: text, ...((cfg.toolMessageName ?? preset.toolMessageName) ? { name: c.function.name } : {}) });
        }
      }
      if (!error && turns >= maxTurns) error = 'The agent ran out of turns.';
      const costUsd = prices ? (usage.input * prices[0] + usage.output * prices[1]) / 1e6 : 0;
      return { finalText, costUsd, turns, error, usage, priced: !!prices, transient: isTransient(error) };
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

// Fills in what a provider needs from its preset and the environment: endpoint, key, default model.
export function resolveAi(ai = {}) {
  const provider = resolveProviderName(ai);
  const preset = presetFor(provider);
  const out = { ...ai, provider };
  // "apiKey": "env:MY_KEY" in liquid.config.json keeps the key itself out of the file.
  const ref = typeof out.apiKey === 'string' && out.apiKey.match(/^env:([A-Za-z_][A-Za-z0-9_]*)$/);
  if (ref) out.apiKey = process.env[ref[1]] || '';
  // A key from the environment only ever goes to that provider's own address, never to a base URL someone changed.
  const ownEndpoint = !ai.baseUrl || (!!preset && !!preset.baseUrl && String(ai.baseUrl).replace(/\/+$/, '') === preset.baseUrl.replace(/\/+$/, ''));
  if (!out.apiKey && ownEndpoint && preset && preset.keyEnv && process.env[preset.keyEnv]) out.apiKey = process.env[preset.keyEnv];
  if (!out.apiKey && ownEndpoint && provider === 'gemini' && process.env.GOOGLE_API_KEY) out.apiKey = process.env.GOOGLE_API_KEY;
  if (!out.baseUrl && preset && preset.baseUrl) out.baseUrl = preset.baseUrl;
  const claude = preset && (preset.engine === 'agent-sdk' || preset.engine === 'anthropic');
  // Claude model ids: bare (claude-opus-5-5), or Bedrock's prefixed form; a custom Anthropic-compatible gateway may
  // use its own names.
  if (claude && !preset.custom && (!out.model || !/claude/.test(out.model))) out.model = preset.defaultModel || 'claude-opus-5-5';
  if (claude && preset.cloud === 'bedrock' && /^claude-/.test(out.model)) out.model = `global.anthropic.${out.model}`;
  if (claude && preset.custom && !out.model) out.model = 'claude-opus-5-5';
  if (!claude && out.model && /^claude-/.test(out.model) && provider !== 'openrouter' && provider !== 'custom') out.model = '';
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

export function createProvider(ai = {}) {
  const r = resolveAi(ai);
  if (r.provider === 'mock') return mockProvider(r);
  const preset = presetFor(r.provider);
  if (!preset) throw new Error(`Unknown AI provider "${ai.provider}" (use one of: ${PROVIDERS.map((p) => p.id).join(', ')})`);
  const primary = preset.engine === 'agent-sdk' ? agentSdkProvider(r) : preset.engine === 'anthropic' ? anthropicProvider(r) : openAIProvider(r);
  return ai.fallback && ai.fallback.provider ? withFallback(primary, ai.fallback) : primary;
}

// A second provider for when the first is down or rate-limited: used only if the first failed with a transient
// error before any tool ran (so nothing the agent did is repeated).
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

// Model ids the provider offers, for the Settings picker.
export async function listModels(ai = {}) {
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
  if (!res.ok) throw new Error(`${preset.label} returned ${res.status}: ${(data && data.error && (data.error.message || data.error)) || text.slice(0, 200)}`);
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
