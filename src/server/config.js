// Configuration: liquid.config.{json,js,mjs} in the project folder, environment variables, defaults.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canSignIn, resolveRef, IDENTITY_OPTIONS } from './identity.js';
import { PROVIDERS, noteConfiguredAi } from './agent/providers.js';
import { ALL_ALERT_EVENTS } from './alerts.js';
import { HOOK_EVENTS, isHookEvent } from './hooks.js';
import { checkGovernance } from './policy.js';
import { createLogger } from './log.js';
import { NUMERIC_OPTIONS, ORIGIN, SSL_MODES, EFFORTS } from './config-schema.js';
import { isPostgresUrl } from './db.js';
// SQLite on a disk the platform wipes (the server logs it at start; `liquid doctor` reports it)
export { ephemeralStorage } from './db.js';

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
  // Whether a page may use a project id that isn't configured. null: decided at start, false when "projects" is set
  // and identity is signed (an invented project name would otherwise get its own budgets), true otherwise.
  allowAnyProject: null,
  identity: { mode: 'open', secret: null, owners: [], sessionHours: 12 },
  // Daily AI spend limits in dollars (null: none): per person (across projects), per project, guests together, per
  // tenant, per owner, and the whole server. streamIdleMs: a streamed reply that sends nothing for this long is
  // treated as timed out (Claude engine).
  ai: { provider: 'auto', model: null, effort: 'medium', maxTurns: 40, maxConcurrent: 3, budgetPerUserPerDayUsd: 10, budgetPerProjectPerDayUsd: null, budgetGuestsPerDayUsd: 5, budgetPerTenantPerDayUsd: null, budgetPerOwnerPerDayUsd: null, budgetPerDayUsd: null, maxCostPerRequestUsd: 10, maxQueued: 200, verifyTimeoutMs: 60000, replyTimeoutMs: 15 * 60000, streamIdleMs: 120000 },
  // agentAccess: who may have the agent read the app's source: "owners" (default), "everyone" or "none".
  source: { root: null, agentAccess: 'owners' },
  // Hosts (besides the app's own origin) that changes may load images, fonts and styles from, e.g. a CDN.
  runtime: { allowHosts: [] },
  functions: { enabled: true, allowHosts: [], secrets: {}, limits: {}, defaultTimezone: 'UTC', maxEmailsPerDay: 20, scheduleJitterMs: 15000 },
  capabilities: [],
  email: { provider: 'outbox', from: 'Liquid <liquid@localhost>', resendApiKey: null, webhook: null },
  repair: { auto: true, maxAttempts: 2, maxPerChangePerDay: 6, applyGlobal: 'review' },
  // Old records are deleted after this many days (0 keeps them forever). Kept changes are never deleted.
  retention: { runsDays: 180, healthDays: 14, logsDays: 30, outboxDays: 30, notificationsDays: 90, requestsDays: 365, promotionsDays: 180, jobsDays: 7, snapshotsDays: 30, guestsDays: 180, auditDays: 0 },
  // Per-server safety limits on the public API (requests per minute), plus how long a client may take to send a whole
  // request (headers and body; event streams are not affected; Node's own default, which Liquid used to turn off) and
  // an optional cap on open connections (0: none).
  // runContextKb: the most page context one AI request may carry; queuedMb: the contexts of requests waiting on this
  // server, together; guestQueued: signed-out guests' requests waiting per project (0: no cap); guestPerAddress: guests'
  // requests in progress per project from one address (0: no cap; raise it for offices behind one NAT address).
  limits: { sessionsPerMinutePerIp: 1200, sessionsPerMinutePerUser: 60, writesPerMinutePerUser: 240, functionCallsPerMinutePerUser: 120, maxConcurrentFunctions: 16, maxConcurrentScheduled: 8, healthReportsPerMinutePerUser: 120, requestTimeoutMs: 300000, maxConnections: 0, runContextKb: 512, queuedMb: 256, guestQueued: 10, guestPerAddress: 3 },
  // /ready: strict: true fails readiness while the database is unavailable too (by default it reports it as degraded)
  ready: { strict: false },
  // owners.from: where owner sessions may use owner powers (CIDR list, like an admin token's "from")
  owners: null,
  promote: { enabled: true, branchPrefix: 'liquid/', maxTurns: 60 },
  proxy: null,
  // Owner alerts to a Slack/Teams/any webhook: { webhook: "env:SLACK_WEBHOOK_URL", events: [...] }
  alerts: null,
  // Governance (all off by default; docs/governance.md): who may ask where, per-group budgets, approvals for changes
  // for everyone ({ ask, everyone: { approvals }, budgets }); lifecycle webhooks ([{ url, secret, events }]); white-label
  // name and icon ({ name, icon }); dashboard embedding ({ frameAncestors, signInUrl }).
  policy: null,
  hooks: [],
  brand: null,
  dashboard: null,
  // Trust X-Forwarded-For/-Proto/-Host from the proxy in front (rate limits by client address, public links).
  trustProxy: true,
  // credentials: true lets Liquid's requests carry cookies, for apps behind a sign-in proxy (data-credentials="include").
  cors: { credentials: false },
  projects: {},
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// What liquid.config.json may write more loosely than Liquid reads it (the JSON Schema takes the same): a number as text
// ("40", every option in NUMERIC_OPTIONS), and a comma-separated text for a list of origins or hosts ("https://a.com,
// https://b.com"). A copy is made where something changes (the caller's object is left alone); each project too.
const NUMBER_TEXT = /^\s*-?\d+(\.\d+)?\s*$/;
const LIST_OPTIONS = ['origins', 'trustProxyFrom', 'runtime.allowHosts', 'functions.allowHosts', 'privacy.redact'];
const setAt = (obj, keys, v) => (keys.length === 1 ? { ...obj, [keys[0]]: v } : { ...obj, [keys[0]]: setAt(obj[keys[0]], keys.slice(1), v) });
const getAt = (obj, keys) => keys.reduce((o, k) => (isObj(o) ? o[k] : undefined), obj);
function readable(raw, inProject = false) {
  if (!isObj(raw)) return raw;
  let out = raw;
  for (const { path: p } of NUMERIC_OPTIONS) {
    const keys = p.split('.');
    const v = getAt(out, keys);
    if (typeof v === 'string' && NUMBER_TEXT.test(v) && isObj(getAt(out, keys.slice(0, -1)) || (keys.length === 1 ? out : null))) out = setAt(out, keys, Number(v));
  }
  for (const p of LIST_OPTIONS) {
    const keys = p.split('.');
    const v = getAt(out, keys);
    if (typeof v === 'string' && (keys.length === 1 || isObj(getAt(out, keys.slice(0, -1))))) out = setAt(out, keys, v.split(',').map((x) => x.trim()).filter(Boolean));
  }
  if (!inProject && isObj(out.projects)) {
    const projects = {}; let changed = false;
    for (const [k, p] of Object.entries(out.projects)) { projects[k] = readable(p, true); if (projects[k] !== p) changed = true; }
    if (changed) out = { ...out, projects };
  }
  return out;
}
export function merge(base, over) {
  if (!isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

// Which variables came from .env files rather than the real environment: an app's own .env often says PORT=3000 for
// the app, which must not make Liquid listen on every interface as if a platform had assigned it.
const envFileKeys = new WeakMap();
let hostHinted = false;

// Read KEY=value lines from .env files next to the config (never overriding variables already set), so
// connectors can say "url": "env:DATABASE_URL" and secrets stay out of liquid.config.json.
export function loadEnvFiles(cwd = process.cwd(), env = process.env, files = ['.env', '.env.local']) {
  const loaded = [];
  if (!envFileKeys.has(env)) envFileKeys.set(env, new Set());
  const mine = envFileKeys.get(env);
  for (const f of files) {
    const file = path.join(cwd, f);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/);
      if (!m) continue;
      let v = (m[2] || '').trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      else v = v.replace(/\s+#.*$/, '');
      if (env[m[1]] === undefined) { env[m[1]] = v; loaded.push(m[1]); mine.add(m[1]); }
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

// "env:NAME" and "file:/path" (a mounted secret) work wherever a secret goes.
const refEnv = (v, env) => (typeof v === 'string' && (v.startsWith('env:') || v.startsWith('file:')) ? resolveRef(v, env) || null : v);

// warnUnknown: log the options Liquid doesn't know (once each); `liquid doctor` passes false and lists them itself.
export function resolveConfig(raw = {}, { cwd = process.cwd(), env = process.env, warnUnknown = true } = {}) {
  let cfg = merge(DEFAULTS, readable(raw));
  delete cfg.$schema; // an editor's pointer to the JSON Schema, not a setting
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
    // a direct (unpooled) connection for LISTEN, schema changes and index builds, when url goes through a pooler
    if (env.LIQUID_DATABASE_DIRECT_URL) d.directUrl = env.LIQUID_DATABASE_DIRECT_URL;
    if (d.directUrl != null && d.directUrl !== '') {
      d.directUrl = refEnv(d.directUrl, env);
      if (!d.directUrl || !isPostgresUrl(d.directUrl)) throw new Error(`database.directUrl must be a postgres:// URL (the same database without the pooler)${typeof cfg.database.directUrl === 'string' && cfg.database.directUrl.startsWith('env:') && !d.directUrl ? ` (${cfg.database.directUrl.slice(4)} is not set)` : ''}`);
    } else delete d.directUrl;
    // ssl: a mode word or true/false (an object used to pass here and stop the server when it connected)
    if (d.ssl != null && d.ssl !== '' && !(typeof d.ssl === 'boolean' || (typeof d.ssl === 'string' && SSL_MODES.includes(d.ssl.trim().toLowerCase())))) throw new Error(`database.ssl must be ${SSL_MODES.map((m) => `"${m}"`).join(', ')} or true / false (got ${JSON.stringify(d.ssl)}); the server's CA certificate goes in database.ca`);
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
  if (cfg.basePath != null && typeof cfg.basePath !== 'string') throw new Error(`basePath must be a path such as "/liquid" (got ${JSON.stringify(cfg.basePath)})`);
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
  // LIQUID_PORT, or the port a platform assigns (Heroku/Render/Railway/Cloud Run/Fly set PORT, Azure WEBSITES_PORT).
  // Kubernetes puts LIQUID_PORT=tcp://10.0.0.1:80 in every pod once a Service named "liquid" exists (service links):
  // that describes the Service, not where to listen, so it is ignored.
  const liquidPort = env.LIQUID_PORT && !/^[a-z]+:\/\//i.test(String(env.LIQUID_PORT)) ? env.LIQUID_PORT : null;
  const port = liquidPort || env.PORT || env.WEBSITES_PORT;
  if (port) cfg.port = num(liquidPort ? 'LIQUID_PORT' : env.PORT ? 'PORT' : 'WEBSITES_PORT', port);
  if (env.LIQUID_HOST) cfg.host = env.LIQUID_HOST;
  // Which platform variable chose the port, if one did (decided below, once identity is known). Not when LIQUID_PORT
  // chose it, and not a PORT from an app's .env file: a PORT left in a developer's shell (direnv, foreman) must not
  // open Liquid to the network.
  const portVar = !liquidPort && !env.LIQUID_HOST && raw.host === undefined ? ['PORT', 'WEBSITES_PORT'].find((k) => env[k]) : null;
  const platformPort = portVar && !(envFileKeys.get(env) || new Set()).has(portVar) ? portVar : null;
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
  // The rest of the AI settings, for deployments configured by environment alone (any OpenAI-compatible endpoint).
  if (env.LIQUID_AI_BASE_URL) cfg.ai = { ...cfg.ai, baseUrl: env.LIQUID_AI_BASE_URL };
  if (env.LIQUID_AI_API_KEY) cfg.ai = { ...cfg.ai, apiKey: env.LIQUID_AI_API_KEY };
  if (env.LIQUID_AI_CONTEXT_TOKENS) cfg.ai = { ...cfg.ai, contextTokens: num('LIQUID_AI_CONTEXT_TOKENS', env.LIQUID_AI_CONTEXT_TOKENS) };
  if (env.LIQUID_AI_MAX_TOKENS) cfg.ai = { ...cfg.ai, maxTokens: num('LIQUID_AI_MAX_TOKENS', env.LIQUID_AI_MAX_TOKENS) };
  if (env.LIQUID_AI_TIMEOUT_MS) cfg.ai = { ...cfg.ai, requestTimeoutMs: num('LIQUID_AI_TIMEOUT_MS', env.LIQUID_AI_TIMEOUT_MS) };
  if (env.LIQUID_AI_MAX_TURNS) cfg.ai = { ...cfg.ai, maxTurns: num('LIQUID_AI_MAX_TURNS', env.LIQUID_AI_MAX_TURNS) };
  if (env.LIQUID_AI_STREAM) cfg.ai = { ...cfg.ai, stream: /^(1|true|yes|on)$/i.test(env.LIQUID_AI_STREAM) };
  if (env.LIQUID_AI_SYSTEM_ROLE) cfg.ai = { ...cfg.ai, systemRole: env.LIQUID_AI_SYSTEM_ROLE };
  for (const [k, key] of [['LIQUID_AI_HEADERS', 'headers'], ['LIQUID_AI_EXTRA_BODY', 'extraBody'], ['LIQUID_AI_FALLBACK', 'fallback']]) {
    if (env[k]) { try { cfg.ai = { ...cfg.ai, [key]: JSON.parse(env[k]) }; } catch (e) { throw new Error(`${k} must be JSON (${e.message})`); } }
  }
  if (env.LIQUID_MOCK) cfg.ai = { ...cfg.ai, provider: 'mock', mock: path.resolve(cwd, env.LIQUID_MOCK) };
  if (env.LIQUID_DATA_DIR) cfg.dataDir = env.LIQUID_DATA_DIR;
  if (env.LIQUID_ALERT_WEBHOOK) cfg.alerts = { ...(cfg.alerts || {}), webhook: env.LIQUID_ALERT_WEBHOOK };
  if (env.LIQUID_REDACT) cfg.privacy = { ...(cfg.privacy || {}), redact: env.LIQUID_REDACT.split(',').map((x) => x.trim()).filter(Boolean) };
  if (env.LIQUID_METRICS_PUBLIC) cfg.metrics = { ...(cfg.metrics || {}), public: /^(1|true|yes|on)$/i.test(env.LIQUID_METRICS_PUBLIC) };
  if (env.LIQUID_TRUST_PROXY_FROM) cfg.trustProxyFrom = list(env.LIQUID_TRUST_PROXY_FROM);
  if (env.LIQUID_TRUST_PROXY) cfg.trustProxy = /^\d+$/.test(String(env.LIQUID_TRUST_PROXY).trim()) ? Number(env.LIQUID_TRUST_PROXY) : !/^(false|no|off)$/i.test(env.LIQUID_TRUST_PROXY);
  if (env.LIQUID_CORS_CREDENTIALS) cfg.cors = { ...cfg.cors, credentials: /^(1|true|yes|on)$/i.test(env.LIQUID_CORS_CREDENTIALS) };
  if (env.LIQUID_BUDGET_PER_USER) cfg.ai = { ...cfg.ai, budgetPerUserPerDayUsd: num('LIQUID_BUDGET_PER_USER', env.LIQUID_BUDGET_PER_USER) };
  if (env.LIQUID_BUDGET_PER_PROJECT) cfg.ai = { ...cfg.ai, budgetPerProjectPerDayUsd: num('LIQUID_BUDGET_PER_PROJECT', env.LIQUID_BUDGET_PER_PROJECT) };
  if (env.LIQUID_BUDGET_PER_TENANT) cfg.ai = { ...cfg.ai, budgetPerTenantPerDayUsd: num('LIQUID_BUDGET_PER_TENANT', env.LIQUID_BUDGET_PER_TENANT) };
  if (env.LIQUID_BUDGET_PER_OWNER) cfg.ai = { ...cfg.ai, budgetPerOwnerPerDayUsd: num('LIQUID_BUDGET_PER_OWNER', env.LIQUID_BUDGET_PER_OWNER) };
  if (env.LIQUID_BUDGET_PER_DAY) cfg.ai = { ...cfg.ai, budgetPerDayUsd: num('LIQUID_BUDGET_PER_DAY', env.LIQUID_BUDGET_PER_DAY) };
  if (env.LIQUID_BUDGET_GUESTS) cfg.ai = { ...cfg.ai, budgetGuestsPerDayUsd: num('LIQUID_BUDGET_GUESTS', env.LIQUID_BUDGET_GUESTS) };
  if (env.LIQUID_AI_STREAM_IDLE_MS) cfg.ai = { ...cfg.ai, streamIdleMs: num('LIQUID_AI_STREAM_IDLE_MS', env.LIQUID_AI_STREAM_IDLE_MS) };
  if (env.LIQUID_ALLOW_ANY_PROJECT) cfg.allowAnyProject = /^(1|true|yes|on)$/i.test(env.LIQUID_ALLOW_ANY_PROJECT);
  // the admin plane (app.js reads them; validated below): admin.from and metrics.from address lists
  if (env.LIQUID_ADMIN_FROM) cfg.admin = { ...(cfg.admin || {}), from: list(env.LIQUID_ADMIN_FROM) };
  // admin.origins: the pages (origins) that may call /v1/admin/* from a browser; "none" for no page but the dashboard
  if (env.LIQUID_ADMIN_ORIGINS) cfg.admin = { ...(cfg.admin || {}), origins: /^\s*none\s*$/i.test(env.LIQUID_ADMIN_ORIGINS) ? [] : list(env.LIQUID_ADMIN_ORIGINS) };
  if (env.LIQUID_METRICS_FROM) cfg.metrics = { ...(cfg.metrics || {}), from: list(env.LIQUID_METRICS_FROM) };
  // LIQUID_PAUSED=proj1,proj2 or * : those projects start paused (scope "all": no changes apply); the pause itself
  // is app.js's (kv paused:<project>), this is where a deployment can force it
  if (env.LIQUID_PAUSED) cfg.paused = { projects: list(env.LIQUID_PAUSED), scope: 'all', source: 'LIQUID_PAUSED' };
  // read by app.js; here so `liquid doctor` and the config view can see whether they are set (never their values)
  if (env.LIQUID_SESSION_SECRETS || env.LIQUID_SESSION_SECRET) cfg.sessionSecrets = list(env.LIQUID_SESSION_SECRETS || env.LIQUID_SESSION_SECRET).length;
  if (env.LIQUID_DB_MIGRATE) cfg.database = cfg.database ? { ...cfg.database, migrate: !/^(off|0|false|no)$/i.test(String(env.LIQUID_DB_MIGRATE).trim()) } : cfg.database;
  if (env.LIQUID_MAX_CONCURRENT) cfg.ai = { ...cfg.ai, maxConcurrent: num('LIQUID_MAX_CONCURRENT', env.LIQUID_MAX_CONCURRENT) };
  if (env.LIQUID_MAX_CONCURRENT_TOTAL) cfg.ai = { ...cfg.ai, maxConcurrentTotal: num('LIQUID_MAX_CONCURRENT_TOTAL', env.LIQUID_MAX_CONCURRENT_TOTAL) };
  if (env.LIQUID_SETTINGS_LOCKED) cfg.ai = { ...cfg.ai, locked: /^(1|true|yes|on)$/i.test(env.LIQUID_SETTINGS_LOCKED) };
  if (env.LIQUID_REQUEST_TIMEOUT_MS) cfg.limits = { ...cfg.limits, requestTimeoutMs: num('LIQUID_REQUEST_TIMEOUT_MS', env.LIQUID_REQUEST_TIMEOUT_MS) };
  if (env.LIQUID_MAX_CONNECTIONS) cfg.limits = { ...cfg.limits, maxConnections: num('LIQUID_MAX_CONNECTIONS', env.LIQUID_MAX_CONNECTIONS) };
  if (env.LIQUID_APPROVALS) cfg.policy = { ...(cfg.policy || {}), everyone: { ...((cfg.policy || {}).everyone || {}), approvals: num('LIQUID_APPROVALS', env.LIQUID_APPROVALS) } };
  if (env.LIQUID_PUBLISH_FROM) cfg.policy = { ...(cfg.policy || {}), everyone: { ...((cfg.policy || {}).everyone || {}), publishFrom: String(env.LIQUID_PUBLISH_FROM).trim().toLowerCase() } };
  if (env.LIQUID_OWNERS_FROM) cfg.owners = { ...(cfg.owners || {}), from: list(env.LIQUID_OWNERS_FROM) };
  if (env.LIQUID_READY_STRICT) cfg.ready = { ...(cfg.ready || {}), strict: /^(1|true|yes|on)$/i.test(String(env.LIQUID_READY_STRICT).trim()) };
  if (env.LIQUID_AI_BREAKER && /^(0|off|false|no)$/i.test(String(env.LIQUID_AI_BREAKER).trim())) cfg.ai = { ...cfg.ai, breaker: false };
  if (env.LIQUID_BRAND_NAME || env.LIQUID_BRAND_ICON) cfg.brand = { ...(cfg.brand || {}), ...(env.LIQUID_BRAND_NAME ? { name: env.LIQUID_BRAND_NAME } : {}), ...(env.LIQUID_BRAND_ICON ? { icon: env.LIQUID_BRAND_ICON } : {}) };
  if (env.LIQUID_FRAME_ANCESTORS) cfg.dashboard = { ...(cfg.dashboard || {}), frameAncestors: list(env.LIQUID_FRAME_ANCESTORS) };
  if (env.LIQUID_SIGNIN_URL) cfg.dashboard = { ...(cfg.dashboard || {}), signInUrl: env.LIQUID_SIGNIN_URL };
  if (env.LIQUID_HOOKS) { try { cfg.hooks = JSON.parse(env.LIQUID_HOOKS); } catch (e) { throw new Error(`LIQUID_HOOKS must be JSON, e.g. [{"url":"https://…","events":["change.global"]}] (${e.message})`); } }
  if (env.RESEND_API_KEY && !cfg.email.resendApiKey) cfg.email = { ...cfg.email, resendApiKey: env.RESEND_API_KEY, provider: cfg.email.provider === 'outbox' && raw.email?.provider === undefined ? 'resend' : cfg.email.provider };
  cfg.project = cfg.project || path.basename(cwd);
  cfg.dataDir = path.resolve(cwd, cfg.dataDir);
  if (cfg.source && cfg.source.root) cfg.source = { ...cfg.source, root: path.resolve(cwd, cfg.source.root) };
  for (const [id, p] of Object.entries(cfg.projects || {})) if (p && p.source && p.source.root) p.source.root = path.resolve(cwd, p.source.root);
  if (!['open', 'signed'].includes(cfg.identity.mode)) throw new Error(`identity.mode must be "open" or "signed" (got "${cfg.identity.mode}")`);
  if (cfg.identity.secret) cfg.identity = { ...cfg.identity, secret: refEnv(cfg.identity.secret, env) };
  // the other secrets, resolved once here so every part of Liquid sees the value (signing, AI keys, email, alerts)
  if (Array.isArray(cfg.identity.secrets)) cfg.identity = { ...cfg.identity, secrets: cfg.identity.secrets.map((x) => refEnv(x, env)).filter(Boolean) };
  if (cfg.backendSecret) cfg.backendSecret = refEnv(cfg.backendSecret, env);
  if (cfg.ai && typeof cfg.ai.apiKey === 'string' && cfg.ai.apiKey.startsWith('file:')) cfg.ai = { ...cfg.ai, apiKey: refEnv(cfg.ai.apiKey, env) };
  if (cfg.ai && cfg.ai.fallback && typeof cfg.ai.fallback.apiKey === 'string' && cfg.ai.fallback.apiKey.startsWith('file:')) cfg.ai = { ...cfg.ai, fallback: { ...cfg.ai.fallback, apiKey: refEnv(cfg.ai.fallback.apiKey, env) } };
  if (cfg.email) {
    const e = { ...cfg.email };
    for (const k of ['resendApiKey']) if (e[k]) e[k] = refEnv(e[k], env);
    if (e.smtp && typeof e.smtp === 'object') e.smtp = { ...e.smtp, ...(e.smtp.pass ? { pass: refEnv(e.smtp.pass, env) } : {}), ...(e.smtp.url ? { url: refEnv(e.smtp.url, env) } : {}) };
    if (e.webhook && typeof e.webhook === 'object' && e.webhook.secret) e.webhook = { ...e.webhook, secret: refEnv(e.webhook.secret, env) };
    cfg.email = e;
  }
  // alerts: unknown event names are refused (a typo would silently send nothing)
  for (const [where, al] of [['alerts', cfg.alerts], ...Object.entries(cfg.projects || {}).map(([k, p]) => [`projects.${k}.alerts`, p && p.alerts])]) {
    if (!al) continue;
    const bad = (Array.isArray(al.events) ? al.events : []).filter((ev) => !ALL_ALERT_EVENTS.includes(ev));
    if (bad.length) throw new Error(`${where}.events: unknown event${bad.length > 1 ? 's' : ''} ${bad.map((b) => `"${b}"`).join(', ')} (known: ${ALL_ALERT_EVENTS.join(', ')})`);
  }
  if (cfg.alerts && cfg.alerts.secret) cfg.alerts = { ...cfg.alerts, secret: refEnv(cfg.alerts.secret, env) };
  // hooks, policy, context rules, agent tools, brand and dashboard: checked here, for the base configuration and each
  // project's (merged) one, so a typo stops the start instead of silently doing nothing
  const projectsCfg = cfg.projects || {};
  for (const [where, c] of [['', cfg], ...Object.keys(projectsCfg).map((k) => [`projects.${k}`, merge({ ...cfg, projects: undefined }, projectsCfg[k] || {})])]) {
    checkHooks(c.hooks, where ? `${where}.hooks` : 'hooks');
    checkGovernance(askWho(c, where), where);
  }
  if (cfg.identity.mode === 'signed' && !canSignIn(cfg.identity)) throw new Error('identity.mode is "signed" but nothing can verify tokens: set LIQUID_SECRET (identity.secret), LIQUID_JWKS_URL (identity.jwksUrl), identity.publicKey, identity.keyUrl, identity.introspectionUrl / userinfoUrl, or identity.trustedHeaders');
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error(`port must be 0-65535 (got ${cfg.port})`);
  // A port the platform assigned is reached from outside the container: listen on every interface, IPv6 included
  // (Fly.io's private network, IPv6-only clusters; `liquid start` falls back to 0.0.0.0 without IPv6). Only on a
  // platform Liquid recognises, or with signed identity: open identity lets anyone claim an owner's id, so a laptop with
  // a stray PORT stays on this machine (with a hint). LIQUID_HOST, or "host" in the config, always decides.
  if (platformPort) {
    if (detectPlatform(env).name || cfg.identity.mode === 'signed') cfg.host = '::';
    else if (env === process.env && !hostHinted) { hostHinted = true; createLogger().warn(`[liquid] ${platformPort}=${env[platformPort]} sets the port, but Liquid stays on this machine (127.0.0.1): no hosting platform was recognised and identity is open. To be reachable from other machines, set LIQUID_HOST=:: (with signed identity).`); }
  }
  if (cfg.privacy) {
    for (const r of [...(Array.isArray(cfg.privacy.redact) ? cfg.privacy.redact : []), ...(cfg.privacy.custom || [])]) {
      if (typeof r === 'string') { if (!['emails', 'phones', 'cards', 'ssns', 'ibans', 'ips', 'tokens', '!tokens', 'all'].includes(r)) throw new Error(`privacy.redact: unknown rule "${r}" (emails, phones, cards, ssns, ibans, ips, tokens, all, "!tokens" to stop the default token redaction, or { "pattern": "…" })`); }
      else if (r && r.pattern) { try { new RegExp(r.pattern, r.flags || 'g'); } catch (e) { throw new Error(`privacy.redact: bad pattern ${r.pattern}: ${e.message}`); } }
      else throw new Error('privacy.redact entries are rule names or { "pattern": "…", "replace": "…" }');
    }
  }
  // allowAnyProject: false by default once projects are configured and identity is signed (a made-up project name
  // would get budgets of its own); otherwise true, as before. An explicit value always wins.
  // cfg.allowAnyProjectExplicit (not enumerable): whether the config file or LIQUID_ALLOW_ANY_PROJECT set it, so the
  // server can keep any-project on for an existing deployment whose database already has unconfigured projects.
  Object.defineProperty(cfg, 'allowAnyProjectExplicit', { value: cfg.allowAnyProject != null, enumerable: false, configurable: true, writable: true });
  if (cfg.allowAnyProject == null) cfg.allowAnyProject = !(Object.keys(cfg.projects || {}).length && cfg.identity.mode === 'signed');
  checkPlatform(cfg, raw);
  for (const [k, p] of Object.entries(cfg.projects || {})) if (p && typeof p === 'object') checkPlatform(merge({ ...cfg, projects: undefined }, p), p, `projects.${k}.`);
  cfg.cwd = cwd;
  // keys and header sets from the configuration (and the environment) may only go to the endpoints configured with
  // them (agent/providers.js): recorded for the base configuration and every project's
  try { noteConfiguredAi(cfg.ai); for (const k of Object.keys(cfg.projects || {})) noteConfiguredAi(merge({ ...cfg, projects: undefined }, cfg.projects[k] || {}).ai); } catch (_) {}
  // Options Liquid doesn't know (a typo such as "orgins" is otherwise silently ignored): warned once each at start.
  const unknown = unknownOptions(raw);
  Object.defineProperty(cfg, 'unknownOptions', { value: unknown, enumerable: false });
  if (warnUnknown && env === process.env) for (const u of unknown) { if (warnedUnknown.has(u.path)) continue; warnedUnknown.add(u.path); createLogger().warn(`[liquid] ${unknownMessage(u)}`); }
  return cfg;
}
const warnedUnknown = new Set();
export const unknownMessage = (u) => `"${u.path}" is not a Liquid option${u.suggestion ? ` (did you mean "${u.suggestion}"?)` : ''}. It is ignored.`;

// ---------- options added for the admin plane, separation of duties, spend limits and streaming ----------
const ROLES = ['admin', 'deployer', 'auditor'];
const RULE_OPS = ['claim', 'equals', 'includes', 'in', 'endsWith', 'matches', 'truthy', 'exists'];
function checkCidrs(v, where) {
  if (v == null) return;
  if (!Array.isArray(v)) throw new Error(`${where} must be a list of addresses or CIDR ranges, e.g. ["10.0.0.0/8", "203.0.113.7"]`);
  for (const c of v) {
    const [ip, bits, extra] = String(c).trim().split('/');
    const type = net.isIP(ip);
    const max = type === 4 ? 32 : 128;
    if (!type || extra !== undefined || (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= max))) throw new Error(`${where}: "${c}" is not an IP address or CIDR range (such as 10.0.0.0/8 or 2001:db8::/32)`);
  }
}
// Origin patterns (origins, admin.origins): "*", or scheme://host[:port] where * stands for host labels or a port.
// (ORIGIN, SSL_MODES and EFFORTS live in config-schema.js, which the JSON Schema is made from)
export { ORIGIN as ORIGIN_PATTERN, SSL_MODES, EFFORTS };
export function checkOrigins(v, where) {
  if (v == null) return;
  if (!Array.isArray(v)) throw new Error(`${where} must be a list of origins, e.g. ["https://admin.example.com"]`);
  for (const o of v) {
    if (o === '*') continue;
    if (typeof o !== 'string' || !ORIGIN.test(o) || /\/$/.test(o)) throw new Error(`${where}: "${o}" is not an origin: write scheme://host[:port] with no path or trailing slash, e.g. "https://admin.example.com" or "https://*.example.com"`);
  }
}
// The origins allowed to call /v1/admin/* from a browser (admin.origins), or null when not set: then the same as every
// other route (origins, and each project's).
export const adminOriginsOf = (cfg) => (cfg && cfg.admin && Array.isArray(cfg.admin.origins) ? cfg.admin.origins.map(String) : null);

// What 0 means: budgetPerUserPerDayUsd and budgetPerProjectPerDayUsd keep their old meaning (0 = no limit), and
// maxCostPerRequestUsd 0 = no cap; every other daily limit (guests, tenant, owner, the whole server) 0 = nothing allowed.
const ZERO_MEANS = { budgetPerUserPerDayUsd: 'no limit', budgetPerProjectPerDayUsd: 'no limit', maxCostPerRequestUsd: 'no cap' };
const dollars = (v, where) => { if (v == null) return; const n = Number(v); if (v === '' || typeof v === 'boolean' || !Number.isFinite(n) || n < 0) throw new Error(`${where} must be a number of dollars (0 or more), or null for no limit; 0 means ${ZERO_MEANS[String(where).split('.').pop()] || 'nothing is allowed'} (got ${JSON.stringify(v)})`); };
// numbers checked elsewhere with their own words (dollars, the AI timeouts, prices, the port, approvals)
const NUMBERS_CHECKED_ELSEWHERE = /^(ai\.(budget\w+|maxCostPerRequestUsd|streamIdleMs|requestTimeoutMs|prices\.\w+)|port|policy\.everyone\.approvals)$/;
function checkPlatform(cfg, raw = {}, at = '') {
  const ai = cfg.ai || {};
  // every numeric option: a number (or a number as text, read above) within the range the JSON Schema gives
  for (const { path: p, integer, minimum, maximum } of NUMERIC_OPTIONS) {
    if (NUMBERS_CHECKED_ELSEWHERE.test(p)) continue;
    const v = getAt(cfg, p.split('.'));
    if (v == null) continue;
    const ok = typeof v === 'number' && Number.isFinite(v) && (!integer || Number.isInteger(v)) && (minimum == null || v >= minimum) && (maximum == null || v <= maximum);
    if (!ok) throw new Error(`${at}${p} must be ${integer ? 'a whole number' : 'a number'}${minimum != null && maximum != null ? ` from ${minimum} to ${maximum}` : minimum != null ? ` of ${minimum} or more` : ''} (got ${JSON.stringify(v)})`);
  }
  if (ai.effort != null && !EFFORTS.includes(ai.effort)) { const sug = suggest(String(ai.effort), EFFORTS); throw new Error(`${at}ai.effort must be ${EFFORTS.map((e) => `"${e}"`).join(', ')} (got ${JSON.stringify(ai.effort)}${sug ? `; did you mean "${sug}"?` : ''})`); }
  const claimsMap = cfg.identity && cfg.identity.claims;
  if (claimsMap != null) {
    if (!isObj(claimsMap)) throw new Error(`${at}identity.claims must map names to claims, e.g. { "id": "sub", "tenant": "org_id" }`);
    for (const [k, v] of Object.entries(claimsMap)) if (v != null && typeof v !== 'string') throw new Error(`${at}identity.claims.${k} must be the name of one claim (text, dots reach into objects), e.g. "org.id" (got ${JSON.stringify(v)})`);
  }
  for (const k of ['budgetPerUserPerDayUsd', 'budgetPerProjectPerDayUsd', 'budgetGuestsPerDayUsd', 'budgetPerTenantPerDayUsd', 'budgetPerOwnerPerDayUsd', 'budgetPerDayUsd', 'maxCostPerRequestUsd']) dollars(ai[k], `${at}ai.${k}`);
  if (ai.streamIdleMs != null && ai.streamIdleMs !== 0 && !(Number(ai.streamIdleMs) >= 1000)) throw new Error(`${at}ai.streamIdleMs must be at least 1000 (milliseconds), or 0 to turn the stall check off (got ${JSON.stringify(ai.streamIdleMs)})`);
  // ai.prices: dollars per million tokens (cacheRead / cacheWrite: prompt-cache reads and writes; default the model's own
  // ratios to its input price)
  if (ai.prices != null) {
    if (typeof ai.prices !== 'object' || Array.isArray(ai.prices)) throw new Error(`${at}ai.prices must be { "input": 3, "output": 15 } (dollars per million tokens; optional "cacheRead", "cacheWrite")`);
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) { const v = ai.prices[k]; if (v != null && v !== '' && !(Number.isFinite(Number(v)) && Number(v) >= 0 && typeof v !== 'boolean')) throw new Error(`${at}ai.prices.${k} must be a number of dollars per million tokens (got ${JSON.stringify(v)})`); }
  }
  if (ai.requestTimeoutMs != null && !(Number(ai.requestTimeoutMs) >= 1000)) throw new Error(`${at}ai.requestTimeoutMs must be at least 1000 (milliseconds) (got ${JSON.stringify(ai.requestTimeoutMs)})`);
  // ai.provider: a typo would only show up as errors on the dashboard; refuse it at start, with the likely name
  for (const [where, prov] of [[`${at}ai.provider`, ai.provider], [`${at}ai.fallback.provider`, ai.fallback && ai.fallback.provider]]) {
    if (prov == null || prov === '') continue;
    const ids = ['auto', 'mock', ...PROVIDERS.map((x) => x.id)];
    if (!ids.includes(String(prov))) { const s = suggest(String(prov), ids); throw new Error(`${where}: unknown AI provider "${prov}"${s ? ` (did you mean "${s}"?)` : ''}. Known: ${ids.filter((x) => x !== 'mock').join(', ')}`); }
  }
  if (cfg.allowAnyProject != null && typeof cfg.allowAnyProject !== 'boolean') throw new Error(`${at}allowAnyProject must be true or false`);
  // admin tokens: strings (the old form) or { name, token, role, projects, from }
  if (raw.adminToken != null && typeof raw.adminToken !== 'string') throw new Error(`${at}adminToken must be a string (or "env:NAME" / "file:/path")`);
  if (raw.adminTokens != null) {
    if (!Array.isArray(raw.adminTokens)) throw new Error(`${at}adminTokens must be a list of tokens or { "name", "token", "role", "projects", "from" }`);
    const names = new Set();
    raw.adminTokens.forEach((t, i) => {
      const w = `${at}adminTokens[${i}]`;
      if (typeof t === 'string') { if (!t.trim()) throw new Error(`${w} is empty`); names.add(`token-${i + 1}`); return; }
      if (!t || typeof t !== 'object' || Array.isArray(t)) throw new Error(`${w} must be a token or { "name", "token", "role", "projects", "from" }`);
      const bad = Object.keys(t).filter((k) => !['name', 'token', 'role', 'projects', 'from'].includes(k));
      if (bad.length) throw new Error(`${w}: unknown key${bad.length > 1 ? 's' : ''} ${bad.join(', ')} (known: name, token, role, projects, from)`);
      if (typeof t.token !== 'string' || !t.token.trim()) throw new Error(`${w}.token is missing (the token itself, or "env:NAME" / "file:/path")`);
      if (t.name != null && (typeof t.name !== 'string' || !/^[A-Za-z0-9_.@-]{1,64}$/.test(t.name))) throw new Error(`${w}.name must be 1-64 letters, digits, ".", "_", "-" or "@" (it names the token in the audit log as admin:<name>)`);
      const name = t.name || `token-${i + 1}`;
      if (names.has(name)) throw new Error(`${w}: two admin tokens are named "${name}"`);
      names.add(name);
      if (t.role != null && !ROLES.includes(t.role)) throw new Error(`${w}.role must be ${ROLES.map((r) => `"${r}"`).join(', ')} (got "${t.role}")`);
      if (t.projects != null && !(Array.isArray(t.projects) && t.projects.every((x) => typeof x === 'string' && x))) throw new Error(`${w}.projects must be a list of project ids`);
      checkCidrs(t.from, `${w}.from`);
    });
  }
  if (cfg.admin != null) {
    const a = cfg.admin;
    if (typeof a !== 'object' || Array.isArray(a)) throw new Error(`${at}admin must be an object: { "from": [...], "rules": [...], "origins": [...] }`);
    const bad = Object.keys(a).filter((k) => !['from', 'rules', 'origins'].includes(k));
    if (bad.length) throw new Error(`${at}admin: unknown key${bad.length > 1 ? 's' : ''} ${bad.join(', ')} (known: from, rules, origins)`);
    checkCidrs(a.from, `${at}admin.from`);
    if (a.origins != null) {
      // server-wide: the browser's preflight for /v1/admin/* is answered before any project is known
      if (at && raw && raw.admin && raw.admin.origins !== undefined) throw new Error(`${at}admin.origins: set admin.origins at the top level (it is the same for every project)`);
      checkOrigins(a.origins, `${at}admin.origins`);
    }
    if (a.rules != null) {
      if (!Array.isArray(a.rules)) throw new Error(`${at}admin.rules must be a list of claim rules with a role, e.g. [{ "claim": "groups", "includes": "liquid-admins", "role": "admin" }]`);
      a.rules.forEach((r, i) => {
        const w = `${at}admin.rules[${i}]`;
        if (!r || typeof r !== 'object' || !r.claim) throw new Error(`${w} needs a "claim" (like identity.ownerRules), e.g. { "claim": "groups", "includes": "liquid-admins", "role": "admin" }`);
        const unknown = Object.keys(r).filter((k) => ![...RULE_OPS, 'role', 'projects'].includes(k));
        if (unknown.length) throw new Error(`${w}: unknown key${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} (known: ${[...RULE_OPS, 'role', 'projects'].join(', ')})`);
        if (r.role != null && !ROLES.includes(r.role)) throw new Error(`${w}.role must be ${ROLES.map((x) => `"${x}"`).join(', ')}`);
        if (r.projects != null && !(Array.isArray(r.projects) && r.projects.every((x) => typeof x === 'string' && x))) throw new Error(`${w}.projects must be a list of project ids`);
        if (r.matches != null) { try { new RegExp(String(r.matches)); } catch (e) { throw new Error(`${w}.matches: ${e.message}`); } }
      });
    }
  }
  if (cfg.metrics != null && typeof cfg.metrics === 'object') checkCidrs(cfg.metrics.from, `${at}metrics.from`);
  const ev = cfg.policy && cfg.policy.everyone;
  if (ev && typeof ev === 'object') {
    if (ev.approvers != null && !['any', 'owners'].includes(ev.approvers)) throw new Error(`${at}policy.everyone.approvers must be "any" (default) or "owners" (only signed-in owners, never the requester, count as approvers)`);
    if (ev.approveRollouts != null && typeof ev.approveRollouts !== 'boolean') throw new Error(`${at}policy.everyone.approveRollouts must be true or false`);
    if (ev.publishFrom != null && !['anywhere', 'dashboard', 'admin'].includes(ev.publishFrom)) throw new Error(`${at}policy.everyone.publishFrom must be "anywhere" (default), "dashboard" (changes for everyone only from the dashboard or with an admin token) or "admin" (only with an admin token) (got ${JSON.stringify(ev.publishFrom)})`);
  }
  if (cfg.owners != null) {
    // (a list of owner ids belongs in identity.owners: "owners" at the top level is where owner sessions may be used)
    if (Array.isArray(cfg.owners)) throw new Error(`${at}owners is a list: did you mean identity.owners (who the owners are, e.g. { "identity": { "owners": ["alice"] } })? The top-level owners is { "from": ["10.0.0.0/8"] }: where owner sessions may use owner powers`);
    if (typeof cfg.owners !== 'object') throw new Error(`${at}owners must be an object: { "from": ["10.0.0.0/8"] } (owner ids go in identity.owners)`);
    const bad = Object.keys(cfg.owners).filter((k) => k !== 'from');
    if (bad.length) throw new Error(`${at}owners: unknown key${bad.length > 1 ? 's' : ''} ${bad.join(', ')} (known: from)`);
    checkCidrs(cfg.owners.from, `${at}owners.from`);
  }
  if (cfg.ready != null) {
    if (typeof cfg.ready !== 'object' || Array.isArray(cfg.ready)) throw new Error(`${at}ready must be an object: { "strict": true }`);
    if (cfg.ready.strict != null && typeof cfg.ready.strict !== 'boolean') throw new Error(`${at}ready.strict must be true or false (LIQUID_READY_STRICT=1)`);
  }
  if (cfg.client != null && typeof cfg.client === 'object' && cfg.client.signedCode != null && typeof cfg.client.signedCode !== 'boolean') throw new Error(`${at}client.signedCode must be true or false`);
  if (ai.breaker != null && ai.breaker !== false) {
    if (typeof ai.breaker !== 'object' || Array.isArray(ai.breaker)) throw new Error(`${at}ai.breaker must be false (off) or { "failures": 3, "windowMs": 60000, "maxOpenMs": 300000 }`);
    const bad = Object.keys(ai.breaker).filter((k) => !['failures', 'windowMs', 'maxOpenMs'].includes(k));
    if (bad.length) throw new Error(`${at}ai.breaker: unknown key${bad.length > 1 ? 's' : ''} ${bad.join(', ')} (known: failures, windowMs, maxOpenMs)`);
  }
  if (cfg.database && typeof cfg.database === 'object' && cfg.database.migrate != null && typeof cfg.database.migrate !== 'boolean') throw new Error(`${at}database.migrate must be true or false (LIQUID_DB_MIGRATE=off: never change the schema)`);
}

// Every admin token, from the config (adminToken, adminTokens) and the environment (LIQUID_ADMIN_TOKEN,
// LIQUID_ADMIN_TOKENS=name:token,name2:token2; an entry without ":" is an unnamed "token-N"), with env:/file: values
// read: [{ name, token, role, projects, from }]. Empty when none is configured (app.js then generates one).
export function adminTokenList(cfg = {}, env = process.env) {
  const out = []; const seen = new Set();
  const add = (t) => { if (!t.token || seen.has(t.token)) return; seen.add(t.token); out.push({ role: 'admin', projects: null, from: null, ...t }); };
  if (env.LIQUID_ADMIN_TOKEN) add({ name: 'admin', token: String(env.LIQUID_ADMIN_TOKEN).trim() });
  String(env.LIQUID_ADMIN_TOKENS || '').split(',').map((x) => x.trim()).filter(Boolean).forEach((e, i) => {
    const at = e.indexOf(':');
    if (at > 0 && /^[A-Za-z0-9_.@-]{1,64}$/.test(e.slice(0, at))) add({ name: e.slice(0, at), token: e.slice(at + 1).trim() });
    else add({ name: `token-${i + 1}`, token: e });
  });
  if (typeof cfg.adminToken === 'string' && cfg.adminToken) add({ name: 'admin', token: refEnv(cfg.adminToken, env) });
  (Array.isArray(cfg.adminTokens) ? cfg.adminTokens : []).forEach((t, i) => {
    if (typeof t === 'string') add({ name: `token-${i + 1}`, token: refEnv(t, env) });
    else if (t && typeof t === 'object') add({ name: t.name || `token-${i + 1}`, token: refEnv(t.token, env), role: t.role || 'admin', projects: Array.isArray(t.projects) ? t.projects : null, from: Array.isArray(t.from) ? t.from : null });
  });
  // the same name twice (an env entry and a config entry): the later one gets a suffix, so audit names stay unique
  const names = new Map();
  for (const t of out) { const n = names.get(t.name) || 0; names.set(t.name, n + 1); if (n) t.name = `${t.name}-${n + 1}`; }
  return out;
}

// ---------- unknown options (O2) ----------
// Every option Liquid reads, as a tree: true for a leaf, ANY for a part whose keys are the owner's own names
// (connector names, secret names, headers), PROJECT for projects.<id> (the top level again).
// (config-schema.js turns this tree, with a type for every leaf, into docs/liquid.config.schema.json and the LiquidConfig
// types in types/server.d.ts; its test fails when an option here has no type there.)
const ANY = Symbol('any'); const PROJECT = Symbol('project');
export { ANY as OPTION_ANY, PROJECT as OPTION_PROJECT };
const leaves = (keys) => Object.fromEntries(keys.map((k) => [k, true]));
export const OPTION_TREE = {
  // "$schema": an editor's pointer to docs/liquid.config.schema.json (ignored)
  $schema: true,
  ...leaves(['project', 'port', 'host', 'dataDir', 'dataFile', 'publicUrl', 'basePath', 'origins', 'allowAnyProject', 'backendSecret', 'adminToken', 'adminTokens', 'trustProxy', 'trustProxyFrom', 'capabilities', 'hooks', 'dataAccess', 'envFiles', 'proxy']),
  connectors: ANY,
  database: leaves(['url', 'directUrl', 'schema', 'poolSize', 'ssl', 'ca', 'migrate', 'connectTimeoutMs', 'startupWaitMs', 'queryTimeoutMs', 'statementTimeoutMs', 'maxLifetimeSeconds']),
  identity: { ...leaves(IDENTITY_OPTIONS), claims: ANY, trustedHeaders: ANY },
  ai: { ...leaves(['provider', 'model', 'effort', 'maxTurns', 'maxConcurrent', 'maxConcurrentTotal', 'budgetPerUserPerDayUsd', 'budgetPerProjectPerDayUsd', 'budgetGuestsPerDayUsd', 'budgetPerTenantPerDayUsd', 'budgetPerOwnerPerDayUsd', 'budgetPerDayUsd', 'maxCostPerRequestUsd', 'maxQueued', 'verifyTimeoutMs', 'replyTimeoutMs', 'requestTimeoutMs', 'streamIdleMs', 'baseUrl', 'apiKey', 'authHeader', 'apiVersion', 'contextTokens', 'maxTokens', 'maxTokensParam', 'stream', 'systemRole', 'strictSchema', 'toolMessageName', 'eagerInputStreaming', 'locked', 'mock', 'region', 'projectId', 'resource', 'models', 'fallback', 'aiSource', 'breaker']), headers: ANY, extraBody: ANY, prices: leaves(['input', 'output', 'cacheRead', 'cacheWrite']) },
  source: leaves(['root', 'agentAccess', 'repository', 'token', 'branch', 'path', 'depth', 'username', 'forge', 'draft']),
  runtime: leaves(['allowHosts']),
  functions: { ...leaves(['enabled', 'allowHosts', 'defaultTimezone', 'maxEmailsPerDay', 'scheduleJitterMs', 'staleAfterDays']), secrets: ANY, limits: leaves(['memoryMB', 'timeoutMs', 'cpuMs', 'maxFetches', 'maxFetchBytes', 'fetchTimeoutMs', 'maxResultBytes', 'maxLogLines', 'maxQueries', 'maxAppCalls', 'maxQueueMs']) },
  email: { ...leaves(['provider', 'from', 'resendApiKey', 'webhook', 'webhookSecret']), smtp: ANY },
  repair: leaves(['auto', 'maxAttempts', 'maxPerChangePerDay', 'applyGlobal']),
  retention: leaves(['runsDays', 'healthDays', 'logsDays', 'outboxDays', 'notificationsDays', 'requestsDays', 'promotionsDays', 'jobsDays', 'snapshotsDays', 'guestsDays', 'auditDays']),
  limits: leaves(['sessionsPerMinutePerIp', 'sessionsPerMinutePerUser', 'writesPerMinutePerUser', 'functionCallsPerMinutePerUser', 'maxConcurrentFunctions', 'maxConcurrentScheduled', 'healthReportsPerMinutePerUser', 'requestTimeoutMs', 'maxConnections', 'runContextKb', 'queuedMb', 'guestQueued', 'guestPerAddress']),
  promote: leaves(['enabled', 'branchPrefix', 'maxTurns', 'push', 'pullRequest']),
  alerts: leaves(['webhook', 'events', 'secret']),
  policy: { ask: leaves(['who', 'routes']), everyone: leaves(['approvals', 'approvers', 'approveRollouts', 'publishFrom']), budgets: true },
  owners: leaves(['from']),
  ready: leaves(['strict']),
  brand: leaves(['name', 'icon']),
  dashboard: leaves(['frameAncestors', 'signInUrl']),
  cors: leaves(['credentials']),
  context: leaves(['instructions', 'files', 'rules', 'capability']),
  privacy: leaves(['redact', 'custom']),
  metrics: leaves(['token', 'public', 'port', 'from']),
  admin: leaves(['from', 'rules', 'origins']),
  client: leaves(['minVersion', 'signedCode']),
  projects: PROJECT,
};
// Dotted paths of every option ("ai.budgetPerDayUsd"; "connectors.*" where the names are the owner's own).
export function knownOptionPaths() {
  const out = [];
  const walk = (node, prefix) => {
    for (const [k, v] of Object.entries(node)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (v === true) out.push(p);
      else if (v === ANY) out.push(`${p}.*`);
      else if (v === PROJECT) out.push(`${p}.*`);
      else walk(v, p);
    }
  };
  walk(OPTION_TREE, '');
  return out;
}
// [{ path, suggestion }] for every key in a raw configuration that Liquid doesn't read, at any depth (projects.<id>
// too), with the closest known name when there is one.
export function unknownOptions(raw = {}) {
  const out = [];
  const walk = (obj, node, prefix) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      const p = prefix ? `${prefix}.${k}` : k;
      const here = node[k];
      if (here === undefined) { const s = suggest(k, Object.keys(node)); out.push({ path: p, suggestion: s ? (prefix ? `${prefix}.${s}` : s) : null }); continue; }
      if (here === true || here === ANY) continue;
      // (projects inside a project mean nothing: reported as unknown)
      if (here === PROJECT) { if (prefix.startsWith('projects.')) { out.push({ path: p, suggestion: null }); continue; } if (v && typeof v === 'object') for (const [id, pv] of Object.entries(v)) walk(pv, OPTION_TREE, `${p}.${id}`); continue; }
      walk(v, here, p);
    }
  };
  walk(raw, OPTION_TREE, '');
  return out;
}
// The closest of the candidates to word (edit distance, ignoring case), or null when nothing is close.
export function suggest(word, candidates) {
  const w = String(word).toLowerCase();
  let best = null; let bestD = Infinity;
  for (const c of candidates) {
    const cl = String(c).toLowerCase();
    if (cl === w) return c;
    const d = editDistance(w, cl);
    if (d < bestD) { best = c; bestD = d; }
  }
  return best != null && bestD <= Math.max(2, Math.floor(w.length / 3)) ? best : null;
}
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 6) return 99;
  // optimal string alignment: insert, delete, substitute, and swapping two neighbours ("form" -> "from") costs 1;
  // a swap reads the row two back (before), not the previous row
  let before = null;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? before[j - 2] + 1 : Infinity);
    before = prev; prev = cur;
  }
  return prev[b.length];
}

