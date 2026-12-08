// Configuration: liquid.config.{json,js,mjs} in the project folder, environment variables, defaults.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULTS = {
  project: null,
  port: 4400,
  host: '127.0.0.1',
  dataDir: '.liquid',
  origins: ['http://localhost:*', 'http://127.0.0.1:*', 'http://[::1]:*'],
  allowAnyProject: true,
  identity: { mode: 'open', secret: null, owners: [] },
  ai: { provider: 'auto', model: 'claude-opus-5-5', effort: 'medium', maxTurns: 40, maxConcurrent: 3, budgetPerUserPerDayUsd: 10, verifyTimeoutMs: 60000, replyTimeoutMs: 15 * 60000 },
  source: { root: null },
  functions: { enabled: true, allowHosts: [], secrets: {}, limits: {}, defaultTimezone: 'UTC', maxEmailsPerDay: 20 },
  capabilities: [],
  email: { provider: 'outbox', from: 'Liquid <liquid@localhost>', resendApiKey: null, webhook: null },
  repair: { auto: true, maxAttempts: 2 },
  promote: { enabled: true, branchPrefix: 'liquid/', maxTurns: 60 },
  proxy: null,
  projects: {},
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
export function merge(base, over) {
  if (!isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

// Read KEY=value lines from .env files next to the config (never overriding variables already set), so
// connectors can say "url": "env:DATABASE_URL" and secrets stay out of liquid.config.json.
export function loadEnvFiles(cwd = process.cwd(), env = process.env, files = ['.env', '.env.local']) {
  const loaded = [];
  for (const f of files) {
    const file = path.join(cwd, f);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/);
      if (!m) continue;
      let v = (m[2] || '').trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      else v = v.replace(/\s+#.*$/, '');
      if (env[m[1]] === undefined) { env[m[1]] = v; loaded.push(m[1]); }
    }
  }
  return loaded;
}

export async function loadConfigFile(cwd = process.cwd(), explicit = null) {
  const candidates = explicit ? [path.resolve(cwd, explicit)] : ['liquid.config.json', 'liquid.config.mjs', 'liquid.config.js'].map((f) => path.join(cwd, f));
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    if (file.endsWith('.json')) return { file, config: JSON.parse(fs.readFileSync(file, 'utf8')) };
    const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}`);
    const cfg = typeof mod.default === 'function' ? await mod.default() : mod.default;
    return { file, config: cfg || {} };
  }
  if (explicit) throw new Error(`Config file not found: ${explicit}`);
  return { file: null, config: {} };
}

export function resolveConfig(raw = {}, { cwd = process.cwd(), env = process.env } = {}) {
  let cfg = merge(DEFAULTS, raw);
  // So a container or platform can be configured with variables alone, without a config file.
  const list = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);
  if (env.LIQUID_PROJECT) cfg.project = env.LIQUID_PROJECT;
  if (env.LIQUID_ORIGINS) cfg.origins = list(env.LIQUID_ORIGINS);
  if (env.LIQUID_IDENTITY) cfg.identity = { ...cfg.identity, mode: env.LIQUID_IDENTITY };
  if (env.LIQUID_OWNERS) cfg.identity = { ...cfg.identity, owners: list(env.LIQUID_OWNERS) };
  if (env.LIQUID_PORT) cfg.port = Number(env.LIQUID_PORT);
  if (env.LIQUID_HOST) cfg.host = env.LIQUID_HOST;
  if (env.LIQUID_SECRET) cfg.identity = { ...cfg.identity, secret: env.LIQUID_SECRET };
  if (env.LIQUID_MODEL) cfg.ai = { ...cfg.ai, model: env.LIQUID_MODEL };
  if (env.LIQUID_PROVIDER) cfg.ai = { ...cfg.ai, provider: env.LIQUID_PROVIDER };
  if (env.LIQUID_EFFORT) cfg.ai = { ...cfg.ai, effort: env.LIQUID_EFFORT };
  if (env.LIQUID_MOCK) cfg.ai = { ...cfg.ai, provider: 'mock', mock: path.resolve(cwd, env.LIQUID_MOCK) };
  if (env.LIQUID_DATA_DIR) cfg.dataDir = env.LIQUID_DATA_DIR;
  if (env.RESEND_API_KEY && !cfg.email.resendApiKey) cfg.email = { ...cfg.email, resendApiKey: env.RESEND_API_KEY, provider: cfg.email.provider === 'outbox' && raw.email?.provider === undefined ? 'resend' : cfg.email.provider };
  cfg.project = cfg.project || path.basename(cwd);
  cfg.dataDir = path.resolve(cwd, cfg.dataDir);
  if (cfg.source && cfg.source.root) cfg.source = { ...cfg.source, root: path.resolve(cwd, cfg.source.root) };
  for (const [id, p] of Object.entries(cfg.projects || {})) if (p && p.source && p.source.root) p.source.root = path.resolve(cwd, p.source.root);
  if (cfg.identity.mode === 'signed' && !cfg.identity.secret) throw new Error('identity.mode is "signed" but no secret is set (LIQUID_SECRET or identity.secret)');
  cfg.cwd = cwd;
  return cfg;
}

// Settings for one project: the base config with that project's overrides.
export function projectConfig(cfg, project) {
  const over = (cfg.projects || {})[project];
  if (!over && project !== cfg.project && !cfg.allowAnyProject) return null;
  const base = { ...cfg }; delete base.projects;
  return over ? merge(base, over) : base;
}
