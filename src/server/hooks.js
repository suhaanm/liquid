// Lifecycle webhooks for integrations (audit pipelines, chat, ticketing), configured per project:
//   "hooks": [ { "id": "siem", "url": "https://…", "secret": "env:HOOK_SECRET", "events": ["change.kept", "change.global"] } ]
// Each event is written to the hook_outbox table first and sent from there, so a request never waits on a receiver,
// and a receiver that is down gets it later (retried with backoff for about a day). With several servers exactly one
// sends each delivery (db.claim per attempt, then a lock on the row). Unlike alerts there is no de-duplication: every
// event is delivered.
// Order: strictly first in, first out per receiver. A delivery that fails holds that receiver's later ones back until it
// succeeds or is given up on (then the next one goes); receivers never wait for each other.
// Body: { id, seq, event, at, project, tenant, actor, change: { id, title, scope, version }, data, text }. id names the
// event (the same on every retry and redelivery: receivers de-duplicate by it); seq counts the project's events (1, 2, 3…,
// across servers; a gap means a receiver didn't subscribe to that event, or it was dropped). Signed like Liquid's other
// webhooks when a secret is set: X-Liquid-Timestamp, X-Liquid-Signature = HMAC-SHA256 of "<timestamp>.<body>" (hex).
import crypto from 'node:crypto';
import { uid, now, pj } from './db.js';
import { resolveRef } from './identity.js';
import { brandName } from './policy.js';

export const HOOK_EVENTS = ['change.kept', 'change.global', 'change.updated', 'change.deleted', 'change.repaired', 'change.broken', 'repair.held',
  'change.approval_requested', 'change.approved', 'change.rejected', 'change.rollout', 'change.suggested', 'request.created',
  'person.deprovisioned', 'person.erased', 'project.paused', 'project.resumed', 'audit'];
// Names a hook's events may list: the events above, and "audit.*" or "audit.<action>" (audit entries of one action).
// "audit" is opt-in: a hook without an events list gets every event except it. ("ping", from POST /v1/admin/hooks/test,
// always goes to the hooks asked for.)
export const isHookEvent = (e) => HOOK_EVENTS.includes(e) || e === 'audit.*' || /^audit\.[A-Za-z][\w.-]{0,80}$/.test(String(e));
const wants = (h, event, data) => {
  const ev = Array.isArray(h.events) && h.events.length ? h.events : null;
  if (event === 'audit') return !!ev && ev.some((e) => e === 'audit' || e === 'audit.*' || e === `audit.${data && data.action}`);
  return !ev || ev.includes(event);
};
// A receiver that keeps timing out is left alone for a while (its events stay queued): one slow or hung endpoint must
// not take the delivery time of the others.
const BREAKER_TIMEOUTS = 5; const BREAKER_MS = 5 * 60000;
// A receiver that fails is tried again after 10 s, 1 min, 5 min, 30 min, 2 h, 6 h, then every 12 h (its failures in a
// row count, not one delivery's: the backoff is the receiver's). A delivery older than the retry window (their sum,
// about 20.6 h) whose attempt fails is given up on, together with every other delivery of that receiver older than the
// window. A receiver keeps at most LIQUID_HOOK_BACKLOG (10000) waiting deliveries and none older than
// LIQUID_HOOK_MAX_AGE_DAYS (30): beyond that the oldest are dropped (status "dropped", with the reason).
const BACKOFF = [10e3, 60e3, 5 * 60e3, 30 * 60e3, 2 * 3600e3, 6 * 3600e3, 12 * 3600e3];
const WINDOW_MS = BACKOFF.reduce((x, y) => x + y, 0);
const backlogMax = () => Math.max(1, Number(process.env.LIQUID_HOOK_BACKLOG) || 10000);
const maxAgeMs = () => Math.max(1, Number(process.env.LIQUID_HOOK_MAX_AGE_DAYS) || 30) * 86400000;
// Queue order: a delivery's id starts with "hq_" and its event's seq (13 digits), so within a receiver the ids sort in
// seq order whatever the servers' clocks; deliveries queued by servers before this (other ids) go first, by time.
const QUEUE_ORDER = "CASE WHEN substr(id, 1, 3) = 'hq_' THEN 1 ELSE 0 END, CASE WHEN substr(id, 1, 3) = 'hq_' THEN 0 ELSE created_at END, id";
const sha16 = (v) => crypto.createHash('sha1').update(String(v)).digest('hex').slice(0, 16);
// How a delivery names its hook (the hook_outbox.hook column):
// - "id:<id>" when the hook has an id: deliveries queued for it survive a change of its URL;
// - else "u:<hash of the resolved URL>" (hashed: a URL can carry a secret), so "env:HOOK_URL" and the same URL written out
//   are one receiver;
// - round 6 and older servers: the hash of the url text as configured (hookKey). Deliveries under any of a hook's keys
//   are its; while an older server runs, new deliveries are queued under that key so the older server can send them.
export const hookKey = (h) => sha16(h && h.url);
export function hookKeys(h) {
  const keys = [];
  if (h && h.id) keys.push(`id:${h.id}`);
  let url = null; try { url = resolveRef(h && h.url); } catch (_) {}
  if (url) keys.push(`u:${sha16(url)}`);
  keys.push(hookKey(h));
  return [...new Set(keys)];
}
// What the API calls a hook: its id, else its url reference ("env:…") or the URL's origin (the path may be a secret).
export function hookLabel(h) {
  if (h.id) return h.id;
  if (/^(env|file):/.test(String(h.url))) return String(h.url);
  try { const x = new URL(h.url); return x.origin + (x.pathname.length > 1 || x.search ? '/…' : ''); } catch (_) { return 'hook'; }
}

