// The Liquid server: HTTP API for the widget and dashboard, static files, schedules and repair.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, uid, now, j, pj } from './db.js';
import { signJwt, verifyJwt, randomToken } from './auth.js';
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
import { matchRoute } from '../shared/routes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export { VERSION };
const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.map': 'application/json', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };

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

export async function createLiquidServer(cfg, { log = console, provider: providerOverride } = {}) {
  const db = openDb(cfg.dataFile || path.join(cfg.dataDir, 'liquid.db'));
  let serverSecret = db.kvGet('server_secret');
  if (!serverSecret) { serverSecret = randomToken(32); db.kvSet('server_secret', serverSecret); }
  let adminToken = process.env.LIQUID_ADMIN_TOKEN || cfg.adminToken || db.kvGet('admin_token');
  if (!adminToken) { adminToken = randomToken(18); db.kvSet('admin_token', adminToken); }
  try { fs.mkdirSync(cfg.dataDir, { recursive: true }); fs.writeFileSync(path.join(cfg.dataDir, 'admin-token'), adminToken, { mode: 0o600 }); } catch (_) {}
  try { if (!fs.existsSync(path.join(cfg.dataDir, '.gitignore'))) fs.writeFileSync(path.join(cfg.dataDir, '.gitignore'), '*\n'); } catch (_) {}

  // Anything left running by a previous process cannot continue.
  db.run("UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server restarted', finished_at = ? WHERE status IN ('queued','running','waiting')", now());
  db.run("UPDATE changes SET status = 'broken' WHERE status = 'repairing'");

  const cfgCache = new Map();
  const baseCfgFor = (project) => { if (!cfgCache.has(project)) cfgCache.set(project, projectConfig(cfg, project)); return cfgCache.get(project); };
  // AI settings saved in the dashboard override the config file, live: no restart, no redeploy.
  const settings = createSettings({ db, secret: serverSecret, log });
  const merged = new Map();
  const cfgFor = (project) => {
    const base = baseCfgFor(project);
    if (!base) return base;
    const hit = merged.get(project);
    if (hit && hit.v === settings.version) return hit.cfg;
    const saved = settings.ai(project);
    const out = saved ? { ...base, ai: { ...base.ai, ...saved, aiSource: 'dashboard' } } : base;
    merged.set(project, { v: settings.version, cfg: out });
    return out;
  };
  const providers = new Map();
  const providerFor = (project) => {
    if (providerOverride) return providerOverride;
    const ai = (cfgFor(project) || cfgFor(cfg.project) || cfg).ai;
    const sig = JSON.stringify([ai.provider, ai.apiKey, ai.baseUrl, ai.authHeader, ai.headers, ai.extraBody, ai.maxTokens, ai.prices, ai.mock && String(ai.mock)]);
    if (!providers.has(sig)) providers.set(sig, createProvider(ai));
    return providers.get(sig);
  };

  const streams = new Map(); // `${project}::${user}` -> Set(stream)
  const pushUser = (project, userId, type, data) => {
    for (const [key, set] of streams) {
      const [p, u] = key.split('::');
      if (p !== project || (userId != null && u !== userId)) continue;
      for (const s of set) s.send(type, data);
    }
  };
  const hasStream = (project, userId) => (streams.get(`${project}::${userId}`) || new Set()).size > 0;

  const changes = createChangeStore(db);
  // Data connectors trust open (unsigned) identity only while Liquid listens on this machine alone.
  let boundHost = cfg.host || '127.0.0.1';
  const isLoopback = () => ['127.0.0.1', 'localhost', '::1'].includes(String(boundHost));
  const data = createData({ cfgFor, db, log, isLoopback });
  const personOf = (project, id) => { const u = userRow(project, id); return u ? { id: u.id, name: u.name || u.id, email: u.email || null, claims: pj(u.claims, null) } : { id, name: id, email: null, claims: null }; };
  const functions = createFunctions({ db, changes, cfgFor, pushUser, data, personOf, log });
  const runs = createRuns({ db, changes, functions, providerFor, cfgFor, pushUser, hasStream, data, personOf, log });
  const promoter = createPromoter({ db, changes, providerFor, cfgFor, log });
  await buildClient(log);
  const scheduled = functions.scheduleAll();

  // ---------- auth ----------
  const bearer = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : null; };
  const authUser = (req) => {
    const t = bearer(req);
    if (!t) throw new HttpError(401, 'Missing session');
    try { const p = verifyJwt(t, serverSecret); return { project: p.p, id: p.u, owner: !!p.o }; } catch (e) { throw new HttpError(401, `Invalid session: ${e.message}`); }
  };
  const authAdmin = (req, url) => {
    const t = bearer(req);
    if (t && t.length === adminToken.length && t === adminToken) return { project: url.searchParams.get('project') || cfg.project, admin: true };
    const u = authUser(req);
    if (!u.owner) throw new HttpError(403, 'Owner access required');
    return { project: url.searchParams.get('project') || u.project, admin: false, userId: u.id };
  };
  const userRow = (project, id) => db.get('SELECT * FROM users WHERE project = ? AND id = ?', project, id);
  const visibleChange = (u, id, { write = false } = {}) => {
    const c = changes.get(id);
    if (!c || c.project !== u.project) throw new HttpError(404, 'No such change');
    if (c.scope === 'global') { if (write && !u.owner) throw new HttpError(403, 'Only the app owner can edit this change'); return c; }
    if (c.user_id !== u.id && !u.owner) throw new HttpError(404, 'No such change');
    return c;
  };

  const r = createRouter();

  // ---------- public ----------
  r.get('/health', () => ({ ok: true, version: VERSION, provider: providerFor(cfg.project).name, model: resolveAi((cfgFor(cfg.project) || cfg).ai).model, scheduled }));

  r.post('/v1/session', async (req) => {
    const body = await readJson(req);
    const project = String(body.project || cfg.project).slice(0, 100);
    const pc = cfgFor(project);
    if (!pc) throw new HttpError(404, `Unknown project "${project}"`);
    let user;
    if (body.token) {
      if (!pc.identity.secret) throw new HttpError(400, 'This Liquid server has no identity secret, so it cannot verify user tokens. Set LIQUID_SECRET.');
      let claims;
      try { claims = verifyJwt(String(body.token), pc.identity.secret); } catch (e) { throw new HttpError(401, `User token rejected: ${e.message}`); }
      if (!claims.sub) throw new HttpError(401, 'User token has no "sub" claim');
      user = { id: String(claims.sub).slice(0, 128), name: claims.name || String(claims.sub), email: claims.email || null, owner: claims.liquid_role === 'owner' || (pc.identity.owners || []).includes(String(claims.sub)), anonymous: false };
      // Extra claims from a verified token (e.g. customer_id) can scope data connector rows to this person.
      const extra = Object.fromEntries(Object.entries(claims).filter(([k, v]) => !['sub', 'name', 'email', 'iat', 'exp', 'nbf', 'iss', 'aud', 'jti', 'liquid_role'].includes(k) && (v === null || ['string', 'number', 'boolean'].includes(typeof v))));
      const ej = JSON.stringify(extra);
      user.claims = Object.keys(extra).length && ej.length <= 4000 ? ej : null;
    } else {
      if (pc.identity.mode === 'signed') throw new HttpError(401, 'This app requires a signed user token (identity.mode is "signed")');
      const u = body.user || {};
      if (!u.id || typeof u.id !== 'string') throw new HttpError(400, 'user.id is required');
      user = { id: u.id.slice(0, 128), name: String(u.name || u.id).slice(0, 100), email: typeof u.email === 'string' ? u.email.slice(0, 200) : null, owner: (pc.identity.owners || []).includes(u.id), anonymous: !!u.anonymous };
    }
    const tz = typeof body.timezone === 'string' && body.timezone.length < 64 ? body.timezone : null;
    const t = now();
    db.run(`INSERT INTO users (project, id, name, email, owner, anonymous, timezone, claims, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project, id) DO UPDATE SET name = excluded.name, email = COALESCE(excluded.email, users.email), owner = excluded.owner, timezone = COALESCE(excluded.timezone, users.timezone), claims = excluded.claims, last_seen = excluded.last_seen`,
      project, user.id, user.name, user.email, user.owner ? 1 : 0, user.anonymous ? 1 : 0, tz, user.claims || null, t, t);
    const session = signJwt({ p: project, u: user.id, o: user.owner ? 1 : 0 }, serverSecret, { expiresIn: 12 * 3600 });
    return { session, expiresIn: 12 * 3600, user: { id: user.id, name: user.name, email: user.email }, owner: user.owner, features: { serverFunctions: pc.functions.enabled !== false, promote: user.owner && !!(pc.source && pc.source.root) && pc.promote.enabled !== false, repair: pc.repair.auto !== false } };
  });

  r.get('/v1/code/:id/:version.mjs', (req, res, { params }) => {
    const v = changes.versionOf(params.id, Number(params.version));
    if (!v) throw new HttpError(404, 'not found');
    send(res, 200, `export default async function liquidChange(ctx) {\n${v.js}\n}\n//# sourceURL=liquid-change-${params.id}-v${v.version}.js`, { 'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=31536000, immutable' });
  });

  // ---------- changes ----------
  r.get('/v1/changes', (req) => { const u = authUser(req); return { changes: changes.listForUser(u.project, u.id) }; });

  r.patch('/v1/changes/:id', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = visibleChange(u, params.id, { write: !('hidden' in body) });
    if ('hidden' in body) changes.setHidden(u.project, u.id, c.id, !!body.hidden);
    const fields = {};
    if ('enabled' in body && (c.scope === 'user' || u.owner)) fields.enabled = body.enabled ? 1 : 0;
    if (typeof body.title === 'string' && body.title.trim()) fields.title = body.title.trim().slice(0, 80);
    changes.update(c.id, fields);
    functions.schedule(c.id);
    pushUser(u.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    return { ok: true };
  });

  r.delete('/v1/changes/:id', (req, res, { params }) => {
    const u = authUser(req); const c = visibleChange(u, params.id, { write: true });
    functions.unschedule(c.id); changes.remove(c.id);
    pushUser(u.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    return { ok: true };
  });

  r.get('/v1/changes/:id/versions', (req, res, { params }) => { const u = authUser(req); visibleChange(u, params.id); return { versions: changes.versions(params.id) }; });

  r.post('/v1/changes/:id/restore', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = visibleChange(u, params.id, { write: true });
    changes.activate(c.id, Number(body.version));
    functions.schedule(c.id);
    pushUser(u.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    return { ok: true };
  });

  r.post('/v1/changes/:id/keep', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = visibleChange(u, params.id, { write: true });
    const version = Number(body.version);
    if (!changes.versionOf(c.id, version)) throw new HttpError(404, 'No such version');
    const run = body.runId ? runs.get(body.runId) : null;
    const title = run && run.proposal && run.proposal.id === c.id ? run.proposal.change.title : undefined;
    changes.activate(c.id, version, { title });
    if (!c.intent && run && run.prompt) changes.update(c.id, { intent: run.prompt });
    functions.schedule(c.id);
    if (body.runId) runs.markKept(body.runId);
    pushUser(u.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    return { ok: true, change: changes.serialize(changes.get(c.id)) };
  });

  r.post('/v1/changes/:id/discard', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = changes.get(params.id);
    if (c) { visibleChange(u, params.id, { write: true }); changes.discard(c.id, Number(body.version) || null); }
    if (body.runId) runs.markDiscarded(body.runId);
    return { ok: true };
  });

  r.post('/v1/changes/:id/suggest', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = visibleChange(u, params.id);
    changes.update(c.id, { suggested: 1 });
    db.run('INSERT INTO requests (id, project, user_id, text, url, run_id, status, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)', uid('req_'), u.project, u.id, `Suggested for everyone: “${c.title}”${body.note ? ` (${String(body.note).slice(0, 500)})` : ''}`, c.last_url, 'suggested', now());
    return { ok: true };
  });

  r.post('/v1/changes/:id/health', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = visibleChange(u, params.id);
    const status = ['ok', 'broken', 'crashed'].includes(body.status) ? body.status : 'ok';
    const version = Number(body.version) || c.current_version;
    db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, version, u.id, status, j({ missing: body.missing, errors: body.errors }), String(body.url || '').slice(0, 500), now());
    if (version !== c.current_version) return { ok: true, stale: true };
    if (status === 'ok') {
      const fields = { last_ok_at: now(), last_url: String(body.url || '').slice(0, 500) };
      if (['broken', 'needs-attention'].includes(c.status)) { fields.status = 'active'; fields.repair_attempts = 0; }
      changes.update(c.id, fields);
      if (fields.status) pushUser(u.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
      return { ok: true };
    }
    const context = { url: body.url, route: body.route, title: body.title, snapshot: body.snapshot, frameworks: body.frameworks, endpoints: body.endpoints, viewport: body.viewport, language: body.language };
    if (status === 'broken' && body.snapshot && Array.isArray(body.missing) && body.missing.length) {
      // Ignore reports where the "missing" anchors are in fact present in the snapshot (they loaded late).
      const dom = pageDom(body.snapshot);
      if (body.missing.every((a) => dom.count(a.selector, a.text) > 0)) return { ok: true, ignored: 'anchors present in snapshot' };
    }
    if (body.snapshot) db.run('INSERT INTO snapshots (change_id, url, context, at) VALUES (?, ?, ?, ?) ON CONFLICT(change_id) DO UPDATE SET url = excluded.url, context = excluded.context, at = excluded.at', c.id, body.url || '', j(context), now());
    if (c.status === 'repairing') return { ok: true, repairing: true };
    const pc = cfgFor(u.project);
    const details = status === 'crashed' ? (body.errors || []).map((e) => `${e.message}${e.stack ? `\n${e.stack}` : ''}`).join('\n') || 'it threw an error' : `missing: ${(body.missing || []).map((a) => `${a.selector}${a.text ? ` containing "${a.text}"` : ''}${a.description ? ` (${a.description})` : ''}`).join(', ')}`;
    if (pc.repair.auto !== false && (c.repair_attempts || 0) < (pc.repair.maxAttempts || 2) && body.snapshot) {
      const reporter = userRow(u.project, u.id) || { id: u.id, name: u.id };
      runs.startRepair({ change: c, reporter, context, reason: status === 'crashed' ? 'it crashed with an error' : 'elements it relies on are missing from the page', details });
      pushUser(u.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
      return { ok: true, repairing: true };
    }
    changes.update(c.id, { status: (c.repair_attempts || 0) >= (pc.repair.maxAttempts || 2) ? 'needs-attention' : 'broken' });
    pushUser(u.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    return { ok: true };
  });

  // ---------- runs ----------
  r.post('/v1/runs', async (req) => {
    const u = authUser(req); const body = await readJson(req, 6 * 1024 * 1024);
    const prompt = String(body.prompt || '').trim();
    if (!prompt) throw new HttpError(400, 'Describe the change you want');
    if (prompt.length > 4000) throw new HttpError(400, 'That request is too long (4000 characters max)');
    const pc = cfgFor(u.project);
    const busy = runs.activeFor(u.project, u.id).filter((x) => ['queued', 'running', 'waiting'].includes(x.status));
    if (busy.length) throw new HttpError(409, 'You already have a request in progress. Wait for it or cancel it first.');
    if (!u.owner && pc.ai.budgetPerUserPerDayUsd && runs.spentToday(u.project, u.id) >= pc.ai.budgetPerUserPerDayUsd) throw new HttpError(429, 'You have reached today\'s limit for changes. Try again tomorrow.');
    let changeId = null;
    if (body.changeId) { const c = visibleChange(u, String(body.changeId), { write: true }); changeId = c.id; }
    // a new request replaces any proposal still waiting for keep/undo
    for (const old of runs.activeFor(u.project, u.id)) if (old.status === 'ready' && old.proposal && old.proposal.id !== changeId) { const c = changes.get(old.proposal.id); if (c && c.status === 'draft') changes.discard(c.id); runs.markDiscarded(old.id); }
    const row = userRow(u.project, u.id) || {};
    const run = runs.create({ project: u.project, user: { id: u.id, name: row.name || u.id, email: row.email, owner: u.owner, timezone: row.timezone }, prompt, changeId, context: body.context || {} });
    return { runId: run.id };
  });

  r.get('/v1/runs', (req, res, { url }) => {
    const u = authUser(req);
    const list = runs.activeFor(u.project, u.id).map((x) => ({ id: x.id, prompt: x.prompt, status: x.status, changeId: x.changeId }));
    return { runs: url.searchParams.get('active') ? list : list };
  });

  const ownRun = (u, id) => {
    const live = runs.get(id);
    if (live) { if (live.userId !== u.id && !(live.repair && live.repair.reporterId === u.id)) throw new HttpError(404, 'No such run'); return live; }
    const rec = runs.record(id);
    if (!rec || rec.user_id !== u.id) throw new HttpError(404, 'No such run');
    return null;
  };

  r.get('/v1/runs/:id/events', (req, res, { params, url }) => {
    const u = authUser(req); ownRun(u, params.id);
    const stream = sse(req, res);
    const after = Number(url.searchParams.get('after') || req.headers['last-event-id'] || 0);
    if (!runs.subscribe(params.id, stream, after)) { stream.send('error', { message: 'No such run' }); stream.close(); }
    return undefined;
  });

  r.post('/v1/runs/:id/verify', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req); ownRun(u, params.id);
    return { ok: runs.verify(params.id, body.proposalId, body.report) };
  });
  r.post('/v1/runs/:id/reply', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req); ownRun(u, params.id);
    if (!runs.reply(params.id, body.text || '')) throw new HttpError(409, 'This request is not waiting for an answer');
    return { ok: true };
  });
  r.post('/v1/runs/:id/cancel', (req, res, { params }) => { const u = authUser(req); ownRun(u, params.id); return { ok: runs.cancel(params.id) }; });

  // ---------- per-person store ----------
  r.get('/v1/store/:changeId', (req, res, { params }) => {
    const u = authUser(req);
    const rows = db.all('SELECT key, value FROM store WHERE project = ? AND user_id = ? AND change_id = ?', u.project, u.id, params.changeId);
    return { entries: Object.fromEntries(rows.map((x) => [x.key, pj(x.value)])) };
  });
  r.put('/v1/store/:changeId/:key', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req, 256 * 1024);
    if (params.key.length > 200) throw new HttpError(400, 'Key too long');
    const val = j(body.value ?? null);
    if (val.length > 100_000) throw new HttpError(413, 'Store values are limited to 100 KB');
    const count = (db.get('SELECT COUNT(*) AS n FROM store WHERE project = ? AND user_id = ? AND change_id = ?', u.project, u.id, params.changeId) || {}).n;
    if (count > 2000) throw new HttpError(413, 'Too many keys for this change');
    db.run('INSERT INTO store (project, user_id, change_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', u.project, u.id, params.changeId, params.key, val, now());
    return { ok: true };
  });
  r.delete('/v1/store/:changeId/:key', (req, res, { params }) => {
    const u = authUser(req);
    db.run('DELETE FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', u.project, u.id, params.changeId, params.key);
    return { ok: true };
  });

  // ---------- server functions ----------
  r.post('/v1/fn/:changeId/:name', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req, 512 * 1024);
    const c = visibleChange(u, params.changeId);
    // A preview runs a version that is not current yet; allow any version of a change the person can see.
    const version = Number(body.version) && changes.versionOf(c.id, Number(body.version)) ? Number(body.version) : null;
    const result = await functions.invoke({ project: u.project, userId: u.id, changeId: c.id, name: params.name, input: body.input ?? null, trigger: version && version !== c.current_version ? 'preview' : 'call', version });
    if (!result.ok) throw new HttpError(500, `Server function "${params.name}" failed: ${result.error}`);
    return { result: result.result };
  });

  // ---------- data connectors ----------
  r.get('/v1/data', async (req) => {
    const u = authUser(req);
    return data.available(u.project, { user: personOf(u.project, u.id), owner: u.owner });
  });
  r.post('/v1/data/:name', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req, 256 * 1024);
    let changeId = null; let dryRun = !!body.preview;
    if (body.changeId) {
      const c = visibleChange(u, String(body.changeId));
      changeId = c.id;
      // Writes from a version that is not live yet (a preview being tested) never touch real data.
      if (body.version && Number(body.version) !== c.current_version) dryRun = true;
      if (c.status === 'draft') dryRun = true;
    }
    const op = { ...body, kind: body.kind || body.op };
    delete op.changeId; delete op.preview; delete op.version;
    return data.run(u.project, { user: personOf(u.project, u.id), owner: u.owner, changeId, dryRun, source: 'change' }, params.name, op);
  });

  // ---------- notifications, requests, user stream ----------
  r.get('/v1/notifications', (req) => {
    const u = authUser(req);
    return { notifications: db.all('SELECT * FROM notifications WHERE project = ? AND user_id = ? ORDER BY created_at DESC LIMIT 100', u.project, u.id).map((n) => ({ id: n.id, title: n.title, body: n.body, source: n.source, changeId: n.change_id, read: !!n.read, createdAt: n.created_at })) };
  });
  r.post('/v1/notifications/:id/read', (req, res, { params }) => { const u = authUser(req); db.run('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?', params.id, u.id); return { ok: true }; });
  r.post('/v1/requests', async (req) => {
    const u = authUser(req); const body = await readJson(req);
    const text = String(body.text || '').trim().slice(0, 4000);
    if (!text) throw new HttpError(400, 'Empty request');
    db.run('INSERT INTO requests (id, project, user_id, text, url, run_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', uid('req_'), u.project, u.id, text, String(body.url || '').slice(0, 500), body.runId || null, 'open', now());
    return { ok: true };
  });
  r.get('/v1/stream', (req, res) => {
    const u = authUser(req);
    const key = `${u.project}::${u.id}`;
    const stream = sse(req, res);
    if (!streams.has(key)) streams.set(key, new Set());
    streams.get(key).add(stream);
    stream.onclose = () => { const s = streams.get(key); if (s) { s.delete(stream); if (!s.size) streams.delete(key); } };
    return undefined;
  });

  // ---------- owner / dashboard ----------
  const adminChange = (a, id) => { const c = changes.get(id); if (!c || c.project !== a.project) throw new HttpError(404, 'No such change'); return c; };

  r.get('/v1/admin/projects', (req, res, { url }) => {
    authAdmin(req, url);
    const rows = db.all("SELECT project, COUNT(*) AS changes, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active FROM changes WHERE status != 'draft' GROUP BY project");
    const users = db.all('SELECT project, COUNT(*) AS n FROM users GROUP BY project');
    const all = new Set([cfg.project, ...Object.keys(cfg.projects || {}), ...rows.map((x) => x.project), ...users.map((x) => x.project)]);
    return { default: cfg.project, projects: Array.from(all).map((p) => ({ id: p, changes: (rows.find((x) => x.project === p) || {}).changes || 0, active: (rows.find((x) => x.project === p) || {}).active || 0, users: (users.find((x) => x.project === p) || {}).n || 0 })) };
  });

  r.get('/v1/admin/overview', (req, res, { url }) => {
    const a = authAdmin(req, url); const p = a.project; const day = now() - 86400000; const week = now() - 7 * 86400000;
    const count = (sql, ...args) => (db.get(sql, ...args) || {}).n || 0;
    const byStatus = db.all("SELECT status, COUNT(*) AS n FROM changes WHERE project = ? AND status != 'draft' GROUP BY status", p);
    return {
      project: p, provider: providerFor(p).name, model: resolveAi(cfgFor(p).ai).model, aiProblem: providerOverride ? null : aiSetupProblem(cfgFor(p).ai),
      users: count('SELECT COUNT(*) AS n FROM users WHERE project = ?', p),
      activeUsers: count('SELECT COUNT(*) AS n FROM users WHERE project = ? AND last_seen > ?', p, week),
      changes: count("SELECT COUNT(*) AS n FROM changes WHERE project = ? AND status != 'draft'", p),
      byStatus: Object.fromEntries(byStatus.map((x) => [x.status, x.n])),
      global: count("SELECT COUNT(*) AS n FROM changes WHERE project = ? AND scope = 'global' AND status != 'draft'", p),
      runsToday: count('SELECT COUNT(*) AS n FROM runs WHERE project = ? AND started_at > ?', p, day),
      runsWeek: count('SELECT COUNT(*) AS n FROM runs WHERE project = ? AND started_at > ?', p, week),
      keptWeek: count("SELECT COUNT(*) AS n FROM runs WHERE project = ? AND started_at > ? AND status = 'kept'", p, week),
      costWeek: (db.get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE project = ? AND started_at > ?', p, week) || {}).c,
      repairsWeek: count("SELECT COUNT(*) AS n FROM runs WHERE project = ? AND kind = 'repair' AND started_at > ?", p, week),
      repairedWeek: count("SELECT COUNT(*) AS n FROM runs WHERE project = ? AND kind = 'repair' AND status = 'repaired' AND started_at > ?", p, week),
      openRequests: count("SELECT COUNT(*) AS n FROM requests WHERE project = ? AND status IN ('open','suggested')", p),
      daily: db.all("SELECT CAST((started_at / 86400000) AS INTEGER) AS d, COUNT(*) AS runs, SUM(CASE WHEN status = 'kept' THEN 1 ELSE 0 END) AS kept FROM runs WHERE project = ? AND started_at > ? AND kind = 'generate' GROUP BY d ORDER BY d", p, now() - 14 * 86400000),
      recent: db.all('SELECT r.id, r.kind, r.status, r.prompt, r.started_at, r.cost_usd, r.user_id, u.name AS user_name, c.title AS change_title FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id LEFT JOIN changes c ON c.id = r.change_id WHERE r.project = ? ORDER BY r.started_at DESC LIMIT 12', p),
      schedules: functions.listSchedules(p).length,
    };
  });

  r.get('/v1/admin/changes', (req, res, { url }) => {
    const a = authAdmin(req, url);
    const rows = db.all(`SELECT c.*, u.name AS user_name, (SELECT COUNT(*) FROM versions v WHERE v.change_id = c.id) AS versions,
      (SELECT status FROM health h WHERE h.change_id = c.id ORDER BY at DESC LIMIT 1) AS last_health,
      (SELECT COUNT(DISTINCT user_id) FROM store s WHERE s.change_id = c.id) AS store_users
      FROM changes c LEFT JOIN users u ON u.project = c.project AND u.id = c.user_id WHERE c.project = ? AND c.status != 'draft' ORDER BY c.updated_at DESC`, a.project);
    return { changes: rows.map((c) => ({ ...changes.serialize(c), userName: c.user_name, versions: c.versions, lastHealth: c.last_health, repairAttempts: c.repair_attempts, lastOkAt: c.last_ok_at })) };
  });

  r.get('/v1/admin/changes/:id', (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = adminChange(a, params.id);
    const versions = db.all('SELECT version FROM versions WHERE change_id = ? ORDER BY version DESC', c.id).map((v) => changes.versionOf(c.id, v.version));
    return {
      change: { ...changes.serialize(c), userName: (userRow(c.project, c.user_id) || {}).name, repairAttempts: c.repair_attempts },
      versions,
      health: db.all('SELECT * FROM health WHERE change_id = ? ORDER BY at DESC LIMIT 40', c.id).map((h) => ({ ...h, details: pj(h.details) })),
      runs: db.all('SELECT id, kind, status, prompt, error, cost_usd, turns, started_at, finished_at FROM runs WHERE change_id = ? ORDER BY started_at DESC LIMIT 30', c.id),
      fnRuns: db.all('SELECT * FROM fn_runs WHERE change_id = ? ORDER BY at DESC LIMIT 30', c.id).map((f) => ({ ...f, logs: pj(f.logs, []) })),
      schedules: functions.listSchedules(c.project).filter((s) => s.changeId === c.id),
      storeKeys: (db.get('SELECT COUNT(*) AS n FROM store WHERE change_id = ?', c.id) || {}).n,
      promotions: db.all('SELECT id, branch, status, summary, diffstat, error, created_at FROM promotions WHERE change_id = ? ORDER BY created_at DESC', c.id),
      globalCopies: db.all("SELECT id, title FROM changes WHERE source_change = ? AND status != 'draft'", c.id),
    };
  });

  r.patch('/v1/admin/changes/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = adminChange(a, params.id); const body = await readJson(req);
    const fields = {};
    if ('enabled' in body) fields.enabled = body.enabled ? 1 : 0;
    if (typeof body.title === 'string' && body.title.trim()) fields.title = body.title.trim().slice(0, 80);
    if (typeof body.status === 'string' && ['active', 'broken', 'needs-attention'].includes(body.status)) fields.status = body.status;
    changes.update(c.id, fields); functions.schedule(c.id);
    pushUser(c.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    return { ok: true };
  });
  r.delete('/v1/admin/changes/:id', (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = adminChange(a, params.id);
    functions.unschedule(c.id); changes.remove(c.id);
    pushUser(c.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id });
    return { ok: true };
  });
  r.post('/v1/admin/changes/:id/global', (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = adminChange(a, params.id);
    if (c.scope === 'global') throw new HttpError(400, 'This change already applies to everyone');
    const g = changes.makeGlobal(c.id);
    functions.unschedule(c.id);
    pushUser(c.project, null, 'changes', { id: g.id });
    return { ok: true, change: changes.serialize(g) };
  });
  r.post('/v1/admin/changes/:id/promote', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = adminChange(a, params.id);
    return await promoter.start(c.id);
  });
  r.post('/v1/admin/changes/:id/repair', (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = adminChange(a, params.id);
    const snap = db.get('SELECT * FROM snapshots WHERE change_id = ?', c.id);
    if (!snap) throw new HttpError(400, 'No page snapshot recorded for this change yet; it is captured when the change breaks in someone\'s browser');
    changes.update(c.id, { repair_attempts: 0 });
    const run = runs.startRepair({ change: changes.get(c.id), reporter: userRow(c.project, c.user_id) || { id: c.user_id, name: c.user_id }, context: pj(snap.context, {}), reason: 'the owner asked for a repair', details: 'Re-check every selector against the current page and fix anything that no longer matches.' });
    return { ok: true, runId: run.id };
  });

  r.get('/v1/admin/promotions', (req, res, { url }) => { const a = authAdmin(req, url); return { promotions: promoter.list(a.project) }; });
  r.get('/v1/admin/promotions/:id', (req, res, { params, url }) => { const a = authAdmin(req, url); const p = promoter.get(params.id); if (!p || p.project !== a.project) throw new HttpError(404, 'No such promotion'); return p; });
  r.get('/v1/admin/promotions/:id/events', (req, res, { params, url }) => { const a = authAdmin(req, url); const p = promoter.get(params.id); if (!p || p.project !== a.project) throw new HttpError(404, 'No such promotion'); const s = sse(req, res); for (const e of p.events) s.send(e.type, e.data); if (p.status !== 'running') { s.send('end', {}); s.close(); } else promoter.subscribe(params.id, s); return undefined; });

  r.get('/v1/admin/requests', (req, res, { url }) => { const a = authAdmin(req, url); return { requests: db.all('SELECT q.*, u.name AS user_name FROM requests q LEFT JOIN users u ON u.project = q.project AND u.id = q.user_id WHERE q.project = ? ORDER BY q.created_at DESC LIMIT 300', a.project) }; });
  r.patch('/v1/admin/requests/:id', async (req, res, { params, url }) => { const a = authAdmin(req, url); const body = await readJson(req); if (!['open', 'planned', 'done', 'declined', 'suggested'].includes(body.status)) throw new HttpError(400, 'Bad status'); db.run('UPDATE requests SET status = ? WHERE id = ? AND project = ?', body.status, params.id, a.project); return { ok: true }; });

  r.get('/v1/admin/runs', (req, res, { url }) => { const a = authAdmin(req, url); return { runs: db.all('SELECT r.id, r.kind, r.status, r.prompt, r.error, r.cost_usd, r.turns, r.model, r.started_at, r.finished_at, r.change_id, r.user_id, u.name AS user_name, c.title AS change_title FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id LEFT JOIN changes c ON c.id = r.change_id WHERE r.project = ? ORDER BY r.started_at DESC LIMIT 200', a.project) }; });
  r.get('/v1/admin/runs/:id', (req, res, { params, url }) => { const a = authAdmin(req, url); const rec = runs.record(params.id); if (!rec || rec.project !== a.project) throw new HttpError(404, 'No such run'); const live = runs.get(params.id); const who = userRow(rec.project, rec.user_id); return { ...rec, user_name: who ? who.name : null, events: live ? live.events : pj(rec.events, []) }; });

  r.get('/v1/admin/functions', (req, res, { url }) => {
    const a = authAdmin(req, url);
    const fns = [];
    for (const c of db.all("SELECT * FROM changes WHERE project = ? AND status != 'draft' AND current_version IS NOT NULL", a.project)) {
      const v = changes.versionOf(c.id, c.current_version);
      for (const f of (v && v.server) || []) fns.push({ changeId: c.id, changeTitle: c.title, userId: c.user_id, scope: c.scope, enabled: !!c.enabled, name: f.name, description: f.description, schedule: f.schedule || null });
    }
    return { functions: fns, schedules: functions.listSchedules(a.project), recent: db.all('SELECT f.*, c.title AS change_title FROM fn_runs f LEFT JOIN changes c ON c.id = f.change_id WHERE f.project = ? ORDER BY f.at DESC LIMIT 100', a.project).map((f) => ({ ...f, logs: pj(f.logs, []) })) };
  });
  r.post('/v1/admin/functions/run', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    const c = adminChange(a, String(body.changeId || ''));
    const result = await functions.invoke({ project: a.project, userId: c.user_id, changeId: c.id, name: String(body.name || ''), input: body.input ?? null, trigger: 'owner' });
    return result;
  });
  r.get('/v1/admin/outbox', (req, res, { url }) => { const a = authAdmin(req, url); return { emails: db.all('SELECT * FROM outbox WHERE project = ? ORDER BY created_at DESC LIMIT 100', a.project) }; });
  r.get('/v1/admin/users', (req, res, { url }) => { const a = authAdmin(req, url); return { users: db.all("SELECT u.*, (SELECT COUNT(*) FROM changes c WHERE c.project = u.project AND c.user_id = u.id AND c.status != 'draft' AND c.scope = 'user') AS changes FROM users u WHERE u.project = ? ORDER BY last_seen DESC LIMIT 500", a.project) }; });
  // ---------- AI provider settings (live; no restart or redeploy) ----------
  // Changing the provider or its key is limited to the admin token, or an owner whose identity can be trusted.
  const authSettings = (req, url) => {
    const a = authAdmin(req, url);
    if (!a.admin && cfgFor(a.project).identity.mode !== 'signed' && !isLoopback()) throw new HttpError(403, 'Changing the AI provider needs the admin token while identity is open and Liquid is reachable from other machines');
    return a;
  };
  const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
  function cleanAi(body) {
    const out = {};
    const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
    if ('provider' in body) { const p = str(body.provider, 40); if (p && !presetFor(p)) throw new HttpError(400, `Unknown provider "${p}"`); out.provider = p; }
    if ('model' in body) out.model = str(body.model, 200);
    if ('effort' in body) { const e = str(body.effort, 10); if (e && !EFFORTS.has(e)) throw new HttpError(400, 'effort must be low, medium, high, xhigh or max'); out.effort = e; }
    if ('baseUrl' in body) { const u = str(body.baseUrl, 500); if (u) { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) throw new Error(); } catch (_) { throw new HttpError(400, 'Base URL must be an http(s) address'); } } out.baseUrl = u.replace(/\/+$/, ''); }
    if ('authHeader' in body) { const h = str(body.authHeader, 20); if (h && !['authorization', 'api-key'].includes(h)) throw new HttpError(400, 'authHeader must be authorization or api-key'); out.authHeader = h; }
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
    if ('maxTokens' in body) { const n = body.maxTokens === '' || body.maxTokens == null ? '' : Math.round(Number(body.maxTokens)); if (n !== '' && !(n >= 256 && n <= 200000)) throw new HttpError(400, 'maxTokens must be between 256 and 200000'); out.maxTokens = n; }
    if ('prices' in body) {
      const pr = body.prices;
      if (pr == null || pr === '' || (pr.input === '' && pr.output === '') || (pr.input == null && pr.output == null)) out.prices = '';
      else { const i = Number(pr.input); const o = Number(pr.output); if (!(i >= 0 && i <= 1000 && o >= 0 && o <= 1000)) throw new HttpError(400, 'prices are dollars per million tokens, 0 to 1000'); out.prices = { input: i, output: o }; }
    }
    if ('maxConcurrent' in body) { const n = body.maxConcurrent === '' || body.maxConcurrent == null ? '' : Math.round(Number(body.maxConcurrent)); if (n !== '' && !(n >= 1 && n <= 20)) throw new HttpError(400, 'maxConcurrent must be 1 to 20'); out.maxConcurrent = n; }
    if ('budgetPerUserPerDayUsd' in body) { const n = body.budgetPerUserPerDayUsd === '' || body.budgetPerUserPerDayUsd == null ? '' : Number(body.budgetPerUserPerDayUsd); if (n !== '' && !(n >= 0 && n <= 10000)) throw new HttpError(400, 'the daily limit must be 0 to 10000 dollars'); out.budgetPerUserPerDayUsd = n; }
    if ('apiKey' in body && body.apiKey !== undefined) { if (body.apiKey !== null && typeof body.apiKey !== 'string') throw new HttpError(400, 'apiKey must be a string'); out.apiKey = body.apiKey === null ? '' : body.apiKey.trim().slice(0, 1000); }
    return out;
  }
  function describeAiState(project) {
    const pc = cfgFor(project); const base = baseCfgFor(project);
    const ai = resolveAi(pc.ai);
    const preset = presetFor(ai.provider);
    const savedKey = !!(settings.ai(project) || {}).apiKey;
    const keySource = savedKey ? 'dashboard' : (base.ai.apiKey ? 'config file' : (preset && preset.keyEnv && process.env[preset.keyEnv] ? `environment (${preset.keyEnv})` : null));
    return {
      project,
      providers: PROVIDERS, claudePrices: CLAUDE_PRICES,
      effective: { provider: ai.provider, label: preset ? preset.label : ai.provider, model: ai.model || '', effort: pc.ai.effort || null, baseUrl: ai.baseUrl || '', authHeader: pc.ai.authHeader || '', maxConcurrent: pc.ai.maxConcurrent, budgetPerUserPerDayUsd: pc.ai.budgetPerUserPerDayUsd, prices: pc.ai.prices || null, maxTokens: pc.ai.maxTokens || null, headers: pc.ai.headers ? Object.keys(pc.ai.headers) : [], keySet: !!ai.apiKey, keySource, source: pc.ai.aiSource === 'dashboard' ? 'dashboard' : 'config file', problem: providerOverride ? null : aiSetupProblem(pc.ai) },
      saved: { project: settings.describeAi(project), server: settings.describeAi(SERVER_SCOPE) },
      configFile: { provider: base.ai.provider || 'auto', model: base.ai.model || '', effort: base.ai.effort || null },
      settingsKeyFromEnv: !!process.env.LIQUID_SETTINGS_KEY,
    };
  }
  // A draft (unsaved form) on top of what is in effect; a key is only reused for the same provider.
  function draftAi(project, body) {
    const cur = cfgFor(project).ai;
    const curProvider = resolveAi(cur).provider;
    const d = cleanAi(body);
    const ai = { ...cur };
    for (const [k, v] of Object.entries(d)) { if (k === 'apiKey') continue; if (v === '' || v == null) delete ai[k]; else ai[k] = v; }
    if (d.apiKey) ai.apiKey = d.apiKey;
    else if (d.provider && d.provider !== curProvider) delete ai.apiKey;
    if (d.provider && d.provider !== curProvider && !('baseUrl' in d && d.baseUrl)) delete ai.baseUrl;
    return ai;
  }
  r.get('/v1/admin/ai', (req, res, { url }) => { const a = authAdmin(req, url); return describeAiState(a.project); });
  r.put('/v1/admin/ai', async (req, res, { url }) => {
    const a = authSettings(req, url); const body = await readJson(req, 64 * 1024);
    const scope = body.scope === 'server' ? SERVER_SCOPE : a.project;
    const patch = cleanAi(body);
    if (patch.provider === 'custom' && !patch.baseUrl) throw new HttpError(400, 'A custom provider needs a base URL');
    settings.setAi(scope, patch);
    providers.clear();
    log.log(`[liquid] AI provider for ${scope === SERVER_SCOPE ? 'every project' : a.project} set to ${patch.provider || 'the config file default'} from the dashboard`);
    return describeAiState(a.project);
  });
  r.delete('/v1/admin/ai', (req, res, { url }) => {
    const a = authSettings(req, url);
    settings.clearAi(url.searchParams.get('scope') === 'server' ? SERVER_SCOPE : a.project);
    providers.clear();
    return describeAiState(a.project);
  });
  r.post('/v1/admin/ai/test', async (req, res, { url }) => {
    const a = authSettings(req, url); const body = await readJson(req, 64 * 1024);
    if (providerOverride) return { ok: true, toolCalled: true, ms: 0, provider: providerOverride.name, model: '', error: null, reply: 'test provider' };
    return testProvider(draftAi(a.project, body));
  });
  r.post('/v1/admin/ai/models', async (req, res, { url }) => {
    const a = authSettings(req, url); const body = await readJson(req, 64 * 1024);
    try { return await listModels(draftAi(a.project, body)); } catch (e) { throw new HttpError(502, e.message); }
  });

  r.get('/v1/admin/config', (req, res, { url }) => {
    const a = authAdmin(req, url); const pc = cfgFor(a.project);
    return { project: a.project, port: cfg.port, provider: providerFor(a.project).name, ai: { model: resolveAi(pc.ai).model, effort: pc.ai.effort, maxConcurrent: pc.ai.maxConcurrent, budgetPerUserPerDayUsd: pc.ai.budgetPerUserPerDayUsd }, identity: { mode: pc.identity.mode, signed: !!pc.identity.secret, owners: pc.identity.owners }, source: pc.source && pc.source.root ? { root: pc.source.root } : null, functions: { enabled: pc.functions.enabled !== false, allowHosts: pc.functions.allowHosts, secrets: Object.keys(pc.functions.secrets || {}), defaultTimezone: pc.functions.defaultTimezone }, capabilities: (pc.capabilities || []).map((c) => ({ name: c.name, method: c.method || 'GET', description: c.description })), email: { provider: pc.email.provider, from: pc.email.from }, repair: pc.repair, promote: { enabled: pc.promote.enabled !== false, branchPrefix: pc.promote.branchPrefix }, origins: cfg.origins, dataDir: cfg.dataDir, data: (() => { const d = data.configsFor(a.project); return { mode: d.mode, connectors: d.list.map((c) => ({ name: c.name, type: c.type, description: c.description, who: c.who, readOnly: c.readOnly, sql: c.sql, maxRows: c.maxRows })) }; })() };
  });
  r.get('/v1/admin/data', async (req, res, { url }) => { const a = authAdmin(req, url); return data.status(a.project); });
  r.get('/v1/admin/data/log', (req, res, { url }) => {
    const a = authAdmin(req, url);
    const rows = db.all(`SELECT l.*, u.name AS user_name, c.title AS change_title FROM data_log l LEFT JOIN users u ON u.project = l.project AND u.id = l.user_id LEFT JOIN changes c ON c.id = l.change_id WHERE l.project = ? ORDER BY l.at DESC LIMIT 200`, a.project);
    return { log: rows.map((r) => ({ id: r.id, connector: r.connector, op: r.op, tables: r.tables ? r.tables.split(',') : [], rows: r.rows, ms: r.ms, userId: r.user_id, userName: r.user_name, changeId: r.change_id, changeTitle: r.change_title, source: r.source, dryRun: !!r.dry_run, ok: !!r.ok, error: r.error, at: r.at })) };
  });
  r.post('/v1/admin/insights', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    const kept = db.all("SELECT c.title, c.intent, c.summary, c.scope FROM changes c WHERE c.project = ? AND c.status != 'draft' ORDER BY c.created_at DESC LIMIT 150", a.project);
    const reqs = db.all("SELECT text, status FROM requests WHERE project = ? ORDER BY created_at DESC LIMIT 150", a.project);
    const asked = db.all("SELECT prompt, status FROM runs WHERE project = ? AND kind = 'generate' AND prompt != '' ORDER BY started_at DESC LIMIT 200", a.project);
    if (!kept.length && !reqs.length && !asked.length) return { text: 'Nobody has asked for a change yet, so there is nothing to summarise.' };
    const result = await providerFor(a.project).run({
      system: 'You help a software owner understand what their users change about their app with Liquid (a tool that lets each user reshape the app for themselves). Write a short, concrete brief in Markdown: 3-6 themes (each: what people want, how many, example requests), then "Build next": the 3 changes most worth building into the product for everyone, and "Fix": anything that suggests a bug or confusing UI. Count carefully, quote real requests, and do not invent numbers.',
      prompt: `Kept changes (title | request | summary | scope):\n${kept.map((k) => `- ${k.title} | ${k.intent || ''} | ${k.summary || ''} | ${k.scope}`).join('\n')}\n\nRequests sent to the developer:\n${reqs.map((q) => `- [${q.status}] ${q.text}`).join('\n')}\n\nEverything people asked for (with outcome):\n${asked.map((x) => `- [${x.status}] ${x.prompt}`).join('\n')}`,
      tools: [], model: resolveAi(cfgFor(a.project).ai).model, effort: 'medium', maxTurns: 2,
    });
    if (result.error) throw new HttpError(502, result.error);
    return { text: result.finalText };
  });
  r.post('/v1/admin/check', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    const { runCheck } = await import('./check.js');
    const mintSession = (project, userId) => { const u = userRow(project, userId) || {}; return signJwt({ p: project, u: userId, o: u.owner ? 1 : 0 }, serverSecret, { expiresIn: 3600 }); };
    const startRepair = (c, userId, context, reason, details) => runs.startRepair({ change: changes.get(c.id), reporter: userRow(c.project, userId) || { id: userId, name: userId }, context, reason, details });
    return await runCheck({ server: `http://${req.headers.host}`, project: a.project, baseUrl: body.url, db, changes, mintSession, startRepair, users: body.users, repair: !!body.repair, headless: body.headless !== false });
  });

  // ---------- static ----------
  const serveFile = (res, file, extraHeaders = {}) => {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...extraHeaders });
    fs.createReadStream(file).pipe(res);
    return true;
  };

  // The dashboard is served by Liquid itself, and browsers send Origin on its module script and on its writes. Those
  // requests are same-origin and never need to be in "origins" (which lists the apps that embed Liquid). Behind a
  // proxy that rewrites Host, X-Forwarded-Host carries the public host; browsers cannot set it cross-origin.
  const sameOrigin = (req) => {
    const o = req.headers.origin; if (!o || o === 'null') return false;
    let host; try { host = new URL(o).host; } catch (_) { return false; }
    const fwd = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return host === req.headers.host || (!!fwd && host === fwd);
  };
  const handler = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    try {
      const isPublicAsset = /^\/(liquid(\.min)?\.m?js(\.map)?)$/.test(url.pathname) || url.pathname.startsWith('/v1/code/') || url.pathname.startsWith('/fonts/');
      if (isPublicAsset) res.setHeader('Access-Control-Allow-Origin', '*');
      else if (!sameOrigin(req) && !cors(req, res, cfg.origins)) { send(res, 403, { error: `Origin ${req.headers.origin} is not allowed. Add it to "origins" in liquid.config.` }); return; }
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (req.method === 'GET' && /^\/liquid(\.min)?\.m?js(\.map)?$/.test(url.pathname)) {
        const name = url.pathname.replace('.min', '').slice(1);
        if (serveFile(res, path.join(ROOT, 'dist', name), { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' })) return;
        send(res, 404, 'Browser bundle missing: run `npm run build` in the Liquid folder.'); return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/fonts/')) {
        const FONTS = { 'geist.woff2': 'dist/fonts/geist.woff2', 'geist-mono.woff2': 'dist/fonts/geist-mono.woff2' };
        const rel = FONTS[url.pathname.slice('/fonts/'.length)];
        if (rel && serveFile(res, path.join(ROOT, rel), { 'Content-Type': 'font/woff2', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=31536000, immutable' })) return;
        send(res, 404, 'font not found'); return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
        if (url.pathname === '/') { res.writeHead(302, { Location: '/dashboard' }); res.end(); return; }
        if (serveFile(res, path.join(ROOT, 'dashboard/index.html'), { 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; script-src 'self'", 'X-Frame-Options': 'DENY' })) return;
      }
      if (req.method === 'GET' && (url.pathname === '/dashboard/bundle.js' || url.pathname === '/dashboard/bundle.js.map')) {
        if (serveFile(res, path.join(ROOT, 'dist', url.pathname.endsWith('.map') ? 'dashboard.js.map' : 'dashboard.js'))) return;
        send(res, 404, 'Dashboard bundle missing: run `npm run build` in the Liquid folder.'); return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/dashboard/')) {
        const rel = path.normalize(url.pathname.slice('/dashboard/'.length)).replace(/^(\.\.[/\\])+/, '');
        const file = path.join(ROOT, 'dashboard', rel);
        if (file.startsWith(path.join(ROOT, 'dashboard')) && serveFile(res, file)) return;
        if (serveFile(res, path.join(ROOT, 'dashboard/index.html'))) return;
      }
      const m = r.match(req.method, url.pathname);
      if (!m) { send(res, 404, { error: 'Not found' }); return; }
      if (m.methodNotAllowed) { send(res, 405, { error: 'Method not allowed' }); return; }
      const out = await m.handler(req, res, { params: m.params, url });
      if (out !== undefined && !res.headersSent) send(res, 200, out);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log.error('[liquid]', req.method, url.pathname, e);
      if (!res.headersSent) send(res, status, { error: e.message || 'Server error' });
      else try { res.end(); } catch (_) {}
    }
  };

  const server = http.createServer(handler);
  server.keepAliveTimeout = 65000;
  server.requestTimeout = 0;
  return {
    server, handler, db, runs, changes, functions, promoter, adminToken, cfgFor, pushUser, data, settings, providerFor,
    get provider() { return providerFor(cfg.project); },
    listen(port = cfg.port, host = cfg.host) {
      boundHost = host;
      return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(`http://${host === '0.0.0.0' ? 'localhost' : host}:${server.address().port}`); }); });
    },
    async close() {
      functions.stopAll();
      for (const set of streams.values()) for (const s of set) s.close();
      const closed = new Promise((r2) => server.close(() => r2()));
      if (server.closeAllConnections) server.closeAllConnections();
      await closed;
      await data.closeAll();
      db.close();
    },
  };
}
