// The Liquid server: HTTP API for the widget and dashboard, static files, schedules and repair.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { validateChange } from './validate.js';
import { fileURLToPath } from 'node:url';
import { openDb, uid, now, j, pj } from './db.js';
import { createCluster } from './cluster.js';
import { signJwt, verifyJwt, randomToken } from './auth.js';
import { createIdentity, personFromClaims, isOwner } from './identity.js';
import { createRouter, readJson, send, cors, sse, HttpError } from './http.js';
import { projectConfig } from './config.js';
import { createChangeStore } from './changes.js';
import { createFunctions } from './functions.js';
import { createRuns } from './runs.js';
import { createData } from './data/index.js';
import { createSettings, SERVER_SCOPE } from './settings.js';
import { createPromoter } from './promote.js';
import { createProvider, resolveAi, presetFor, PROVIDERS, listModels, testProvider, CLAUDE_PRICES, aiSetupProblem } from './agent/providers.js';
import { pageDom } from './agent/pagedom.js';
import { VERSION } from '../version.js';
import { setupOutboundProxy } from './net.js';
import { createAlerts } from './alerts.js';
import { prepareSources } from './source.js';
import { createMetrics } from './metrics.js';
import { createRedactor } from './redact.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export { VERSION };
const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.map': 'application/json', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };
const COMPRESSIBLE = new Set(['.js', '.mjs', '.map', '.css', '.html', '.svg', '.json']);
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

// In a development checkout, rebuild the browser bundles when their sources are newer. An installed package (or the
// Docker image) ships them prebuilt and has no build tools, so it never tries.
async function buildClient(log) {
  if (ROOT.split(path.sep).includes('node_modules') || !fs.existsSync(path.join(ROOT, 'scripts/build.mjs'))) return;
  try {
    const src = path.join(ROOT, 'src/client');
    const dist = path.join(ROOT, 'dist/liquid.js');
    const newest = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((m, e) => Math.max(m, e.isDirectory() ? newest(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).mtimeMs), 0);
    if (fs.existsSync(dist) && fs.existsSync(path.join(ROOT, 'dist/dashboard.js')) && fs.existsSync(src) && fs.statSync(dist).mtimeMs >= Math.max(newest(src), newest(path.join(ROOT, 'src/shared')), newest(path.join(ROOT, 'dashboard')))) return;
    if (!fs.existsSync(src)) return;
    await import(path.join(ROOT, 'scripts/build.mjs'));
  } catch (e) { log.warn('[liquid] could not rebuild the browser bundle:', e.message); }
}

// Static files are read once (and again when they change), with an ETag and gzip/brotli copies, so a page view
// revalidates liquid.js with a 304 instead of downloading it again.
const assets = new Map();
function asset(file) {
  let st; try { st = fs.statSync(file); } catch (_) { return null; }
  if (!st.isFile()) return null;
  const hit = assets.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit;
  const body = fs.readFileSync(file);
  const ext = path.extname(file);
  const a = { mtime: st.mtimeMs, size: st.size, body, ext, etag: `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"` };
  if (COMPRESSIBLE.has(ext) && body.length > 1024) { a.gzip = zlib.gzipSync(body, { level: 9 }); a.br = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }); }
  assets.set(file, a);
  return a;
}

function createLimiter() {
  const buckets = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, b] of buckets) if (b.reset < t) buckets.delete(k); }, 60000).unref();
  return (key, max, message = 'Too many requests; try again in a minute') => {
    if (!max) return;
    const t = Date.now();
    let b = buckets.get(key);
    if (!b || b.reset < t) { b = { n: 0, reset: t + 60000 }; buckets.set(key, b); }
    if (++b.n > max) throw new HttpError(429, message);
  };
}