// policy.ask.who: "owners" (only owners may ask; owners always may) is accepted, and an empty list is refused: it
// matched nobody and so used to let everyone ask. (The rest of policy is policy.js checkGovernance's; it gets the
// configuration without an "owners" who, which isn't a claim rule.)
function askWho(c, where) {
  const ask = c && c.policy && typeof c.policy === 'object' && c.policy.ask;
  if (!ask || typeof ask !== 'object' || Array.isArray(ask)) return c;
  const at = `${where ? `${where}.` : ''}policy.ask.who`;
  if (Array.isArray(ask.who) && !ask.who.length) throw new Error(`${at} is an empty list, which would let nobody ask (it used to let everyone). Write "owners" for owners only, or leave policy.ask.who out to let everyone ask.`);
  if (typeof ask.who === 'string' && ask.who !== 'owners') throw new Error(`${at} must be "owners" or claim rules such as { "claim": "team", "equals": "support" } (got "${ask.who}")`);
  return ask.who === 'owners' ? { ...c, policy: { ...c.policy, ask: { ...ask, who: undefined } } } : c;
}
const HOOK_KEYS = ['id', 'url', 'secret', 'events'];
export const HOOK_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
function checkHooks(hooks, where) {
  if (hooks == null) return;
  if (!Array.isArray(hooks)) throw new Error(`${where} must be a list of { id, url, secret, events }`);
  const ids = new Set();
  hooks.forEach((h, i) => {
    if (!h || typeof h !== 'object' || Array.isArray(h)) throw new Error(`${where}[${i}] must be { id, url, secret, events }`);
    const bad = Object.keys(h).filter((k) => !HOOK_KEYS.includes(k));
    if (bad.length) throw new Error(`${where}[${i}]: unknown key${bad.length > 1 ? 's' : ''} ${bad.join(', ')} (known: ${HOOK_KEYS.join(', ')})`);
    // id: the receiver's stable name (deliveries queued for it survive a change of its URL); optional, unique
    if (h.id != null) {
      if (typeof h.id !== 'string' || !HOOK_ID.test(h.id)) throw new Error(`${where}[${i}].id must be 1-64 letters, digits, ".", "_", "-" or ":" (got ${JSON.stringify(h.id)})`);
      if (ids.has(h.id)) throw new Error(`${where}: two hooks have the id "${h.id}"`);
      ids.add(h.id);
    }
    if (typeof h.url !== 'string' || !(/^https?:\/\//i.test(h.url) || /^(env|file):/.test(h.url))) throw new Error(`${where}[${i}].url must be an http(s) URL (or "env:NAME")`);
    if (h.events != null && !Array.isArray(h.events)) throw new Error(`${where}[${i}].events must be a list of event names`);
    const unknown = (h.events || []).filter((e) => !isHookEvent(e));
    if (unknown.length) throw new Error(`${where}[${i}].events: unknown event${unknown.length > 1 ? 's' : ''} ${unknown.map((e) => `"${e}"`).join(', ')} (known: ${HOOK_EVENTS.join(', ')}, audit, audit.*, audit.<action>)`);
  });
}

// The platform Liquid runs on, and how long it waits between SIGTERM and SIGKILL where that is fixed or has a
// well-known default (null where it is the operator's choice: Kubernetes terminationGracePeriodSeconds, docker
// stop timeouts; LIQUID_SHUTDOWN_GRACE_MS says it then).
export function detectPlatform(env = process.env) {
  const secs = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) * 1000 : null);
  if (env.K_SERVICE && env.K_REVISION) return { name: 'Cloud Run', graceMs: 10000 };
  if (env.FLY_APP_NAME) return { name: 'Fly.io', graceMs: 5000 }; // kill_timeout's default
  if (env.DYNO) return { name: 'Heroku', graceMs: 30000 };
  if (env.RENDER) return { name: 'Render', graceMs: 30000 }; // maxShutdownDelaySeconds' default
  if (env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID) return { name: 'Railway', graceMs: secs(env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS) };
  if (env.CONTAINER_APP_NAME) return { name: 'Azure Container Apps', graceMs: 30000 };
  if (env.ECS_CONTAINER_METADATA_URI_V4 || env.ECS_CONTAINER_METADATA_URI) return { name: 'Amazon ECS', graceMs: 30000 }; // stopTimeout's default
  if (env.WEBSITE_SITE_NAME) return { name: 'Azure App Service', graceMs: null };
  if (env.KUBERNETES_SERVICE_HOST) return { name: 'Kubernetes', graceMs: null };
  return { name: null, graceMs: null };
}

