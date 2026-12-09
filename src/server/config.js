// Configuration: liquid.config.{json,js,mjs} in the project folder, environment variables, defaults.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULTS = {
  project: null,
  port: 4400,
  host: '127.0.0.1',
  dataDir: '.liquid',
  // Storage: null keeps one SQLite file in dataDir. A PostgreSQL URL (or { url, schema, poolSize, ssl, ca }) lets
  // several Liquid servers share one database, and survives platforms that wipe the disk on every deploy.
  database: null,
  // How browsers reach Liquid when that differs from its own address, e.g. https://app.example.com/liquid behind the
  // app's reverse proxy. Its path becomes basePath.
  publicUrl: null,
  basePath: '',
  origins: ['http://localhost:*', 'http://127.0.0.1:*', 'http://[::1]:*'],
  allowAnyProject: true,
  identity: { mode: 'open', secret: null, owners: [], sessionHours: 12 },
  ai: { provider: 'auto', model: 'claude-opus-5-5', effort: 'medium', maxTurns: 40, maxConcurrent: 3, budgetPerUserPerDayUsd: 10, budgetPerProjectPerDayUsd: null, budgetGuestsPerDayUsd: 5, maxCostPerRequestUsd: 10, maxQueued: 200, verifyTimeoutMs: 60000, replyTimeoutMs: 15 * 60000 },
  // agentAccess: who may have the agent read the app's source: "owners" (default), "everyone" or "none".
  source: { root: null, agentAccess: 'owners' },
  // Hosts (besides the app's own origin) that changes may load images, fonts and styles from, e.g. a CDN.
  runtime: { allowHosts: [] },
  functions: { enabled: true, allowHosts: [], secrets: {}, limits: {}, defaultTimezone: 'UTC', maxEmailsPerDay: 20, scheduleJitterMs: 15000 },
  capabilities: [],
  email: { provider: 'outbox', from: 'Liquid <liquid@localhost>', resendApiKey: null, webhook: null },
  repair: { auto: true, maxAttempts: 2, maxPerChangePerDay: 6, applyGlobal: 'review' },
  // Old records are deleted after this many days (0 keeps them forever). Kept changes are never deleted.
  retention: { runsDays: 180, healthDays: 14, logsDays: 30, outboxDays: 30, notificationsDays: 90, requestsDays: 365, promotionsDays: 180, jobsDays: 7, snapshotsDays: 30 },
  // Per-server safety limits on the public API (requests per minute).
  limits: { sessionsPerMinutePerIp: 1200, sessionsPerMinutePerUser: 60, writesPerMinutePerUser: 240, functionCallsPerMinutePerUser: 120, maxConcurrentFunctions: 16, maxConcurrentScheduled: 8, healthReportsPerMinutePerUser: 120 },
  promote: { enabled: true, branchPrefix: 'liquid/', maxTurns: 60 },
  proxy: null,
  // Owner alerts to a Slack/Teams/any webhook: { webhook: "env:SLACK_WEBHOOK_URL", events: [...] }
  alerts: null,
  // Trust X-Forwarded-For/-Proto/-Host from the proxy in front (rate limits by client address, public links).
  trustProxy: true,
  // credentials: true lets Liquid's requests carry cookies, for apps behind a sign-in proxy (data-credentials="include").
  cors: { credentials: false },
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