const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export async function createLiquidServer(cfg, { log = console, provider: providerOverride } = {}) {
  const base = cfg.basePath || '';
  await setupOutboundProxy({ log });
  const sqliteFile = cfg.dataFile || path.join(cfg.dataDir, 'liquid.db');
  const db = await openDb(cfg.database && cfg.database.url ? cfg.database : sqliteFile, { log });
  const cluster = await createCluster(db, { log });
  // A repository to clone (source.repository) gives the agent the code on servers that don't have it checked out.
  // It is cloned in the background: a big monorepo must not keep the server from listening (a liveness probe would
  // restart it, and the clone would start over); requests meanwhile simply work without the code.
  const sourcesReady = prepareSources(cfg, { log, every: cluster.every }).catch((e) => log.warn(`[liquid] could not prepare the source: ${e.message}`));
  // Both secrets are created once and shared by every server on the same database (insert-if-absent, then re-read,
  // so servers starting together agree). LIQUID_SESSION_SECRET pins the session secret explicitly.
  const serverSecret = await db.kvInit('server_secret', randomToken(32));
  const sessionSecret = process.env.LIQUID_SESSION_SECRET || serverSecret;
  const envTokens = [process.env.LIQUID_ADMIN_TOKEN, ...(process.env.LIQUID_ADMIN_TOKENS || '').split(','), cfg.adminToken].map((t) => String(t || '').trim()).filter(Boolean);
  const adminTokens = envTokens.length ? envTokens : [await db.kvInit('admin_token', randomToken(18))];
  const adminToken = adminTokens[0];
  if (db.dialect === 'sqlite') {
    try {
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      if (!envTokens.length) fs.writeFileSync(path.join(cfg.dataDir, 'admin-token'), adminToken, { mode: 0o600 });
      if (!fs.existsSync(path.join(cfg.dataDir, '.gitignore'))) fs.writeFileSync(path.join(cfg.dataDir, '.gitignore'), '*\n');
    } catch (_) {}
  }
  const identity = createIdentity({ log });
  const limit = createLimiter();
  let accepting = true; // false while shutting down: /ready fails so load balancers stop sending traffic

  // Project settings, cached (bounded: any project name a browser sends would otherwise add an entry forever).
  const cfgCache = new Map();
  const baseCfgFor = (project) => {
    if (cfgCache.has(project)) return cfgCache.get(project);
    const pc = PROJECT_ID.test(String(project)) ? projectConfig(cfg, project) : null;
    if (cfgCache.size > 500) cfgCache.delete(cfgCache.keys().next().value);
    cfgCache.set(project, pc);
    return pc;
  };
  const providers = new Map();
  // AI settings saved in the dashboard override the config file, live: no restart, no redeploy, on every server.
  const settings = await createSettings({ db, secret: serverSecret, log, onChange: async () => { providers.clear(); await cluster.publish('settings', {}); } });
  // Saved keys are re-encrypted with the first of LIQUID_SETTINGS_KEYS only when asked (LIQUID_SETTINGS_REKEY=1), once
  // every server runs the new keys: doing it on every start would leave servers still on the old configuration (or a
  // rollback) unable to read them.
  if (/^(1|true|yes)$/i.test(process.env.LIQUID_SETTINGS_REKEY || '')) {
    const n = await settings.rekey().catch((e) => { log.warn('[liquid] could not re-encrypt saved API keys:', e.message); return 0; });
    if (n) log.log(`[liquid] re-encrypted ${n} saved setting${n === 1 ? '' : 's'} with the new settings key; the old key can be removed now`);
  }
  cluster.on('settings', async (m, meta) => { if (!meta.local) { await settings.reload(); providers.clear(); } });
  const merged = new Map();
  const cfgFor = (project) => {
    const pc = baseCfgFor(project);
    if (!pc) return pc;
    const hit = merged.get(project);
    if (hit && hit.v === settings.version) return hit.cfg;
    // locked settings: configuration is the only source (anything saved earlier in the dashboard is ignored)
    const saved = cfg.ai && cfg.ai.locked ? null : settings.ai(project);
    const out = saved ? { ...pc, ai: { ...pc.ai, ...saved, aiSource: 'dashboard' } } : pc;
    if (merged.size > 500) merged.delete(merged.keys().next().value);
    merged.set(project, { v: settings.version, cfg: out });
    return out;
  };
  // Repositories cloned in the background (source.repository) reach projects whose settings were read meanwhile.
  sourcesReady.then(() => { cfgCache.clear(); merged.clear(); }).catch(() => {});
  cluster.every(Number(process.env.LIQUID_SOURCE_REFRESH_MS) || 10 * 60000, async () => { cfgCache.clear(); merged.clear(); }, 'settings cache refresh');
  const providerFor = (project) => {
    if (providerOverride) return providerOverride;
    const ai = (cfgFor(project) || cfgFor(cfg.project) || cfg).ai;
    const sig = JSON.stringify([ai.provider, ai.apiKey, ai.baseUrl, ai.authHeader, ai.headers, ai.extraBody, ai.maxTokens, ai.prices, ai.requestTimeoutMs, ai.mock && String(ai.mock)]);
    if (!providers.has(sig)) providers.set(sig, createProvider(ai));
    return providers.get(sig);
  };

  // ---------- live streams to people ----------
  // project -> user -> Set(stream) on this server; pushes go over the cluster bus so they reach whichever server
  // holds the person's stream.
  const streams = new Map();
  cluster.on('push', ({ project, userId, tenant, type, data }) => {
    const users = streams.get(project); if (!users) return;
    if (userId != null) { for (const s of users.get(userId) || []) s.send(type, data); return; }
    for (const set of users.values()) for (const s of set) if (!tenant || s.tenant === tenant) s.send(type, data);
  });
  const pushUser = (project, userId, type, data, tenant = null) => { cluster.publish('push', { project, userId: userId ?? null, tenant, type, data }).catch((e) => log.warn('[liquid] push failed:', e.message)); };
  const pushChange = (c) => pushUser(c.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id, scope: c.scope }, c.scope === 'global' ? c.tenant : null);
  const hasStream = (project, userId) => cluster.presence.has(project, userId);

  const changes = createChangeStore(db);
  // Data connectors trust open (unsigned) identity only while Liquid listens on this machine alone.
  let boundHost = cfg.host || '127.0.0.1';
  const isLoopback = () => ['127.0.0.1', 'localhost', '::1'].includes(String(boundHost));
  const data = createData({ cfgFor, db, log, isLoopback });
  const userRow = (project, id) => db.get('SELECT * FROM users WHERE project = ? AND id = ?', project, id);
  const personOf = async (project, id) => { const u = await userRow(project, id); return u ? { id: u.id, name: u.name || u.id, email: u.email || null, tenant: u.tenant || null, claims: pj(u.claims, null) } : { id, name: id, email: null, tenant: null, claims: null }; };
  const alert = createAlerts({ cfgFor, log, db, cluster });
  // ---------- metrics ----------
  const metrics = createMetrics();
  const mHttp = metrics.counter('liquid_http_requests_total', 'HTTP requests, by route and status');
  const mHttpTime = metrics.histogram('liquid_http_request_duration_seconds', 'HTTP request duration (event streams count when they close)', [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60]);
  const mRuns = metrics.counter('liquid_runs_total', 'Agent runs that ended, by kind and outcome');
  const mRunTime = metrics.histogram('liquid_run_duration_seconds', 'How long agent runs took, by kind', [5, 15, 30, 60, 120, 300, 600, 1800]);
  const mCost = metrics.counter('liquid_ai_cost_usd_total', 'Estimated AI spend in US dollars, by project');
  const mTokens = metrics.counter('liquid_ai_tokens_total', 'AI tokens, by direction');
  const mFns = metrics.counter('liquid_function_runs_total', 'Server function runs, by trigger and outcome');
  const onRunFinished = (run) => {
    mRuns.inc({ kind: run.kind, status: run.status });
    mRunTime.observe({ kind: run.kind }, (now() - run.startedAt) / 1000);
    // label values stay bounded: configured projects by name, any other project id as "other"
    if (run.costUsd) mCost.inc({ project: run.project === cfg.project || (cfg.projects && cfg.projects[run.project]) ? run.project : 'other' }, run.costUsd);
    if (run.inputTokens) mTokens.inc({ direction: 'input' }, run.inputTokens);
    if (run.outputTokens) mTokens.inc({ direction: 'output' }, run.outputTokens);
  };
  const functions = createFunctions({ db, changes, cfgFor, pushUser, data, personOf, cluster, log, onRun: (f) => { if (!f.dryRun) mFns.inc({ trigger: f.trigger || 'call', status: f.ok ? 'ok' : 'error' }); } });
  // privacy.redact per project (cached per configuration)
  const redactors = new Map();
  const redactorFor = (project) => {
    const pc = cfgFor(project) || cfg; const k = JSON.stringify(pc.privacy || null);
    let hit = redactors.get(project);
    if (!hit || hit.k !== k) { hit = { k, r: createRedactor(pc.privacy || {}) }; redactors.set(project, hit); }
    return hit.r;
  };
  const runs = createRuns({ db, changes, functions, providerFor, cfgFor, pushUser, hasStream, data, personOf, cluster, alert, log, onFinish: onRunFinished, redactorFor });
  metrics.gauge('liquid_info', 'Version and storage of this server', () => [{ labels: { version: VERSION, storage: db.dialect }, value: 1 }]);
  metrics.gauge('liquid_streams_open', 'Live event streams held open by this server', () => { let n = 0; for (const users of streams.values()) for (const set of users.values()) n += set.size; return [{ value: n }]; });
  metrics.gauge('liquid_runs_active', 'Agent runs executing on this server', () => [{ value: runs.stats().active }]);
  metrics.gauge('liquid_runs_queued', 'Agent runs waiting for a free slot on this server', () => [{ value: runs.stats().queued }]);
  metrics.gauge('liquid_jobs_running', 'Background jobs running on this server', () => [{ value: runningJobs.size }]);
  metrics.gauge('liquid_bus_instant', '1 when servers reach each other instantly (LISTEN/NOTIFY), 0 when they poll', () => [{ value: cluster.shared ? (cluster.listening ? 1 : 0) : 1 }]);
  metrics.gauge('liquid_servers_up', 'Liquid servers sharing this database that are up', async () => [{ value: cluster.shared ? (await cluster.servers()).length : 1 }]);
  metrics.gauge('liquid_database_up', '1 when the database answers', async () => [{ value: await Promise.race([db.ping().then(() => 1, () => 0), new Promise((r) => setTimeout(() => r(0), 2000).unref())]) }]);
  const promoter = createPromoter({ db, changes, providerFor, cfgFor, log });
  await buildClient(log);
  const scheduled = await functions.scheduleAll();
  // A safety net for schedule edits a server missed (it was restarting, or a message was lost).
  cluster.every(5 * 60000, () => functions.scheduleAll(), 'schedule resync');

  // ---------- retention ----------
  // One server per hour deletes records older than the configured number of days, in small batches.
  async function purge(table, idCol, where, ...args) {
    for (let i = 0; i < 40; i++) {
      const r = await db.run(`DELETE FROM ${table} WHERE ${idCol} IN (SELECT ${idCol} FROM ${table} WHERE ${where} LIMIT 2000)`, ...args);
      if (r.changes < 2000) return;
    }
  }
  async function retention() {
    const rt = cfg.retention || {}; const day = 86400000; const t = now();
    const older = async (table, idCol, col, days, extra = '') => { if (Number(days) > 0) await purge(table, idCol, `${col} < ?${extra}`, t - Number(days) * day); };
    await older('runs', 'id', 'started_at', rt.runsDays, " AND status NOT IN ('queued','running','waiting')");
    await older('health', 'id', 'at', rt.healthDays);
    await older('fn_runs', 'id', 'at', rt.logsDays);
    await older('data_log', 'id', 'at', rt.logsDays);
    await older('outbox', 'id', 'created_at', rt.outboxDays);
    await older('notifications', 'id', 'created_at', rt.notificationsDays);
    await older('requests', 'id', 'created_at', rt.requestsDays, " AND status IN ('done','declined')");
    await older('promotions', 'id', 'created_at', rt.promotionsDays);
    await older('jobs', 'id', 'started_at', rt.jobsDays ?? 7, " AND status <> 'running'");
    await older('snapshots', 'change_id', 'at', rt.snapshotsDays ?? 30);
    // Previews nobody kept or undid (a closed tab) are dropped after two days.
    const drafts = await db.all("SELECT id FROM changes WHERE status = 'draft' AND updated_at < ? LIMIT 2000", t - 2 * day);
    for (const d of drafts) await changes.remove(d.id);
  }
  cluster.every(10 * 60000, async () => { if (await db.claim(`retention:${Math.floor(now() / 3600000)}`, cluster.id)) await retention(); }, 'retention');

  // ---------- auth ----------
  const bearer = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : null; };
  const isAdminToken = (t) => !!t && adminTokens.some((a) => safeEqual(t, a));
  const authUser = (req) => {
    const t = bearer(req);
    if (!t) throw new HttpError(401, 'Missing session');
    try { const p = verifyJwt(t, sessionSecret); return { project: p.p, id: p.u, owner: !!p.o, tenant: p.t || null }; } catch (e) { throw new HttpError(401, `Invalid session: ${e.message}`); }
  };
  // The admin token reaches every project (pick one with ?project=). An owner's own session reaches only the project
  // (and, in a multi-tenant app, the tenant) it was issued for.
  const authAdmin = (req, url) => {
    const t = bearer(req);
    if (isAdminToken(t)) return { project: url.searchParams.get('project') || cfg.project, admin: true, tenant: url.searchParams.get('tenant') || null };
    const u = authUser(req);
    if (!u.owner) throw new HttpError(403, 'Owner access required');
    const asked = url.searchParams.get('project');
    if (asked && asked !== u.project) throw new HttpError(403, 'This session is for another project');
    return { project: u.project, admin: false, userId: u.id, tenant: u.tenant };
  };
  // " AND <col> = ?" when the caller is limited to one tenant.
  const tq = (a, col) => (a.tenant ? [` AND ${col} = ?`, [a.tenant]] : ['', []]);
  const visibleChange = async (u, id, { write = false } = {}) => {
    const c = await changes.get(id);
    if (!c || c.project !== u.project) throw new HttpError(404, 'No such change');
    if (c.scope === 'global') {
      if (c.tenant && c.tenant !== u.tenant) throw new HttpError(404, 'No such change');
      if (write && !u.owner) throw new HttpError(403, 'Only the app owner can edit this change');
      return c;
    }
    if (c.user_id !== u.id && !(u.owner && (!u.tenant || c.tenant === u.tenant))) throw new HttpError(404, 'No such change');
    return c;
  };
  // The client's address: with trustProxy (a hop count; true = 1 proxy in front), the entry the nearest trusted proxy
  // appended to X-Forwarded-For, counted from the right. Entries further left are written by the client and can't be
  // trusted (they would let anyone dodge per-address limits).
  const proxyHops = cfg.trustProxy === true ? 1 : Math.max(0, Math.floor(Number(cfg.trustProxy) || 0));
  const clientIp = (req) => {
    const sock = req.socket.remoteAddress || '';
    if (!proxyHops) return sock;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    return (xff.length ? xff[Math.max(0, xff.length - proxyHops)] : '') || sock;
  };
  // The address browsers use for Liquid: publicUrl, or the forwarded host and protocol, plus the base path.
  const publicBase = (req) => {
    if (cfg.publicUrl) return cfg.publicUrl;
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
    const host = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() || req.headers.host || 'localhost';
    return `${proto}://${host}${base}`;
  };

  const r = createRouter();

  // ---------- public ----------
  // Liveness: cheap, no database, nothing about the configuration.
  r.get('/health', () => ({ ok: true, version: VERSION }));
  // Readiness: the database answers and this server is not shutting down.
  r.get('/ready', async (req, res) => {
    if (!accepting) { send(res, 503, { ok: false, reason: 'shutting down' }); return undefined; }
    try { await Promise.race([db.ping(), new Promise((_, rej) => { const tm = setTimeout(() => rej(new Error('timeout')), 3000); tm.unref?.(); })]); return { ok: true }; } catch (e) { send(res, 503, { ok: false, reason: 'database unavailable' }); return undefined; }
  });

  r.post('/v1/session', async (req) => {
    // A coarse ceiling per address (a whole office behind one NAT address shares it), then one per person once they
    // are known (verified, for signed tokens).
    limit(`session:${clientIp(req)}`, cfg.limits.sessionsPerMinutePerIp, 'Too many sign-ins from this address; try again in a minute');
    const body = await readJson(req);
    const project = String(body.project || cfg.project).slice(0, 100);
    const pc = cfgFor(project);
    if (!pc) throw new HttpError(404, `Unknown project "${project}"`);
    const idc = pc.identity || {};
    // Behind a sign-in proxy (Cloudflare Access, Google IAP, oauth2-proxy) the proxy's own token arrives in a header
    // the page can't read; identity.header names it, and it is verified like any other token.
    if (!body.token && idc.header) { const h = req.headers[String(idc.header).toLowerCase()]; if (typeof h === 'string' && h) body.token = h; }
    let user;
    if (body.token) {
      if (!idc.secret && !(idc.secrets || []).length && !idc.publicKey && !idc.jwksUrl) throw new HttpError(400, 'This Liquid server cannot verify user tokens: set LIQUID_SECRET (shared secret), LIQUID_JWKS_URL (your sign-in provider) or identity.publicKey.');
      let claims;
      try { claims = await identity.verify(String(body.token), idc); } catch (e) { throw new HttpError(401, `User token rejected: ${e.message}`); }
      try { user = { ...personFromClaims(claims, idc), anonymous: false }; } catch (e) { throw new HttpError(401, `User token rejected: ${e.message}`); }
    } else if (idc.mode === 'signed') {
      // Signed-out visitors of a public site can still get a personal (device-bound) session when the owner allows it.
      const u = body.user || {};
      if (!idc.anonymous || !u.anonymous || typeof u.id !== 'string') throw new HttpError(401, 'This app requires a signed user token (identity.mode is "signed")');
      user = { id: `anon:${u.id.replace(/^anon:/, '').slice(0, 100)}`, name: 'Guest', email: null, owner: false, anonymous: true, tenant: null, claims: null };
    } else {
      const u = body.user || {};
      if (!u.id || typeof u.id !== 'string') throw new HttpError(400, 'user.id is required');
      user = { id: u.id.slice(0, 128), name: String(u.name || u.id).slice(0, 100), email: typeof u.email === 'string' ? u.email.slice(0, 200) : null, anonymous: !!u.anonymous, tenant: typeof u.tenant === 'string' && u.tenant ? u.tenant.slice(0, 128) : null, claims: null };
      user.owner = isOwner(user, null, idc, false);
    }
    limit(`session-user:${project}:${user.id}`, cfg.limits.sessionsPerMinutePerUser, 'Too many sign-ins for this person; try again in a minute');
    const tz = typeof body.timezone === 'string' && body.timezone.length < 64 ? body.timezone : null;
    const t = now();
    await db.run(`INSERT INTO users (project, id, name, email, owner, anonymous, timezone, claims, tenant, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project, id) DO UPDATE SET name = excluded.name, email = COALESCE(excluded.email, users.email), owner = excluded.owner, timezone = COALESCE(excluded.timezone, users.timezone), claims = excluded.claims, tenant = excluded.tenant, last_seen = excluded.last_seen`,
    project, user.id, user.name, user.email, user.owner ? 1 : 0, user.anonymous ? 1 : 0, tz, user.claims || null, user.tenant || null, t, t);
    const hours = Math.min(Math.max(Number(idc.sessionHours) || 12, 0.25), 24 * 7);
    const session = signJwt({ p: project, u: user.id, o: user.owner ? 1 : 0, ...(user.tenant ? { t: user.tenant } : {}) }, sessionSecret, { expiresIn: Math.round(hours * 3600) });
    return {
      session, expiresIn: Math.round(hours * 3600), user: { id: user.id, name: user.name, email: user.email }, owner: user.owner, tenant: user.tenant || null,
      features: { serverFunctions: pc.functions.enabled !== false, promote: user.owner && !!(pc.source && pc.source.root) && pc.promote.enabled !== false, repair: pc.repair.auto !== false, dashboard: user.owner },
    };
  });

  r.get('/v1/code/:id/:version.mjs', async (req, res, { params }) => {
    const v = await changes.versionOf(params.id, Number(params.version));
    if (!v) throw new HttpError(404, 'not found');
    send(res, 200, `export default async function liquidChange(ctx) {\n${v.js}\n}\n//# sourceURL=liquid-change-${params.id}-v${v.version}.js`, { 'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=31536000, immutable' });
  });

  // ---------- changes ----------
  // The page-load list carries an ETag: browsers revalidate with If-None-Match and get a 304 when nothing changed.
  r.get('/v1/changes', async (req, res) => {
    const u = authUser(req);
    const body = JSON.stringify({ changes: await changes.listForUser(u.project, u.id, u.tenant) });
    const etag = `W/"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
    res.setHeader('ETag', etag); res.setHeader('Cache-Control', 'private, no-cache');
    if (req.headers['if-none-match'] === etag) { res.statusCode = 304; res.end(); return undefined; }
    send(res, 200, body, { 'Content-Type': 'application/json; charset=utf-8' });
    return undefined;
  });

  r.patch('/v1/changes/:id', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    limit(`w:${u.project}:${u.id}`, cfg.limits.writesPerMinutePerUser);
    const c = await visibleChange(u, params.id, { write: !('hidden' in body) });
    if ('hidden' in body) await changes.setHidden(u.project, u.id, c.id, !!body.hidden);
    const fields = {};
    if ('enabled' in body && (c.scope === 'user' || u.owner)) fields.enabled = body.enabled ? 1 : 0;
    if (typeof body.title === 'string' && body.title.trim()) fields.title = body.title.trim().slice(0, 80);
    await changes.update(c.id, fields);
    await functions.schedule(c.id);
    pushChange(c);
    return { ok: true };
  });

  r.delete('/v1/changes/:id', async (req, res, { params }) => {
    const u = authUser(req); const c = await visibleChange(u, params.id, { write: true });
    await functions.unschedule(c.id); await changes.remove(c.id);
    pushChange(c);
    return { ok: true };
  });

  r.get('/v1/changes/:id/versions', async (req, res, { params }) => { const u = authUser(req); await visibleChange(u, params.id); return { versions: await changes.versions(params.id) }; });

  r.post('/v1/changes/:id/restore', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = await visibleChange(u, params.id, { write: true });
    await changes.activate(c.id, Number(body.version));
    await functions.schedule(c.id);
    pushChange(c);
    return { ok: true };
  });

  r.post('/v1/changes/:id/keep', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = await visibleChange(u, params.id, { write: true });
    const version = Number(body.version);
    if (!(await changes.versionOf(c.id, version))) throw new HttpError(404, 'No such version');
    const live = body.runId ? runs.get(body.runId) : null;
    const title = live && live.proposal && live.proposal.id === c.id ? live.proposal.change.title : undefined;
    const prompt = live ? live.prompt : body.runId ? ((await runs.record(body.runId)) || {}).prompt : null;
    await changes.activate(c.id, version, { title });
    if (!c.intent && prompt) await changes.update(c.id, { intent: prompt });
    await functions.schedule(c.id);
    if (body.runId) await runs.markKept(body.runId);
    pushChange(c);
    return { ok: true, change: await changes.serialize(await changes.get(c.id)) };
  });

  r.post('/v1/changes/:id/discard', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = await changes.get(params.id);
    if (c) { await visibleChange(u, params.id, { write: true }); await changes.discard(c.id, Number(body.version) || null); }
    if (body.runId) await runs.markDiscarded(body.runId);
    return { ok: true };
  });

  r.post('/v1/changes/:id/suggest', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    limit(`w:${u.project}:${u.id}`, cfg.limits.writesPerMinutePerUser);
    const c = await visibleChange(u, params.id);
    await changes.update(c.id, { suggested: 1 });
    await db.run('INSERT INTO requests (id, project, user_id, text, url, run_id, status, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)', uid('req_'), u.project, u.id, `Suggested for everyone: “${c.title}”${body.note ? ` (${String(body.note).slice(0, 500)})` : ''}`, c.last_url, 'suggested', now());
    alert(u.project, 'suggestion', { text: `${u.id} suggests “${c.title}” for everyone`, changeId: c.id, url: `${publicBase(req)}/dashboard#/changes/${c.id}` }).catch(() => {});
    return { ok: true };
  });

  r.post('/v1/changes/:id/health', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    limit(`h:${u.project}:${u.id}`, cfg.limits.healthReportsPerMinutePerUser);
    return health(u, params.id, body, req);
  });
  // All the health reports of one page view in one request (up to 50).
  r.post('/v1/health', async (req) => {
    const u = authUser(req); const body = await readJson(req);
    const reports = Array.isArray(body.reports) ? body.reports.slice(0, 50) : [];
    limit(`h:${u.project}:${u.id}`, cfg.limits.healthReportsPerMinutePerUser);
    const results = [];
    for (const rep of reports) {
      if (!rep || typeof rep.id !== 'string') { results.push({ ok: false }); continue; }
      try { results.push(await health(u, rep.id, rep, req)); } catch (e) { results.push({ ok: false, error: e.message }); }
    }
    return { ok: true, results };
  });
  async function health(u, id, body, req) {
    const c = await visibleChange(u, id);
    // A repair waiting for an owner's review: the change stays as it is until an owner picks a version.
    const held = c.scope === 'global' && Number(await db.kvGet(`repair-held:${c.id}`)) > (c.current_version || 0);
    const status = ['ok', 'broken', 'crashed'].includes(body.status) ? body.status : 'ok';
    const version = Number(body.version) || c.current_version;
    if (version !== c.current_version) return { ok: true, stale: true };
    if (held && status !== 'ok') return { ok: true, held: true };
    if (status === 'ok') {
      // A healthy page view only records anything when it changes the picture, so busy apps don't write a row per view.
      const fresh = c.last_ok_at && now() - c.last_ok_at < 10 * 60000 && !['broken', 'needs-attention'].includes(c.status);
      if (fresh) return { ok: true };
      await db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, version, u.id, status, null, String(body.url || '').slice(0, 500), now());
      const fields = { last_ok_at: now(), last_url: String(body.url || '').slice(0, 500) };
      if (['broken', 'needs-attention'].includes(c.status) && !held) { fields.status = 'active'; }
      await changes.update(c.id, fields);
      if (fields.status) pushChange(c);
      return { ok: true };
    }
    // Many browsers report the same breakage at once (a change for everyone after an app release): one row and one
    // snapshot per change every 15 seconds is plenty.
    const quiet = (brokenSeen.get(c.id) || 0) > now() - 15000;
    if (quiet && (c.status === 'repairing' || c.status === 'needs-attention')) return { ok: true };
    brokenSeen.set(c.id, now()); if (brokenSeen.size > 5000) brokenSeen.delete(brokenSeen.keys().next().value);
    if (!quiet) await db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, version, u.id, status, j({ missing: body.missing, errors: body.errors }), String(body.url || '').slice(0, 500), now());
    const context = { url: body.url, route: body.route, title: body.title, snapshot: body.snapshot, frameworks: body.frameworks, endpoints: body.endpoints, viewport: body.viewport, language: body.language };
    if (status === 'broken' && body.snapshot && Array.isArray(body.missing) && body.missing.length) {
      // Ignore reports where the "missing" anchors are in fact present in the snapshot (they loaded late).
      const dom = pageDom(body.snapshot);
      if (body.missing.every((a) => dom.count(a.selector, a.text) > 0)) return { ok: true, ignored: 'anchors present in snapshot' };
    }
    if (body.snapshot && !quiet) await db.run('INSERT INTO snapshots (change_id, url, context, at) VALUES (?, ?, ?, ?) ON CONFLICT (change_id) DO UPDATE SET url = excluded.url, context = excluded.context, at = excluded.at', c.id, body.url || '', j(redactorFor(c.project).context(context)), now());
    if (c.status === 'repairing') return { ok: true, repairing: true };
    if (held) return { ok: true, held: true };
    const pc = cfgFor(u.project);
    const details = status === 'crashed' ? (body.errors || []).map((e) => `${e.message}${e.stack ? `\n${e.stack}` : ''}`).join('\n') || 'it threw an error' : `missing: ${(body.missing || []).map((a) => `${a.selector}${a.text ? ` containing "${a.text}"` : ''}${a.description ? ` (${a.description})` : ''}`).join(', ')}`;
    const maxAttempts = pc.repair.maxAttempts || 2;
    // Repairs cost money: a change gets a few per day at most, however many browsers report it.
    const repairsToday = ((await db.get("SELECT COUNT(*) AS n FROM runs WHERE change_id = ? AND kind = 'repair' AND started_at > ?", c.id, now() - 86400000)) || {}).n || 0;
    const overBudget = pc.ai.budgetPerProjectPerDayUsd && (await runs.spentTodayProject(u.project)) >= pc.ai.budgetPerProjectPerDayUsd;
    if (pc.repair.auto !== false && (c.repair_attempts || 0) < maxAttempts && repairsToday < (pc.repair.maxPerChangePerDay ?? 6) && !overBudget && body.snapshot) {
      // only one repair at a time, even when many browsers report the same breakage at once
      if (!(await db.claim(`repair:${c.id}:${Math.floor(now() / 60000)}`, cluster.id))) return { ok: true, repairing: true };
      const reporter = (await userRow(u.project, u.id)) || { id: u.id, name: u.id };
      await runs.startRepair({ change: c, reporter, context, reason: status === 'crashed' ? 'it crashed with an error' : 'elements it relies on are missing from the page', details, reporterOwner: !!u.owner });
      pushChange(c);
      return { ok: true, repairing: true };
    }
    const status2 = (c.repair_attempts || 0) >= maxAttempts || repairsToday >= (pc.repair.maxPerChangePerDay ?? 6) ? 'needs-attention' : 'broken';
    if (status2 === c.status) return { ok: true }; // nothing new: no write, and no push to every browser
    await changes.update(c.id, { status: status2 });
    if (status2 === 'needs-attention') alert(u.project, 'needs-attention', { text: `“${c.title}” stopped fitting the app and could not be repaired automatically`, changeId: c.id, url: `${publicBase(req)}/dashboard#/changes/${c.id}` }).catch(() => {});
    pushChange(c);
    return { ok: true };
  }

  // ---------- runs ----------
  r.post('/v1/runs', async (req) => {
    const u = authUser(req); const body = await readJson(req, 6 * 1024 * 1024);
    limit(`run:${u.project}:${u.id}`, 20, 'Too many requests in a minute; wait a moment');
    const prompt = String(body.prompt || '').trim();
    if (!prompt) throw new HttpError(400, 'Describe the change you want');
    if (prompt.length > 4000) throw new HttpError(400, 'That request is too long (4000 characters max)');
    const pc = cfgFor(u.project);
    if (!accepting) throw new HttpError(503, 'This Liquid server is restarting; try again in a moment.', { expected: true, headers: { 'Retry-After': '3' } });
    const active = await runs.activeFor(u.project, u.id);
    if (active.some((x) => ['queued', 'running', 'waiting'].includes(x.status))) throw new HttpError(409, 'You already have a request in progress. Wait for it or cancel it first.');
    if (!u.owner && pc.ai.budgetPerUserPerDayUsd && (await runs.spentToday(u.project, u.id)) >= pc.ai.budgetPerUserPerDayUsd) throw new HttpError(429, 'You have reached today\'s limit for changes. Try again tomorrow.');
    // Guests (signed-out visitors) pick their own ids, so they share one daily budget instead of one each.
    const rowNow = (await userRow(u.project, u.id)) || {};
    if (!u.owner && (rowNow.anonymous || String(u.id).startsWith('anon:')) && pc.ai.budgetGuestsPerDayUsd != null && (await runs.spentTodayGuests(u.project)) >= Number(pc.ai.budgetGuestsPerDayUsd)) throw new HttpError(429, 'Guests have reached today\'s limit for changes. Sign in, or try again tomorrow.');
    if (runs.queued(u.project) >= (Number(pc.ai.maxQueued) || 200)) throw new HttpError(503, 'Liquid is very busy right now. Try again in a minute.', { expected: true, headers: { 'Retry-After': '30' } });
    if (pc.ai.budgetPerProjectPerDayUsd && (await runs.spentTodayProject(u.project)) >= pc.ai.budgetPerProjectPerDayUsd) { alert(u.project, 'budget', { text: `Today's AI limit for the app ($${pc.ai.budgetPerProjectPerDayUsd}) is used up; new requests wait until tomorrow` }).catch(() => {}); throw new HttpError(429, 'This app has reached today\'s limit for changes. Try again tomorrow.'); }
    let changeId = null;
    if (body.changeId) { const c = await visibleChange(u, String(body.changeId), { write: true }); changeId = c.id; }
    // a new request replaces any proposal still waiting for keep/undo
    for (const old of active) if (old.status === 'ready' && old.changeId && old.changeId !== changeId) { const c = await changes.get(old.changeId); if (c && c.status === 'draft') await changes.discard(c.id); await runs.markDiscarded(old.id); }
    const row = (await userRow(u.project, u.id)) || {};
    const run = await runs.create({ project: u.project, user: { id: u.id, name: row.name || u.id, email: row.email, owner: u.owner, timezone: row.timezone, tenant: u.tenant }, prompt, changeId, context: body.context || {} });
    return { runId: run.id };
  });

  r.get('/v1/runs', async (req) => {
    const u = authUser(req);
    return { runs: (await runs.activeFor(u.project, u.id)).map((x) => ({ id: x.id, prompt: x.prompt, status: x.status, changeId: x.changeId })) };
  });

  const ownRun = async (u, id) => {
    const live = runs.get(id);
    if (live) { if (live.userId !== u.id && !(live.repair && live.repair.reporterId === u.id)) throw new HttpError(404, 'No such run'); return live; }
    const rec = await runs.record(id);
    if (!rec || rec.user_id !== u.id) throw new HttpError(404, 'No such run');
    return null;
  };

  r.get('/v1/runs/:id/events', async (req, res, { params, url }) => {
    const u = authUser(req); await ownRun(u, params.id);
    const stream = sse(req, res);
    const after = Number(url.searchParams.get('after') || req.headers['last-event-id'] || 0);
    if (!(await runs.subscribe(params.id, stream, after))) { stream.send('error', { message: 'No such run' }); stream.close(); }
    return undefined;
  });
  // The same events as plain JSON, for networks that buffer or block event streams: the browser polls this instead.
  r.get('/v1/runs/:id/poll', async (req, res, { params, url }) => {
    const u = authUser(req); const live = await ownRun(u, params.id);
    const after = Number(url.searchParams.get('after') || 0);
    if (live) return { events: live.events.filter((e) => e.id > after), status: live.status, done: ['error', 'cancelled', 'cannot', 'answered', 'expired', 'failed', 'repaired', 'kept', 'discarded'].includes(live.status) };
    const rec = await runs.record(params.id);
    const open = ['queued', 'running', 'waiting', 'ready'].includes(rec.status);
    return { events: pj(rec.events, []).filter((e) => e.id > after), status: rec.status, done: !open, remote: open };
  });

  r.post('/v1/runs/:id/verify', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req); await ownRun(u, params.id);
    return { ok: await runs.verify(params.id, body.proposalId, body.report) };
  });
  r.post('/v1/runs/:id/reply', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req); await ownRun(u, params.id);
    if (!(await runs.reply(params.id, body.text || ''))) throw new HttpError(409, 'This request is not waiting for an answer');
    return { ok: true };
  });
  r.post('/v1/runs/:id/cancel', async (req, res, { params }) => { const u = authUser(req); await ownRun(u, params.id); return { ok: await runs.cancel(params.id) }; });

  // ---------- per-person store ----------
  r.get('/v1/store/:changeId', async (req, res, { params }) => {
    const u = authUser(req);
    const rows = await db.all('SELECT key, value FROM store WHERE project = ? AND user_id = ? AND change_id = ?', u.project, u.id, params.changeId);
    return { entries: Object.fromEntries(rows.map((x) => [x.key, pj(x.value)])) };
  });
  r.put('/v1/store/:changeId/:key', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req, 256 * 1024);
    limit(`w:${u.project}:${u.id}`, cfg.limits.writesPerMinutePerUser);
    if (params.key.length > 200) throw new HttpError(400, 'Key too long');
    const val = j(body.value ?? null);
    if (val.length > 100_000) throw new HttpError(413, 'Store values are limited to 100 KB');
    const count = ((await db.get('SELECT COUNT(*) AS n FROM store WHERE project = ? AND user_id = ? AND change_id = ?', u.project, u.id, params.changeId)) || {}).n;
    if (count > 2000) throw new HttpError(413, 'Too many keys for this change');
    await db.run('INSERT INTO store (project, user_id, change_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', u.project, u.id, params.changeId, params.key, val, now());
    return { ok: true };
  });
  r.delete('/v1/store/:changeId/:key', async (req, res, { params }) => {
    const u = authUser(req);
    await db.run('DELETE FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', u.project, u.id, params.changeId, params.key);
    return { ok: true };
  });

  // ---------- server functions ----------
  let fnActive = 0;
  r.post('/v1/fn/:changeId/:name', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req, 512 * 1024);
    limit(`fn:${u.project}:${u.id}`, cfg.limits.functionCallsPerMinutePerUser);
    const c = await visibleChange(u, params.changeId);
    // A preview runs a version that is not current yet; allow any version of a change the person can see.
    const version = Number(body.version) && (await changes.versionOf(c.id, Number(body.version))) ? Number(body.version) : null;
    if (fnActive >= (cfg.limits.maxConcurrentFunctions || 16)) throw new HttpError(503, 'The server is busy running other functions; try again in a moment');
    fnActive++;
    try {
      const result = await functions.invoke({ project: u.project, userId: u.id, changeId: c.id, name: params.name, input: body.input ?? null, trigger: version && version !== c.current_version ? 'preview' : 'call', version });
      if (!result.ok) throw new HttpError(500, `Server function "${params.name}" failed: ${result.error}`);
      return { result: result.result };
    } finally { fnActive--; }
  });

  // ---------- data connectors ----------
  r.get('/v1/data', async (req) => {
    const u = authUser(req);
    return data.available(u.project, { user: await personOf(u.project, u.id), owner: u.owner });
  });
  r.post('/v1/data/:name', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req, 256 * 1024);
    let changeId = null; let dryRun = !!body.preview;
    if (body.changeId) {
      const c = await visibleChange(u, String(body.changeId));
      changeId = c.id;
      // Writes from a version that is not live yet (a preview being tested) never touch real data.
      if (body.version && Number(body.version) !== c.current_version) dryRun = true;
      if (c.status === 'draft') dryRun = true;
    }
    const op = { ...body, kind: body.kind || body.op };
    delete op.changeId; delete op.preview; delete op.version;
    return data.run(u.project, { user: await personOf(u.project, u.id), owner: u.owner, changeId, dryRun, source: 'change' }, params.name, op);
  });

  // ---------- notifications, requests, user stream ----------
  r.get('/v1/notifications', async (req) => {
    const u = authUser(req);
    return { notifications: (await db.all('SELECT * FROM notifications WHERE project = ? AND user_id = ? ORDER BY created_at DESC LIMIT 100', u.project, u.id)).map((n) => ({ id: n.id, title: n.title, body: n.body, source: n.source, changeId: n.change_id, read: !!n.read, createdAt: n.created_at })) };
  });
  r.post('/v1/notifications/:id/read', async (req, res, { params }) => { const u = authUser(req); await db.run('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ? AND project = ?', params.id, u.id, u.project); return { ok: true }; });
  r.post('/v1/requests', async (req) => {
    const u = authUser(req); const body = await readJson(req);
    limit(`req:${u.project}:${u.id}`, 20);
    const text = String(body.text || '').trim().slice(0, 4000);
    if (!text) throw new HttpError(400, 'Empty request');
    await db.run('INSERT INTO requests (id, project, user_id, text, url, run_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', uid('req_'), u.project, u.id, text, String(body.url || '').slice(0, 500), body.runId || null, 'open', now());
    alert(u.project, 'request', { text: `New request from ${u.id}: ${text.slice(0, 300)}`, url: `${publicBase(req)}/dashboard#/requests` }).catch(() => {});
    return { ok: true };
  });
  r.get('/v1/stream', async (req, res) => {
    const u = authUser(req);
    const stream = sse(req, res);
    stream.tenant = u.tenant;
    if (!streams.has(u.project)) streams.set(u.project, new Map());
    const users = streams.get(u.project);
    if (!users.has(u.id)) users.set(u.id, new Set());
    users.get(u.id).add(stream);
    // Set before anything is awaited: a browser that leaves while the database is slow must not leave the stream behind.
    let added = null;
    stream.onclose = () => {
      const set = users.get(u.id); if (set) { set.delete(stream); if (!set.size) users.delete(u.id); }
      if (!users.size) streams.delete(u.project);
      Promise.resolve(added).then(() => cluster.presence.remove(u.project, u.id)).catch(() => {});
    };
    added = cluster.presence.add(u.project, u.id).catch(() => {});
    await added;
    return undefined;
  });

  // ---------- owner / dashboard ----------
  const adminChange = async (a, id) => {
    const c = await changes.get(id);
    if (!c || c.project !== a.project || (a.tenant && c.tenant !== a.tenant)) throw new HttpError(404, 'No such change');
    return c;
  };

  r.get('/v1/admin/projects', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    if (!a.admin) return { default: a.project, projects: [{ id: a.project }], scoped: true };
    const rows = await db.all("SELECT project, COUNT(*) AS changes, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active FROM changes WHERE status != 'draft' GROUP BY project");
    const users = await db.all('SELECT project, COUNT(*) AS n FROM users GROUP BY project');
    const all = new Set([cfg.project, ...Object.keys(cfg.projects || {}), ...rows.map((x) => x.project), ...users.map((x) => x.project)]);
    return { default: cfg.project, projects: Array.from(all).map((p) => ({ id: p, changes: (rows.find((x) => x.project === p) || {}).changes || 0, active: (rows.find((x) => x.project === p) || {}).active || 0, users: (users.find((x) => x.project === p) || {}).n || 0 })) };
  });

  r.get('/v1/admin/overview', async (req, res, { url }) => {
    const a = authAdmin(req, url); const p = a.project; const day = now() - 86400000; const week = now() - 7 * 86400000;
    const [tu, tuArgs] = tq(a, 'u.tenant'); const [tc, tcArgs] = tq(a, 'c.tenant');
    const count = async (sql, ...args) => ((await db.get(sql, ...args)) || {}).n || 0;
    const runsFrom = `FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ?${tu}`;
    const [byStatus, users, activeUsers, changeCount, global, runsToday, runsWeek, keptWeek, cost, repairsWeek, repairedWeek, openRequests, daily, recent] = await Promise.all([
      db.all(`SELECT status, COUNT(*) AS n FROM changes c WHERE project = ? AND status != 'draft'${tc} GROUP BY status`, p, ...tcArgs),
      count(`SELECT COUNT(*) AS n FROM users u WHERE project = ?${tu}`, p, ...tuArgs),
      count(`SELECT COUNT(*) AS n FROM users u WHERE project = ? AND last_seen > ?${tu}`, p, week, ...tuArgs),
      count(`SELECT COUNT(*) AS n FROM changes c WHERE project = ? AND status != 'draft'${tc}`, p, ...tcArgs),
      count(`SELECT COUNT(*) AS n FROM changes c WHERE project = ? AND scope = 'global' AND status != 'draft'${tc}`, p, ...tcArgs),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.started_at > ?`, p, ...tuArgs, day),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.started_at > ? AND r.status = 'kept'`, p, ...tuArgs, week),
      db.get(`SELECT COALESCE(SUM(r.cost_usd), 0) AS c ${runsFrom} AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.kind = 'repair' AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.kind = 'repair' AND r.status = 'repaired' AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n FROM requests q LEFT JOIN users u ON u.project = q.project AND u.id = q.user_id WHERE q.project = ? AND q.status IN ('open','suggested')${tu}`, p, ...tuArgs),
      db.all(`SELECT CAST((r.started_at / 86400000) AS INTEGER) AS d, COUNT(*) AS runs, SUM(CASE WHEN r.status = 'kept' THEN 1 ELSE 0 END) AS kept ${runsFrom} AND r.started_at > ? AND r.kind = 'generate' GROUP BY CAST((r.started_at / 86400000) AS INTEGER) ORDER BY d`, p, ...tuArgs, now() - 14 * 86400000),
      db.all(`SELECT r.id, r.kind, r.status, r.prompt, r.started_at, r.cost_usd, r.user_id, u.name AS user_name, c.title AS change_title FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id LEFT JOIN changes c ON c.id = r.change_id WHERE r.project = ?${tu} ORDER BY r.started_at DESC LIMIT 12`, p, ...tuArgs),
    ]);
    return {
      project: p, tenant: a.tenant, provider: providerFor(p).name, model: resolveAi(cfgFor(p).ai).model, aiProblem: providerOverride ? null : aiSetupProblem(cfgFor(p).ai),
      users, activeUsers, changes: changeCount, byStatus: Object.fromEntries(byStatus.map((x) => [x.status, x.n])), global,
      runsToday, runsWeek, keptWeek, costWeek: (cost || {}).c || 0, repairsWeek, repairedWeek, openRequests, daily, recent,
      schedules: functions.listSchedules(p).length,
    };
  });

  r.get('/v1/admin/changes', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tc, tcArgs] = tq(a, 'c.tenant');
    const rows = await db.all(`SELECT c.*, u.name AS user_name, v.version AS v_version, v.css AS v_css, v.js AS v_js, v.routes AS v_routes, v.anchors AS v_anchors, v.checks AS v_checks, v.server AS v_server, v.summary AS v_summary, v.verified AS v_verified,
      (SELECT COUNT(*) FROM versions v2 WHERE v2.change_id = c.id) AS versions,
      (SELECT status FROM health h WHERE h.change_id = c.id ORDER BY at DESC LIMIT 1) AS last_health
      FROM changes c LEFT JOIN users u ON u.project = c.project AND u.id = c.user_id LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version
      WHERE c.project = ? AND c.status != 'draft'${tc} ORDER BY c.updated_at DESC LIMIT 1000`, a.project, ...tcArgs);
    return { changes: rows.map((c) => ({ ...changes.shape(c, changes.joinedVersion(c)), userName: c.user_name, versions: c.versions, lastHealth: c.last_health, repairAttempts: c.repair_attempts, lastOkAt: c.last_ok_at })) };
  });

  r.get('/v1/admin/changes/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    const [versions, who, health, runList, fnRuns, storeKeys, promotions, globalCopies] = await Promise.all([
      changes.allVersions(c.id),
      userRow(c.project, c.user_id),
      db.all('SELECT * FROM health WHERE change_id = ? ORDER BY at DESC LIMIT 40', c.id),
      db.all('SELECT id, kind, status, prompt, error, cost_usd, turns, started_at, finished_at FROM runs WHERE change_id = ? ORDER BY started_at DESC LIMIT 30', c.id),
      db.all('SELECT * FROM fn_runs WHERE change_id = ? ORDER BY at DESC LIMIT 30', c.id),
      db.get('SELECT COUNT(*) AS n FROM store WHERE change_id = ?', c.id),
      db.all('SELECT id, branch, status, summary, diffstat, error, pr_url, created_at FROM promotions WHERE change_id = ? ORDER BY created_at DESC', c.id),
      db.all("SELECT id, title FROM changes WHERE source_change = ? AND status != 'draft'", c.id),
    ]);
    return {
      change: { ...(await changes.serialize(c)), userName: (who || {}).name, repairAttempts: c.repair_attempts },
      versions,
      health: health.map((h) => ({ ...h, details: pj(h.details) })),
      runs: runList,
      fnRuns: fnRuns.map((f) => ({ ...f, logs: pj(f.logs, []) })),
      schedules: functions.listSchedules(c.project).filter((s) => s.changeId === c.id),
      storeKeys: (storeKeys || {}).n || 0,
      promotions, globalCopies,
    };
  });

  r.patch('/v1/admin/changes/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id); const body = await readJson(req);
    const fields = {};
    if ('enabled' in body) fields.enabled = body.enabled ? 1 : 0;
    if (typeof body.title === 'string' && body.title.trim()) fields.title = body.title.trim().slice(0, 80);
    if (typeof body.status === 'string' && ['active', 'broken', 'needs-attention'].includes(body.status)) fields.status = body.status;
    await changes.update(c.id, fields); await functions.schedule(c.id);
    await audit(a, 'change.update', c.id, fields);
    pushChange(c);
    return { ok: true };
  });
  r.delete('/v1/admin/changes/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    await functions.unschedule(c.id); await changes.remove(c.id);
    await audit(a, 'change.delete', c.id, { title: c.title });
    pushChange(c);
    return { ok: true };
  });
  r.post('/v1/admin/changes/:id/global', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    if (c.scope === 'global') throw new HttpError(400, 'This change already applies to everyone');
    const body = await readJson(req).catch(() => ({}));
    // A tenant's owner can only apply it to their own tenant; the admin token may target one tenant or everyone.
    const tenant = a.tenant || (a.admin && typeof body.tenant === 'string' && body.tenant ? body.tenant : null);
    const g = await changes.makeGlobal(c.id, { tenant });
    await functions.unschedule(c.id);
    await audit(a, 'change.global', c.id, { globalId: g.id, tenant });
    pushChange(g);
    return { ok: true, change: await changes.serialize(g) };
  });
  // ---------- moving changes between installs (staging → production) ----------
  // Export: the project's changes for everyone, each at its current version. Import: idempotent; a change already
  // imported (same origin and id) gets a new version only when its content differs. Admin token only.
  r.get('/v1/admin/project/export', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    if (!a.admin) throw new HttpError(403, 'Exporting a project needs the admin token');
    const rows = await db.all("SELECT * FROM changes WHERE project = ? AND scope = 'global' AND status != 'draft' AND current_version IS NOT NULL ORDER BY created_at", a.project);
    const out = [];
    for (const c of rows) {
      const v = await changes.versionOf(c.id, c.current_version);
      if (!v) continue;
      out.push({ id: c.id, title: c.title, summary: c.summary, intent: c.intent, tenant: c.tenant, enabled: !!c.enabled, version: { css: v.css, js: v.js, routes: v.routes, anchors: v.anchors, checks: v.checks, server: v.server } });
    }
    await audit(a, 'project.export', null, { changes: out.length });
    // a stable id for this install, so importing the same export twice (or a newer one) updates instead of duplicating
    const origin = `${await db.kvInit('install_id', uid('ins_'))}:${a.project}`;
    return { liquid: VERSION, project: a.project, origin, exportedAt: new Date().toISOString(), changes: out };
  });
  r.post('/v1/admin/project/import', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    if (!a.admin) throw new HttpError(403, 'Importing into a project needs the admin token');
    const body = await readJson(req, 20 * 1024 * 1024);
    const list = Array.isArray(body.changes) ? body.changes : [];
    const origin = String(body.origin || body.project || 'import').slice(0, 100);
    const pc = cfgFor(a.project);
    const result = { created: 0, updated: 0, unchanged: 0, rejected: [] };
    for (const item of list.slice(0, 2000)) {
      const { change, errors } = validateChange({ title: item.title, summary: item.summary, ...(item.version || {}) }, { allowServer: !!(pc.functions && pc.functions.enabled !== false), allowHosts: (pc.runtime && pc.runtime.allowHosts) || [], pageOrigin: null });
      if (errors.length) { result.rejected.push({ id: item.id, title: item.title, errors: errors.slice(0, 5) }); continue; }
      const key = `import:${a.project}:${origin}:${String(item.id || item.title).slice(0, 120)}`;
      const existing = await db.kvGet(key);
      const cur = existing ? await changes.get(existing) : null;
      if (cur) {
        const v = await changes.versionOf(cur.id, cur.current_version);
        const same = v && JSON.stringify([v.css, v.js, v.routes, v.anchors, v.checks, v.server]) === JSON.stringify([change.css, change.js, change.routes, change.anchors, change.checks, change.server]);
        if (same) { result.unchanged++; continue; }
        const saved = await changes.saveProposal({ project: a.project, userId: cur.user_id, changeId: cur.id, change, reason: `imported from ${origin}`, runId: null, intent: item.intent || '' });
        await changes.activate(cur.id, saved.version);
        result.updated++; pushChange(cur); continue;
      }
      const saved = await changes.saveProposal({ project: a.project, userId: 'import', change, reason: `imported from ${origin}`, runId: null, intent: item.intent || '', tenant: item.tenant || null });
      await db.run("UPDATE changes SET scope = 'global', tenant = ? WHERE id = ?", a.tenant || item.tenant || null, saved.id);
      const c = await changes.activate(saved.id, saved.version);
      if (item.enabled === false) await changes.update(saved.id, { enabled: 0 });
      await db.kvSet(key, saved.id);
      result.created++; pushChange(c);
    }
    await functions.scheduleAll().catch(() => {});
    await audit(a, 'project.import', null, { origin, ...result, rejected: result.rejected.length });
    return result;
  });

  r.post('/v1/admin/changes/:id/activate', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id); const body = await readJson(req);
    const version = Number(body.version);
    if (!(await changes.versionOf(c.id, version))) throw new HttpError(404, 'No such version');
    await changes.activate(c.id, version);
    await db.run('DELETE FROM kv WHERE key = ?', `repair-held:${c.id}`);
    await functions.schedule(c.id);
    await audit(a, 'change.activate', c.id, { version });
    pushChange(c);
    return { ok: true };
  });
  r.post('/v1/admin/changes/:id/promote', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    const out = await promoter.start(c.id);
    await audit(a, 'change.promote', c.id, { branch: out.branch });
    return out;
  });
  r.post('/v1/admin/changes/:id/repair', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    const snap = await db.get('SELECT * FROM snapshots WHERE change_id = ?', c.id);
    if (!snap) throw new HttpError(400, 'No page snapshot recorded for this change yet; it is captured when the change breaks in someone\'s browser');
    await changes.update(c.id, { repair_attempts: 0 });
    const run = await runs.startRepair({ change: await changes.get(c.id), reporter: (await userRow(c.project, c.user_id)) || { id: c.user_id, name: c.user_id }, context: pj(snap.context, {}), reason: 'the owner asked for a repair', details: 'Re-check every selector against the current page and fix anything that no longer matches.', reporterOwner: true });
    await audit(a, 'change.repair', c.id, { runId: run.id });
    return { ok: true, runId: run.id };
  });

  r.get('/v1/admin/promotions', async (req, res, { url }) => { const a = authAdmin(req, url); return { promotions: await promoter.list(a.project) }; });
  r.get('/v1/admin/promotions/:id', async (req, res, { params, url }) => { const a = authAdmin(req, url); const p = await promoter.get(params.id); if (!p || p.project !== a.project) throw new HttpError(404, 'No such promotion'); return p; });
  r.get('/v1/admin/promotions/:id/events', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const p = await promoter.get(params.id);
    if (!p || p.project !== a.project) throw new HttpError(404, 'No such promotion');
    const s = sse(req, res);
    for (const e of p.events) s.send(e.type, e.data);
    if (p.status !== 'running') { s.send('end', {}); s.close(); } else promoter.subscribe(params.id, s, p.events.length);
    return undefined;
  });

  r.get('/v1/admin/requests', async (req, res, { url }) => { const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant'); return { requests: await db.all(`SELECT q.*, u.name AS user_name FROM requests q LEFT JOIN users u ON u.project = q.project AND u.id = q.user_id WHERE q.project = ?${tu} ORDER BY q.created_at DESC LIMIT 300`, a.project, ...args) }; });
  r.patch('/v1/admin/requests/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    if (!['open', 'planned', 'done', 'declined', 'suggested'].includes(body.status)) throw new HttpError(400, 'Bad status');
    const [tu, args] = tq(a, 'tenant');
    await db.run(`UPDATE requests SET status = ? WHERE id = ? AND project = ?${a.tenant ? ` AND user_id IN (SELECT id FROM users WHERE project = requests.project${tu})` : ''}`, body.status, params.id, a.project, ...args);
    return { ok: true };
  });

  r.get('/v1/admin/runs', async (req, res, { url }) => { const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant'); return { runs: await db.all(`SELECT r.id, r.kind, r.status, r.prompt, r.error, r.cost_usd, r.turns, r.model, r.started_at, r.finished_at, r.change_id, r.user_id, u.name AS user_name, c.title AS change_title FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id LEFT JOIN changes c ON c.id = r.change_id WHERE r.project = ?${tu} ORDER BY r.started_at DESC LIMIT 200`, a.project, ...args) }; });
  r.get('/v1/admin/runs/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const rec = await runs.record(params.id);
    if (!rec || rec.project !== a.project) throw new HttpError(404, 'No such run');
    const who = await userRow(rec.project, rec.user_id);
    if (a.tenant && (!who || who.tenant !== a.tenant)) throw new HttpError(404, 'No such run');
    const live = runs.get(params.id);
    return { ...rec, user_name: who ? who.name : null, events: live ? live.events : pj(rec.events, []) };
  });

  r.get('/v1/admin/functions', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tc, args] = tq(a, 'c.tenant');
    const fns = [];
    for (const c of await db.all(`SELECT c.id, c.title, c.user_id, c.scope, c.enabled, v.server FROM changes c JOIN versions v ON v.change_id = c.id AND v.version = c.current_version WHERE c.project = ? AND c.status != 'draft'${tc} AND v.server IS NOT NULL AND v.server != '[]' LIMIT 2000`, a.project, ...args)) {
      for (const f of pj(c.server, []) || []) fns.push({ changeId: c.id, changeTitle: c.title, userId: c.user_id, scope: c.scope, enabled: !!c.enabled, name: f.name, description: f.description, schedule: f.schedule || null });
    }
    const recent = await db.all(`SELECT f.*, c.title AS change_title FROM fn_runs f LEFT JOIN changes c ON c.id = f.change_id WHERE f.project = ?${tc} ORDER BY f.at DESC LIMIT 100`, a.project, ...args);
    return { functions: fns, schedules: functions.listSchedules(a.project), recent: recent.map((f) => ({ ...f, logs: pj(f.logs, []) })) };
  });
  r.post('/v1/admin/functions/run', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    const c = await adminChange(a, String(body.changeId || ''));
    await audit(a, 'function.run', c.id, { name: body.name });
    return functions.invoke({ project: a.project, userId: c.user_id, changeId: c.id, name: String(body.name || ''), input: body.input ?? null, trigger: 'owner' });
  });
  r.get('/v1/admin/outbox', async (req, res, { url }) => { const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant'); return { emails: await db.all(`SELECT o.* FROM outbox o LEFT JOIN users u ON u.project = o.project AND u.id = o.user_id WHERE o.project = ?${tu} ORDER BY o.created_at DESC LIMIT 100`, a.project, ...args) }; });
  // ---------- one person's data: export and erasure (access and deletion requests) ----------
  // Owners limited to a tenant reach only people of that tenant. Erasure removes the person, their own changes and
  // stored data, their requests, runs, notifications, emails and function logs; changes they applied for everyone
  // stay (they belong to the app) without their name, and the data-access log keeps its entries anonymised.
  const personFor = async (a, id) => {
    const u = await db.get('SELECT * FROM users WHERE project = ? AND id = ?', a.project, id);
    if (!u || (a.tenant && u.tenant !== a.tenant)) throw new HttpError(404, 'No such person');
    return u;
  };
  r.get('/v1/admin/users/:id/export', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const u = await personFor(a, params.id);
    const own = await db.all("SELECT * FROM changes WHERE project = ? AND user_id = ? AND scope = 'user'", a.project, u.id);
    const out = {
      exportedAt: new Date().toISOString(), project: a.project,
      person: { id: u.id, name: u.name, email: u.email, owner: !!u.owner, anonymous: !!u.anonymous, timezone: u.timezone, tenant: u.tenant || null, claims: pj(u.claims, null), firstSeen: u.first_seen, lastSeen: u.last_seen },
      changes: await Promise.all(own.map(async (c) => ({ id: c.id, title: c.title, request: c.intent, summary: c.summary, status: c.status, enabled: !!c.enabled, createdAt: c.created_at, updatedAt: c.updated_at, versions: (await changes.allVersions(c.id)).map((v) => ({ version: v.version, routes: v.routes, css: v.css, js: v.js, summary: v.summary, reason: v.reason, createdAt: v.createdAt || v.created_at })) }))),
      pageSnapshots: (await Promise.all(own.map((c) => db.get('SELECT change_id, url, context, at FROM snapshots WHERE change_id = ?', c.id)))).filter(Boolean).map((x) => ({ changeId: x.change_id, url: x.url, context: pj(x.context, null), at: x.at })),
      hiddenChanges: (await db.all('SELECT change_id FROM hidden WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => x.change_id),
      storedData: (await db.all('SELECT change_id, key, value, updated_at FROM store WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ changeId: x.change_id, key: x.key, value: pj(x.value, x.value), updatedAt: x.updated_at })),
      requests: (await db.all('SELECT text, url, status, created_at FROM requests WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ text: x.text, url: x.url, status: x.status, createdAt: x.created_at })),
      runs: (await db.all('SELECT id, kind, prompt, status, error, cost_usd, started_at, finished_at FROM runs WHERE project = ? AND user_id = ? ORDER BY started_at', a.project, u.id)).map((x) => ({ id: x.id, kind: x.kind, request: x.prompt, status: x.status, error: x.error, costUsd: x.cost_usd, startedAt: x.started_at, finishedAt: x.finished_at })),
      notifications: (await db.all('SELECT title, body, source, read, created_at FROM notifications WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ title: x.title, body: x.body, source: x.source, read: !!x.read, createdAt: x.created_at })),
      emails: (await db.all('SELECT to_addr, subject, text, status, created_at FROM outbox WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ to: x.to_addr, subject: x.subject, text: x.text, status: x.status, createdAt: x.created_at })),
      functionRuns: (await db.all('SELECT name, trigger, status, at FROM fn_runs WHERE project = ? AND user_id = ? ORDER BY at DESC LIMIT 5000', a.project, u.id)).map((x) => ({ name: x.name, trigger: x.trigger, status: x.status, at: x.at })),
      dataAccess: (await db.all('SELECT connector, op, tables, rows, at FROM data_log WHERE project = ? AND user_id = ? ORDER BY at DESC LIMIT 5000', a.project, u.id)).map((x) => ({ connector: x.connector, op: x.op, tables: x.tables, rows: x.rows, at: x.at })),
    };
    await audit(a, 'export person', u.id);
    res.setHeader('Content-Disposition', `attachment; filename="liquid-${a.project}-${u.id.replace(/[^\w.-]/g, '_')}.json"`);
    return out;
  });
  r.delete('/v1/admin/users/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const u = await personFor(a, params.id);
    for (const run of await db.all("SELECT id FROM runs WHERE project = ? AND user_id = ? AND status IN ('queued','running','waiting')", a.project, u.id)) await runs.cancel(run.id).catch(() => {});
    const own = await db.all("SELECT id FROM changes WHERE project = ? AND user_id = ? AND scope = 'user'", a.project, u.id);
    // Before anything is removed: the changes whose health this person reported (their page snapshots may hold what
    // was on their screen; a snapshot is only a repair aid and is taken again at the next report).
    const reported = (await db.all('SELECT DISTINCT h.change_id FROM health h JOIN changes c ON c.id = h.change_id WHERE c.project = ? AND h.user_id IN (?, ?)', a.project, u.id, `check:${u.id}`)).map((x) => x.change_id);
    const ownIds = own.map((c) => c.id);
    for (const cid of new Set([...ownIds, ...reported])) await db.run('DELETE FROM snapshots WHERE change_id = ?', cid);
    for (const cid of ownIds) await db.run('DELETE FROM health WHERE change_id = ?', cid);
    for (const cid of reported) await db.run('DELETE FROM health WHERE change_id = ? AND user_id IN (?, ?)', cid, u.id, `check:${u.id}`);
    for (const c of own) { await functions.unschedule(c.id).catch(() => {}); await changes.remove(c.id); }
    await db.tx(async (q) => {
      for (const t of ['store', 'hidden', 'runs', 'requests', 'notifications', 'outbox', 'fn_runs', 'presence']) await q.run(`DELETE FROM ${t} WHERE project = ? AND user_id = ?`, a.project, u.id);
      await q.run("UPDATE data_log SET user_id = 'erased' WHERE project = ? AND user_id = ?", a.project, u.id);
      await q.run("UPDATE changes SET user_id = 'erased' WHERE project = ? AND user_id = ? AND scope = 'global'", a.project, u.id);
      await q.run('DELETE FROM users WHERE project = ? AND id = ?', a.project, u.id);
    });
    await audit(a, 'erase person', u.id, { changes: own.length });
    return { ok: true, erased: u.id, changes: own.length };
  });
  r.get('/v1/admin/users', async (req, res, { url }) => { const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant'); return { users: await db.all(`SELECT u.*, (SELECT COUNT(*) FROM changes c WHERE c.project = u.project AND c.user_id = u.id AND c.status != 'draft' AND c.scope = 'user') AS changes FROM users u WHERE u.project = ?${tu} ORDER BY last_seen DESC LIMIT 500`, a.project, ...args) }; });
  r.get('/v1/admin/audit', async (req, res, { url }) => { const a = authAdmin(req, url); return { entries: (await db.all("SELECT value FROM kv WHERE key LIKE ? ESCAPE '\\' ORDER BY key DESC LIMIT 300", `audit:${a.project.replace(/[\\%_]/g, '\\$&')}:%`)).map((x) => pj(x.value)).filter((e) => e && (!a.tenant || e.tenant === a.tenant)) }; });
  r.get('/v1/admin/status', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    return { version: VERSION, project: a.project, storage: db.label, servers: await cluster.servers(), thisServer: cluster.id, instantMessages: db.shared ? cluster.listening : null, schedules: functions.listSchedules(a.project).length, scheduledTotal: scheduled, provider: providerFor(a.project).name, model: resolveAi(cfgFor(a.project).ai).model, basePath: base || null, publicUrl: publicBase(req) };
  });

  // Owner and admin actions, kept in the kv table (key audit:<project>:<time>:<id>) so it works on both backends.
  async function audit(a, action, target, detail = {}) {
    const entry = { at: now(), action, target, by: a.admin ? 'admin token' : a.userId, tenant: a.tenant || null, detail };
    try { await db.run('INSERT INTO kv (key, value) VALUES (?, ?)', `audit:${a.project}:${String(entry.at).padStart(15, '0')}:${uid()}`, j(entry)); } catch (e) { log.warn('[liquid] could not write the audit log:', e.message); }
    if (log.event) log.event('info', 'owner action', { project: a.project, action, target, by: entry.by });
  }

  // ---------- AI provider settings (live; no restart or redeploy) ----------
  // Who may change them: the admin token always. An owner only for their own project, only when their identity is
  // verified (or Liquid is reachable from this machine alone), never in a multi-tenant app (that is the operator's
  // call), and never the endpoint or headers, which decide where prompts and keys are sent.
  // With settings locked (ai.locked, LIQUID_SETTINGS_LOCKED=1) the AI provider comes from configuration only, for
  // teams that manage it as code: the dashboard shows it and can test it, nobody can change it there.
  const settingsLocked = () => !!(cfg.ai && cfg.ai.locked);
  const authSettings = (req, url, body = {}) => {
    if (settingsLocked()) throw new HttpError(403, 'AI settings are managed in configuration on this server (settings are locked)');
    const a = authAdmin(req, url);
    if (a.admin) return a;
    if (a.tenant) throw new HttpError(403, 'In a multi-tenant app only the admin token can change the AI provider');
    if (cfgFor(a.project).identity.mode !== 'signed' && !isLoopback()) throw new HttpError(403, 'Changing the AI provider needs the admin token while identity is open and Liquid is reachable from other machines');
    if (body.scope === 'server' || url.searchParams.get('scope') === 'server') throw new HttpError(403, 'Settings for every project need the admin token');
    for (const k of ['baseUrl', 'authHeader', 'headers', 'extraBody']) if (k in body && body[k] !== '' && body[k] != null) throw new HttpError(403, `Changing ${k} needs the admin token`);
    return a;
  };
  const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
  function cleanAi(body) {
    const out = {};
    const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
    if ('provider' in body) { const p = str(body.provider, 40); if (p && !presetFor(p)) throw new HttpError(400, `Unknown provider "${p}"`); out.provider = p; }
    if ('model' in body) out.model = str(body.model, 200);
    // cloud settings: AWS/Google region, Google project, Azure resource, Azure OpenAI api-version
    for (const [k, max, re] of [['region', 40, /^[a-z0-9-]*$/], ['projectId', 100, /^[a-z0-9-]*$/i], ['resource', 200, /^[a-z0-9.-]*$/i], ['apiVersion', 40, /^[a-z0-9.-]*$/i]]) {
      if (k in body) { const v = str(body[k], max); if (!re.test(v)) throw new HttpError(400, `${k} has characters it cannot contain`); out[k] = v; }
    }
    if ('effort' in body) { const e = str(body.effort, 10); if (e && !EFFORTS.has(e)) throw new HttpError(400, 'effort must be low, medium, high, xhigh or max'); out.effort = e; }
    if ('baseUrl' in body) { const u = str(body.baseUrl, 500); if (u) { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) throw new Error(); } catch (_) { throw new HttpError(400, 'Base URL must be an http(s) address'); } } out.baseUrl = u.replace(/\/+$/, ''); }
    if ('authHeader' in body) { const h = str(body.authHeader, 20); if (h && !['authorization', 'api-key', 'x-api-key'].includes(h)) throw new HttpError(400, 'authHeader must be authorization, api-key or x-api-key'); out.authHeader = h; }
    if ('headers' in body) {
      const h = body.headers;
      if (h != null && h !== '' && (typeof h !== 'object' || Array.isArray(h))) throw new HttpError(400, 'headers must be an object of name: value');
      const ok = {};
      for (const [k, v] of Object.entries(h || {}).slice(0, 12)) { if (!/^[A-Za-z0-9-]{1,64}$/.test(k)) throw new HttpError(400, `bad header name "${k}"`); ok[k] = String(v).slice(0, 500); }
      out.headers = Object.keys(ok).length ? ok : '';
    }
    if ('extraBody' in body) {
      const e = body.extraBody;
      if (e != null && e !== '' && (typeof e !== 'object' || Array.isArray(e))) throw new HttpError(400, 'extraBody must be a JSON object');
      const ok = { ...(e || {}) }; for (const k of ['model', 'messages', 'tools', 'stream']) delete ok[k];
      if (JSON.stringify(ok).length > 4000) throw new HttpError(400, 'extraBody is limited to 4 KB');
      out.extraBody = Object.keys(ok).length ? ok : '';
    }
    const numField = (k, lo, hi, msg, round = true) => {
      if (!(k in body)) return;
      const n = body[k] === '' || body[k] == null ? '' : (round ? Math.round(Number(body[k])) : Number(body[k]));
      if (n !== '' && !(n >= lo && n <= hi)) throw new HttpError(400, msg);
      out[k] = n;
    };
    numField('maxTokens', 256, 200000, 'maxTokens must be between 256 and 200000');
    numField('maxConcurrent', 1, 50, 'maxConcurrent must be 1 to 50');
    numField('budgetPerUserPerDayUsd', 0, 10000, 'the daily limit must be 0 to 10000 dollars', false);
    numField('budgetPerProjectPerDayUsd', 0, 1000000, 'the daily app limit must be 0 to 1000000 dollars', false);
    numField('requestTimeoutMs', 5000, 900000, 'requestTimeoutMs must be 5000 to 900000');
    if ('prices' in body) {
      const pr = body.prices;
      if (pr == null || pr === '' || (pr.input === '' && pr.output === '') || (pr.input == null && pr.output == null)) out.prices = '';
      else { const i = Number(pr.input); const o = Number(pr.output); if (!(i >= 0 && i <= 1000 && o >= 0 && o <= 1000)) throw new HttpError(400, 'prices are dollars per million tokens, 0 to 1000'); out.prices = { input: i, output: o }; }
    }
    if ('apiKey' in body && body.apiKey !== undefined) { if (body.apiKey !== null && typeof body.apiKey !== 'string') throw new HttpError(400, 'apiKey must be a string'); out.apiKey = body.apiKey === null ? '' : body.apiKey.trim().slice(0, 4000); }
    return out;
  }
  function describeAiState(project) {
    const pc = cfgFor(project); const pcBase = baseCfgFor(project);
    const ai = resolveAi(pc.ai);
    const preset = presetFor(ai.provider);
    const savedKey = !!(settings.ai(project) || {}).apiKey;
    const keySource = savedKey ? 'dashboard' : (pcBase.ai.apiKey ? 'config file' : (preset && preset.keyEnv && process.env[preset.keyEnv] ? `environment (${preset.keyEnv})` : null));
    return {
      project,
      providers: PROVIDERS, claudePrices: CLAUDE_PRICES,
      effective: { provider: ai.provider, label: preset ? preset.label : ai.provider, model: ai.model || '', effort: pc.ai.effort || null, baseUrl: ai.baseUrl || '', authHeader: pc.ai.authHeader || '', maxConcurrent: pc.ai.maxConcurrent, budgetPerUserPerDayUsd: pc.ai.budgetPerUserPerDayUsd, budgetPerProjectPerDayUsd: pc.ai.budgetPerProjectPerDayUsd || null, requestTimeoutMs: pc.ai.requestTimeoutMs || null, prices: pc.ai.prices || null, maxTokens: pc.ai.maxTokens || null, headers: pc.ai.headers ? Object.keys(pc.ai.headers) : [], keySet: !!ai.apiKey, keySource, source: pc.ai.aiSource === 'dashboard' ? 'dashboard' : 'config file', problem: providerOverride ? null : aiSetupProblem(pc.ai) },
      saved: { project: settings.describeAi(project), server: settings.describeAi(SERVER_SCOPE) },
      configFile: { provider: pcBase.ai.provider || 'auto', model: pcBase.ai.model || '', effort: pcBase.ai.effort || null },
      settingsKeyFromEnv: !!(process.env.LIQUID_SETTINGS_KEY || process.env.LIQUID_SETTINGS_KEYS),
      locked: settingsLocked(),
    };
  }
  // A draft (unsaved form) on top of what is in effect; a key is only reused for the same provider and endpoint.
  function draftAi(project, body) {
    const cur = cfgFor(project).ai;
    const curR = resolveAi(cur);
    const d = cleanAi(body);
    const ai = { ...cur };
    for (const [k, v] of Object.entries(d)) { if (k === 'apiKey') continue; if (v === '' || v == null) delete ai[k]; else ai[k] = v; }
    const newProvider = d.provider && d.provider !== curR.provider;
    const newEndpoint = 'baseUrl' in d && (d.baseUrl || '') !== (cur.baseUrl || '');
    if (d.apiKey) ai.apiKey = d.apiKey;
    else if (newProvider || newEndpoint) delete ai.apiKey;
    if (newProvider && !('baseUrl' in d && d.baseUrl)) delete ai.baseUrl;
    return ai;
  }
  r.get('/v1/admin/ai', (req, res, { url }) => { const a = authAdmin(req, url); return describeAiState(a.project); });
  r.put('/v1/admin/ai', async (req, res, { url }) => {
    const body = await readJson(req, 64 * 1024); const a = authSettings(req, url, body);
    const scope = body.scope === 'server' ? SERVER_SCOPE : a.project;
    const patch = cleanAi(body);
    if (patch.provider === 'custom' && !patch.baseUrl) throw new HttpError(400, 'A custom provider needs a base URL');
    await settings.setAi(scope, patch);
    await audit(a, 'ai.update', scope, { ...patch, apiKey: patch.apiKey === undefined ? undefined : patch.apiKey ? 'set' : 'removed' });
    log.log(`[liquid] AI provider for ${scope === SERVER_SCOPE ? 'every project' : a.project} set to ${patch.provider || 'the config file default'} from the dashboard`);
    return describeAiState(a.project);
  });
  r.delete('/v1/admin/ai', async (req, res, { url }) => {
    const a = authSettings(req, url);
    const scope = url.searchParams.get('scope') === 'server' ? SERVER_SCOPE : a.project;
    await settings.clearAi(scope);
    await audit(a, 'ai.clear', scope);
    return describeAiState(a.project);
  });
  r.post('/v1/admin/ai/test', async (req, res, { url }) => {
    const body = await readJson(req, 64 * 1024); const a = authSettings(req, url, body);
    if (providerOverride) return { ok: true, toolCalled: true, ms: 0, provider: providerOverride.name, model: '', error: null, reply: 'test provider' };
    return testProvider(draftAi(a.project, body));
  });
  r.post('/v1/admin/ai/models', async (req, res, { url }) => {
    const body = await readJson(req, 64 * 1024); const a = authSettings(req, url, body);
    try { return await listModels(draftAi(a.project, body)); } catch (e) { throw new HttpError(502, e.message); }
  });

  r.get('/v1/admin/config', (req, res, { url }) => {
    const a = authAdmin(req, url); const pc = cfgFor(a.project);
    const idc = pc.identity || {};
    return { project: a.project, tenant: a.tenant, port: cfg.port, publicUrl: publicBase(req), basePath: base || null, storage: db.label, provider: providerFor(a.project).name, ai: { model: resolveAi(pc.ai).model, effort: pc.ai.effort, maxConcurrent: pc.ai.maxConcurrent, budgetPerUserPerDayUsd: pc.ai.budgetPerUserPerDayUsd, budgetPerProjectPerDayUsd: pc.ai.budgetPerProjectPerDayUsd || null }, identity: { mode: idc.mode, signed: !!(idc.secret || (idc.secrets || []).length || idc.publicKey || idc.jwksUrl), methods: [idc.secret || (idc.secrets || []).length ? 'shared secret' : null, idc.publicKey ? 'public key' : null, idc.jwksUrl ? 'JWKS' : null].filter(Boolean), owners: idc.owners, ownerRules: (idc.ownerRules || []).length, tenantClaim: (idc.claims || {}).tenant || idc.tenantClaim || null, anonymous: !!idc.anonymous }, source: pc.source && pc.source.root ? { root: pc.source.root } : null, functions: { enabled: pc.functions.enabled !== false, allowHosts: pc.functions.allowHosts, secrets: Object.keys(pc.functions.secrets || {}), defaultTimezone: pc.functions.defaultTimezone }, capabilities: (pc.capabilities || []).map((c) => ({ name: c.name, method: c.method || 'GET', description: c.description })), email: { provider: pc.email.provider, from: pc.email.from }, repair: pc.repair, promote: { enabled: pc.promote.enabled !== false, branchPrefix: pc.promote.branchPrefix }, origins: pc.origins || cfg.origins, retention: cfg.retention, dataDir: db.dialect === 'sqlite' ? cfg.dataDir : null, data: (() => { const d = data.configsFor(a.project); return { mode: d.mode, connectors: d.list.map((c) => ({ name: c.name, type: c.type, description: c.description, who: c.who, readOnly: c.readOnly, sql: c.sql, maxRows: c.maxRows })) }; })() };
  });
  r.get('/v1/admin/data', async (req, res, { url }) => { const a = authAdmin(req, url); return data.status(a.project); });
  r.get('/v1/admin/data/log', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant');
    const rows = await db.all(`SELECT l.*, u.name AS user_name, c.title AS change_title FROM data_log l LEFT JOIN users u ON u.project = l.project AND u.id = l.user_id LEFT JOIN changes c ON c.id = l.change_id WHERE l.project = ?${tu} ORDER BY l.at DESC LIMIT 200`, a.project, ...args);
    return { log: rows.map((x) => ({ id: x.id, connector: x.connector, op: x.op, tables: x.tables ? x.tables.split(',') : [], rows: x.rows, ms: x.ms, userId: x.user_id, userName: x.user_name, changeId: x.change_id, changeTitle: x.change_title, source: x.source, dryRun: !!x.dry_run, ok: !!x.ok, error: x.error, at: x.at })) };
  });
  // ---------- background jobs ----------
  // Owner requests that can take minutes (Insights, a check run on this server) answer at once with a job id when
  // asked to ({ "async": true } or "Prefer: respond-async"), so no proxy timeout cuts them off; any server then
  // answers GET /v1/admin/jobs/:id from the database until the result is in.
  const runningJobs = new Map();
  async function startJob(a, kind, input, fn) {
    const id = uid('job_');
    await db.run('INSERT INTO jobs (id, project, tenant, kind, status, input, created_by, instance_id, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, a.project, a.tenant || null, kind, 'running', JSON.stringify(input || {}).slice(0, 20000), a.userId || 'admin', cluster.id, now());
    const p = (async () => {
      try {
        const result = await fn();
        // A job marked interrupted by another server during a database outage still records its real result.
        await db.run("UPDATE jobs SET status = 'done', result = ?, error = NULL, finished_at = ? WHERE id = ? AND (status = 'running' OR (status = 'error' AND error LIKE 'Interrupted%'))", JSON.stringify(result ?? null), now(), id);
      } catch (e) {
        await db.run("UPDATE jobs SET status = 'error', error = ?, finished_at = ? WHERE id = ? AND status = 'running'", String((e && e.message) || e).slice(0, 2000), now(), id).catch(() => {});
      }
    })();
    runningJobs.set(id, p); p.finally(() => runningJobs.delete(id));
    return { jobId: id, status: 'running' };
  }
  const wantsJob = (req, body) => !!(body && body.async === true) || /respond-async/i.test(String(req.headers.prefer || ''));
  r.get('/v1/admin/jobs/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url);
    const row = await db.get('SELECT * FROM jobs WHERE id = ? AND project = ?', params.id, a.project);
    if (!row || (a.tenant && row.tenant !== a.tenant)) throw new HttpError(404, 'No such job');
    return { id: row.id, kind: row.kind, status: row.status, result: pj(row.result, null), error: row.error || null, startedAt: row.started_at, finishedAt: row.finished_at || null };
  });

  r.post('/v1/admin/insights', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req).catch(() => ({}));
    if (wantsJob(req, body)) { res.statusCode = 202; return startJob(a, 'insights', {}, () => insights(a)); }
    return insights(a);
  });
  async function insights(a) { const [tc, tcArgs] = tq(a, 'c.tenant'); const [tu, tuArgs] = tq(a, 'u.tenant');
    const kept = await db.all(`SELECT c.title, c.intent, c.summary, c.scope FROM changes c WHERE c.project = ? AND c.status != 'draft'${tc} ORDER BY c.created_at DESC LIMIT 150`, a.project, ...tcArgs);
    const reqs = await db.all(`SELECT q.text, q.status FROM requests q LEFT JOIN users u ON u.project = q.project AND u.id = q.user_id WHERE q.project = ?${tu} ORDER BY q.created_at DESC LIMIT 150`, a.project, ...tuArgs);
    const asked = await db.all(`SELECT r.prompt, r.status FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ? AND r.kind = 'generate' AND r.prompt != ''${tu} ORDER BY r.started_at DESC LIMIT 200`, a.project, ...tuArgs);
    if (!kept.length && !reqs.length && !asked.length) return { text: 'Nobody has asked for a change yet, so there is nothing to summarise.' };
    const pc = cfgFor(a.project);
    const result = await providerFor(a.project).run({
      system: 'You help a software owner understand what their users change about their app with Liquid (a tool that lets each user reshape the app for themselves). Write a short, concrete brief in Markdown: 3-6 themes (each: what people want, how many, example requests), then "Build next": the 3 changes most worth building into the product for everyone, and "Fix": anything that suggests a bug or confusing UI. Count carefully, quote real requests, and do not invent numbers.',
      prompt: `Kept changes (title | request | summary | scope):\n${kept.map((k) => `- ${k.title} | ${k.intent || ''} | ${k.summary || ''} | ${k.scope}`).join('\n')}\n\nRequests sent to the developer:\n${reqs.map((q) => `- [${q.status}] ${q.text}`).join('\n')}\n\nEverything people asked for (with outcome):\n${asked.map((x) => `- [${x.status}] ${x.prompt}`).join('\n')}`,
      tools: [], model: (pc.ai.models && pc.ai.models.insights) || resolveAi(pc.ai).model, effort: 'medium', maxTurns: 2,
    });
    if (result.error) throw new HttpError(502, result.error);
    if (result.costUsd) await db.run('INSERT INTO runs (id, project, user_id, kind, prompt, status, events, cost_usd, turns, started_at, finished_at, model, instance_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', uid('run_'), a.project, a.userId || 'admin', 'insights', '', 'answered', '[]', result.costUsd, result.turns || 1, now(), now(), resolveAi(pc.ai).model, cluster.id).catch(() => {});
    return { text: result.finalText };
  }
  // ---------- liquid check ----------
  // Short sessions for the people whose changes a check loads pages as.
  const mintCheckSession = async (project, userId) => { const u = (await userRow(project, userId)) || {}; return signJwt({ p: project, u: userId, o: u.owner ? 1 : 0, ...(u.tenant ? { t: u.tenant } : {}) }, sessionSecret, { expiresIn: 3600 }); };
  const checkRepair = async (c, userId, context, reason, details) => runs.startRepair({ change: await changes.get(c.id), reporter: (await userRow(c.project, userId)) || { id: userId, name: userId }, context, reason, details });
  let checksRunning = 0;
  const checkDeps = (a) => ({ project: a.project, db, changes, mintSession: mintCheckSession, startRepair: checkRepair, tenant: a.tenant || null });
  // The CLI runs the browser itself (in CI, where Playwright is): it asks for the plan, loads the pages, and sends
  // the results back. A plan holds sessions for other people, so only the admin token may ask for one.
  r.post('/v1/admin/check/plan', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req).catch(() => ({}));
    if (!a.admin) throw new HttpError(403, 'Planning a check needs the admin token');
    const { planCheck } = await import('./check.js');
    return planCheck({ ...checkDeps(a), users: Array.isArray(body.users) ? body.users.map(String) : null });
  });
  r.post('/v1/admin/check/results', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req, 16 * 1024 * 1024);
    if (!a.admin) throw new HttpError(403, 'Recording a check needs the admin token');
    const { recordCheck } = await import('./check.js');
    audit(a, 'check', `${(body.results || []).length} results${body.repair ? ', with repairs' : ''}`);
    return recordCheck({ ...checkDeps(a), results: Array.isArray(body.results) ? body.results.slice(0, 5000) : [] });
  });
  // Or everything here, on the Liquid server (needs Playwright installed next to it), as a job when asked.
  r.post('/v1/admin/check', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    const { runCheck, loadPlaywright } = await import('./check.js');
    await loadPlaywright();
    const server = `http://${req.socket.localAddress && req.socket.localAddress.includes(':') ? `[${req.socket.localAddress}]` : req.socket.localAddress || '127.0.0.1'}:${req.socket.localPort}${base}`;
    if (!body.url) throw new HttpError(400, 'Pass the URL of the running app to check, e.g. --url http://localhost:3000');
    // One browser-driven check at a time on each server (they start Chromium); CI runs its own browser instead.
    if (checksRunning >= 1) throw new HttpError(429, 'A check is already running on this server; try again when it finishes, or run liquid check with Playwright installed where it runs');
    const go = async () => {
      checksRunning++;
      try { return await runCheck({ ...checkDeps(a), server, baseUrl: body.url, users: Array.isArray(body.users) ? body.users.map(String) : null, repair: !!body.repair, headless: body.headless !== false }); }
      finally { checksRunning--; }
    };
    if (wantsJob(req, body)) { res.statusCode = 202; return startJob(a, 'check', { url: body.url, repair: !!body.repair }, go); }
    return go();
  });

  // ---------- static ----------
  const serveAsset = (req, res, file, { headers = {}, immutable = false } = {}) => {
    const a = asset(file);
    if (!a) return false;
    const h = { 'Content-Type': MIME[a.ext] || 'application/octet-stream', 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache', ETag: a.etag, Vary: 'Accept-Encoding', ...headers };
    if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(a.etag)) { res.writeHead(304, h); res.end(); return true; }
    const ae = String(req.headers['accept-encoding'] || '');
    let body = a.body;
    if (a.br && /\bbr\b/.test(ae)) { body = a.br; h['Content-Encoding'] = 'br'; } else if (a.gzip && /\bgzip\b/.test(ae)) { body = a.gzip; h['Content-Encoding'] = 'gzip'; }
    h['Content-Length'] = body.length;
    res.writeHead(200, h);
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  };
  // The dashboard page, with the base path filled in so it works under a prefix.
  const dashboardHtml = () => {
    const a = asset(path.join(ROOT, 'dashboard/index.html'));
    if (!a) return null;
    return a.body.toString('utf8').replace(/(href|src)="\/dashboard\//g, `$1="${base}/dashboard/`).replace('<head>', `<head>\n  <meta name="liquid-base" content="${base}">`);
  };

  // The dashboard is served by Liquid itself, and browsers send Origin on its module script and on its writes. Those
  // requests are same-origin and never need to be in "origins" (which lists the apps that embed Liquid). Behind a
  // proxy that rewrites Host, X-Forwarded-Host carries the public host; browsers cannot set it cross-origin.
  const sameOrigin = (req) => {
    const o = req.headers.origin; if (!o || o === 'null') return false;
    let host; try { host = new URL(o).host; } catch (_) { return false; }
    const fwd = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return host === req.headers.host || (!!fwd && host === fwd) || (!!cfg.publicUrl && host === new URL(cfg.publicUrl).host);
  };
  // Every project's origins together: the browser asks before it says which project it belongs to.
  const allOrigins = Array.from(new Set([...(cfg.origins || []), ...Object.values(cfg.projects || {}).flatMap((p) => (p && p.origins) || [])]));
  const corsOpts = { credentials: !!(cfg.cors && cfg.cors.credentials) };

  // A request id from the proxy in front (X-Request-Id) or a new one: echoed back, and in error logs and replies.
  const ridOf = (req) => { const h = String(req.headers['x-request-id'] || req.headers['x-correlation-id'] || ''); return /^[\w.:@/+=-]{1,128}$/.test(h) ? h : crypto.randomUUID(); };
  const accessLog = /^(1|true|yes|on)$/i.test(process.env.LIQUID_ACCESS_LOG || '');
  const metricsOpen = () => !!(cfg.metrics && cfg.metrics.public);
  const metricsToken = process.env.LIQUID_METRICS_TOKEN || (cfg.metrics && cfg.metrics.token) || null;
  async function serveMetrics(req, res) {
    const t = bearer(req);
    if (!metricsOpen() && !isAdminToken(t) && !(metricsToken && t && safeEqual(t, metricsToken))) { send(res, 401, { error: 'Metrics need the admin token, LIQUID_METRICS_TOKEN, or metrics.public' }); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(await metrics.render());
  }
  const signinWarned = new Map();
  const brokenSeen = new Map();
  const handler = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    // Served under a prefix (/liquid…) by the app's own proxy, or at the root; both work.
    let pathname = url.pathname;
    if (base && (pathname === base || pathname.startsWith(`${base}/`))) pathname = pathname.slice(base.length) || '/';
    const rid = ridOf(req); res.setHeader('X-Request-Id', rid); req.liquidRequestId = rid;
    const t0 = performance.now(); let route = 'other';
    let counted = false;
    const count = () => {
      if (counted) return; counted = true;
      const status = res.writableFinished || res.headersSent ? res.statusCode : 499; const secs = (performance.now() - t0) / 1000;
      mHttp.inc({ method: req.method, route, status: String(status) }); mHttpTime.observe({ route }, secs);
      if (accessLog && log.event) log.event('info', 'request', { method: req.method, path: pathname, route, status, ms: Math.round(secs * 1000), requestId: rid, ip: req.socket.remoteAddress });
    };
    // "finish" when the response went out; "close" also covers event streams and requests the client gave up on (499)
    res.once('finish', count); res.once('close', count);
    try {
      if (pathname === '/metrics' && (req.method === 'GET' || req.method === 'HEAD')) { route = '/metrics'; await serveMetrics(req, res); return; }
      const isPublicAsset = /^\/(liquid(\.min)?\.m?js(\.map)?)$/.test(pathname) || pathname.startsWith('/v1/code/') || pathname.startsWith('/fonts/') || pathname === '/health' || pathname === '/ready';
      route = isPublicAsset ? (pathname.startsWith('/v1/code/') ? '/v1/code/:id' : pathname === '/health' || pathname === '/ready' ? pathname : 'asset') : pathname.startsWith('/dashboard') || pathname === '/' ? 'dashboard' : 'not_found';
      if (isPublicAsset) res.setHeader('Access-Control-Allow-Origin', '*');
      else if (!sameOrigin(req) && !cors(req, res, allOrigins, corsOpts)) { send(res, 403, { error: `Origin ${req.headers.origin} is not allowed. Add it to "origins" in liquid.config (or LIQUID_ORIGINS).` }); return; }
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if ((req.method === 'GET' || req.method === 'HEAD') && /^\/liquid(\.min)?\.m?js(\.map)?$/.test(pathname)) {
        const name = pathname.replace('.min', '').slice(1);
        // liquid.js?v=<version> may be cached forever; the bare URL revalidates (cheaply, with an ETag).
        const immutable = !!url.searchParams.get('v') && url.searchParams.get('v') === VERSION;
        if (serveAsset(req, res, path.join(ROOT, 'dist', name), { immutable, headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' } })) return;
        send(res, 404, 'Browser bundle missing: run `npm run build` in the Liquid folder.'); return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/fonts/')) {
        const FONTS = { 'geist.woff2': 'dist/fonts/geist.woff2', 'geist-mono.woff2': 'dist/fonts/geist-mono.woff2' };
        const rel = FONTS[pathname.slice('/fonts/'.length)];
        if (rel && serveAsset(req, res, path.join(ROOT, rel), { immutable: true, headers: { 'Content-Type': 'font/woff2', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' } })) return;
        send(res, 404, 'font not found'); return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard/')) {
        if (pathname === '/') { res.writeHead(302, { Location: `${base}/dashboard` }); res.end(); return; }
        const html = dashboardHtml();
        if (html) { send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; script-src 'self'; frame-ancestors 'none'", 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }); return; }
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/dashboard/bundle.js' || pathname === '/dashboard/bundle.js.map')) {
        if (serveAsset(req, res, path.join(ROOT, 'dist', pathname.endsWith('.map') ? 'dashboard.js.map' : 'dashboard.js'))) return;
        send(res, 404, 'Dashboard bundle missing: run `npm run build` in the Liquid folder.'); return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/dashboard/')) {
        const rel = path.normalize(pathname.slice('/dashboard/'.length)).replace(/^(\.\.[/\\])+/, '');
        const file = path.join(ROOT, 'dashboard', rel);
        if (file.startsWith(path.join(ROOT, 'dashboard') + path.sep) && path.extname(file) && serveAsset(req, res, file)) return;
        const html = dashboardHtml();
        if (html) { send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY' }); return; }
      }
      const m = r.match(req.method, pathname);
      if (m && m.pattern) route = m.pattern;
      if (!m) { send(res, 404, { error: 'Not found' }); return; }
      if (m.methodNotAllowed) { send(res, 405, { error: 'Method not allowed' }); return; }
      const out = await m.handler(req, res, { params: m.params, url });
      if (out !== undefined && !res.headersSent) send(res, res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, out);
    } catch (e) {
      const status = e.status || 500;
      // Rejected sign-ins are worth seeing on the server (a wrong issuer, audience or key), at most once a minute per reason.
      if (status === 401 && route === '/v1/session' && e instanceof HttpError) {
        const why = String(e.message).slice(0, 300); const t0 = Date.now();
        if (!(signinWarned.get(why) > t0 - 60000)) { signinWarned.set(why, t0); if (signinWarned.size > 200) signinWarned.delete(signinWarned.keys().next().value); log.warn(`[liquid] sign-in rejected: ${why}`); }
      }
      if (e instanceof HttpError && e.data && e.data.headers) for (const [k, v] of Object.entries(e.data.headers)) res.setHeader(k, v);
      if (status >= 500 && !(e instanceof HttpError && e.data && e.data.expected)) { if (log.json && log.event) log.event('error', 'request failed', { method: req.method, path: pathname, requestId: rid, error: String((e && e.stack) || e) }); else log.error('[liquid]', req.method, pathname, `(request ${rid})`, e); }
      if (!res.headersSent) send(res, status, { error: status >= 500 && !(e instanceof HttpError) ? 'Server error' : e.message || 'Server error', ...(status >= 500 ? { requestId: rid } : {}) });
      else try { res.end(); } catch (_) {}
    }
  };

  let metricsServer = null;
  const server = http.createServer(handler);
  // Longer than the idle timeouts of common load balancers (AWS ALB 60 s), so they never reuse a connection Node closed.
  server.keepAliveTimeout = Number(process.env.LIQUID_KEEPALIVE_MS) || 65000;
  server.headersTimeout = server.keepAliveTimeout + 5000;
  server.requestTimeout = 0;
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return {
    server, handler, db, cluster, runs, changes, functions, promoter, adminToken, cfgFor, pushUser, data, settings, providerFor, retention, sourcesReady,
    get provider() { return providerFor(cfg.project); },
    get accepting() { return accepting; },
    listen(port = cfg.port, host = cfg.host) {
      boundHost = host;
      // Metrics on a port of their own (LIQUID_METRICS_PORT), open to whoever can reach it: for scrapers inside the
      // cluster, kept off the public ingress.
      const mPort = Number(process.env.LIQUID_METRICS_PORT || (cfg.metrics && cfg.metrics.port)) || 0;
      if (mPort && !metricsServer) {
        metricsServer = http.createServer(async (req, res) => {
          if (new URL(req.url, 'http://x').pathname !== '/metrics') { res.writeHead(404); res.end(); return; }
          res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(await metrics.render());
        });
        metricsServer.on('error', (e) => { log.warn(`[liquid] metrics port ${mPort} unavailable: ${e.message}`); metricsServer = null; });
        metricsServer.listen(mPort, host);
      }
      return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); const h = host === '0.0.0.0' || host === '::' ? 'localhost' : host.includes(':') ? `[${host}]` : host; resolve(`http://${h}:${server.address().port}${base}`); }); });
    },
    // Graceful: report not-ready, give the load balancer a moment to notice (LIQUID_SHUTDOWN_DELAY_MS), let requests
    // in flight finish (up to LIQUID_SHUTDOWN_TIMEOUT_MS), stop runs and record why, then close everything.
    async close({ delayMs = Number(process.env.LIQUID_SHUTDOWN_DELAY_MS) || 0, timeoutMs = Number(process.env.LIQUID_SHUTDOWN_TIMEOUT_MS) || 10000, runDrainMs = process.env.LIQUID_RUN_DRAIN_MS != null ? Number(process.env.LIQUID_RUN_DRAIN_MS) : (db.shared ? 20000 : 0) } = {}) {
      if (!accepting) return;
      accepting = false;
      if (delayMs) await new Promise((r2) => setTimeout(r2, delayMs));
      functions.stopAll();
      for (const users of streams.values()) for (const set of users.values()) for (const s of set) s.close();
      const closed = new Promise((r2) => server.close(() => r2()));
      if (server.closeIdleConnections) server.closeIdleConnections();
      // Requests already running get time to finish (their browsers follow them from another server); only what is
      // still going after LIQUID_RUN_DRAIN_MS is stopped. A single server (SQLite) has no one to hand over to.
      await runs.drain(runDrainMs);
      await runs.stopAll();
      if (runningJobs.size) await db.run("UPDATE jobs SET status = 'error', error = 'Interrupted: the Liquid server restarted', finished_at = ? WHERE status = 'running' AND instance_id = ?", now(), cluster.id).catch(() => {});
      let timer; await Promise.race([closed, new Promise((r2) => { timer = setTimeout(r2, timeoutMs); timer.unref(); })]); clearTimeout(timer);
      for (const s of sockets) s.destroy();
      if (metricsServer) { metricsServer.close(); metricsServer = null; }
      metrics.close();
      await cluster.close();
      await data.closeAll();
      await db.close();
    },
  };
}