// The steps of a graceful shutdown, fitted into one total: the platform's grace period (or LIQUID_SHUTDOWN_GRACE_MS).
//   delayMs:    report not-ready and wait for the load balancer to notice (LIQUID_SHUTDOWN_DELAY_MS, 0)
//   runDrainMs: let AI requests in progress finish (LIQUID_RUN_DRAIN_MS; 20 s with PostgreSQL, 0 with SQLite)
//   timeoutMs:  then wait for requests still in flight (LIQUID_SHUTDOWN_TIMEOUT_MS, 10 s)
// A step set explicitly is kept as set; the others shrink so the whole fits, with a margin for recording what was
// interrupted and closing the database. With no known grace period the defaults stand, as before.
export function shutdownPlan({ env = process.env, shared = false } = {}) {
  const ms = (k) => (env[k] != null && env[k] !== '' && Number.isFinite(Number(env[k])) ? Math.max(0, Number(env[k])) : null);
  const platform = detectPlatform(env);
  const graceMs = ms('LIQUID_SHUTDOWN_GRACE_MS') ?? platform.graceMs;
  const set = { delayMs: ms('LIQUID_SHUTDOWN_DELAY_MS'), runDrainMs: ms('LIQUID_RUN_DRAIN_MS'), timeoutMs: ms('LIQUID_SHUTDOWN_TIMEOUT_MS') };
  const plan = { platform: platform.name, graceMs, delayMs: set.delayMs ?? 0, runDrainMs: set.runDrainMs ?? (shared ? 20000 : 0), timeoutMs: set.timeoutMs ?? 10000 };
  if (graceMs != null) {
    const budget = Math.max(0, graceMs - Math.min(2000, graceMs * 0.2));
    if (set.delayMs == null) plan.delayMs = Math.min(plan.delayMs, budget);
    if (set.runDrainMs == null) plan.runDrainMs = Math.max(0, Math.min(plan.runDrainMs, budget - plan.delayMs - 1000));
    if (set.timeoutMs == null) plan.timeoutMs = Math.max(Math.min(1000, budget), Math.min(plan.timeoutMs, budget - plan.delayMs - plan.runDrainMs));
    plan.overBudget = plan.delayMs + plan.runDrainMs + plan.timeoutMs > graceMs;
  }
  return plan;
}

// Settings for one project: the base config with that project's overrides. A project nobody configured (allowed by
// allowAnyProject) is logged once, so a typo'd data-project shows up in the log.
const announced = new Set();
export function projectConfig(cfg, project, { log = null } = {}) {
  const over = (cfg.projects || {})[project];
  if (!over && project !== cfg.project && !cfg.allowAnyProject) return null;
  if (!over && project !== cfg.project && project && !announced.has(project) && announced.size < 1000) {
    announced.add(project);
    (log || createLogger()).info(`[liquid] project "${project}" is not in the configuration; it runs with the default settings (allowAnyProject). If that is a typo in data-project, fix the page; to refuse unknown projects set "allowAnyProject": false.`);
  }
  const base = { ...cfg }; delete base.projects;
  return over ? merge(base, over) : base;
}