export async function loadConfigFile(cwd = process.cwd(), explicit = process.env.LIQUID_CONFIG || null) {
  // The whole configuration as JSON in one variable (a Kubernetes ConfigMap or a PaaS setting), when there is no file.
  if (process.env.LIQUID_CONFIG_JSON && !explicit) {
    try { return { file: 'LIQUID_CONFIG_JSON', config: JSON.parse(process.env.LIQUID_CONFIG_JSON) }; } catch (e) { throw new Error(`LIQUID_CONFIG_JSON is not valid JSON: ${e.message}`); }
  }
  const candidates = explicit ? [path.resolve(cwd, explicit)] : ['liquid.config.json', 'liquid.config.mjs', 'liquid.config.js'].map((f) => path.join(cwd, f));
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    if (file.endsWith('.json')) {
      try { return { file, config: JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
    }
    const mod = await import(pathToFileURL(file).href + `?t=${Date.now()}`);
    const cfg = typeof mod.default === 'function' ? await mod.default() : mod.default;
    return { file, config: cfg || {} };
  }
  if (explicit) throw new Error(`Config file not found: ${explicit}`);
  return { file: null, config: {} };
}

// Docker and Kubernetes secrets arrive as files: NAME_FILE=/run/secrets/x sets NAME from that file's contents, for
// Liquid's own variables and for API keys, tokens, secrets and database URLs.
const FILE_VARS = /^(LIQUID_[A-Z0-9_]+|[A-Z0-9_]*(API_KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL))_FILE$/;
export function loadSecretFiles(env = process.env) {
  const loaded = [];
  for (const [k, file] of Object.entries(env)) {
    if (!FILE_VARS.test(k) || !file) continue;
    const name = k.slice(0, -5);
    if (env[name] !== undefined && env[name] !== '') continue;
    try { env[name] = fs.readFileSync(file, 'utf8').trim(); loaded.push(name); } catch (e) { throw new Error(`${k}: cannot read ${file}: ${e.message}`); }
  }
  return loaded;
}

const refEnv = (v, env) => (typeof v === 'string' && v.startsWith('env:') ? env[v.slice(4)] || null : v);

export function resolveConfig(raw = {}, { cwd = process.cwd(), env = process.env } = {}) {
  let cfg = merge(DEFAULTS, raw);
  // So a container or platform can be configured with variables alone, without a config file.
  const list = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);
  const num = (name, v) => { const n = Number(v); if (!Number.isFinite(n)) throw new Error(`${name} must be a number (got "${v}")`); return n; };
  if (env.LIQUID_DATABASE_URL) cfg.database = { ...(typeof cfg.database === 'object' && cfg.database ? cfg.database : {}), url: env.LIQUID_DATABASE_URL };
  if (typeof cfg.database === 'string') cfg.database = { url: cfg.database };
  if (cfg.database) {
    const d = { ...cfg.database, url: refEnv(cfg.database.url, env) };
    if (env.LIQUID_DATABASE_SCHEMA) d.schema = env.LIQUID_DATABASE_SCHEMA;
    if (env.LIQUID_DATABASE_POOL) d.poolSize = num('LIQUID_DATABASE_POOL', env.LIQUID_DATABASE_POOL);
    if (env.LIQUID_DATABASE_SSL) d.ssl = env.LIQUID_DATABASE_SSL;
    if (env.LIQUID_DATABASE_CA) d.ca = env.LIQUID_DATABASE_CA;
    if (!d.url) throw new Error(`database.url is empty${typeof cfg.database.url === 'string' && cfg.database.url.startsWith('env:') ? ` (${cfg.database.url.slice(4)} is not set)` : ''}`);
    if (!/^(postgres(ql)?|sqlite):/i.test(d.url) && !d.url.endsWith('.db') && !d.url.endsWith('.sqlite')) throw new Error('database.url must be a postgres:// URL (or a sqlite: path)');
    cfg.database = d;
  }
  if (env.LIQUID_PUBLIC_URL) cfg.publicUrl = env.LIQUID_PUBLIC_URL;
  if (env.LIQUID_BASE_PATH) cfg.basePath = env.LIQUID_BASE_PATH;
  if (cfg.publicUrl) {
    let u; try { u = new URL(cfg.publicUrl); } catch (_) { throw new Error(`publicUrl must be a full URL such as https://app.example.com/liquid (got "${cfg.publicUrl}")`); }
    cfg.publicUrl = u.toString().replace(/\/+$/, '');
    if (!cfg.basePath && u.pathname !== '/') cfg.basePath = u.pathname;
  }
  cfg.basePath = cfg.basePath ? `/${String(cfg.basePath).replace(/^\/+|\/+$/g, '')}` : '';
  if (cfg.basePath === '/') cfg.basePath = '';
  if (env.LIQUID_PROJECT) cfg.project = env.LIQUID_PROJECT;
  if (env.LIQUID_ORIGINS) cfg.origins = list(env.LIQUID_ORIGINS);
  if (env.LIQUID_IDENTITY) cfg.identity = { ...cfg.identity, mode: String(env.LIQUID_IDENTITY).trim().toLowerCase() };
  if (env.LIQUID_JWKS_URL) cfg.identity = { ...cfg.identity, jwksUrl: list(env.LIQUID_JWKS_URL).length > 1 ? list(env.LIQUID_JWKS_URL) : env.LIQUID_JWKS_URL };
  if (env.LIQUID_PUBLIC_KEY) cfg.identity = { ...cfg.identity, publicKey: env.LIQUID_PUBLIC_KEY };
  if (env.LIQUID_ISSUER) cfg.identity = { ...cfg.identity, issuer: list(env.LIQUID_ISSUER) };
  if (env.LIQUID_AUDIENCE) cfg.identity = { ...cfg.identity, audience: list(env.LIQUID_AUDIENCE) };
  if (env.LIQUID_TENANT_CLAIM) cfg.identity = { ...cfg.identity, claims: { ...(cfg.identity.claims || {}), tenant: env.LIQUID_TENANT_CLAIM } };
  if (env.LIQUID_OWNER_EMAILS) cfg.identity = { ...cfg.identity, ownerEmails: list(env.LIQUID_OWNER_EMAILS) };
  if (env.LIQUID_OWNER_DOMAINS) cfg.identity = { ...cfg.identity, ownerDomains: list(env.LIQUID_OWNER_DOMAINS) };
  if (env.LIQUID_SECRETS) cfg.identity = { ...cfg.identity, secrets: list(env.LIQUID_SECRETS) };
  if (env.LIQUID_OWNERS) cfg.identity = { ...cfg.identity, owners: list(env.LIQUID_OWNERS) };
  // LIQUID_PORT, or the port a platform assigns (Heroku/Render/Railway/Cloud Run set PORT, Azure WEBSITES_PORT).
  const port = env.LIQUID_PORT || env.PORT || env.WEBSITES_PORT;
  if (port) cfg.port = num('LIQUID_PORT', port);
  if (env.LIQUID_HOST) cfg.host = env.LIQUID_HOST;
  if (env.LIQUID_SECRET) cfg.identity = { ...cfg.identity, secret: env.LIQUID_SECRET };
  if (env.LIQUID_BACKEND_SECRET) cfg.backendSecret = env.LIQUID_BACKEND_SECRET;
  // Identity options that otherwise need a config file, for deployments configured by environment alone.
  if (env.LIQUID_ID_CLAIM) cfg.identity = { ...cfg.identity, claims: { ...(cfg.identity.claims || {}), id: env.LIQUID_ID_CLAIM } };
  if (env.LIQUID_OWNER_RULES) { try { cfg.identity = { ...cfg.identity, ownerRules: JSON.parse(env.LIQUID_OWNER_RULES) }; } catch (e) { throw new Error(`LIQUID_OWNER_RULES must be JSON, e.g. [{"claim":"roles","includes":"admin"}] (${e.message})`); } }
  if (env.LIQUID_REQUIRED_CLAIMS) { try { cfg.identity = { ...cfg.identity, requiredClaims: JSON.parse(env.LIQUID_REQUIRED_CLAIMS) }; } catch (e) { throw new Error(`LIQUID_REQUIRED_CLAIMS must be JSON (${e.message})`); } }
  if (env.LIQUID_ANONYMOUS) cfg.identity = { ...cfg.identity, anonymous: !/^(0|false|no|off)$/i.test(env.LIQUID_ANONYMOUS) };
  if (env.LIQUID_IDENTITY_HEADER) cfg.identity = { ...cfg.identity, header: env.LIQUID_IDENTITY_HEADER };
  if (env.LIQUID_TENANT_OPTIONAL) cfg.identity = { ...cfg.identity, tenantOptional: !/^(0|false|no|off)$/i.test(env.LIQUID_TENANT_OPTIONAL) };
  if (env.LIQUID_MODEL) cfg.ai = { ...cfg.ai, model: env.LIQUID_MODEL };
  if (env.LIQUID_PROVIDER) cfg.ai = { ...cfg.ai, provider: env.LIQUID_PROVIDER };
  if (env.LIQUID_EFFORT) cfg.ai = { ...cfg.ai, effort: env.LIQUID_EFFORT };
  if (env.LIQUID_MOCK) cfg.ai = { ...cfg.ai, provider: 'mock', mock: path.resolve(cwd, env.LIQUID_MOCK) };
  if (env.LIQUID_DATA_DIR) cfg.dataDir = env.LIQUID_DATA_DIR;
  if (env.LIQUID_ALERT_WEBHOOK) cfg.alerts = { ...(cfg.alerts || {}), webhook: env.LIQUID_ALERT_WEBHOOK };
  if (env.LIQUID_REDACT) cfg.privacy = { ...(cfg.privacy || {}), redact: env.LIQUID_REDACT.split(',').map((x) => x.trim()).filter(Boolean) };
  if (env.LIQUID_METRICS_PUBLIC) cfg.metrics = { ...(cfg.metrics || {}), public: /^(1|true|yes|on)$/i.test(env.LIQUID_METRICS_PUBLIC) };
  if (env.LIQUID_TRUST_PROXY) cfg.trustProxy = /^\d+$/.test(String(env.LIQUID_TRUST_PROXY).trim()) ? Number(env.LIQUID_TRUST_PROXY) : !/^(false|no|off)$/i.test(env.LIQUID_TRUST_PROXY);
  if (env.LIQUID_CORS_CREDENTIALS) cfg.cors = { ...cfg.cors, credentials: /^(1|true|yes|on)$/i.test(env.LIQUID_CORS_CREDENTIALS) };
  if (env.LIQUID_BUDGET_PER_USER) cfg.ai = { ...cfg.ai, budgetPerUserPerDayUsd: num('LIQUID_BUDGET_PER_USER', env.LIQUID_BUDGET_PER_USER) };
  if (env.LIQUID_BUDGET_PER_PROJECT) cfg.ai = { ...cfg.ai, budgetPerProjectPerDayUsd: num('LIQUID_BUDGET_PER_PROJECT', env.LIQUID_BUDGET_PER_PROJECT) };
  if (env.LIQUID_MAX_CONCURRENT) cfg.ai = { ...cfg.ai, maxConcurrent: num('LIQUID_MAX_CONCURRENT', env.LIQUID_MAX_CONCURRENT) };
  if (env.LIQUID_MAX_CONCURRENT_TOTAL) cfg.ai = { ...cfg.ai, maxConcurrentTotal: num('LIQUID_MAX_CONCURRENT_TOTAL', env.LIQUID_MAX_CONCURRENT_TOTAL) };
  if (env.LIQUID_SETTINGS_LOCKED) cfg.ai = { ...cfg.ai, locked: /^(1|true|yes|on)$/i.test(env.LIQUID_SETTINGS_LOCKED) };
  if (env.RESEND_API_KEY && !cfg.email.resendApiKey) cfg.email = { ...cfg.email, resendApiKey: env.RESEND_API_KEY, provider: cfg.email.provider === 'outbox' && raw.email?.provider === undefined ? 'resend' : cfg.email.provider };
  cfg.project = cfg.project || path.basename(cwd);
  cfg.dataDir = path.resolve(cwd, cfg.dataDir);
  if (cfg.source && cfg.source.root) cfg.source = { ...cfg.source, root: path.resolve(cwd, cfg.source.root) };
  for (const [id, p] of Object.entries(cfg.projects || {})) if (p && p.source && p.source.root) p.source.root = path.resolve(cwd, p.source.root);
  if (!['open', 'signed'].includes(cfg.identity.mode)) throw new Error(`identity.mode must be "open" or "signed" (got "${cfg.identity.mode}")`);
  if (cfg.identity.secret) cfg.identity = { ...cfg.identity, secret: refEnv(cfg.identity.secret, env) };
  if (cfg.identity.mode === 'signed' && !cfg.identity.secret && !(cfg.identity.secrets || []).length && !cfg.identity.publicKey && !cfg.identity.jwksUrl) throw new Error('identity.mode is "signed" but nothing can verify tokens: set LIQUID_SECRET (identity.secret), LIQUID_JWKS_URL (identity.jwksUrl) or identity.publicKey');
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error(`port must be 0-65535 (got ${cfg.port})`);
  if (cfg.privacy) {
    for (const r of [...(Array.isArray(cfg.privacy.redact) ? cfg.privacy.redact : []), ...(cfg.privacy.custom || [])]) {
      if (typeof r === 'string') { if (!['emails', 'phones', 'cards', 'ssns', 'ibans', 'ips', 'tokens', 'all'].includes(r)) throw new Error(`privacy.redact: unknown rule "${r}" (emails, phones, cards, ssns, ibans, ips, tokens, all, or { "pattern": "…" })`); }
      else if (r && r.pattern) { try { new RegExp(r.pattern, r.flags || 'g'); } catch (e) { throw new Error(`privacy.redact: bad pattern ${r.pattern}: ${e.message}`); } }
      else throw new Error('privacy.redact entries are rule names or { "pattern": "…", "replace": "…" }');
    }
  }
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
