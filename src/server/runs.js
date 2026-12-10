// Runs: one agent session that produces (or repairs) a change. Streams events to the browser,
// waits for the browser's test results and the person's answers, and records cost.
import { uid, now, j, pj } from './db.js';
import { isTransient, resolveAi, toolSchemaChars, aiSetupProblem as providerSetupProblem, breakerStatus, useBreakerStore } from './agent/providers.js';
import { HttpError } from './http.js';
import { makeTools, codeTools, safeResolve, capabilityTools } from './agent/tools.js';
import { resolveRef } from './identity.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { systemPromptParts, userMessage, formatReport, contextBudget } from './agent/prompt.js';
import { cut } from '../shared/text.js';
import { validateChange, cssSelectors } from './validate.js';
import { pageDom } from './agent/pagedom.js';
import { createRedactor } from './redact.js';
import { matchRoute } from '../shared/routes.js';
import { claimsOf, contextRuleText, brandName, budgetFor } from './policy.js';

// What the owner wants the agent to know: context.instructions (text, or "file:docs/liquid.md"), and
// context.files (paths under source.root to read in full, e.g. a design-system guide). Capped at 30 KB.
const instructionCache = new Map();
function ownerInstructions(cfg) {
  const c = cfg.context || {};
  const key = JSON.stringify([c, cfg.source && cfg.source.root]);
  const hit = instructionCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.text;
  const parts = [];
  try { const t = resolveRef(c.instructions); if (t) parts.push(String(t)); } catch (e) { parts.push(`(could not read the owner's instructions: ${e.message})`); }
  for (const f of [].concat(c.files || [])) {
    try { const abs = cfg.source && cfg.source.root ? safeResolve(cfg.source.root, f) : path.resolve(cfg.cwd || '.', f); parts.push(`--- ${f} ---\n${fs.readFileSync(abs, 'utf8')}`); } catch (_) {}
  }
  const text = parts.join('\n\n').slice(0, 30000);
  instructionCache.set(key, { text, at: Date.now() });
  return text;
}

const TERMINAL = new Set(['ready', 'kept', 'discarded', 'cannot', 'answered', 'error', 'cancelled', 'expired', 'repaired', 'failed']);
// ended for good ('ready' still waits for keep / undo)
const DONE = new Set([...TERMINAL].filter((x) => x !== 'ready'));
const OPEN = ['queued', 'running', 'waiting'];
const INTERRUPTED = 'Interrupted: the Liquid server running it stopped';
const INTERRUPTED_TEXT = 'The Liquid server working on this stopped before it finished. Try again.';
// A saved run that ended without saying why (the server running it stopped and another one ended it): its events get
// an error the browser can show.
export function withInterruption(rec) {
  const events = pj(rec && rec.events, []);
  if (!rec || rec.status !== 'error' || events.some((e) => e && (e.type === 'error' || e.type === 'end'))) return events;
  return [...events, { id: events.reduce((m, e) => Math.max(m, Number(e && e.id) || 0), 0) + 1, type: 'error', data: { message: INTERRUPTED_TEXT, messageKey: INTERRUPTED_TEXT, code: 'interrupted' }, at: rec.finished_at || now() }];
}
const MAX_URL = 2048;
const DAY = 86400000;
// a run's saved history: its first and last events
const HISTORY_FIRST = 40; const HISTORY_LAST = 160;
const history = (events) => (events.length <= HISTORY_FIRST + HISTORY_LAST ? events : [...events.slice(0, HISTORY_FIRST), ...events.slice(-HISTORY_LAST)]);
const ACTIVE = "kind = 'generate' AND status IN ('queued','running','waiting')";
// A client-made request id (POST /v1/runs requestId): the same id again means the same request (a retried POST whose
// answer was lost), never a second run.
export const REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;

// What a person sees when the AI provider isn't set up: owners (and anyone on this machine) learn how to fix it,
// everyone else that it isn't theirs to fix.
export const AI_NOT_SET_UP_OWNER = 'No AI model is set up yet. Open the dashboard (Settings → AI provider) to choose one and paste its key, or run `claude` once on this machine and log in.';
export const AI_NOT_SET_UP_OTHERS = 'Liquid isn\'t ready yet: the app\'s owner still has to choose an AI model.';
// Provider errors that mean the setup is wrong (no key, a bad key, no Claude Code), not that the service is busy.
const SETUP_ERROR = /credentials are missing or invalid|could not sign in to Claude Code|Claude Code is not available|needs an API key|needs the .{1,60} package|Unknown AI provider|needs a base URL|No AI provider is set up|context window .{0,80} is too small|invalid x-api-key|invalid api key|incorrect api key|authentication/i;

// Daily spend limits (ai.budget…, policy.budgets): messages for the person, by code.
const BUDGET_MESSAGES = {
  'budget-person': 'You have reached today\'s limit for changes. Try again tomorrow.',
  'budget-owner': 'You have reached today\'s limit for changes (the limit for owners). Try again tomorrow.',
  'budget-guests': 'Guests have reached today\'s limit for changes. Sign in, or try again tomorrow.',
  'budget-tenant': 'Your organisation has reached today\'s limit for changes. Try again tomorrow.',
  'budget-app': 'This app has reached today\'s limit for changes. Try again tomorrow.',
  'budget-server': 'Liquid has reached today\'s limit for changes. Try again tomorrow.',
};
const usd = (v) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : null; };
// Refused only because requests already in progress (in other apps) could use the rest of the allowance.
const IN_PROGRESS_MESSAGE = 'You have a request in progress in another app that could use the rest of today\'s limit. Wait for it to finish, then try again.';

// The projects whose person ids name the same people: those verified the same way (identity mode, secrets and keys,
// issuer, audience, key and introspection URLs, the trusted id header, the claim that is the id). A person's daily
// spend is pooled across these projects only, so user "1" of a project with its own sign-in isn't user "1" elsewhere.
// Secrets and keys go in as hashes.
const realms = new WeakMap();
export function identityRealm(pc) {
  const id = (pc && pc.identity) || {};
  if (realms.has(id)) return realms.get(id);
  const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 24);
  const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => (x && typeof x === 'object' ? JSON.stringify(x) : String(x))).sort();
  const mode = id.mode || 'open';
  // open: everyone says who they are, whatever else is set
  const realm = mode === 'open' ? 'open' : hash(JSON.stringify({
    mode, secrets: list(id.secrets != null ? id.secrets : id.secret).map(hash), publicKey: list(id.publicKey).map(hash), jwksUrl: list(id.jwksUrl), keyUrl: id.keyUrl || null,
    signer: list(id.signer), issuer: list(id.issuer), audience: list(id.audience), introspectionUrl: id.introspectionUrl || null, userinfoUrl: id.userinfoUrl || null,
    trustedHeader: id.trustedHeaders && typeof id.trustedHeaders === 'object' ? String(id.trustedHeaders.id || '').toLowerCase() : null, trustedProxies: id.trustedHeaders ? list(id.trustedProxies) : [],
    idClaim: (id.claims && id.claims.id) || null,
  }));
  if (id && typeof id === 'object') realms.set(id, realm);
  return realm;
}

