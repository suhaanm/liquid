// Several Liquid servers can share one PostgreSQL database (replicas behind a load balancer, rolling deploys).
// This module is what keeps them in step:
//   - each server registers itself and sends a heartbeat, so work left by a server that died can be cleaned up;
//   - a message bus through the database (a table, woken instantly by LISTEN/NOTIFY when the connection allows it,
//     polled otherwise), so a run on one server can stream to a browser connected to another, a change saved on one
//     reschedules jobs on all, and pushes reach people wherever their event stream landed;
//   - presence: which people have a live event stream open, on any server.
// With SQLite there is only ever one server, and all of this stays in memory.
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { uid, now } from './db.js';
import { VERSION } from '../version.js';

export const ALIVE_MS = 45000;

export async function createCluster(db, { log = console, pollMs = Number(process.env.LIQUID_BUS_POLL_MS) || 1000, heartbeatMs = 10000 } = {}) {
  const id = uid('srv_');
  const shared = !!db.shared;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const timers = [];
  let closed = false;
  const every = (ms, fn, name) => {
    let busy = false;
    const t = setInterval(async () => {
      if (busy || closed) return;
      busy = true;
      try { await fn(); } catch (e) { log.warn(`[liquid] ${name || 'background task'} failed: ${e.message}`); } finally { busy = false; }
    }, ms);
    t.unref();
    timers.push(t);
  };

  await db.run('INSERT INTO instances (id, host, pid, version, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)', id, os.hostname(), process.pid, VERSION, now(), now());
  every(heartbeatMs, () => db.run('UPDATE instances SET seen_at = ? WHERE id = ?', now(), id), 'heartbeat');

  // ---------- bus ----------
  const deliver = (channel, data, meta) => {
    for (const fn of emitter.listeners(channel)) {
      try { const r = fn(data, meta); if (r && r.catch) r.catch((e) => log.warn(`[liquid] ${channel} handler failed: ${e.message}`)); } catch (e) { log.warn(`[liquid] ${channel} handler failed: ${e.message}`); }
    }
  };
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
          if (r.origin === id) continue;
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
  // (a run's last event before its "end"). Concurrent inserts on a pool could otherwise swap ids.
  let chain = Promise.resolve();
  function publish(channel, data) {
    deliver(channel, data, { origin: id, local: true });
    if (!shared || closed) return Promise.resolve();
    const payload = JSON.stringify(data ?? null);
    const p = chain.then(() => db.run('INSERT INTO bus (channel, origin, payload, at) VALUES (?, ?, ?, ?)', channel, id, payload, now()));
    chain = p.catch(() => {});
    return p.then(() => { if (listening) db.notify('liquid_bus', '').catch(() => {}); });
  }

  // ---------- presence ----------
  const local = new Map(); // `${project}::${user}` -> open streams on this server
  async function presence(project, userId, delta) {
    const key = `${project}::${userId}`;
    const n = Math.max(0, (local.get(key) || 0) + delta);
    if (n) local.set(key, n); else local.delete(key);
    if (!shared) return;
    if (n) await db.run('INSERT INTO presence (instance_id, project, user_id, n) VALUES (?, ?, ?, ?) ON CONFLICT (instance_id, project, user_id) DO UPDATE SET n = excluded.n', id, project, userId, n);
    else await db.run('DELETE FROM presence WHERE instance_id = ? AND project = ? AND user_id = ?', id, project, userId);
  }
  async function isPresent(project, userId) {
    if (local.get(`${project}::${userId}`)) return true;
    if (!shared) return false;
    return !!(await db.get('SELECT 1 AS ok FROM presence p JOIN instances i ON i.id = p.instance_id WHERE p.project = ? AND p.user_id = ? AND p.n > 0 AND i.seen_at > ?', project, userId, now() - ALIVE_MS));
  }

  // ---------- cleanup of what stopped servers left behind ----------
  async function reap({ startup = false } = {}) {
    const cutoff = now() - ALIVE_MS;
    // With SQLite no other server can be running, so on startup everything not ours is over.
    const dead = shared || !startup ? '(instance_id IS NULL OR instance_id NOT IN (SELECT id FROM instances WHERE seen_at > ?))' : '(instance_id IS NULL OR instance_id <> ?)';
    const arg = shared || !startup ? cutoff : id;
    await db.run(`UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped', finished_at = ? WHERE status IN ('queued','running','waiting') AND ${dead}`, now(), arg);
    await db.run(`UPDATE jobs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped', finished_at = ? WHERE status = 'running' AND ${dead}`, now(), arg);
    await db.run("UPDATE changes SET status = 'broken' WHERE status = 'repairing' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.change_id = changes.id AND r.kind = 'repair' AND r.status IN ('queued','running','waiting'))");
    if (shared) {
      await db.run('DELETE FROM presence WHERE instance_id NOT IN (SELECT id FROM instances WHERE seen_at > ?)', cutoff);
      await db.run('DELETE FROM bus WHERE at < ?', now() - 10 * 60000);
    } else await db.run('DELETE FROM presence');
    await db.run('DELETE FROM instances WHERE seen_at < ? AND id <> ?', now() - 86400000, id);
    await db.run('DELETE FROM claims WHERE at < ?', now() - 3 * 86400000);
  }
  await reap({ startup: true });
  every(30000, () => reap(), 'cleanup');

  return {
    id, shared,
    publish,
    reap,
    on(channel, fn) { emitter.on(channel, fn); return () => emitter.off(channel, fn); },
    presence: { add: (p, u) => presence(p, u, 1), remove: (p, u) => presence(p, u, -1), has: isPresent },
    every,
    poll,
    get listening() { return listening; },
    async servers() { return db.all('SELECT id, host, pid, version, started_at, seen_at FROM instances WHERE seen_at > ? ORDER BY started_at', now() - ALIVE_MS); },
    async close() {
      closed = true;
      for (const t of timers) clearInterval(t);
      if (stopListening) await stopListening();
      try {
        await db.run("UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped', finished_at = ? WHERE instance_id = ? AND status IN ('queued','running','waiting')", now(), id);
        await db.run('DELETE FROM presence WHERE instance_id = ?', id);
        await db.run('DELETE FROM instances WHERE id = ?', id);
      } catch (_) {}
    },
  };
}
