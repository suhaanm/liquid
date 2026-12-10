// Several Liquid servers can share one PostgreSQL database (replicas behind a load balancer, rolling deploys).
// This module is what keeps them in step:
//   - each server registers itself and sends a heartbeat, so work left by a server that died can be cleaned up;
//   - a message bus through the database (a table, woken instantly by LISTEN/NOTIFY when the connection allows it,
//     polled otherwise), so a run on one server can stream to a browser connected to another, a change saved on one
//     reschedules jobs on all, and pushes reach people wherever their event stream landed;
//   - presence: which people have a live event stream open, on any server.
// With SQLite there is only ever one server (a second one on the same file is refused at start), and all of this
// stays in memory.
// Local events (never on the bus; channel names start with ":"): ":cleanup" each cleanup pass, ":recovered" when the
// database answers again after failing, ":stall" after this process's timers were held up (see watchStalls).
import os from 'node:os';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { uid, now, pj } from './db.js';
import { VERSION } from '../version.js';
import { processMetric } from './metrics.js';

export const ALIVE_MS = 45000;

// A short, one-way fingerprint of a secret (session secrets, settings keys): which keys each server accepts is
// recorded in `instances`, never the keys themselves.
export const keyFingerprint = (secret) => crypto.createHash('sha256').update(`liquid-key:${secret}`).digest('hex').slice(0, 16);

// ---------- timer stalls (one watcher per process) ----------
// A process that is paused (SIGSTOP, a laptop asleep) or gets CPU only while it answers requests (Cloud Run without
// "CPU always allocated") runs none of its timers meanwhile: heartbeats, cleanup, scheduled functions, hooks, alerts
// and the AI requests themselves stop, and other servers treat it as dead. Measured as the drift of a steady timer.
let timerStalls = 0; let stallWatch = null; let stallLog = console; let stallWarnedAt = 0;
const stallListeners = new Set();
processMetric('liquid_timer_stalls_total', 'counter', 'Times this server\'s timers were held up for more than 30 s (a paused process, or CPU allocated only during requests)', () => [{ value: timerStalls }]);
function watchStalls(log) {
  stallLog = log || stallLog;
  if (stallWatch) return;
  const limit = Number(process.env.LIQUID_TIMER_STALL_MS) || 30000;
  const tick = Math.min(5000, Math.max(100, Math.floor(limit / 4)));
  let last = performance.now();
  stallWatch = setInterval(() => {
    const t = performance.now(); const drift = t - last - tick; last = t;
    if (drift <= limit) return;
    timerStalls++;
    for (const fn of stallListeners) { try { fn(drift); } catch (_) {} }
    if (Date.now() - stallWarnedAt < 3600000) return;
    stallWarnedAt = Date.now();
    const cloudRun = !!process.env.K_SERVICE;
    stallLog.warn(`[liquid] this server was paused for ${Math.round(drift / 1000)} s (its timers did not run): heartbeats, cleanup, scheduled functions, hooks, alerts and AI requests all stop meanwhile, and other servers may treat it as stopped.${cloudRun ? ' On Cloud Run, give the Liquid service CPU that is always allocated (instance-based billing: `gcloud run services update <service> --no-cpu-throttling`); with CPU only during requests it is paused between them.' : ' A host that pauses or throttles processes between requests causes this; give Liquid CPU all the time.'} (Said at most once an hour; metric liquid_timer_stalls_total.)`);
  }, tick);
  stallWatch.unref();
}