export function createRuns({ db, changes, functions, provider = null, providerFor = null, cfgFor, pushUser, pushChange = null, hasStream, data = null, personOf = null, cluster = null, alert = async () => {}, onFinish = null, redactorFor = null, publish = null, hook = () => {}, audit = null, log = console, serverLimit = null }) {
  // a change's list changed: tell its browsers (app.js adds what lets unaffected browsers skip the refetch)
  const pushed = (c) => (pushChange ? pushChange(c) : pushUser(c.project, c.scope === 'global' ? null : c.user_id, 'changes', { id: c.id }));
  const providerOf = (project) => (providerFor ? providerFor(project) : provider);
  const live = new Map();          // runId -> run (runs this server is executing)
  const queue = [];                // runs waiting for a slot
  const remote = new Map();        // runId -> { streams, lastId, buffering, buffer } for runs on another server
  const shared = !!(cluster && cluster.shared);
  let active = 0;

  // A run's row follows its state: one write at a time per run, each with the latest state (writes asked for while one
  // is in flight become one more write after it). What is kept of a run's events: the first HISTORY_FIRST and the last
  // HISTORY_LAST (ids stay as they were), so a long run (or one that waited a long time) can't push its beginning out.
  // A write that fails (the database is away: a failover, a restart, a full disk) is tried again, 1 s doubling to 30 s,
  // until it lands, for as long as this process lives; each cleanup pass, the database coming back, and a cancel try at
  // once. Every write is conditional on the row still being open: if another server ended the run meanwhile (it took
  // this one for dead: a pause, a long outage), that ending stands and the run ends here with it (ended()).
  const pendingWrites = new Map(); // runId -> run whose latest state hasn't reached the database yet
  const starting = new Set();      // runs being inserted right now (the cleanup pass leaves their rows alone)
  function persist(run) {
    if (run.reaped || run.dropped) return Promise.resolve();
    run.dirty = true;
    if (!run.flushing) run.flushing = flushRun(run).catch((e) => log.warn(`[liquid] could not save run ${run.id}: ${e.message}`)).finally(() => { run.flushing = null; });
    run.saving = run.flushing;
    return run.flushing;
  }
  async function flushRun(run) {
    let delay = 0;
    while (run.dirty && !run.reaped && !run.dropped) {
      if (delay) { await new Promise((resolve) => { run.wake = resolve; const tm = setTimeout(resolve, delay); tm.unref?.(); }); run.wake = null; if (run.reaped || run.dropped) break; }
      run.dirty = false;
      try {
        await writeRun(run);
        delay = 0; pendingWrites.delete(run.id);
        if (run.writeFailedAt) { log.log(`[liquid] run ${run.id} saved after ${Math.round((Date.now() - run.writeFailedAt) / 1000)} s (the database was unavailable)`); run.writeFailedAt = 0; }
      } catch (e) {
        run.dirty = true; pendingWrites.set(run.id, run);
        if (!run.writeFailedAt) { run.writeFailedAt = Date.now(); log.warn(`[liquid] could not save run ${run.id} (${e.message}); trying again until it lands`); }
        delay = Math.min(30000, delay ? delay * 2 : 1000);
      }
    }
    if (run.reaped || run.dropped) pendingWrites.delete(run.id);
  }
  const kick = (run) => { if (run.wake) run.wake(); };
  async function writeRun(run) {
    const r = await db.run(`UPDATE runs SET status = ?, events = ?, error = ?, cost_usd = ?, turns = ?, input_tokens = ?, output_tokens = ?, change_id = ?, finished_at = ? WHERE id = ? AND status IN ('queued','running','waiting','ready')`,
      run.status, j(history(run.events)), run.error || null, run.costUsd || 0, run.turns || 0, run.inputTokens || 0, run.outputTokens || 0, run.changeId || null, TERMINAL.has(run.status) ? now() : null, run.id);
    if (r && r.changes) return;
    const row = await db.get('SELECT status, error FROM runs WHERE id = ?', run.id);
    if (!row) { run.dropped = true; return; } // deleted (retention, the project removed): nothing to save into
    if (row.status === run.status) return;   // already saved (a write whose answer was lost)
    ended(run, row);
  }
  // What a run cost is recorded even when another server ended it (its status stands; the spend is real and counts
  // towards the daily limits). Best effort, after the conditional write met an ended row or when the run stops later.
  function saveCost(run) {
    if (!(run.costUsd || run.turns || run.inputTokens || run.outputTokens)) return Promise.resolve();
    return db.run('UPDATE runs SET cost_usd = ?, turns = ?, input_tokens = ?, output_tokens = ? WHERE id = ?', run.costUsd || 0, run.turns || 0, run.inputTokens || 0, run.outputTokens || 0, run.id)
      .catch((e) => log.warn(`[liquid] could not record the cost of run ${run.id}: ${e.message}`));
  }
  // Another server ended this run while this one was paused or cut off from the database (it reaped it as
  // interrupted, or it was kept / discarded): the ending stands. The run stops here; its streams here are told.
  function ended(run, row) {
    if (!run || run.reaped) return;
    const wasGoing = !run.finalized && !TERMINAL.has(run.status);
    run.reaped = true; run.finalized = true;
    run.status = row.status; run.error = row.error || run.error;
    pendingWrites.delete(run.id);
    if (wasGoing) { try { run.abort.abort(); } catch (_) {} for (const w of run.waiters.verify.values()) w(null); if (run.waiters.reply) run.waiters.reply(null); }
    for (const st of run.subscribers) { if (wasGoing) st.send('error', { message: INTERRUPTED_TEXT, messageKey: INTERRUPTED_TEXT, code: 'interrupted' }); st.send('end', {}); st.close(); }
    run.subscribers.clear();
    live.delete(run.id); // the database row is the truth now
    saveCost(run);
    log.warn(`[liquid] run ${run.id} was ended elsewhere (${row.status}${row.error ? `: ${row.error}` : ''}) while this server was paused or away from the database; it stops here`);
  }

  function emit(run, type, data = {}) {
    if (run.reaped) return;
    run.seq = (run.seq || 0) + 1;
    const ev = { id: run.seq, type, data, at: now() };
    run.events.push(ev);
    // in memory too, the middle of a very long run goes (more is kept than is saved, for streams that reconnect)
    if (run.events.length > HISTORY_FIRST + 2 * HISTORY_LAST + 40) run.events.splice(HISTORY_FIRST, run.events.length - HISTORY_FIRST - 2 * HISTORY_LAST);
    for (const s of run.subscribers) s.send(type, data, ev.id);
    if (shared) cluster.publish('run', { id: run.id, ev }).catch(() => {});
    if (['proposal', 'question', 'cannot', 'done', 'error', 'cancelled', 'status'].includes(type)) persist(run);
  }

  // the AI breakers' state is shared with the other servers through this database's kv (ai_breaker:<hash>)
  const unshareBreakers = useBreakerStore({ get: (k) => db.kvGet(k), set: (k, v) => db.kvSet(k, v) });
  const TOKENS_ONLY = createRedactor({ redact: ['tokens'] });
  const PAGE_DATA_TOOLS = new Set(['inspect_page', 'find_elements', 'get_api_call', 'query_data', 'describe_data', 'test_server_function']);
  function setStatus(run, status, label) { if (run.reaped) return; run.status = status; emit(run, 'status', { status, label }); }

  // A run in memory (not yet queued); its row is written by the caller. The page address it was asked on is cut to
  // 2048 characters (route matching and the agent never need more). guest: a signed-out visitor (their own fair share
  // and caps); ip: where the request came from (the per-address guest cap); row: the person's users row, when the
  // caller already read it (saves reading it again when the run starts).
  function newRun({ project, user, prompt, changeId = null, context = {}, kind = 'generate', repair = null, guest = null, ip = null, row = null, liquidUrl = null }) {
    const redactor = redactorFor ? redactorFor(project) : null;
    if (context && typeof context === 'object' && typeof context.url === 'string' && context.url.length > MAX_URL) context = { ...context, url: cut(context.url, MAX_URL) };
    if (redactor && redactor.active) context = redactor.context(context || {});
    let bytes = 0; try { bytes = Buffer.byteLength(JSON.stringify(context || {})); } catch (_) { bytes = 0; }
    const isGuest = guest != null ? !!guest : !!(user && (user.anonymous || user.guest || String(user.id || '').startsWith('anon:') || (row && row.anonymous)));
    return {
      id: uid('run_'), project, userId: user.id, user, prompt, changeId, refineOf: changeId, context, kind, repair, status: 'queued', events: [], subscribers: new Set(),
      waiters: { verify: new Map(), reply: null }, attempts: 0, proposal: null, outcome: null, abort: new AbortController(), startedAt: now(), costUsd: 0, turns: 0, lastReport: null,
      guest: isGuest && kind === 'generate', ip: ip ? String(ip) : null, bytes, userRow: row || null, liquidUrl: liquidUrl || null,
    };
  }
  // What a new request must pass before it is queued on this server (HttpErrors, answered as they are by app.js):
  //   ai-unavailable       the provider's breaker is open and there is no fallback (503 + Retry-After)
  //   overloaded           the queued requests' contexts already hold limits.queuedMb (256) of memory (503)
  //   too-many-guest-runs  limits.guestQueued (10) guest requests of this project wait already, or
  //                        limits.guestPerAddress (3) of this project from this address are in progress (429; the
  //                        address is the client's as app.js reads it, so it follows trustProxy; 0 turns either off)
  function admit(run) {
    const pc = cfgFor(run.project) || {};
    const lim = pc.limits || {};
    const br = breakerStatus(pc.ai || {});
    if (br && br.open && !br.fallback) {
      const secs = Math.max(1, Math.ceil(br.retryAfterMs / 1000));
      const m = 'Liquid\'s AI service is unavailable right now. Try again in a few minutes.';
      throw new HttpError(503, m, { code: 'ai-unavailable', messageKey: m, expected: true, headers: { 'Retry-After': String(secs) } });
    }
    const maxBytes = (Number(lim.queuedMb) > 0 ? Number(lim.queuedMb) : 256) * 1048576;
    let queuedBytes = 0;
    for (const r of queue) if (r.status === 'queued' && !r.finalized) queuedBytes += r.bytes || 0;
    if (queuedBytes && queuedBytes + (run.bytes || 0) > maxBytes) {
      const m = 'Liquid is very busy right now. Try again in a minute.';
      throw new HttpError(503, m, { code: 'overloaded', messageKey: m, expected: true, headers: { 'Retry-After': '10' } });
    }
    if (run.guest) {
      const maxGuests = lim.guestQueued == null || lim.guestQueued === '' ? 10 : Number(lim.guestQueued);
      const perAddress = lim.guestPerAddress == null || lim.guestPerAddress === '' ? 3 : Number(lim.guestPerAddress);
      let waiting = 0; let fromHere = 0;
      for (const r of queue) if (r.guest && r.project === run.project && r.status === 'queued' && !r.finalized) waiting++;
      if (run.ip && perAddress > 0) for (const r of live.values()) if (r.guest && r.project === run.project && r.ip === run.ip && !r.finalized && !TERMINAL.has(r.status)) fromHere++;
      if ((maxGuests > 0 && waiting >= maxGuests) || (run.ip && perAddress > 0 && fromHere >= perAddress)) {
        const m = 'Many guests are asking right now. Sign in, or try again in a minute.';
        throw new HttpError(429, m, { code: 'too-many-guest-runs', messageKey: m, expected: true, headers: { 'Retry-After': '60' } });
      }
    }
  }
  const insertRun = (q, run, requestId = null) => {
    const ai = resolveAi(cfgFor(run.project).ai);
    return q.run('INSERT INTO runs (id, project, user_id, kind, change_id, prompt, status, events, started_at, model, provider, instance_id, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', run.id, run.project, run.user.id, run.kind, run.changeId, run.prompt || '', 'queued', '[]', run.startedAt, ai.model || null, ai.provider, cluster ? cluster.id : null, requestId);
  };
  function enqueue(run) { live.set(run.id, run); queue.push(run); pump(); return run; }

  async function create(opts) {
    const run = newRun(opts);
    if (run.kind === 'generate') admit(run);
    starting.add(run.id);
    try { await insertRun(db, run); return enqueue(run); } finally { starting.delete(run.id); }
  }
  // a run of this person still going here, though its row may not say so yet (its last write waits for the database)
  const endedHere = (id) => { const l = live.get(id); return !!(l && (l.reaped || (TERMINAL.has(l.status) && l.status !== 'ready'))); };

  // A person's request, started at most once (POST /v1/runs): the same requestId again answers with the run it
  // started ({ run, existing: true }); a second request while one is in progress throws { code: 'run-active', runId }.
  // Both are decided inside one transaction (BEGIN IMMEDIATE on SQLite; on PostgreSQL an advisory lock for this
  // person), so two POSTs at the same moment, on one server or two, can't both start a run.
  async function startRun({ project, user, prompt, changeId = null, context = {}, requestId = null, ip = null, guest = null, row = null, liquidUrl = null }) {
    if (requestId != null && !REQUEST_ID.test(String(requestId))) throw Object.assign(new Error('requestId must be 16 to 64 letters, digits, "-" or "_"'), { code: 'bad-request-id', status: 400 });
    const run = newRun({ project, user, prompt, changeId, context, ip, guest, row, liquidUrl });
    admit(run);
    starting.add(run.id);
    const decided = await db.tx(async (q) => {
      if (db.dialect === 'postgres') await q.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', `liquid-run:${project}\u0000${user.id}`);
      // the same request again, and this person's request in progress, in one read (a run that ended here but whose
      // row still says otherwise, because the database was away when it ended, doesn't count)
      const rows = await q.all(`SELECT id, status, request_id FROM runs WHERE project = ? AND user_id = ? AND ((${ACTIVE} AND started_at > ?)${requestId ? ' OR request_id = ?' : ''}) ORDER BY started_at DESC LIMIT 6`, project, user.id, now() - 6 * 3600000, ...(requestId ? [requestId] : []));
      const same = requestId ? rows.find((r) => r.request_id === requestId) : null;
      if (same) return { existing: same };
      const busy = rows.find((r) => OPEN.includes(r.status) && !endedHere(r.id));
      if (busy) return { active: busy };
      await insertRun(q, run, requestId || null);
      return { inserted: true };
    }).finally(() => starting.delete(run.id)).catch(async (e) => {
      // the unique index on (project, user_id, request_id): another server inserted the same request just now
      if (requestId && /unique|duplicate|constraint/i.test(String(e && e.message))) {
        const same = await db.get('SELECT id, status FROM runs WHERE project = ? AND user_id = ? AND request_id = ?', project, user.id, requestId);
        if (same) return { existing: same };
      }
      throw e;
    });
    if (decided.existing) return { run: live.get(decided.existing.id) || { id: decided.existing.id, status: decided.existing.status, project, userId: user.id }, existing: true };
    if (decided.active) throw Object.assign(new Error('You already have a request in progress. Wait for it or cancel it first.'), { code: 'run-active', runId: decided.active.id, status: 409 });
    starting.add(run.id); // (until it is in `live`: enqueue is synchronous)
    try { return { run: enqueue(run), existing: false }; } finally { starting.delete(run.id); }
  }

  // Daily spend limits, checked before a paid run starts (POST /v1/runs) and again when a queued one starts:
  //   person   policy.budgets / ai.budgetPerUserPerDayUsd, counted across the projects that share this project's
  //            sign-in (identityRealm: an invented project name doesn't give a fresh allowance, and user "1" of a
  //            project with its own identity config isn't pooled with user "1" elsewhere); owners are exempt (as
  //            before) unless
  //   owner    ai.budgetPerOwnerPerDayUsd is set (per owner, across the same projects)
  //   guests   ai.budgetGuestsPerDayUsd, shared by every signed-out visitor of the project
  //   tenant   ai.budgetPerTenantPerDayUsd, per tenant of the project
  //   app      ai.budgetPerProjectPerDayUsd (0 = no limit, as before)
  //   server   ai.budgetPerDayUsd, every project on this server (database); 0 = nothing allowed, like the others
  // For person and owner, each of their requests still in progress (queued, running, waiting; when a queued one
  // starts: only the ones already started) counts as already spent, up to its project's ai.maxCostPerRequestUsd (the
  // whole limit when that is unset), so requests queued in several apps at once can't each spend the same allowance.
  // Returns { ok: true, warn? } or { ok: false, code, message, scope, limitUsd, usedUsd, reservedUsd? }. At 80 % of a
  // shared limit (owner, guests, tenant, app, server) the owners get one budget-warning alert per scope per day; a
  // limit used up sends the budget alert.
  async function spendCheck(opts = {}) { return checkSpend(opts, db); }
  // (q: the database, or a transaction's handle; exceptRun: the run being started; starting: queued ones don't count)
  async function checkSpend({ cfg = null, project, userId, tenant = null, owner = false, guest = false, claims = null, scopes = null, exceptRun = null, starting = false } = {}, q = db) {
    const pc = cfg || cfgFor(project);
    const ai = (pc && pc.ai) || {};
    const since = now() - DAY;
    const sum = async (sql, ...p) => Number(((await q.get(sql, ...p)) || {}).c) || 0;
    const isGuest = !!guest || String(userId || '').startsWith('anon:');
    const want = (scope) => !scopes || scopes.includes(scope);
    // this person's spend today and their requests in progress, in the projects that share this one's sign-in
    let mine = null;
    const personUse = async (limit) => {
      if (!mine) {
        const realm = identityRealm(pc);
        const seen = new Map([[project, pc]]);
        const cfgOf = (p) => { if (!seen.has(p)) { let c = null; try { c = cfgFor(p); } catch (_) { c = null; } seen.set(p, c && identityRealm(c) === realm ? c : null); } return seen.get(p); };
        let spent = 0;
        for (const r of await q.all('SELECT project, COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE user_id = ? AND started_at > ? GROUP BY project', userId, since)) if (cfgOf(r.project)) spent += Number(r.c) || 0;
        const going = [];
        for (const r of await q.all(`SELECT id, project, status, cost_usd FROM runs WHERE user_id = ? AND ${ACTIVE} AND started_at > ?`, userId, now() - 6 * 3600000)) {
          const c = r.id !== exceptRun && !(starting && r.status === 'queued') ? cfgOf(r.project) : null;
          if (c) going.push({ cap: usd(c.ai && c.ai.maxCostPerRequestUsd), cost: Number(r.cost_usd) || 0 });
        }
        mine = { spent, going };
      }
      const reserved = mine.going.reduce((t, g) => t + Math.max(0, (g.cap > 0 ? g.cap : limit) - g.cost), 0);
      return { used: mine.spent + reserved, spent: mine.spent, reserved };
    };
    const limits = [];
    if (!owner && want('person')) { const b = budgetFor(pc, claims || { id: userId, sub: userId, ...(tenant ? { tenant } : {}) }); if (b != null) limits.push({ scope: 'person', key: userId, limit: b, used: () => personUse(b) }); }
    if (owner && want('owner') && usd(ai.budgetPerOwnerPerDayUsd) != null) limits.push({ scope: 'owner', key: userId, limit: usd(ai.budgetPerOwnerPerDayUsd), used: () => personUse(usd(ai.budgetPerOwnerPerDayUsd)) });
    if (!owner && isGuest && want('guests') && usd(ai.budgetGuestsPerDayUsd) != null) limits.push({ scope: 'guests', key: project, limit: usd(ai.budgetGuestsPerDayUsd), used: () => sum("SELECT COALESCE(SUM(r.cost_usd), 0) AS c FROM runs r JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ? AND r.started_at > ? AND u.anonymous = 1", project, since) });
    if (tenant && want('tenant') && usd(ai.budgetPerTenantPerDayUsd) != null) limits.push({ scope: 'tenant', key: `${project}:${tenant}`, limit: usd(ai.budgetPerTenantPerDayUsd), used: () => sum('SELECT COALESCE(SUM(r.cost_usd), 0) AS c FROM runs r JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ? AND r.started_at > ? AND u.tenant = ?', project, since, tenant) });
    if (want('app') && Number(ai.budgetPerProjectPerDayUsd) > 0) limits.push({ scope: 'app', key: project, limit: Number(ai.budgetPerProjectPerDayUsd), used: () => sum('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE project = ? AND started_at > ?', project, since) });
    if (want('server') && usd(ai.budgetPerDayUsd) != null) limits.push({ scope: 'server', key: '*', limit: usd(ai.budgetPerDayUsd), used: () => sum('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE started_at > ?', since) });
    let warn = null;
    for (const l of limits) {
      const u = await l.used();
      const used = typeof u === 'number' ? u : u.used;
      const spent = typeof u === 'number' ? u : u.spent;
      const code = `budget-${l.scope}`;
      if (used >= l.limit) {
        // refused only because of requests in progress elsewhere: said so (nothing is used up yet, no alert)
        const waiting = typeof u !== 'number' && spent < l.limit && u.reserved > 0;
        const message = waiting ? IN_PROGRESS_MESSAGE : BUDGET_MESSAGES[code];
        if (!waiting && ['tenant', 'app', 'server', 'owner'].includes(l.scope)) alert(project, 'budget', { text: `Today's AI limit for ${scopeLabel(l, tenant)} ($${l.limit}) is used up; new requests wait until tomorrow`, scope: l.scope }).catch(() => {});
        return { ok: false, code, message, messageKey: message, scope: l.scope, limitUsd: l.limit, usedUsd: Math.round(spent * 100) / 100, ...(typeof u !== 'number' && u.reserved > 0 ? { reservedUsd: Math.round(u.reserved * 100) / 100 } : {}) };
      }
      if (l.limit > 0 && spent >= l.limit * 0.8 && (!warn || spent / l.limit > warn.usedUsd / warn.limitUsd)) warn = { scope: l.scope, usedUsd: Math.round(spent * 100) / 100, limitUsd: l.limit, key: l.key };
    }
    if (!warn) return { ok: true };
    if (warn.scope !== 'person') {
      // one alert per scope per day, across servers
      const day = Math.floor(now() / DAY);
      db.claim(`budget-warn:${warn.scope}:${warn.key}:${day}`, cluster ? cluster.id : null).then((first) => {
        if (first) return alert(project, 'budget-warning', { text: `${Math.round((warn.usedUsd / warn.limitUsd) * 100)}% of today's AI limit for ${scopeLabel(warn, tenant)} is used ($${warn.usedUsd} of $${warn.limitUsd})`, scope: warn.scope, usedUsd: warn.usedUsd, limitUsd: warn.limitUsd });
        return null;
      }).catch(() => {});
    }
    const { key, ...w } = warn; void key;
    return { ok: true, warn: w };
  }
  // When a queued request starts: every limit again (others may have used them up meanwhile, or this person's other
  // requests started first). Person and owner limits are decided under a lock for this person (BEGIN IMMEDIATE on
  // SQLite; on PostgreSQL an advisory lock on their sign-in realm and id) together with marking the run running, so two
  // of their requests starting at the same moment, in two apps or on two servers, can't both use the same allowance.
  async function startCheck(run, cfg, row = {}) {
    const owner = !!(run.user && run.user.owner);
    const tenant = (run.user && run.user.tenant) || row.tenant || null;
    const opts = { cfg, project: run.project, userId: run.userId, tenant, owner, guest: !!row.anonymous, claims: claimsOf({ id: run.userId, tenant, ...row }), exceptRun: run.id, starting: true };
    return db.tx(async (q) => {
      if (db.dialect === 'postgres') await q.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', `liquid-person:${identityRealm(cfg)}\u0000${run.userId}`);
      const s = await checkSpend(opts, q);
      if (s.ok) await q.run("UPDATE runs SET status = 'running' WHERE id = ? AND status = 'queued'", run.id);
      return s;
    });
  }
  const scopeLabel = (l, tenant) => (l.scope === 'server' ? 'this Liquid server' : l.scope === 'tenant' ? `tenant ${tenant}` : l.scope === 'owner' ? `owner ${l.key}` : l.scope === 'guests' ? 'guests' : 'the app');

  // AI spend over the last day, for a gauge: the whole server and the projects that spent most (at most 100).
  async function spendTotals({ limit = 100 } = {}) {
    const since = now() - DAY;
    const rows = await db.all('SELECT project, COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE started_at > ? GROUP BY project ORDER BY c DESC', since);
    const projects = rows.map((r) => ({ project: r.project, usd: Number(r.c) || 0 }));
    return { serverUsd: projects.reduce((a, b) => a + b.usd, 0), projects: projects.slice(0, limit) };
  }

  // Why requests can't run with this project's AI settings, worded for whoever asked (owners and people on this
  // machine get the fix; everyone else that it is the owner's to do), or null.
  function aiSetupProblem(cfg, { owner = false, loopback = false } = {}) {
    const ai = (cfg && cfg.ai) || cfg || {};
    let detail = null;
    try { detail = providerSetupProblem(ai); } catch (e) { detail = e.message; }
    if (!detail) return null;
    return { code: 'ai-not-set-up', message: owner || loopback ? AI_NOT_SET_UP_OWNER : AI_NOT_SET_UP_OTHERS, detail };
  }

  // ai.maxConcurrent counts per server; ai.maxConcurrentTotal (with several servers) caps requests running across
  // all of them and all projects, counted in the database before each start (two servers starting at the same instant
  // can briefly go one over; a request that resumes after asking the person a question is not counted again).
  let totalCheck = null;
  // Queued runs are told they wait once (saved, and sent to every server's streams), then only when their place in the
  // queue changes, as { position } to this server's open streams: not saved and not published (a pass of the scheduler
  // used to re-send "Waiting for a free slot" to every queued run, saving and publishing each: 100 queued runs made
  // ~15,000 bus rows and run updates, and pushed the start of each run out of its history).
  const waitForSlot = () => { let position = 0; for (const r of queue) if (r.status === 'queued' && !r.finalized) queuedAt(r, ++position); };
  function queuedAt(run, position) {
    if (run.queuePosition === position) return;
    const first = run.queuePosition == null;
    run.queuePosition = position;
    const data = { status: 'queued', label: 'Waiting for a free slot', position };
    if (first) { emit(run, 'status', data); run.queuedEvent = { id: run.seq, position }; return; }
    for (const s of run.subscribers) s.send('status', data);
    // followed from another server too (it asked for a replay): its place goes on the bus, unsaved, at most every 2 s
    // (the latest one wins), so those streams count down as well without a bus row per scheduler pass
    if (shared && run.watchedElsewhere) publishPosition(run);
  }
  function publishPosition(run) {
    if (run.positionTimer) return;
    const send = () => { run.positionTimer = null; if (run.status !== 'queued' || run.finalized) return; run.positionSent = run.queuePosition; run.positionAt = Date.now(); cluster.publish('run', { id: run.id, position: run.queuePosition }).catch(() => {}); };
    const wait = Math.max(0, (run.positionAt || 0) + 2000 - Date.now());
    if (!wait) send(); else { run.positionTimer = setTimeout(() => { if (run.positionSent !== run.queuePosition) send(); else run.positionTimer = null; }, wait); run.positionTimer.unref?.(); }
  }
  // Fair shares: the next run is the oldest from the tenant (or project) with the fewest runs going, so one busy
  // tenant can't hold every slot while others wait. Signed-out guests have a share of their own per project (they used
  // to share one with the project's people who have no tenant), so a crowd of guests can't either.
  const activeBy = new Map();
  const activeIn = new Map(); // project -> runs going
  const shareKey = (run) => (run.guest ? `${run.project}\u0000guests` : `${run.project}|${(run.user && run.user.tenant) || ''}`);
  // Slots: ai.maxConcurrent of the whole server (serverLimit, from app.js) caps every project together; a project's own
  // ai.maxConcurrent only limits that project (it never decides how many the server runs, nor takes more than the
  // server allows).
  const globalLimit = () => {
    try { const v = serverLimit ? Number(serverLimit()) : 0; if (v > 0) return v; } catch (_) {}
    let c = null; try { c = cfgFor(undefined); } catch (_) { c = null; }
    return Number(c && c.ai && c.ai.maxConcurrent) || 3;
  };
  const projectLimit = (project, cap) => { let c = null; try { c = cfgFor(project); } catch (_) { c = null; } const v = Number(c && c.ai && c.ai.maxConcurrent) || cap; return Math.min(v, cap); };
  const nextIndex = (cap) => {
    let best = -1; let bestN = Infinity; const full = new Map();
    for (let i = 0; i < queue.length; i++) {
      const r = queue[i];
      if (!full.has(r.project)) full.set(r.project, (activeIn.get(r.project) || 0) >= projectLimit(r.project, cap));
      if (full.get(r.project) && r.status === 'queued' && !r.finalized) continue;
      const n = activeBy.get(shareKey(r)) || 0;
      if (n < bestN) { best = i; bestN = n; if (!n) break; }
    }
    return best;
  };
  // A request that waits on a person (a question, a test in their browser) gives its slot back meanwhile and takes
  // the next free one when it resumes, ahead of new requests.
  const resumeQueue = [];
  const bump = (m, k, d) => { const n = (m.get(k) || 0) + d; if (n > 0) m.set(k, n); else m.delete(k); };
  const takeSlot = (run) => { run.holding = true; active++; bump(activeBy, shareKey(run), 1); bump(activeIn, run.project, 1); };
  const freeSlot = (run) => { if (!run.holding) return; run.holding = false; active--; bump(activeBy, shareKey(run), -1); bump(activeIn, run.project, -1); };
  async function whileWaiting(run, promise) {
    freeSlot(run); pump();
    try { return await promise; } finally { await new Promise((resolve) => { resumeQueue.push({ run, resolve }); pump(); }); }
  }
  let draining = false;
  function pump() {
    const cap = globalLimit();
    while (resumeQueue.length && active < cap) { const { run, resolve } = resumeQueue.shift(); takeSlot(run); resolve(); }
    // Shutting down: requests already going may resume, nothing new starts.
    if (resumeQueue.length || draining) return;
    while (queue.length) {
      if (active >= cap) { waitForSlot(); return; }
      const idx = nextIndex(cap);
      if (idx < 0) { waitForSlot(); return; } // every project with requests waiting is at its own limit
      const run = queue[idx];
      const cfg = cfgFor(run.project);
      const total = shared ? Number(cfg.ai.maxConcurrentTotal) || 0 : 0;
      if (total && !run.slotChecked) {
        if (totalCheck) return;
        // a slow database never stalls the queue: after 5 s the run starts anyway
        totalCheck = Promise.race([db.get("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'"), new Promise((r) => { const tm = setTimeout(() => r({ n: 0 }), 5000); tm.unref?.(); })]).then((r) => {
          totalCheck = null;
          if (Number(r && r.n) < total) { run.slotChecked = true; pump(); } else { waitForSlot(); setTimeout(pump, 1500).unref?.(); }
        }, () => { totalCheck = null; run.slotChecked = true; pump(); });
        return;
      }
      queue.splice(idx, 1);
      if (run.status !== 'queued' || run.finalized) continue; // cancelled, or ended while it waited
      takeSlot(run);
      execute(run).catch((e) => { log.error('[liquid] run crashed', e); finish(run, 'error', { message: e.message }); }).finally(() => {
        freeSlot(run);
        pump(); setTimeout(() => { if (TERMINAL.has(run.status)) live.delete(run.id); }, 15 * 60000).unref();
      });
    }
  }

  function finish(run, status, data = {}) {
    if (run.finalized) return;
    run.finalized = true;
    run.status = status;
    if (onFinish) { try { onFinish(run); } catch (_) {} }
    if (status === 'error') {
      // The full error is kept for the owner (dashboard, and owners' own widget); everyone else gets a plain
      // message, because provider errors can mention the operator's account.
      run.error = data.detail || data.message;
      const raw = run.user && run.user.owner && data.detail;
      // the English text, plus a key (and values) a translated widget can look up; the owner's raw detail has none
      emit(run, 'error', { message: raw ? data.detail : data.message, ...(!raw && data.message ? { messageKey: data.messageKey || data.message, ...(data.messageVars ? { messageVars: data.messageVars } : {}) } : {}), ...(data.code ? { code: data.code } : {}) });
    }
    else if (status === 'cancelled') emit(run, 'cancelled', {});
    persist(run);
    if (['error', 'cancelled', 'cannot', 'answered', 'expired', 'failed', 'repaired', 'kept', 'discarded'].includes(status)) {
      for (const s of run.subscribers) { s.send('end', {}); s.close(); }
      run.subscribers.clear();
      if (shared) cluster.publish('run', { id: run.id, end: true }).catch(() => {});
    }
  }

  async function changeForClient(run, id, version, change) {
    const c = await changes.get(id);
    // codeUrl: where the browser loads this version's code (a version that isn't live yet has a signed address)
    const codeUrl = typeof changes.codeUrl === 'function' ? changes.codeUrl(id, version, c) : null;
    return { id, title: change.title, summary: change.summary, scope: c ? c.scope : 'user', ...(codeUrl ? { codeUrl } : {}), version: { version, css: change.css, js: change.js, routes: change.routes, anchors: change.anchors, checks: change.checks, server: change.server } };
  }

  // The owner's instructions for this run: context.instructions and files, the context.rules that match this person
  // (claims) and page (routes), and what the app's context capability answers (called once, as the person, 2 s at
  // most, { instructions } up to 30 KB; any failure just leaves it out).
  // The owner's instructions: { fixed } (context.instructions and files: the same for every run of the project) and
  // { perRun } (context.rules for this person and page, and the context capability's answer), kept apart so the fixed
  // part sits in the cached prefix of the system prompt and the per-run part after it.
  async function instructionsFor(run, cfg, personRow) {
    const fixed = String(ownerInstructions(cfg) || '').trim().slice(0, 60000);
    const parts = [];
    try { parts.push(contextRuleText(cfg, { claims: claimsOf(personRow || { id: run.userId, tenant: run.user && run.user.tenant }), url: run.context && run.context.url })); } catch (_) {}
    const capName = cfg.context && cfg.context.capability;
    if (capName && functions.callAs) {
      try {
        const out = await functions.callAs(run.project, capName, { url: String((run.context && run.context.url) || ''), kind: run.kind }, run.userId, { timeoutMs: 2000, maxBytes: 256 * 1024 });
        if (out && typeof out === 'object' && typeof out.instructions === 'string') parts.push(out.instructions.slice(0, 30000));
      } catch (e) { if (process.env.LIQUID_DEBUG) log.warn(`[liquid] context capability ${capName}: ${e.message}`); }
    }
    return { fixed, perRun: parts.filter((x) => x && String(x).trim()).join('\n\n').slice(0, Math.max(0, 60000 - fixed.length)) };
  }

  async function execute(run) {
    const cfg = cfgFor(run.project);
    // The provider is refusing requests (its breaker is open) and there is no fallback: said at once, not after a wait.
    const br = run.kind !== 'repair' ? breakerStatus(cfg.ai || {}) : null;
    if (br && br.open && !br.fallback) { finish(run, 'error', { message: AI_UNAVAILABLE, code: 'ai-unavailable', detail: `The AI provider's circuit breaker is open (${br.reason || 'repeated failures'}); it is tried again in ${Math.ceil(br.retryAfterMs / 1000)} s.` }); return; }
    // A repair waits for the breaker instead (failing at once would use up one of its attempts, mark the change as
    // needing attention and alert the owners), giving its slot back meanwhile, for up to 10 minutes.
    if (run.kind === 'repair') {
      for (let waited = 0; ;) {
        const st = breakerStatus(cfg.ai || {});
        if (!st || !st.open || st.fallback) break;
        if (waited >= REPAIR_BREAKER_WAIT_MS || run.status === 'cancelled') return repairUnavailable(run, `the AI provider is unavailable (${st.reason || 'repeated failures'})`);
        const ms = Math.max(1000, Math.min(st.retryAfterMs, 30000, REPAIR_BREAKER_WAIT_MS - waited));
        await whileWaiting(run, new Promise((r) => { const tm = setTimeout(r, ms); tm.unref?.(); }));
        waited += ms;
      }
    }
    // the person's row, read once for this run (or passed in by the request that started it)
    const personRow = run.userRow || (await db.get('SELECT * FROM users WHERE project = ? AND id = ?', run.project, run.userId).catch(() => null));
    // Every limit is checked again when a queued request starts (startCheck).
    if (run.kind !== 'repair') {
      const spend = await startCheck(run, cfg, personRow || {}).catch((e) => { log.warn('[liquid] could not check the spend limits:', e.message); return { ok: true }; });
      if (!spend.ok) { finish(run, 'error', { message: spend.message, code: spend.code }); return; }
    }
    setStatus(run, 'running', run.kind === 'repair' ? 'Repairing your change' : 'Thinking');
    emit(run, 'step', { key: 'ctx', label: run.kind === 'repair' ? 'Looking at what changed in the app' : 'Reading this page', state: 'done' });
    emit(run, 'step', { key: 'think', label: 'Working out the change', state: 'now' });

    const existing = (await changes.listForUserSummary(run.project, run.userId)).filter((c) => c.id !== run.refineOf);
    let refining = null;
    if (run.refineOf) {
      const c = await changes.get(run.refineOf);
      if (c && (c.user_id === run.userId || run.user.owner)) {
        const v = await changes.versionOf(c.id, c.current_version || (await changes.latestVersionNumber(c.id)));
        const history = (await db.all("SELECT prompt FROM runs WHERE change_id = ? AND kind = 'generate' AND prompt != '' ORDER BY started_at", c.id)).map((r) => r.prompt).filter((p) => p !== run.prompt);
        if (v) refining = { id: c.id, title: c.title, version: v.version, routes: v.routes, css: v.css, js: v.js, anchors: v.anchors, checks: v.checks, server: v.server, history: [c.intent, ...history].filter(Boolean).slice(-6) };
      } else run.refineOf = null;
    }

    const serverFunctions = !!(cfg.functions && cfg.functions.enabled !== false);
    const deps = {
      existing,
      serverFunctions,
      getChangeCode: async (idOrTitle) => {
        const row = await db.get("SELECT * FROM changes WHERE project = ? AND user_id = ? AND (id = ? OR title = ?) AND status != 'draft'", run.project, run.userId, idOrTitle, idOrTitle);
        if (!row) return null;
        const v = await changes.versionOf(row.id, row.current_version);
        return { id: row.id, title: row.title, summary: row.summary, ...(v || {}) };
      },
      testFn: async ({ name, code, input }) => {
        const r = await functions.invoke({ project: run.project, userId: run.userId, changeId: run.changeId || null, name, code, input, dryRun: true, trigger: 'test' });
        return { ok: r.ok, result: r.result, error: r.error, logs: (r.logs || []).map((l) => `${l.level}: ${l.text}`), simulatedSideEffects: r.simulated, ms: r.ms };
      },
      submit: (input) => submit(run, input, cfg),
      ask: (question, options) => ask(run, question, options, cfg),
      cannot: (reason, request) => { run.outcome = { type: 'cannot', reason, request }; emit(run, 'cannot', { reason, request }); return 'Recorded and shown to the person. Stop now; no more tool calls.'; },
    };
    // The app's own read-only capabilities the owner marked agent: true become app_<name> tools, called as this person.
    if (functions.callAs) deps.appTools = capabilityTools((cfg.capabilities || []).filter((c) => c && c.agent && String(c.method || 'GET').toUpperCase() === 'GET'), (name, args) => functions.callAs(run.project, name, args, run.userId));
    // Data connectors this person may use (owners see more); the agent explores them as this person.
    if (data) {
      // the owner flag of the session that asked (it already applies owners.from), not the users row; a repair's is its reporter's
      const sessionOwner = run.kind === 'repair' ? !!run.repair.reporterOwner : !!(run.user && run.user.owner);
      // (the person as personOf describes them, from the row already read)
      const person = personRow ? { id: personRow.id, name: personRow.name || personRow.id, email: personRow.email || null, tenant: personRow.tenant || null, claims: pj(personRow.claims, null) } : await personOf(run.project, run.userId);
      const req = { user: person, owner: sessionOwner, changeId: run.changeId || null, dryRun: true, source: 'agent' };
      try {
        const avail = await data.available(run.project, req);
        deps.data = { connectors: avail.connectors.filter((c) => !c.error), all: avail.connectors, run: (name, op) => data.run(run.project, req, name, op) };
      } catch (e) { log.warn('[liquid] data connectors unavailable:', e.message); }
    }
    let tools = makeTools(run, deps);
    // What the page and the data show passes through the operator's redaction rules on its way to the model.
    const redactor = redactorFor ? redactorFor(run.project) : null;
    if (redactor && redactor.active) {
      tools = tools.map((t) => (PAGE_DATA_TOOLS.has(t.name) || t.name.startsWith('app_') ? { ...t, handler: async (a) => { const out = await t.handler(a); return typeof out === 'string' ? redactor.text(out) : redactor.deep(out); } } : t));
    } else tools = tools.map((t) => (t.name.startsWith('app_') ? { ...t, handler: async (a) => TOKENS_ONLY.text(String(await t.handler(a))) } : t)); // the app's answers lose tokens at least
    // The app's source is for owners by default (source.agentAccess: "owners" | "everyone" | "none"): it can hold
    // business logic and configuration that the people using the app should not read through the agent. What the
    // code tools return also passes through redaction (API keys and tokens at least).
    const access = (cfg.source && cfg.source.agentAccess) || 'owners';
    // (from the session, which applies owners.from: an owner outside those addresses reads as a plain person)
    const requesterIsOwner = run.kind === 'repair' ? !!run.repair.reporterOwner : !!(run.user && run.user.owner);
    const root = cfg.source && cfg.source.root && (access === 'everyone' || (access === 'owners' && requesterIsOwner)) ? cfg.source.root : null;
    if (root) {
      const codeRedactor = redactor && redactor.active ? redactor : TOKENS_ONLY;
      tools.splice(tools.length - 3, 0, ...codeTools(root, { blocked: [cfg.dataDir].filter(Boolean) }).map((t) => ({ ...t, handler: async (a) => codeRedactor.text(String(await t.handler(a))) })));
    }

    const owner = await instructionsFor(run, cfg, personRow);
    // systemParts: [stable, perRun] for providers that cache (the Claude engine caches the first part on its own, shared
    // by every run with the same tools and stable part); system: the whole text, for every other provider
    const systemParts = systemPromptParts({ allowHosts: (cfg.functions && cfg.functions.allowHosts) || [], serverCapabilities: cfg.capabilities || [], hasSource: !!root, serverFunctions, data: deps.data ? deps.data.all : [], instructions: owner.fixed, runInstructions: owner.perRun, name: brandName(cfg), appTools: (deps.appTools || []).map((t) => t.name) });
    const system = systemParts.filter(Boolean).join('\n\n');
    // Small models (local ones especially) get a page context sized to their context window.
    const budget = contextBudget(cfg.ai, system.length + toolSchemaChars(tools));
    if (budget.tooSmall) return finish(run, 'error', { message: personError('setup', run), detail: `This model's context window (${budget.contextTokens} tokens, from Context window in Settings → AI provider) is too small for Liquid's instructions and tools; it needs at least about ${budget.needTokens} tokens.` });
    if (budget.toolChars) {
      const n = budget.toolChars;
      tools = tools.map((t) => ({ ...t, handler: async (a) => { const out = await t.handler(a); const str = typeof out === 'string' ? out : JSON.stringify(out); return str.length > n ? `${cut(str, n)}\n… (cut at ${n} characters to fit the model's context; ask for less, e.g. a narrower selector or a line range)` : out; } }));
    }
    // The layout the change was built and tested at (recorded when it was first verified), for repairs and refinements
    // seen at another layout.
    let layout = null;
    const builtFor = run.repair ? run.repair.changeId || run.changeId : refining ? refining.id : null;
    const builtVersion = run.repair ? run.repair.version : refining ? refining.version : null;
    if (builtFor) { try { const raw = await db.kvGet(`layout:${builtFor}:${builtVersion != null ? builtVersion : ''}`); const v = pj(raw, raw); const at = typeof v === 'string' ? v : v && v.layout; if (at) layout = { builtAt: at }; } catch (_) {} }
    const prompt = userMessage({ prompt: run.prompt, context: run.context, user: { name: run.user.name, timezone: run.user.timezone }, existing, refining, repair: run.repair, budget, layout });

    let result; let steps = 0;
    const ai = resolveAi(cfg.ai);
    const provider = providerOf(run.project);
    for (let attempt = 0; ; attempt++) {
      result = await provider.run({
        system, systemParts, prompt, tools, model: ai.model, effort: cfg.ai.effort === 'none' ? undefined : cfg.ai.effort, maxTurns: cfg.ai.maxTurns, signal: run.abort.signal, historyChars: budget.historyChars, maxCostUsd: Number(cfg.ai.maxCostPerRequestUsd) > 0 ? Math.max(0.01, Number(cfg.ai.maxCostPerRequestUsd) - run.costUsd) : null,
        onStep: (s) => { steps++; emit(run, 'step', { key: `t${run.seq || 0}`, label: s.label, ...(s.labelKey ? { labelKey: s.labelKey, labelVars: s.labelVars } : {}), detail: s.detail, state: 'now' }); },
        onDebug: (d) => { if (process.env.LIQUID_DEBUG) log.error('[agent]', d); },
      });
      run.costUsd += result.costUsd || 0; run.turns += result.turns || 0;
      if (result.usage) { run.inputTokens = (run.inputTokens || 0) + (result.usage.input || 0); run.outputTokens = (run.outputTokens || 0) + (result.usage.output || 0); }
      if (run.reaped) { await saveCost(run); return; } // ended elsewhere meanwhile: only what it cost is recorded
      // Retry a busy or still-starting AI service once, but only before any work happened (nothing to repeat) and only
      // when the provider didn't already retry it: each retry of a slow reply repeats (and may pay for) all of it.
      const retryable = result.error && result.code !== 'ai-unavailable' && (result.transient ?? isTransient(result.error)) && !result.retried && !/timed? ?out|\b(504|524)\b/i.test(String(result.error)) && !steps && !run.proposal && !run.outcome && run.status !== 'cancelled';
      if (!retryable || attempt >= 1) break;
      log.warn(`[liquid] AI service error, retrying: ${String(result.error).slice(0, 160)}`);
      emit(run, 'step', { key: `retry${attempt}`, label: 'The AI service is busy, trying again', state: 'now' });
      await new Promise((r) => setTimeout(r, (attempt + 1) * 4000).unref?.());
      if (run.status === 'cancelled') return;
    }
    if (run.status === 'cancelled') return;
    if (result.error === 'cancelled') return finish(run, 'cancelled');

    if (run.kind === 'repair') return finishRepair(run, result);

    if (run.outcome && run.outcome.type === 'cannot') return finish(run, 'cannot');
    if (run.outcome && run.outcome.type === 'expired') return finish(run, 'expired');
    if (run.proposal) {
      const { id, version, change } = run.proposal;
      run.status = 'ready';
      emit(run, 'done', { status: 'ready', change: await changeForClient(run, id, version, change), summary: change.summary || cleanSummary(result.finalText), report: run.lastReport, verified: run.lastReport ? run.lastReport.ok : false, note: result.error ? `The agent stopped early (${result.error}); this is its last attempt.` : (run.lastReport && !run.lastReport.ok ? 'It did not pass every check. Look at the page before keeping it.' : undefined) });
      return;
    }
    // A plain reply (e.g. "you already have this", or an explanation) is an answer, not a failure.
    if (!result.error && result.finalText && String(result.finalText).trim()) {
      emit(run, 'answer', { text: String(result.finalText).trim().slice(0, 2000) });
      return finish(run, 'answered');
    }
    if (result.error && result.code === 'ai-unavailable') return finish(run, 'error', { message: AI_UNAVAILABLE, code: 'ai-unavailable', detail: String(result.error).slice(0, 600) });
    if (result.error) return finish(run, 'error', { message: personError(result.error, run), detail: String(result.error).slice(0, 600) });
    finish(run, 'error', { message: 'The agent finished without proposing a change. Try rephrasing the request.' });
  }
  const AI_UNAVAILABLE = 'Liquid\'s AI service is unavailable right now. Try again in a few minutes.';

  // What the person sees (owners also get the raw detail). A setup problem (no key, a bad key, no Claude Code) is
  // never hidden behind "ran into a problem": it isn't something trying again fixes.
  function personError(raw, run = null) {
    const s = String(raw);
    if (s === 'setup' || SETUP_ERROR.test(s)) return run && run.user && run.user.owner ? AI_NOT_SET_UP_OWNER : AI_NOT_SET_UP_OTHERS;
    if (/ran out of turns/i.test(s)) return 'This took more steps than allowed. Try a smaller or more specific request.';
    if (isTransient(s)) return 'Liquid’s AI service is busy right now. Try again in a minute.';
    return 'Liquid’s AI service ran into a problem. Try again, and tell the app’s owner if it keeps happening.';
  }

  function cleanSummary(text) {
    if (!text) return '';
    const t = String(text).replace(/\s+/g, ' ').trim();
    return t.length > 280 ? t.slice(0, 277) + '…' : t;
  }

  async function submit(run, input, cfg) {
    if (run.status === 'cancelled') return 'The person cancelled. Stop.';
    if (run.attempts >= 5) return 'You have used all 5 attempts. Stop now and summarise what still fails in one sentence.';
    let pageOrigin = null; try { pageOrigin = new URL(run.context.url).origin; } catch (_) {}
    // (liquidUrl: Liquid's own public address, which change code must never reach)
    const { change, errors, warnings } = validateChange(input, { allowServer: !!(cfg.functions && cfg.functions.enabled !== false), pageOrigin, allowHosts: (cfg.runtime && cfg.runtime.allowHosts) || [], liquidUrl: run.liquidUrl || cfg.publicUrl || null });
    if (errors.length) return `Rejected before testing (nothing was shown to the person):\n- ${errors.join('\n- ')}\nFix these and submit again.`;
    if (run.kind === 'repair' && run.repair.original) {
      // A repair fixes how a change fits the page; it never reaches more pages or gains new server code (the details
      // it works from come from a browser and may be anyone's).
      change.routes = run.repair.original.routes;
      change.server = run.repair.original.server;
    }
    if (!matchRoute(change.routes, new URL(run.context.url || 'http://x/')) && run.kind !== 'repair') {
      return `Rejected: routes ${JSON.stringify(change.routes)} do not include the current page (${new URL(run.context.url || 'http://x/').pathname}), so it cannot be previewed or tested. Include the current page.`;
    }
    run.attempts++;
    const reason = run.kind === 'repair' ? 'repaired after an app update' : run.refineOf ? 'refined' : 'created';
    const saved = await changes.saveProposal({ project: run.project, userId: run.repair ? run.repair.ownerId : run.userId, changeId: run.changeId || run.refineOf, change, reason, runId: run.id, intent: run.prompt, tenant: run.user.tenant || null });
    run.changeId = saved.id;
    run.proposal = { id: saved.id, version: saved.version, change };
    // the language the page was in when this version was built: reports of missing text from people using the app in
    // another language are a variant of the page, not a breakage (see health in app.js)
    if (run.context && typeof run.context.language === 'string' && run.context.language) await db.kvSet(`lang:${saved.id}:${saved.version}`, run.context.language.slice(0, 20)).catch(() => {});
    const proposalId = uid('prp_');
    const client = await changeForClient(run, saved.id, saved.version, change);

    let report;
    if (run.kind === 'repair') report = await verifyRepair(run, client, proposalId, cfg);
    else {
      emit(run, 'proposal', { proposalId, attempt: run.attempts, change: client });
      report = await whileWaiting(run, waitVerify(run, proposalId, cfg.ai.verifyTimeoutMs));
    }
    if (run.status === 'cancelled') return 'The person cancelled. Stop.';
    if (!report) {
      run.lastReport = null;
      return 'The person\'s browser did not report a test result in time (they may have closed or navigated away). The change is saved as a preview they can keep or undo. Finish now with one short sentence.';
    }
    // What checks read from the page (texts, js check values) is page content too: it passes through redaction
    // before it is stored or shown to the model.
    const rr = redactorFor ? redactorFor(run.project) : null;
    if (rr && rr.active) report = rr.deep(report);
    run.lastReport = report;
    await changes.setReport(saved.id, saved.version, report);
    if (report.offPage && run.kind !== 'repair') {
      return `The person navigated to ${report.route} before the preview, and this change does not run there, so it could not be tested. Do NOT widen the routes because of this. The change is saved as a preview they can keep or undo. Finish now with one short sentence.`;
    }
    const warn = warnings.length ? `\nLint warnings (fix if cheap): ${warnings.join('; ')}` : '';
    if (report.ok && run.kind === 'repair') await activateRepair(run);
    if (report.ok) return `PASSED in the person's browser:\n${formatReport(report)}${warn}\nDone: finish now with one short sentence for the person, and no more tool calls.`;
    return `FAILED in the person's browser (attempt ${run.attempts} of 5):\n${formatReport(report)}\nThe preview has been rolled back to your next submission. Investigate (inspect_page / find_elements) and submit a fixed version.`;
  }

  function waitVerify(run, proposalId, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { run.waiters.verify.delete(proposalId); resolve(null); }, timeoutMs || 60000);
      if (timer.unref) timer.unref();
      run.waiters.verify.set(proposalId, (report) => { clearTimeout(timer); run.waiters.verify.delete(proposalId); resolve(report); });
    });
  }

  async function ask(run, question, options, cfg) {
    if (run.kind === 'repair') return 'No one is available to answer during a repair. Make the most reasonable choice and continue.';
    run.status = 'waiting';
    emit(run, 'question', { question, options: options.slice(0, 4) });
    const answer = await whileWaiting(run, new Promise((resolve) => {
      const timer = setTimeout(() => { run.waiters.reply = null; resolve(null); }, cfg.ai.replyTimeoutMs || 15 * 60000);
      run.waiters.reply = (text) => { clearTimeout(timer); run.waiters.reply = null; resolve(text); };
    }));
    if (answer == null) { run.outcome = { type: 'expired' }; return 'The person did not answer. Stop now without a change.'; }
    run.status = 'running';
    emit(run, 'reply-ack', { text: answer });
    return `The person answered: ${answer}`;
  }

  // ---------- repair ----------
  async function verifyRepair(run, client, proposalId, cfg) {
    const ownerId = run.repair.ownerId;
    // Prefer a live test in the reporter's browser when they are online on a page the change applies to, but only when
    // the result can be trusted: it is their own change, or they are an owner. Anyone else's report could be made up.
    const trusted = run.repair.scope !== 'global' || run.repair.reporterOwner;
    if (trusted && await hasStream(run.project, run.repair.reporterId)) {
      pushUser(run.project, run.repair.reporterId, 'verify', { runId: run.id, change: { ...client, proposalId } });
      const r = await waitVerify(run, proposalId, 45000);
      if (r) return r;
    }
    // Otherwise check the anchors and selectors against the latest snapshot of the page.
    const dom = pageDom(run.context.snapshot);
    const anchors = (client.version.anchors || []).filter((a) => !a.route || matchRoute([a.route], new URL(run.context.url))).map((a) => ({ selector: a.selector, text: a.text, description: a.description, found: dom.count(a.selector, a.text) > 0 }));
    const selectors = Array.from(String(client.version.js || '').matchAll(/ctx\.(?:watch|\$\$?|ready|hide|table)\(\s*(['"`])([^'"`]+)\1/g)).map((m) => m[2]).filter((s) => !s.includes('${'));
    const missing = selectors.filter((s) => dom.count(s) === 0);
    // What the CSS styles is checked too, as warnings only: a snapshot leaves out hidden subtrees and some classes, and
    // CSS often targets states (an open menu) that aren't on screen, so a miss there is a hint for the agent, not a fail.
    const cssMissing = cssSelectors(client.version.css).filter((s) => !selectors.includes(s) && dom.count(s) === 0);
    const checks = [...missing.map((s) => ({ type: 'exists', selector: s, status: 'fail', detail: 'not in the latest snapshot of the page', description: 'selector used by the js' })),
      ...cssMissing.map((s) => ({ type: 'exists', selector: s, status: 'warn', detail: 'not in the latest snapshot of the page (it may only appear in some states)', description: 'selector used by the css' }))];
    return { ok: anchors.every((a) => a.found) && !missing.length, offline: true, anchors, checks, errors: [], route: new URL(run.context.url).pathname, applyMs: 0, note: 'Checked against the latest page snapshot (the person was offline).' };
  }

  // Swap the repaired version in as soon as it passes, so no browser ever re-applies the broken one.
  async function activateRepair(run) {
    if (run.repairActivated) return;
    const c = await changes.get(run.repair.changeId);
    if (!c || !run.proposal) return;
    run.repairActivated = true;
    const pc = cfgFor(run.project);
    // A repair waiting for an owner: remembered until an owner picks a version (no further paid repairs, and healthy
    // reports don't hide it); the current version keeps running meanwhile.
    const hold = async (why) => {
      run.repairHeld = true;
      await db.kvSet(`repair-held:${c.id}`, String(run.proposal.version));
      await changes.update(c.id, { status: 'needs-attention' });
      alert(run.project, 'repair-ready', { text: `${brandName(pc)} repaired “${c.title}” (for everyone) after the app changed. ${why}`, changeId: c.id }).catch(() => {});
      hook(run.project, 'repair.held', null, { ...c, current_version: run.proposal.version }, { version: run.proposal.version, reason: why });
      pushed(c);
    };
    // A change for everyone is only swapped automatically when an owner asked for the repair (or repair.applyGlobal is
    // "auto"); otherwise the repaired version waits for an owner.
    if (c.scope === 'global' && !run.repair.reporterOwner && pc.repair.applyGlobal !== 'auto') return hold(`Review version ${run.proposal.version} and use it from the dashboard.`);
    if (c.scope === 'global' && publish) {
      // what everyone gets changes: through publish, so with policy.everyone.approvals it waits for owners' approval
      const by = run.repair.requestedBy;
      const actor = by === 'admin token' ? { project: run.project, admin: true, tenant: c.tenant || null } : by ? { project: run.project, userId: by, tenant: c.tenant || null } : { project: run.project, system: true, tenant: c.tenant || null };
      const r = await publish(c, run.proposal.version, actor, { kind: 'version', activate: { status: 'active', resetAttempts: false }, reason: 'repair' });
      if (r.pending) return hold(`Version ${run.proposal.version} is waiting for ${r.approvalsNeeded} owner approval${r.approvalsNeeded === 1 ? '' : 's'} in the dashboard.`);
      hook(run.project, 'change.repaired', actor, await changes.get(c.id), { version: run.proposal.version });
      return;
    }
    await changes.activate(c.id, run.proposal.version, { status: 'active', resetAttempts: false });
    await functions.schedule(c.id);
    if (c.scope !== 'global') await functions.notify(run.project, c.user_id, { title: `Repaired “${c.title}”`, body: `The app changed and your change stopped fitting. ${brandName(pc)} rewrote it to work with the new version.`, source: brandName(pc), changeId: c.id });
    hook(run.project, 'change.repaired', null, await changes.get(c.id), { version: run.proposal.version });
    pushed(c);
  }

  // A repair the AI provider couldn't do (its breaker is open): no attempt is used and nobody is alerted; the change is
  // broken again (as before the repair started) and the next report of the breakage repairs it.
  const REPAIR_BREAKER_WAIT_MS = 10 * 60000;
  async function repairUnavailable(run, why) {
    const c = await changes.get(run.repair.changeId).catch(() => null);
    if (c) {
      if (run.proposal && run.proposal.version > (c.current_version || 0)) await changes.discard(c.id, run.proposal.version).catch(() => {});
      await db.run("UPDATE changes SET status = 'broken', repair_attempts = CASE WHEN COALESCE(repair_attempts, 0) > 0 THEN repair_attempts - 1 ELSE 0 END, updated_at = ? WHERE id = ? AND status = 'repairing'", now(), c.id).catch((e) => log.warn(`[liquid] could not reset the repair of ${c.id}: ${e.message}`));
      pushed(c);
    }
    run.error = `Not repaired: ${why}; it will be tried again (no attempt was used)`;
    finish(run, 'failed');
  }
  async function finishRepair(run, result) {
    if (result && result.code === 'ai-unavailable' && !(run.proposal && run.lastReport && run.lastReport.ok)) return repairUnavailable(run, 'the AI provider is unavailable');
    const c = await changes.get(run.repair.changeId);
    if (run.proposal && run.lastReport && run.lastReport.ok && c) {
      await activateRepair(run);
      finish(run, run.repairHeld ? 'ready' : 'repaired');
      return;
    }
    if (c) {
      if (run.proposal && run.proposal.version > (c.current_version || 0)) await changes.discard(c.id, run.proposal.version);
      const attempts = Math.max(1, c.repair_attempts || 0); // counted when the repair started
      const maxAttempts = cfgFor(run.project).repair.maxAttempts || 2;
      await changes.update(c.id, { repair_attempts: attempts, status: attempts >= maxAttempts ? 'needs-attention' : 'broken' });
      hook(run.project, 'change.broken', null, c, { status: attempts >= maxAttempts ? 'needs-attention' : 'broken', repairFailed: true, attempts });
      if (attempts >= maxAttempts) alert(run.project, 'repair-failed', { text: `${brandName(cfgFor(run.project))} could not repair “${c.title}” after the app changed (${attempts} attempts)`, changeId: c.id }).catch(() => {});
      if (attempts >= maxAttempts && c.scope === 'user') await functions.notify(run.project, c.user_id, { title: `“${c.title}” needs your attention`, body: 'The app changed and Liquid could not repair this change automatically. Open Changes and refine it, or turn it off.', source: brandName(cfgFor(run.project)), changeId: c.id });
      pushed(c);
    }
    run.error = result.error || 'repair did not pass';
    finish(run, 'failed');
  }

  // requestedBy: the owner (or 'admin token') who asked for this repair, when one did: they can't approve its result alone
  async function startRepair({ change, reporter, context, reason, details, reporterOwner = false, requestedBy = null, liquidUrl = null }) {
    const v = await changes.versionOf(change.id, change.current_version);
    const cfg = cfgFor(change.project);
    const user = { id: reporter.id, name: reporter.name, owner: true, timezone: reporter.timezone, tenant: change.tenant || null };
    // the run row exists before the change says "repairing", so cleanup never sees a repair without a run
    const run = await create({
      project: change.project, user, prompt: '', changeId: change.id, context, kind: 'repair', liquidUrl,
      repair: { changeId: change.id, ownerId: change.user_id, reporterId: reporter.id, reporterOwner: !!reporterOwner, requestedBy: requestedBy || null, scope: change.scope, title: change.title, intent: change.intent || change.summary, reason, details, version: v && v.version, model: resolveAi(cfg.ai).model, original: v ? { routes: v.routes, server: v.server } : null },
    });
    // every automatic repair counts, successful or not: a change that keeps breaking right after being repaired (it
    // works in one layout or language and not another) stops at repair.maxAttempts; a day of health resets the count
    await db.run("UPDATE changes SET status = 'repairing', repair_attempts = COALESCE(repair_attempts, 0) + 1, updated_at = ? WHERE id = ?", now(), change.id);
    return run;
  }

  // ---------- runs on other servers ----------
  // A browser's event stream may reach a different server than the one running its request. Events travel over the
  // cluster bus; a joining server first asks the owner to replay what it missed, so nothing is lost or duplicated.
  const sendTo = (r, ev) => { if (!ev || ev.id <= r.lastId) return; r.lastId = ev.id; r.heardAt = Date.now(); if (ev.type === 'status' && ev.data && ev.data.status !== 'queued') r.position = null; for (const s of r.streams) s.send(ev.type, ev.data, ev.id); };
  const endRemote = (id) => { const r = remote.get(id); if (!r) return; for (const s of r.streams) { s.send('end', {}); s.close(); } remote.delete(id); };
  function flush(id, events = []) {
    const r = remote.get(id); if (!r || !r.buffering) return;
    r.buffering = false; clearTimeout(r.timer);
    for (const ev of [...events, ...r.buffer].sort((a, b) => a.id - b.id)) sendTo(r, ev);
    r.buffer = [];
    if (r.ended) endRemote(id);
  }
  // A follower that hears nothing for 30 s (the owner's messages were lost while the database was away, or the owner
  // stopped), or whose bus just came back, asks again: the saved row first (ended: its events, then the end), else
  // the owner for a replay of what came after the last event it has.
  async function recheck(id) {
    const r = remote.get(id); if (!r || r.buffering || r.checking) return;
    r.checking = true; r.heardAt = Date.now();
    try {
      const rec = await db.get('SELECT status, events, error, finished_at FROM runs WHERE id = ?', id).catch(() => null);
      if (rec && DONE.has(rec.status)) { for (const ev of withInterruption(rec)) sendTo(r, ev); endRemote(id); return; }
      await ctl('replay', id, { after: r.lastId }).catch(() => {});
    } finally { r.checking = false; }
  }
  // Asking the owning server how a run is going (runs.remoteStatus): answers by nonce.
  const asked = new Map(); // nonce -> resolve
  if (cluster) {
    const followers = setInterval(() => { for (const [id, r] of remote) if (!r.buffering && Date.now() - (r.heardAt || 0) > 30000) recheck(id).catch(() => {}); }, 10000);
    followers.unref?.();
    cluster.on(':recovered', () => {
      for (const run of pendingWrites.values()) kick(run);
      for (const id of remote.keys()) recheck(id).catch(() => {});
    });
    cluster.on(':cleanup', () => cleanupPass());
    cluster.on('run-status', (m, meta) => { if (meta.local || m.to !== cluster.id) return; const done = asked.get(m.nonce); if (done) { asked.delete(m.nonce); done(m); } });
    cluster.on('run', (m, meta) => {
      if (meta.local) return;
      const r = remote.get(m.id); if (!r) return;
      if (m.end) { if (r.buffering) r.ended = true; else endRemote(m.id); return; }
      // a queued run's new place (not an event: no id, not buffered)
      if (m.position != null) { r.position = m.position; if (!r.buffering) for (const s of r.streams) s.send('status', { status: 'queued', label: 'Waiting for a free slot', position: m.position }); return; }
      if (r.buffering) r.buffer.push(m.ev); else sendTo(r, m.ev);
    });
    cluster.on('run-replay', (m, meta) => {
      if (meta.local || m.to !== cluster.id) return;
      const f = remote.get(m.id);
      if (f && !f.buffering) { for (const ev of (m.events || []).slice().sort((a, b) => a.id - b.id)) sendTo(f, ev); f.heardAt = Date.now(); } // (a later ask: what was missed)
      else flush(m.id, m.events || []);
      if (m.ended) { endRemote(m.id); return; }
      // the current place in the queue (the replayed event has the place it started at)
      const r = remote.get(m.id);
      if (r && m.position != null) { r.position = m.position; for (const s of r.streams) s.send('status', { status: 'queued', label: 'Waiting for a free slot', position: m.position }); }
    });
    cluster.on('run-ctl', async (m, meta) => {
      if (meta.local) return;
      const run = live.get(m.id);
      if (m.op === 'status') {
        if (m.from) await cluster.publish('run-status', { to: m.from, nonce: m.nonce, ...(run ? { status: run.status, events: run.events.filter((e) => e.id > (Number(m.after) || 0)), done: DONE.has(run.status) } : { missing: true }) });
        return;
      }
      if (!run) return;
      if (m.op === 'replay') {
        // a stream on that server follows this run: from now on its place in the queue is published too
        run.watchedElsewhere = true;
        await cluster.publish('run-replay', { id: run.id, to: m.from, events: run.events.filter((e) => e.id > (m.after || 0)), ended: TERMINAL.has(run.status) && run.status !== 'ready', ...(run.status === 'queued' && run.queuePosition != null ? { position: run.queuePosition } : {}) });
        return;
      }
      if (m.op === 'verify') api.verify(m.id, m.proposalId, m.report);
      else if (m.op === 'reply') api.reply(m.id, m.text);
      else if (m.op === 'cancel') await api.cancel(m.id);
      else if (m.op === 'kept') finish(run, 'kept');
      else if (m.op === 'discarded' && run.status !== 'kept') finish(run, 'discarded');
    });
  }
  const ctl = (op, id, extra = {}) => cluster.publish('run-ctl', { op, id, from: cluster.id, ...extra });

  // Each cleanup pass (cluster.js, every 30 s): writes waiting for the database are tried now; this server's own open
  // rows that nothing here runs any more end as interrupted (and ones that ended here are saved again); runs going
  // here that another server ended meanwhile stop.
  let cleaning = false;
  async function cleanupPass() {
    if (cleaning) return;
    cleaning = true;
    try {
      for (const run of pendingWrites.values()) kick(run);
      if (!cluster) return;
      const mine = await db.all("SELECT id, started_at FROM runs WHERE instance_id = ? AND status IN ('queued','running','waiting')", cluster.id);
      for (const r of mine) {
        if (pendingWrites.has(r.id) || starting.has(r.id)) continue;
        const run = live.get(r.id);
        if (run && !run.reaped && !TERMINAL.has(run.status)) continue; // still going
        if (run && !run.reaped) { persist(run); continue; }             // ended here; the row didn't hear: saved again
        if (Number(r.started_at) > now() - 15000) continue;            // being started this moment
        await db.run("UPDATE runs SET status = 'error', error = ?, finished_at = ? WHERE id = ? AND status IN ('queued','running','waiting')", INTERRUPTED, now(), r.id);
      }
      const going = Array.from(live.values()).filter((r) => !r.reaped && !r.finalized && !TERMINAL.has(r.status) && !starting.has(r.id));
      for (let i = 0; i < going.length; i += 200) {
        const part = going.slice(i, i + 200);
        for (const row of await db.all(`SELECT id, status, error FROM runs WHERE id IN (${part.map(() => '?').join(', ')})`, ...part.map((r) => r.id))) {
          if (DONE.has(row.status)) ended(live.get(row.id), row);
        }
      }
    } finally { cleaning = false; }
  }

  const api = {
    create, startRepair, live,
    get: (id) => live.get(id) || null,
    record: (id) => db.get('SELECT * FROM runs WHERE id = ?', id),
    async subscribe(id, stream, after = 0) {
      const run = live.get(id);
      if (!run) {
        const rec = await db.get('SELECT * FROM runs WHERE id = ?', id);
        if (!rec) return false;
        const saved = withInterruption(rec).filter((e) => e.id > after);
        if (!shared || (TERMINAL.has(rec.status) && rec.status !== 'ready') || !OPEN.concat('ready').includes(rec.status)) {
          for (const ev of saved) stream.send(ev.type, ev.data, ev.id);
          stream.send('end', {}); stream.close();
          return true;
        }
        let r = remote.get(id);
        if (!r) {
          r = { streams: new Set(), lastId: after, buffering: true, buffer: [], ended: false, timer: null, heardAt: Date.now() };
          remote.set(id, r);
          // if the owner doesn't answer (it stopped), fall back to what was saved
          r.timer = setTimeout(() => flush(id, saved), 3000); r.timer.unref?.();
          ctl('replay', id, { after }).catch(() => flush(id, saved));
        } else if (!r.buffering) { for (const ev of saved) if (ev.id > after) stream.send(ev.type, ev.data, ev.id); if (r.position != null) stream.send('status', { status: 'queued', label: 'Waiting for a free slot', position: r.position }); }
        r.streams.add(stream);
        stream.onclose = () => { r.streams.delete(stream); if (!r.streams.size && !r.buffering) remote.delete(id); };
        return true;
      }
      for (const ev of run.events.filter((e) => e.id > after)) stream.send(ev.type, ev.data, ev.id);
      if (TERMINAL.has(run.status) && run.status !== 'ready') { stream.send('end', {}); stream.close(); return true; }
      // still waiting: where it is in the queue now (the saved event has the place it started at)
      const told = run.queuedEvent && run.queuedEvent.id > after && run.queuedEvent.position === run.queuePosition;
      if (run.status === 'queued' && run.queuePosition != null && !told) stream.send('status', { status: 'queued', label: 'Waiting for a free slot', position: run.queuePosition });
      run.subscribers.add(stream);
      stream.onclose = () => run.subscribers.delete(stream);
      return true;
    },
    async verify(id, proposalId, report) {
      const run = live.get(id);
      if (!run) {
        if (!shared) return false;
        const rec = await db.get('SELECT status FROM runs WHERE id = ?', id);
        if (!rec || !OPEN.includes(rec.status)) return false;
        await ctl('verify', id, { proposalId, report });
        return true;
      }
      const w = proposalId ? run.waiters.verify.get(proposalId) : run.waiters.verify.values().next().value;
      if (!w) return false;
      // A repair is tested in whichever of the person's tabs shows a page it runs on: a tab elsewhere answering "could
      // not test it here" must not fail the repair, so keep waiting for one that can (or the timeout).
      if (report && report.offPage && run.kind === 'repair') return true;
      w(report || { ok: false, errors: [{ message: 'empty report' }] });
      return true;
    },
    async reply(id, text) {
      const run = live.get(id);
      if (!run) {
        if (!shared) return false;
        const rec = await db.get('SELECT status FROM runs WHERE id = ?', id);
        if (!rec || rec.status !== 'waiting') return false;
        await ctl('reply', id, { text: String(text).slice(0, 2000) });
        return true;
      }
      if (!run.waiters.reply) return false;
      run.waiters.reply(String(text).slice(0, 2000));
      return true;
    },
    async cancel(id) {
      const run = live.get(id);
      if (!run) {
        const rec = await db.get('SELECT status, instance_id FROM runs WHERE id = ?', id);
        if (!rec || TERMINAL.has(rec.status)) return false;
        // nothing runs it any more (its server stopped, or this one lost it): ended here and now
        const alive = !cluster ? false : rec.instance_id === cluster.id ? false : shared ? await cluster.ownerAlive(rec.instance_id) : false;
        if (alive === false) { await db.run("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status IN ('queued','running','waiting')", now(), id); return true; }
        await ctl('cancel', id);
        return true;
      }
      // Ended here already, its save maybe still waiting for the database: saved again now (a new request can follow).
      if (run.finalized || run.reaped) {
        if (pendingWrites.has(id) || run.flushing) { kick(run); await Promise.race([run.saving, new Promise((r) => { const tm = setTimeout(r, 5000); tm.unref?.(); })]).catch(() => {}); }
        return true;
      }
      run.status = 'cancelled';
      run.abort.abort();
      for (const w of run.waiters.verify.values()) w(null);
      if (run.waiters.reply) run.waiters.reply(null);
      if (run.proposal) { try { const c = await changes.get(run.proposal.id); if (c) await changes.discard(c.id, run.proposal.version); } catch (e) { log.warn(`[liquid] could not discard the preview of cancelled run ${id}: ${e.message}`); } }
      finish(run, 'cancelled');
      return true;
    },
    // How a run on another server is going, for /poll (the shape it answers): the owner is asked over the bus; a dead
    // owner's run is ended here (interrupted); an owner that doesn't answer in time leaves the saved row. null: no run.
    async remoteStatus(id, { after = 0, timeoutMs = 2500 } = {}) {
      const run = live.get(id);
      if (run) return { events: run.events.filter((e) => e.id > after), status: run.status, done: DONE.has(run.status), remote: false };
      const rec = await db.get('SELECT status, events, error, instance_id, finished_at FROM runs WHERE id = ?', id);
      if (!rec) return null;
      const fromRow = (r) => ({ events: withInterruption(r).filter((e) => e.id > after), status: r.status, done: DONE.has(r.status), remote: true });
      if (DONE.has(rec.status) || !cluster) return fromRow(rec);
      const alive = rec.instance_id === cluster.id ? !!live.get(id) : await cluster.ownerAlive(rec.instance_id);
      if (alive === false && OPEN.includes(rec.status)) {
        await db.run("UPDATE runs SET status = 'error', error = ?, finished_at = ? WHERE id = ? AND status IN ('queued','running','waiting')", INTERRUPTED, now(), id);
        return fromRow((await db.get('SELECT status, events, error, finished_at FROM runs WHERE id = ?', id)) || { ...rec, status: 'error' });
      }
      if (alive && shared && rec.instance_id !== cluster.id) {
        const nonce = uid('q_');
        const answer = await new Promise((resolve) => {
          const tm = setTimeout(() => { asked.delete(nonce); resolve(null); }, timeoutMs); // (short, and someone waits on it: not unref'd)
          asked.set(nonce, (m) => { clearTimeout(tm); resolve(m); });
          ctl('status', id, { after, nonce }).catch(() => { asked.delete(nonce); clearTimeout(tm); resolve(null); });
        });
        if (answer && !answer.missing) return { events: (answer.events || []).filter((e) => e.id > after), status: answer.status, done: !!answer.done, remote: true };
      }
      return fromRow(rec);
    },
    async markKept(id) { const run = live.get(id); if (run) return finish(run, 'kept'); await db.run("UPDATE runs SET status = 'kept', finished_at = ? WHERE id = ?", now(), id); if (shared) await ctl('kept', id); },
    // (never over a run that was kept: an Undo replayed late, after a Keep, changes nothing)
    async markDiscarded(id) { const run = live.get(id); if (run) return run.status === 'kept' ? undefined : finish(run, 'discarded'); await db.run("UPDATE runs SET status = 'discarded', finished_at = ? WHERE id = ? AND status != 'kept'", now(), id); if (shared) await ctl('discarded', id); },
    // In progress or waiting for keep/undo, on any server. A proposal nobody acted on stops counting after 15 minutes.
    // (A run that ended here while its row couldn't be written counts as what it is here, not what the row says.)
    async activeFor(project, userId) {
      const rows = await db.all("SELECT id, project, user_id, kind, status, change_id, prompt FROM runs WHERE project = ? AND user_id = ? AND ((kind = 'generate' AND status IN ('queued','running','waiting') AND started_at > ?) OR (kind = 'generate' AND status = 'ready' AND finished_at > ?)) ORDER BY started_at",
        project, userId, now() - 6 * 3600000, now() - 15 * 60000);
      const out = [];
      for (const r of rows) {
        const l = live.get(r.id);
        const status = l && l.status !== r.status && (TERMINAL.has(l.status) || l.reaped) ? l.status : r.status;
        if (DONE.has(status)) continue;
        const changeId = status === 'ready' && l ? l.changeId || r.change_id : r.change_id;
        out.push({ id: r.id, project: r.project, userId: r.user_id, kind: r.kind, status, changeId, prompt: r.prompt, proposalId: status === 'ready' ? changeId : null });
      }
      return out;
    },
    async spentToday(project, userId) { return ((await db.get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE project = ? AND user_id = ? AND started_at > ?', project, userId, now() - 86400000)) || {}).c || 0; },
    queued(project) { let n = 0; for (const r of queue) if (r.project === project) n++; return n; },
    async spentTodayGuests(project) { return ((await db.get("SELECT COALESCE(SUM(r.cost_usd), 0) AS c FROM runs r JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ? AND r.started_at > ? AND u.anonymous = 1", project, now() - 86400000)) || {}).c || 0; },
    async spentTodayProject(project) { return ((await db.get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE project = ? AND started_at > ?', project, now() - 86400000)) || {}).c || 0; },
    startRun, spendCheck, spendTotals, aiSetupProblem,
    stats() { let queuedBytes = 0; let n = 0; for (const r of queue) if (r.status === 'queued') { n++; queuedBytes += r.bytes || 0; } return { active, queued: n, queuedBytes, pendingWrites: pendingWrites.size }; },
    // On shutdown: stop every run here and record why, so nobody waits on a server that is gone.
    // Wait (up to ms) for running requests to finish; nothing new starts meanwhile.
    async drain(ms) {
      draining = true;
      const end = Date.now() + Math.max(0, Number(ms) || 0);
      // runs waiting on the person's answer could wait for minutes: they are stopped (and told why) rather than waited for
      while (Date.now() < end && Array.from(live.values()).some((r) => !TERMINAL.has(r.status) && r.status !== 'queued' && r.status !== 'waiting')) await new Promise((r) => setTimeout(r, 200));
    },
    async stopAll(reason = 'Interrupted: the Liquid server is restarting') {
      draining = true;
      for (const run of live.values()) {
        if (TERMINAL.has(run.status)) continue;
        run.status = 'cancelled'; run.abort.abort();
        for (const w of run.waiters.verify.values()) w(null);
        if (run.waiters.reply) run.waiters.reply(null);
        finish(run, 'error', { message: 'The Liquid server restarted while working on this. Try again.', detail: reason });
      }
      queue.length = 0;
      // the last writes, a few seconds at most (a database that is away doesn't hold up the shutdown)
      await Promise.race([Promise.all(Array.from(live.values()).map((r) => { kick(r); return r.saving; }).filter(Boolean)), new Promise((r) => { const tm = setTimeout(r, 5000); tm.unref?.(); })]);
      unshareBreakers();
    },
  };
  return api;
}