const TEXT = {
  'change.kept': (c, by) => `${by} kept “${c}”`,
  'change.global': (c, by) => `${by} applied “${c}” for everyone`,
  'change.updated': (c, by) => `${by} updated “${c}”`,
  'change.deleted': (c, by) => `${by} deleted “${c}”`,
  'change.repaired': (c) => `“${c}” was repaired after the app changed`,
  'change.broken': (c) => `“${c}” stopped fitting the app`,
  'repair.held': (c) => `A repair of “${c}” (for everyone) is waiting for an owner`,
  'change.approval_requested': (c, by) => `${by} asked to apply “${c}” for everyone; it needs approval`,
  'change.approved': (c, by) => `${by} approved “${c}” for everyone`,
  'change.rejected': (c, by) => `${by} rejected “${c}” for everyone`,
  'change.rollout': (c, by) => `${by} changed who gets “${c}”`,
  'change.suggested': (c, by) => `${by} suggested an improvement to “${c}”`,
  'request.created': (c, by, d) => `${by} sent a request to the developers: “${String(d.text || '').slice(0, 140)}”`,
  'person.deprovisioned': (c, by, d) => `${by} deprovisioned ${d.person || 'someone'}`,
  'person.erased': (c, by, d) => `${by} erased ${d.person || 'someone'}'s data`,
  'project.paused': (c, by) => `${by} paused Liquid`,
  'project.resumed': (c, by) => `${by} resumed Liquid`,
  ping: () => 'Test delivery: this hook is set up',
};