export async function createCluster(db, { log = console, pollMs = Number(process.env.LIQUID_BUS_POLL_MS) || 1000, heartbeatMs = 10000, keys = null, skeys = null } = {}) {
  const id = uid('srv_');
  const shared = !!db.shared;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const timers = [];
  let closed = false;
  // A background task that fails is logged on its first failure and then at most once a minute (a database outage
  // used to log the message poll's failure every second).
  const every = (ms, fn, name) => {
    let busy = false; let failedAt = 0; let failures = 0;
    const t = setInterval(async () => {
      if (busy || closed) return;
      busy = true;
      try { await fn(); if (failures > 1) log.warn(`[liquid] ${name || 'background task'} works again (after ${failures} failures)`); failures = 0; }
      catch (e) { failures++; if (failures === 1 || Date.now() - failedAt > 60000) { failedAt = Date.now(); log.warn(`[liquid] ${name || 'background task'} failed: ${e.message}`); } }
      finally { busy = false; }
    }, ms);
    t.unref();
    timers.push(t);
  };
  const deliver = (channel, data, meta) => {
    for (const fn of emitter.listeners(channel)) {
      try { const r = fn(data, meta); if (r && r.catch) r.catch((e) => log.warn(`[liquid] ${channel} handler failed: ${e.message}`)); } catch (e) { log.warn(`[liquid] ${channel} handler failed: ${e.message}`); }
    }
  };
  const local = (event, data = {}) => deliver(event, data, { origin: id, local: true });

  // Heartbeats and the checks against them use the database's clock, so servers whose clocks drift apart never
  // mistake each other for dead.
  const NOW = db.dialect === 'postgres' ? '(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint' : "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

  // SQLite takes one server: a second one on the same file (a rolling deploy with surge, `--scale`, two systemd units)
  // used to start silently, mark the first one's requests as interrupted, and never see its settings or pushes.
  let myLock = null;
  if (!shared && db.file) await sqliteGuard();

  const keysJson = (v) => (Array.isArray(v) ? JSON.stringify(v.map(String)) : null);
  let myKeys = keysJson(keys); let mySkeys = keysJson(skeys);
  const register = () => db.run(`INSERT INTO instances (id, host, pid, version, started_at, seen_at, keys, skeys) VALUES (?, ?, ?, ?, ${NOW}, ${NOW}, ?, ?) ON CONFLICT (id) DO NOTHING`, id, os.hostname(), process.pid, VERSION, myKeys, mySkeys);
  await register();
  hereNow.add(id);
  // After the database was unreachable, every server's heartbeat is stale for a moment: no server treats the others
  // as dead until they have all had time to check in again.
  let beatFailedAt = 0; let recoveredAt = 0; let recoveredSaid = 0;
  const recovered = () => { if (Date.now() - recoveredSaid < 5000) return; recoveredSaid = Date.now(); local(':recovered'); };
  const beat = async () => {
    try {
      const r = await db.run(`UPDATE instances SET seen_at = ${NOW} WHERE id = ?`, id);
      if (r && r.changes === 0 && !closed) await register(); // the row was removed (a long outage, a restore): back in
      if (beatFailedAt) { recoveredAt = Date.now(); beatFailedAt = 0; recovered(); }
    } catch (e) { beatFailedAt ||= Date.now(); throw e; }
  };
  every(heartbeatMs, beat, 'heartbeat');
  const settled = () => !beatFailedAt && Date.now() - recoveredAt > ALIVE_MS + heartbeatMs;
  // a stall long enough for others to think this server stopped: check in at once
  watchStalls(log);
  // A long stall (the whole host was paused: a VM migration, a laptop asleep) left every server's heartbeat stale as
  // seen from here: this server treats nobody as dead until they have had time to check in again (it used to reap
  // the live runs of servers that were paused with it).
  const onStall = (ms) => { local(':stall', { ms }); if (ms > heartbeatMs) { recoveredAt = Date.now(); beat().catch(() => {}); } };
  stallListeners.add(onStall);

  // ---------- bus ----------
  let lastId = 0; const gaps = new Map(); // ids skipped by a still-open (or rolled back) insert -> first noticed
  let listening = false; let polling = false; let again = false;
  async function poll() {
    if (!shared || closed) return;
    if (polling) { again = true; return; }
    polling = true;
    try {
      do {
        again = false;
        const low = gaps.size ? Math.min(...gaps.keys()) - 1 : lastId;
        const rows = await db.all('SELECT id, channel, origin, payload FROM bus WHERE id > ? ORDER BY id LIMIT 500', low);
        for (const r of rows) {
          if (r.id <= lastId && !gaps.has(r.id)) continue;
          gaps.delete(r.id);
          if (r.id > lastId) {
            for (let g = lastId + 1; g < r.id && gaps.size < 1000; g++) gaps.set(g, now());
            lastId = r.id;
          }
          if (r.origin === id || String(r.channel).startsWith(':')) continue;
          let data; try { data = JSON.parse(r.payload); } catch (_) { continue; }
          deliver(r.channel, data, { origin: r.origin, local: false });
        }
        for (const [g, t] of gaps) if (now() - t > 5000) gaps.delete(g);
        if (rows.length === 500) again = true;
      } while (again && !closed);
    } finally { polling = false; }
  }
  let stopListening = null;
  if (shared) {
    lastId = (await db.get('SELECT MAX(id) AS m FROM bus')) ?.m || 0;
    if (db.listen && process.env.LIQUID_DATABASE_LISTEN !== '0') {
      try {
        stopListening = await db.listen('liquid_bus', () => { poll().catch(() => {}); }, (ok, err) => {
          if (ok !== listening) log.log(ok ? '[liquid] instant messages between servers: on (LISTEN/NOTIFY)' : `[liquid] instant messages between servers: off, polling every ${pollMs} ms${err ? ` (${err.message})` : ''}`);
          listening = ok;
        });
      } catch (e) { log.warn(`[liquid] LISTEN unavailable, polling instead: ${e.message}`); }
    }
    // Polling is the safety net (and the only path through a transaction-mode pooler such as PgBouncer).
    every(pollMs, async () => { if (!listening || Date.now() % (pollMs * 5) < pollMs) await poll(); }, 'message poll');
  }

  // Messages from one server are written one after another, so others receive them in the order they were sent
  // (a run's last event before its "end"). A message that can't be written (the database is away) waits in a bounded
  // queue, in order, with everything published after it, and is written when the database is back (retried with
  // backoff from 1 s to 30 s, and at once when the heartbeat gets through again). The queue keeps the newest 1000
  // messages / 5 MB; older ones are dropped (and counted in the log). publish() resolves once the message is written
  // or queued: it never rejects because the database is away.
  const QUEUE_MAX = 1000; const QUEUE_BYTES = 5 * 1024 * 1024;
  const queue = []; let queueBytes = 0; let dropped = 0; let droppedSaidAt = 0; let writing = false; let retryTimer = null; let retryDelay = 1000; let failingSince = 0;
  const settle = (m) => { if (m.done) { const d = m.done; m.done = null; d(); } };
  function scheduleRetry() {
    if (retryTimer || closed) return;
    retryTimer = setTimeout(() => { retryTimer = null; writeQueue(); }, retryDelay);
    retryTimer.unref?.();
    retryDelay = Math.min(retryDelay * 2, 30000);
  }
  async function writeQueue() {
    if (writing || closed) return;
    writing = true;
    try {
      while (queue.length && !closed) {
        const m = queue[0];
        try { await db.run('INSERT INTO bus (channel, origin, payload, at) VALUES (?, ?, ?, ?)', m.channel, id, m.payload, now()); }
        catch (e) {
          if (!failingSince) { failingSince = Date.now(); log.warn(`[liquid] could not send a message to the other servers (${e.message}); messages wait (in order) until the database is back`); }
          for (const x of queue) settle(x);
          scheduleRetry();
          return;
        }
        // (removed by identity: the queue may have been trimmed while this one was being written)
        const at = queue.indexOf(m); if (at >= 0) { queue.splice(at, 1); queueBytes -= m.payload.length; }
        settle(m);
        if (failingSince) {
          log.log(`[liquid] messages between servers are flowing again${dropped ? ` (${dropped} older ones were dropped while the database was away)` : ''}`);
          failingSince = 0; dropped = 0; retryDelay = 1000; recovered();
        }
        if (!queue.length && listening) db.notify('liquid_bus', '').catch(() => {});
      }
    } finally { writing = false; }
  }
  function publish(channel, data) {
    deliver(channel, data, { origin: id, local: true });
    if (!shared || closed) return Promise.resolve();
    return new Promise((resolve) => {
      const m = { channel, payload: JSON.stringify(data ?? null), done: resolve };
      queue.push(m); queueBytes += m.payload.length;
      // over the bounds: the oldest go, never the one being written right now (the head, while a write is in flight)
      const keep = writing ? 1 : 0;
      while (queue.length > keep + 1 && (queue.length > QUEUE_MAX || queueBytes > QUEUE_BYTES)) { const [x] = queue.splice(keep, 1); queueBytes -= x.payload.length; dropped++; settle(x); }
      if (dropped && Date.now() - droppedSaidAt > 60000) { droppedSaidAt = Date.now(); log.warn(`[liquid] more than ${QUEUE_MAX} messages (or 5 MB) wait to be sent to the other servers: the oldest are dropped (${dropped} so far)`); }
      if (failingSince) settle(m); // the database is away: queued (written later), the caller goes on
      if (!retryTimer) writeQueue();
    });
  }
  emitter.on(':recovered', () => { if (queue.length) { clearTimeout(retryTimer); retryTimer = null; writeQueue(); } });

  // ---------- presence ----------
  const presenceHere = new Map(); // `${project}::${user}` -> open streams on this server
  async function presence(project, userId, delta) {
    const key = `${project}::${userId}`;
    const n = Math.max(0, (presenceHere.get(key) || 0) + delta);
    if (n) presenceHere.set(key, n); else presenceHere.delete(key);
    if (!shared) return;
    if (n) await db.run('INSERT INTO presence (instance_id, project, user_id, n) VALUES (?, ?, ?, ?) ON CONFLICT (instance_id, project, user_id) DO UPDATE SET n = excluded.n', id, project, userId, n);
    else await db.run('DELETE FROM presence WHERE instance_id = ? AND project = ? AND user_id = ?', id, project, userId);
  }
  async function isPresent(project, userId) {
    if (presenceHere.get(`${project}::${userId}`)) return true;
    if (!shared) return false;
    return !!(await db.get(`SELECT 1 AS ok FROM presence p JOIN instances i ON i.id = p.instance_id WHERE p.project = ? AND p.user_id = ? AND p.n > 0 AND i.seen_at > ${NOW} - ?`, project, userId, ALIVE_MS));
  }

  // ---------- cleanup of what stopped servers left behind ----------
  // Only the work of servers that stopped (no heartbeat for ALIVE_MS) is ended, SQLite included: a server never reaps
  // its own work or that of a live server. Each pass first tells this server's own modules (":cleanup"; runs.js retries
  // its pending writes and ends its own open rows that nothing runs any more).
  async function reap({ startup = false } = {}) {
    if (!startup) local(':cleanup');
    if (shared && !startup) {
      if (!settled()) return; // just back from a database outage: give every server time to check in first
      await beat();
    }
    const dead = `(instance_id IS NULL OR (instance_id <> ? AND instance_id NOT IN (SELECT id FROM instances WHERE seen_at > ${NOW} - ?)))`;
    const args = [id, ALIVE_MS];
    await db.run(`UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped', finished_at = ? WHERE status IN ('queued','running','waiting') AND ${dead}`, now(), ...args);
    await db.run(`UPDATE jobs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped', finished_at = ? WHERE status = 'running' AND ${dead}`, now(), ...args);
    // A repair whose run is gone: the change is broken again. Its updated_at moves (browsers' refetches and list stamps
    // see the change), and its browsers are told, as for any other status change (the 'push' message app.js delivers).
    const swept = await db.all("UPDATE changes SET status = 'broken', updated_at = ? WHERE status = 'repairing' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.change_id = changes.id AND r.kind = 'repair' AND r.status IN ('queued','running','waiting')) RETURNING id, project, user_id, scope, tenant, current_version, updated_at", now());
    for (const c of swept || []) {
      const global = c.scope === 'global';
      publish('push', { project: c.project, userId: global ? null : c.user_id, tenant: global ? c.tenant || null : null, type: 'changes', data: { id: c.id, scope: c.scope, version: c.current_version, stamp: c.updated_at } }).catch(() => {});
    }
    if (shared) {
      await db.run(`DELETE FROM presence WHERE instance_id <> ? AND instance_id NOT IN (SELECT id FROM instances WHERE seen_at > ${NOW} - ?)`, id, ALIVE_MS);
      await db.run('DELETE FROM bus WHERE at < ?', now() - 10 * 60000);
    } else await db.run('DELETE FROM presence');
    await db.run('DELETE FROM instances WHERE seen_at < ? AND id <> ?', now() - 86400000, id);
    await db.run('DELETE FROM claims WHERE at < ?', now() - 3 * 86400000);
  }
  await reap({ startup: true });
  every(30000, () => reap(), 'cleanup');

  // The SQLite guard. Every server of this version holds an exclusive lock on <file>.lock for as long as its process
  // lives (the operating system drops it when the process ends, crash or not; it works across containers on one
  // machine, pid namespaces included, where a host name and pid prove nothing). Held by another process: refused.
  // Then the instances whose heartbeat is fresh: one in this process (tests, embedders running two apps) is fine; one
  // of this machine and version is gone (it would hold the lock); any other (another machine, an older version that
  // takes no lock, or no lock to be had) is watched for a little longer than one heartbeat: one that checks in is alive.
  async function sqliteGuard() {
    const override = /^(1|true|yes|on)$/i.test(String(process.env.LIQUID_ALLOW_SHARED_SQLITE || '').trim());
    const lock = takeFileLock(db.file);
    myLock = lock.ok ? lock : null;
    const fresh = () => db.all(`SELECT id, host, pid, version, started_at, seen_at FROM instances WHERE seen_at > ${NOW} - ?`, ALIVE_MS);
    const others = (await fresh()).filter((r) => !hereNow.has(r.id));
    const refuse = (o, why) => {
      if (myLock) { myLock.release(); myLock = null; }
      const ago = o ? Math.max(0, Math.round((Date.now() - Number(o.seen_at)) / 1000)) : null;
      throw Object.assign(new Error(`Another Liquid server is using this SQLite database (${db.file}) right now${o ? `: host ${o.host}, pid ${o.pid}${o.version ? `, version ${o.version}` : ''}, started ${new Date(Number(o.started_at)).toISOString()}, last heartbeat ${ago} s ago` : ''} (${why}). SQLite takes one server at a time (two would mark each other's requests as interrupted, and settings and pushes would never reach the other). Stop the other server, give this one its own data folder (LIQUID_DATA_DIR), or move to PostgreSQL for several servers (\`liquid db copy\`). To start anyway, set LIQUID_ALLOW_SHARED_SQLITE=1.`), { code: 'LIQUID_SQLITE_IN_USE' });
    };
    if (override) return;
    if (!lock.ok && lock.busy) refuse(others.slice().sort((a, b) => Number(b.seen_at) - Number(a.seen_at))[0], `another process holds ${db.file}.lock`);
    const alive = []; const watch = []; const gone = [];
    for (const r of others) {
      if (lock.ok && r.host === os.hostname() && atLeast(r.version, VERSION)) { gone.push(r); continue; }
      watch.push(r);
    }
    for (const until = Date.now() + heartbeatMs + 3000; watch.length && !alive.length && Date.now() < until;) {
      await new Promise((r) => setTimeout(r, 1000));
      const nowRows = new Map((await fresh()).map((r) => [r.id, r]));
      for (const r of watch.splice(0)) { const n = nowRows.get(r.id); if (!n) gone.push(r); else if (Number(n.seen_at) > Number(r.seen_at)) alive.push(n); else watch.push(r); }
    }
    if (alive.length) refuse(alive[0], 'it is sending heartbeats');
    // what a crashed server left: its row goes, so the startup cleanup ends its requests now
    for (const r of [...gone, ...watch]) await db.run('DELETE FROM instances WHERE id = ?', r.id);
  }

  async function setKeys({ keys: k = null, skeys: sk = null } = {}) {
    myKeys = keysJson(k); mySkeys = keysJson(sk);
    await db.run('UPDATE instances SET keys = ?, skeys = ? WHERE id = ?', myKeys, mySkeys, id);
  }

  return {
    id, shared,
    publish,
    reap,
    on(channel, fn) { emitter.on(channel, fn); return () => emitter.off(channel, fn); },
    presence: { add: (p, u) => presence(p, u, 1), remove: (p, u) => presence(p, u, -1), has: isPresent },
    every,
    poll,
    settled,
    setKeys,
    get listening() { return listening; },
    // what waits to be sent to the other servers (the database was away)
    get queued() { return { messages: queue.length, bytes: queueBytes }; },
    // Whether the server with this id is up: true / false, or null while that can't be told (this server is just
    // back from a database outage, or the database doesn't answer).
    async ownerAlive(instanceId) {
      if (!instanceId) return false;
      if (instanceId === id) return true;
      if (!settled()) return null;
      try { return !!(await db.get(`SELECT 1 AS ok FROM instances WHERE id = ? AND seen_at > ${NOW} - ?`, instanceId, ALIVE_MS)); } catch (_) { return null; }
    },
    async servers() {
      const rows = await db.all(`SELECT id, host, pid, version, started_at, seen_at, keys, skeys FROM instances WHERE seen_at > ${NOW} - ? ORDER BY started_at`, ALIVE_MS);
      return rows.map((r) => ({ ...r, keys: pj(r.keys, null), skeys: pj(r.skeys, null) }));
    },
    async close() {
      closed = true;
      stallListeners.delete(onStall);
      if (myLock) { myLock.release(); myLock = null; }
      hereNow.delete(id);
      for (const t of timers) clearInterval(t);
      clearTimeout(retryTimer);
      if (stopListening) await stopListening();
      // what still waits for the bus gets one more try (the database may be back)
      if (queue.length) { closed = false; try { await Promise.race([writeQueue(), new Promise((r) => setTimeout(r, 2000).unref?.())]); } finally { closed = true; } }
      try {
        await db.run("UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped', finished_at = ? WHERE instance_id = ? AND status IN ('queued','running','waiting')", now(), id);
        await db.run('DELETE FROM presence WHERE instance_id = ?', id);
        await db.run('DELETE FROM instances WHERE id = ?', id);
      } catch (_) {}
    },
  };
}
// the servers running in this process (two apps on one SQLite file in one process don't refuse each other)
const hereNow = new Set();
// <file>.lock, held exclusively (a SQLite transaction left open: the OS releases it when the process ends) by every
// server of this process using that file; shared within the process.
const fileLocks = new Map(); // file -> { db, n }
function takeFileLock(file) {
  const release = () => { const h = fileLocks.get(file); if (!h) return; if (--h.n > 0) return; fileLocks.delete(file); try { h.db.exec('ROLLBACK'); } catch (_) {} try { h.db.close(); } catch (_) {} };
  const held = fileLocks.get(file);
  if (held) { held.n++; return { ok: true, release }; }
  let d = null;
  try { d = new DatabaseSync(`${file}.lock`); d.exec('PRAGMA busy_timeout = 0'); d.exec('BEGIN EXCLUSIVE'); }
  catch (e) { try { if (d) d.close(); } catch (_) {} return { ok: false, busy: /locked|busy/i.test(String(e && e.message)), error: e }; }
  fileLocks.set(file, { db: d, n: 1 });
  return { ok: true, release };
}
// a >= b for version strings (1.2.3; anything after the numbers is ignored)
function atLeast(a, b) {
  const n = (v) => String(v || '').split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const x = n(a); const y = n(b);
  for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] > y[i]; }
  return true;
}