// enabled: false when no hook is configured anywhere (then nothing polls the outbox)
// legacyKeys: async () => true while a server older than round 7 shares the database (deliveries are then queued under
// the key it knows)
export function createHooks({ db, cfgFor, cluster = null, log = console, fetchImpl = (...a) => fetch(...a), enabled = true, timeoutMs = 10000, legacyKeys = async () => false }) {
  let running = false; let again = false;
  const breakers = new Map(); // receiver -> { timeouts, openUntil }
  const configured = (project) => { const pc = cfgFor(project); return pc && Array.isArray(pc.hooks) ? pc.hooks.filter((h) => h && h.url) : []; };
  // a hook's keys, resolved at most once a minute (file: references read a file)
  const keyCache = new WeakMap();
  const keysOf = (h) => { const c = keyCache.get(h); if (c && Date.now() - c.at < 60000) return c.keys; const keys = hookKeys(h); keyCache.set(h, { keys, at: Date.now() }); return keys; };
  const hookFor = (project, key) => configured(project).find((h) => keysOf(h).includes(key)) || null;
  const receiver = (project, h) => `${project}\u0000${keysOf(h)[0]}`;
  const textOf = (project, event, ch, actor, data) => `${brandName(cfgFor(project))} · ${project}: ${(TEXT[event] || ((c) => `${event} ${c || ''}`))(ch ? ch.title : '', actor || 'Liquid', data || {})}`;
  const isPg = db.dialect === 'postgres';

  // Queue an event for every hook that wants it. Never throws; callers don't wait for the send.
  // The project's sequence number and the rows are written in one transaction (the counter's row is locked), so seq,
  // `at` and the queue order agree, also across servers.
  async function emit(project, event, { actor = null, tenant = null, change = null, data = {} } = {}) {
    try {
      const targets = configured(project).filter((h) => wants(h, event, data));
      if (!targets.length) return 0;
      const ch = change ? { id: change.id, title: change.title, scope: change.scope, version: change.version ?? change.current_version ?? null } : null;
      const text = textOf(project, event, ch, actor, data);
      const legacy = await legacyKeys().catch(() => false);
      const counter = `hook-seq:${project}`;
      await db.tx(async (q) => {
        await q.run("INSERT INTO kv (key, value) VALUES (?, '{\"seq\":0,\"at\":0}') ON CONFLICT (key) DO NOTHING", counter);
        const prev = pj((await q.get(`SELECT value FROM kv WHERE key = ?${isPg ? ' FOR UPDATE' : ''}`, counter) || {}).value, null) || {};
        const seq = (Number(prev.seq) || 0) + 1;
        const at = Math.max(now(), Number(prev.at) || 0); // never before the event ahead of it (clocks of servers differ)
        await q.run('UPDATE kv SET value = ? WHERE key = ?', JSON.stringify({ seq, at }), counter);
        const body = JSON.stringify({ id: uid('evt_'), seq, event, at, project, tenant: tenant || null, actor: actor || null, change: ch, data: data || {}, text });
        // (the row id starts with the sequence number: that is the queue's order; created_at and next_at are this
        // server's clock, so another server's clock being ahead never delays a delivery)
        const rowId = (i) => `hq_${String(seq).padStart(13, '0')}${i.toString(36)}${uid().slice(0, 6)}`;
        const t = now();
        for (let i = 0; i < targets.length; i++) await q.run("INSERT INTO hook_outbox (id, project, hook, event, body, status, attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)", rowId(i), project, legacy ? hookKey(targets[i]) : keysOf(targets[i])[0], event, body, t, t);
      });
      setImmediate(() => { deliverDue().catch(() => {}); });
      return targets.length;
    } catch (e) { log.warn(`[liquid] could not queue the ${event} hook: ${e.message}`); return 0; }
  }

  // One POST to a hook. { error, timedOut, status }
  async function post(h, body, { event, delivery }) {
    let error = null; let timedOut = false; let status = null;
    try {
      const url = resolveRef(h.url); const secret = resolveRef(h.secret);
      if (!url) throw new Error(`the hook's url (${String(h.url).slice(0, 60)}) is empty`);
      const ts = Date.now();
      const headers = { 'Content-Type': 'application/json', 'User-Agent': 'Liquid-Hooks', 'X-Liquid-Event': event, 'X-Liquid-Delivery': delivery, ...(secret ? { 'X-Liquid-Timestamp': String(ts), 'X-Liquid-Signature': crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex') } : {}) };
      const res = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      status = res.status;
      try { await res.body?.cancel(); } catch (_) {}
      if (!res.ok) error = `answered ${res.status}`;
    } catch (e) { timedOut = !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError')); error = timedOut ? `no answer within ${timeoutMs / 1000} s` : (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || String(e); }
    return { error, timedOut, status };
  }

  // One attempt at the delivery at the head of a receiver's queue:
  // 'next' (delivered, or given up on: the next one may go), 'retry' (failed, rescheduled: the receiver waits), 'busy'
  // (another server has it).
  // A receiver's failures in a row (kv hook-recv:<project>:<key>: { fails, at, error }, shared by the servers).
  const recvKey = (project, h) => `hook-recv:${project}:${keysOf(h)[0]}`;
  const failing = new Set(); // receivers this server saw fail (their streak is cleared on the next success)
  const scrubErased = async (where, ...args) => {
    for (const r of await db.all(`SELECT id, body FROM hook_outbox WHERE event = 'person.erased' AND ${where} LIMIT 1000`, ...args)) {
      const b = pj(r.body, {}) || {};
      if (b.data && b.data.person && b.data.person !== 'erased') await db.run('UPDATE hook_outbox SET body = ? WHERE id = ?', JSON.stringify({ ...b, data: { ...b.data, person: 'erased' }, text: String(b.text || '').split(String(b.data.person)).join('erased') }), r.id);
    }
  };
  async function send(row, h, rk) {
    if (!(await db.claim(`hook:${row.id}:${row.attempts}:${row.next_at}`, cluster ? cluster.id : null))) return 'busy';
    const locked = await db.run("UPDATE hook_outbox SET status = 'sending', locked_at = ? WHERE id = ? AND status = 'pending' AND attempts = ?", now(), row.id, row.attempts);
    if (locked.changes !== 1) return 'busy';
    const { error, timedOut } = await post(h, row.body, { event: row.event, delivery: row.id });
    // the circuit breaker counts timeouts in a row per receiver
    const br = breakers.get(rk) || { timeouts: 0, openUntil: 0 };
    if (timedOut) { br.timeouts++; if (br.timeouts >= BREAKER_TIMEOUTS) { br.openUntil = Date.now() + BREAKER_MS; br.timeouts = 0; log.warn(`[liquid] a hook receiver timed out ${BREAKER_TIMEOUTS} times in a row; its events wait ${BREAKER_MS / 60000} minutes`); } } else br.timeouts = 0;
    breakers.set(rk, br);
    // the erased person's id is in person.erased for the receiver to erase it too; once delivered (or given up on),
    // it isn't kept
    const forget = async () => { if (row.event !== 'person.erased') return; const b = pj(row.body, {}) || {}; if (b.data && b.data.person && b.data.person !== 'erased') await db.run('UPDATE hook_outbox SET body = ? WHERE id = ?', JSON.stringify({ ...b, data: { ...b.data, person: 'erased' }, text: String(b.text || '').split(String(b.data.person)).join('erased') }), row.id); };
    const rkey = recvKey(row.project, h);
    if (!error) {
      await db.run("UPDATE hook_outbox SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ?", now(), row.id);
      await forget();
      // back after failing: its streak is over, and the deliveries that waited for its next try may go now
      if (row.attempts > 0 || failing.has(rk)) {
        failing.delete(rk); await db.run('DELETE FROM kv WHERE key = ?', rkey);
        const keys = keysOf(h); await db.run(`UPDATE hook_outbox SET next_at = ? WHERE project = ? AND hook IN (${keys.map(() => '?').join(', ')}) AND status = 'pending' AND next_at > ?`, now(), row.project, ...keys, now());
      }
      return 'next';
    }
    // the receiver's backoff: its failures in a row (a streak older than the window has run out)
    const t = now(); const msg = String(error).slice(0, 500);
    const prev = pj(await db.kvGet(rkey), null);
    const fails = Math.max(prev && t - Number(prev.at) < WINDOW_MS ? Number(prev.fails) || 0 : 0, row.attempts || 0) + 1;
    const retryAt = t + BACKOFF[Math.min(fails, BACKOFF.length) - 1];
    failing.add(rk);
    await db.kvSet(rkey, JSON.stringify({ fails, at: t, error: msg }));
    const keys = keysOf(h); const inKeys = `hook IN (${keys.map(() => '?').join(', ')})`;
    const attempts = (row.attempts || 0) + 1;
    if (t - Number(row.created_at) > WINDOW_MS || attempts > BACKOFF.length) {
      // older than the retry window: given up on, with every delivery of this receiver that is older than it too
      await db.run('UPDATE hook_outbox SET status = ?, attempts = ?, next_at = NULL, last_error = ? WHERE id = ?', 'failed', attempts, msg, row.id);
      const old = await db.run(`UPDATE hook_outbox SET status = 'failed', next_at = NULL, last_error = ? WHERE project = ? AND ${inKeys} AND status = 'pending' AND created_at < ?`, `given up: the receiver kept failing for longer than the retry window (${msg})`.slice(0, 500), row.project, ...keys, t - WINDOW_MS);
      log.warn(`[liquid] gave up on ${1 + (old.changes || 0)} hook deliver${old.changes ? 'ies' : 'y'} to a receiver failing for longer than the retry window (${msg})`);
      await forget(); if (old.changes) await scrubErased(`status = 'failed' AND project = ? AND ${inKeys}`, row.project, ...keys);
    } else await db.run('UPDATE hook_outbox SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ?', 'pending', attempts, retryAt, msg, row.id);
    // the receiver rests until its next try: the deliveries behind wait for it too
    await db.run(`UPDATE hook_outbox SET next_at = ? WHERE project = ? AND ${inKeys} AND status = 'pending' AND next_at < ?`, retryAt, row.project, ...keys, retryAt);
    return 'retry';
  }

  // The oldest delivery of a receiver that isn't finished (pending or being sent): the only one that may go.
  const headOf = (project, keys) => db.get(`SELECT id, project, hook, event, body, attempts, next_at, status, created_at FROM hook_outbox WHERE project = ? AND hook IN (${keys.map(() => '?').join(', ')}) AND status IN ('pending', 'sending') ORDER BY ${QUEUE_ORDER} LIMIT 1`, project, ...keys);

  // One worker per receiver: it sends the head of the queue while the head is due, one after another.
  const workers = new Map(); // receiver -> promise
  const poked = new Set(); // receivers asked for while their worker ran: one more pass when it ends
  const breakerOpen = (rk) => (breakers.get(rk) || {}).openUntil > Date.now();
  async function drain(project, h, rk) {
    const keys = keysOf(h);
    for (let n = 0; n < 500; n++) {
      if (breakerOpen(rk)) return;
      const row = await headOf(project, keys);
      if (!row || row.status !== 'pending' || Number(row.next_at) > now()) return;
      if ((await send(row, h, rk)) !== 'next') return;
      await db.pause?.();
    }
    poked.add(rk); // a long queue: the rest in another pass
  }
  // One pass: every receiver with something due and no worker (and not resting after timeouts) gets one. No loop here:
  // a worker that was asked for again while it ran asks for another pass when it ends, and the 5-second tick covers the
  // rest. { wait: true } waits for the workers (tests, shutdown).
  async function deliverDue({ wait = false } = {}) {
    if (running) { again = true; if (wait) await Promise.all(workers.values()); return; }
    running = true;
    try {
      // a server that stopped in the middle of a send: that attempt counts, and the delivery goes back in the queue
      await db.run("UPDATE hook_outbox SET status = 'pending', attempts = attempts + 1, next_at = ? WHERE status = 'sending' AND locked_at < ?", now(), now() - 120000);
      if (Date.now() - sweptAt > 600000) { sweptAt = Date.now(); await sweepBacklog().catch((e) => log.warn(`[liquid] hook backlog sweep failed: ${e.message}`)); }
      const due = await db.all("SELECT project, hook FROM hook_outbox WHERE status = 'pending' AND next_at <= ? GROUP BY project, hook LIMIT 500", now());
      const seen = new Set();
      for (const { project, hook: key } of due) {
        const h = hookFor(project, key);
        if (!h) { await db.run("UPDATE hook_outbox SET status = 'dropped', last_error = 'the hook is no longer configured' WHERE project = ? AND hook = ? AND status = 'pending'", project, key); continue; }
        const rk = receiver(project, h);
        if (seen.has(rk)) continue; seen.add(rk);
        if (workers.has(rk)) { poked.add(rk); continue; }
        if (breakerOpen(rk)) continue;
        const w = drain(project, h, rk).catch((e) => { log.warn(`[liquid] hook delivery failed: ${e.message}`); })
          .finally(() => { workers.delete(rk); if (poked.delete(rk) && !breakerOpen(rk)) setImmediate(() => { deliverDue().catch(() => {}); }); });
        workers.set(rk, w);
      }
    } finally { running = false; }
    // asked again while this pass ran: one more, after the event loop had a turn
    if (again) { again = false; setImmediate(() => { deliverDue().catch(() => {}); }); }
    if (wait) await Promise.all(workers.values());
  }
  if (cluster && enabled) cluster.every(5000, deliverDue, 'hook delivery');

  // The backlog limits (every 10 minutes, one server at a time): deliveries waiting longer than the age limit, and the
  // oldest beyond the count limit of a receiver, are dropped.
  let sweptAt = 0;
  const BACKLOG = backlogMax(); const MAX_AGE = maxAgeMs(); // (read at start)
  async function sweepBacklog() {
    if (!(await db.claim(`hook-sweep:${Math.floor(Date.now() / 600000)}`, cluster ? cluster.id : null))) return 0;
    const t = now(); let n = 0;
    // A dropped head doesn't end the receiver's rest: the deliveries behind it keep waiting for its next try.
    const carry = new Map(); // `${project}\0${hook}` -> latest next try among the dropped
    const keep = (project, hook, at) => { const k = `${project}\0${hook}`; if (Number(at) > t && Number(at) > (carry.get(k) || 0)) carry.set(k, Number(at)); };
    for (const r of await db.all("SELECT project, hook, MAX(next_at) AS m FROM hook_outbox WHERE status = 'pending' AND created_at < ? GROUP BY project, hook", t - MAX_AGE)) keep(r.project, r.hook, r.m);
    n += (await db.run("UPDATE hook_outbox SET status = 'dropped', next_at = NULL, last_error = ? WHERE status = 'pending' AND created_at < ?", `dropped: waited longer than ${Math.round(MAX_AGE / 86400000)} days`, t - MAX_AGE)).changes || 0;
    const cap = BACKLOG;
    for (const g of await db.all('SELECT project, hook, COUNT(*) AS n FROM hook_outbox WHERE status = \'pending\' GROUP BY project, hook HAVING COUNT(*) > ?', cap)) {
      // (the newest `cap` stay: the ones ahead of them in the queue go)
      const rows = await db.all(`SELECT id, next_at FROM hook_outbox WHERE project = ? AND hook = ? AND status = 'pending' ORDER BY ${QUEUE_ORDER} LIMIT ?`, g.project, g.hook, Number(g.n) - cap);
      for (const r of rows) keep(g.project, g.hook, r.next_at);
      for (let i = 0; i < rows.length; i += 500) { const part = rows.slice(i, i + 500).map((r) => r.id); n += (await db.run(`UPDATE hook_outbox SET status = 'dropped', next_at = NULL, last_error = ? WHERE status = 'pending' AND id IN (${part.map(() => '?').join(', ')})`, `dropped: the receiver's backlog passed ${cap}`, ...part)).changes || 0; }
    }
    for (const [k, at] of carry) { const [project, hook] = k.split('\0'); await db.run("UPDATE hook_outbox SET next_at = ? WHERE project = ? AND hook = ? AND status = 'pending' AND next_at < ?", at, project, hook, at); }
    if (n) { log.warn(`[liquid] dropped ${n} hook deliveries over the backlog limits`); await scrubErased("status = 'dropped'"); }
    return n;
  }

  // The API's view of a delivery.
  const shape = (r) => {
    const h = hookFor(r.project, r.hook); const b = pj(r.body, {}) || {};
    return { id: r.id, hook: h ? hookLabel(h) : String(r.hook).startsWith('id:') ? String(r.hook).slice(3) : null, event: r.event, status: r.status, attempts: Number(r.attempts || 0), error: r.last_error || null, createdAt: Number(r.created_at), sentAt: r.sent_at == null ? null : Number(r.sent_at), nextAt: r.status === 'pending' && r.next_at != null ? Number(r.next_at) : null, eventId: b.id || null, seq: b.seq ?? null };
  };
  // For the dashboard and tests: the most recent deliveries of a project.
  async function recent(project, limit = 50) {
    return (await db.all('SELECT id, project, hook, event, status, attempts, last_error, created_at, sent_at, next_at, body FROM hook_outbox WHERE project = ? ORDER BY created_at DESC, id DESC LIMIT ?', project, Math.min(1000, limit))).map(shape);
  }

  // POST /v1/admin/hooks/test: a "ping" to the project's hooks (or the one named by id, url reference or label), sent at
  // once, outside the queue (a receiver held back by a failing delivery can still be tested). null: no such hook.
  async function ping(project, which = null) {
    const list = configured(project).filter((h) => which == null || h.id === which || h.url === which || hookLabel(h) === which);
    if (which != null && !list.length) return null;
    return Promise.all(list.map(async (h) => {
      const at = now();
      const body = JSON.stringify({ id: uid('evt_'), seq: null, event: 'ping', at, project, tenant: null, actor: null, change: null, data: {}, text: textOf(project, 'ping', null, null, {}) });
      const t0 = Date.now(); const r = await post(h, body, { event: 'ping', delivery: uid('hk_') });
      return { hook: hookLabel(h), ok: !r.error, status: r.status, error: r.error, ms: Date.now() - t0 };
    }));
  }
  // POST /v1/admin/hooks/redeliver: deliveries back in the queue, with their original event id and place (they go
  // before newer ones to the same receiver). ids (finished deliveries: sent, failed, dropped), or every one with
  // status "failed" or "dropped" (since: created at or after, ms). At most 1000 at a time.
  async function redeliver(project, { ids = null, status = null, since = null } = {}) {
    const where = ['project = ?', "status IN ('sent', 'failed', 'dropped')"]; const args = [project];
    if (ids) { where.push(`id IN (${ids.map(() => '?').join(', ')})`); args.push(...ids); }
    else { where.push('status = ?'); args.push(status); if (since != null) { where.push('created_at >= ?'); args.push(since); } }
    const rows = await db.all(`SELECT id FROM hook_outbox WHERE ${where.join(' AND ')} ORDER BY created_at, id LIMIT 1000`, ...args);
    const t = now(); let n = 0;
    for (const r of rows) n += (await db.run("UPDATE hook_outbox SET status = 'pending', attempts = 0, next_at = ?, last_error = NULL, sent_at = NULL, locked_at = NULL WHERE id = ? AND status IN ('sent', 'failed', 'dropped')", t, r.id)).changes;
    if (n) setImmediate(() => { deliverDue().catch(() => {}); });
    return { redelivered: n, ids: rows.map((r) => r.id) };
  }
  // GET /v1/admin/hooks: each receiver's backlog and state
  async function receivers(project) {
    const counts = await db.all("SELECT hook, COUNT(*) AS n, MIN(created_at) AS oldest, MIN(next_at) AS next FROM hook_outbox WHERE project = ? AND status IN ('pending', 'sending') GROUP BY hook", project);
    const out = [];
    for (const h of configured(project)) {
      const keys = keysOf(h); const mine = counts.filter((c) => keys.includes(c.hook));
      const streak = pj(await db.kvGet(recvKey(project, h)), null);
      const oldest = mine.length ? Math.min(...mine.map((c) => Number(c.oldest))) : null; const next = mine.length ? Math.min(...mine.map((c) => Number(c.next) || Infinity)) : null;
      out.push({ hook: hookLabel(h), pending: mine.reduce((x, c) => x + Number(c.n), 0), oldestAt: oldest, nextAt: next === Infinity ? null : next, failing: !!(streak && streak.fails), fails: streak ? Number(streak.fails) || 0 : 0, lastError: streak ? streak.error || null : null, resting: breakerOpen(receiver(project, h)) });
    }
    return out;
  }
  // the queue keys a label (id, url reference or label) stands for (an unknown one: as an id, for deliveries of a hook
  // no longer configured)
  const keysForLabel = (project, label) => { const hs = configured(project).filter((h) => h.id === label || h.url === label || hookLabel(h) === label); return hs.length ? [...new Set(hs.flatMap(keysOf))] : [`id:${label}`]; };
  return { emit, deliverDue, recent, shape, ping, redeliver, receivers, keysForLabel, sweepBacklog, labels: (project) => configured(project).map(hookLabel) };
}
