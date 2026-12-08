// Server functions: the sandbox's host bindings (allowlisted fetch with secrets, per-person store,
// the host app's server capabilities, notifications, email), invocation, logging and schedules.
import { Cron } from 'croner';
import { runFunction } from './sandbox.js';
import { signRequest } from './auth.js';
import { uid, now, j, pj } from './db.js';

function hostAllowed(u, allowHosts) {
  return allowHosts.some((h) => {
    const rule = String(h).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const host = u.host.toLowerCase(); const name = u.hostname.toLowerCase();
    if (rule.startsWith('*.')) return name.endsWith(rule.slice(1)) || name === rule.slice(2);
    return rule === host || rule === name;
  });
}

export function createFunctions({ db, changes, cfgFor, pushUser, data = null, personOf = null, log = console }) {
  const jobs = new Map(); // `${changeId}:${fn}` -> Cron

  function secretsFor(cfg, host) {
    const out = {};
    for (const [name, def] of Object.entries((cfg.functions && cfg.functions.secrets) || {})) {
      const value = typeof def === 'string' ? def : def && def.value;
      const hosts = typeof def === 'object' && def && def.hosts ? def.hosts : null;
      if (value && (!hosts || hosts.some((h) => h === host || (h.startsWith('*.') && host.endsWith(h.slice(1)))))) out[name] = value;
    }
    return out;
  }
  const allSecretValues = (cfg) => Object.values((cfg.functions && cfg.functions.secrets) || {}).map((d) => (typeof d === 'string' ? d : d && d.value)).filter((v) => v && v.length >= 4);

  async function deliverEmail(cfg, row) {
    const e = cfg.email || {};
    try {
      if (e.provider === 'resend' && e.resendApiKey) {
        const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${e.resendApiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: e.from, to: [row.to_addr], subject: row.subject, text: row.text || undefined, html: row.html || undefined }) });
        if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
        db.run("UPDATE outbox SET status = 'sent' WHERE id = ?", row.id);
      } else if (e.provider === 'webhook' && e.webhook) {
        const res = await fetch(e.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: row.to_addr, from: e.from, subject: row.subject, text: row.text, html: row.html }) });
        if (!res.ok) throw new Error(`webhook ${res.status}`);
        db.run("UPDATE outbox SET status = 'sent' WHERE id = ?", row.id);
      } else {
        db.run("UPDATE outbox SET status = 'stored' WHERE id = ?", row.id);
      }
    } catch (err) {
      db.run("UPDATE outbox SET status = 'failed', error = ? WHERE id = ?", String(err.message || err), row.id);
    }
  }

  function notify(project, userId, { title, body, source, changeId }) {
    const n = { id: uid('ntf_'), title: String(title).slice(0, 200), body: String(body || '').slice(0, 4000), source: source || 'Liquid', changeId: changeId || null, read: false, createdAt: now() };
    db.run('INSERT INTO notifications (id, project, user_id, title, body, source, change_id, read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)', n.id, project, userId, n.title, n.body, n.source, n.changeId, n.createdAt);
    pushUser(project, userId, 'notification', n);
    return n;
  }

  function makeHost({ project, user, owner = false, changeId, changeTitle, dryRun, captured }) {
    const cfg = cfgFor(project);
    const fcfg = cfg.functions || {};
    const overlay = new Map();
    const storeKey = (k) => String(k).slice(0, 200);
    return {
      async fetch(url, opts = {}, { maxBytes, timeoutMs }) {
        let u;
        try { u = new URL(url); } catch (_) { throw new Error(`invalid URL ${url}`); }
        if (!/^https?:$/.test(u.protocol)) throw new Error('only http and https URLs are allowed');
        const allow = fcfg.allowHosts || [];
        if (!hostAllowed(u, allow)) throw new Error(`host ${u.host} is not on this app's allowlist (${allow.join(', ') || 'empty'})`);
        const method = String(opts.method || 'GET').toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) throw new Error(`method ${method} not allowed`);
        const secrets = secretsFor(cfg, u.host);
        const headers = {};
        for (const [k, v] of Object.entries(opts.headers || {})) {
          if (/^(host|cookie|connection|content-length|transfer-encoding)$/i.test(k)) continue;
          headers[k] = String(v).replace(/\{\{secret:([A-Za-z0-9_]+)\}\}/g, (_, n) => { if (!(n in secrets)) throw new Error(`secret ${n} is not configured for ${u.host}`); return secrets[n]; });
        }
        if (/\{\{secret:/.test(url) || /\{\{secret:/.test(String(opts.body || ''))) throw new Error('secrets can only be used in headers');
        let body = opts.body;
        if (body != null && typeof body !== 'string') { body = JSON.stringify(body); if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'; }
        let current = u; let res;
        for (let hop = 0; hop < 4; hop++) {
          res = await fetch(current, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
          if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
            const next = new URL(res.headers.get('location'), current);
            if (!hostAllowed(next, allow)) throw new Error(`redirect to ${next.host} is not allowed`);
            current = next; continue;
          }
          break;
        }
        const reader = res.body ? res.body.getReader() : null;
        let received = 0; const chunks = [];
        if (reader) for (;;) { const { value, done } = await reader.read(); if (done) break; received += value.length; if (received > maxBytes) { reader.cancel(); throw new Error(`response larger than ${maxBytes} bytes`); } chunks.push(value); }
        let text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
        for (const s of allSecretValues(cfg)) text = text.split(s).join('[secret]');
        return { ok: res.ok, status: res.status, url: String(current), headers: { 'content-type': res.headers.get('content-type') || '' }, body: text };
      },
      store: {
        async get(k) {
          const key = storeKey(k);
          if (dryRun && overlay.has(key)) return overlay.get(key);
          const r = db.get('SELECT value FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', project, user.id, changeId, key);
          return r ? pj(r.value) : null;
        },
        async set(k, v) {
          const key = storeKey(k); const val = j(v ?? null);
          if (val.length > 100_000) throw new Error('store values are limited to 100 KB');
          if (dryRun) { overlay.set(key, v); captured.store.push({ key, value: v }); return true; }
          db.run('INSERT INTO store (project, user_id, change_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', project, user.id, changeId, key, val, now());
          pushUser(project, user.id, 'store', { changeId, key, value: v });
          return true;
        },
        async delete(k) {
          const key = storeKey(k);
          if (dryRun) { overlay.set(key, null); captured.store.push({ key, deleted: true }); return true; }
          db.run('DELETE FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', project, user.id, changeId, key);
          pushUser(project, user.id, 'store', { changeId, key, value: undefined });
          return true;
        },
        async list(prefix = '') {
          const rows = db.all('SELECT key, value FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key LIKE ? ORDER BY key LIMIT 500', project, user.id, changeId, `${String(prefix).replace(/[%_]/g, '\\$&')}%`);
          const out = new Map(rows.map((r) => [r.key, pj(r.value)]));
          if (dryRun) for (const [k, v] of overlay) if (k.startsWith(prefix)) { if (v === null) out.delete(k); else out.set(k, v); }
          return Array.from(out, ([key, value]) => ({ key, value }));
        },
      },
      app: {
        async list() { return (cfg.capabilities || []).map((c) => ({ name: c.name, method: c.method || 'GET', description: c.description || '' })); },
        async get(name, params) { return callCapability(cfg, name, params, user, 'get'); },
        async call(name, args) {
          if (dryRun) { captured.actions.push({ name, args }); return { dryRun: true, note: 'App actions are not performed in tests.' }; }
          return callCapability(cfg, name, args, user, 'call');
        },
      },
      async db(name, op) {
        if (!data) throw new Error('data connectors are not available');
        const person = personOf ? personOf(project, user.id) : user;
        const r = await data.run(project, { user: person, owner, changeId: changeId === 'test' ? null : changeId, dryRun, source: 'server function' }, String(name), op || {});
        if (dryRun && ['insert', 'update', 'delete'].includes(op && op.kind)) captured.data = (captured.data || []).concat([{ connector: name, kind: op.kind, table: op.table, count: r.count }]);
        return r;
      },
      async notify(title, body) {
        if (dryRun) { captured.notifications.push({ title, body }); return { simulated: true }; }
        notify(project, user.id, { title, body, source: changeTitle, changeId });
        return { sent: true };
      },
      async email(msg) {
        const subject = String(msg.subject || '').trim(); const text = msg.text == null ? '' : String(msg.text); const html = msg.html == null ? '' : String(msg.html);
        if (!subject) throw new Error('email needs a subject');
        if (!text && !html) throw new Error('email needs text or html');
        if (msg.to && msg.to !== user.email) throw new Error('server functions can only email the person who owns the change');
        if (!user.email) throw new Error('no email address is known for this person (the app does not pass one to Liquid)');
        if (dryRun) { captured.emails.push({ to: user.email, subject, text: text.slice(0, 500) }); return { simulated: true, to: user.email }; }
        const since = now() - 86400000;
        const count = (db.get('SELECT COUNT(*) AS n FROM outbox WHERE project = ? AND user_id = ? AND created_at > ?', project, user.id, since) || {}).n || 0;
        if (count >= (fcfg.maxEmailsPerDay || 20)) throw new Error('daily email limit reached for this person');
        const row = { id: uid('eml_'), to_addr: user.email, subject: subject.slice(0, 200), text: text.slice(0, 50000), html: html.slice(0, 100000) };
        db.run('INSERT INTO outbox (id, project, user_id, to_addr, subject, text, html, change_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', row.id, project, user.id, row.to_addr, row.subject, row.text, row.html, changeId, 'queued', now());
        await deliverEmail(cfg, row);
        const status = (db.get('SELECT status FROM outbox WHERE id = ?', row.id) || {}).status;
        if (status === 'stored') notify(project, user.id, { title: `Email: ${row.subject}`, body: text || html.replace(/<[^>]+>/g, ' '), source: changeTitle, changeId });
        return { sent: status === 'sent', status, to: user.email };
      },
    };
  }

  async function callCapability(cfg, name, payload, user, kind) {
    const cap = (cfg.capabilities || []).find((c) => c.name === name);
    if (!cap) throw new Error(`the app has no server capability "${name}". Available: ${(cfg.capabilities || []).map((c) => c.name).join(', ') || 'none'}`);
    if (!cfg.identity.secret) throw new Error('server capabilities need identity.secret (LIQUID_SECRET) so the app can verify Liquid\'s requests');
    const method = String(cap.method || (kind === 'call' ? 'POST' : 'GET')).toUpperCase();
    const url = new URL(cap.url);
    let body = '';
    if (method === 'GET') { for (const [k, v] of Object.entries(payload || {})) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    else body = JSON.stringify(payload || {});
    const headers = { ...signRequest(cfg.identity.secret, { userId: user.id, body }), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const res = await fetch(url, { method, headers, body: body || undefined, signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${name} failed with ${res.status}: ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch (_) { return text; }
  }

  function userRow(project, userId) {
    return db.get('SELECT * FROM users WHERE project = ? AND id = ?', project, userId) || { id: userId, name: userId };
  }

  async function invoke({ project, userId, changeId, name, input = null, trigger = 'call', version = null, code = null, dryRun = false }) {
    const cfg = cfgFor(project);
    if (!cfg.functions || cfg.functions.enabled === false) throw Object.assign(new Error('server functions are turned off for this project'), { status: 403 });
    const c = changeId ? changes.get(changeId) : null;
    let fnCode = code;
    if (!fnCode) {
      if (!c) throw Object.assign(new Error('no such change'), { status: 404 });
      const v = changes.versionOf(changeId, version || c.current_version || changes.latestVersionNumber(changeId));
      const fn = v && v.server.find((f) => f.name === name);
      if (!fn) throw Object.assign(new Error(`this change has no server function "${name}"`), { status: 404 });
      fnCode = fn.code;
    }
    const u = userRow(project, userId);
    const user = { id: u.id, name: u.name || u.id, email: u.email || null, timezone: u.timezone || cfg.functions.defaultTimezone || 'UTC' };
    const captured = { emails: [], notifications: [], store: [], actions: [] };
    const owner = !!u.owner || ((cfg.identity && cfg.identity.owners) || []).includes(u.id);
    // Previews (a version that is not live yet) never write real data either.
    const host = makeHost({ project, user, owner, changeId: changeId || 'test', changeTitle: c ? c.title : 'Test', dryRun: dryRun || trigger === 'preview', captured });
    const r = await runFunction({ code: fnCode, name, input, user, change: { id: changeId, title: c ? c.title : '' }, host, limits: cfg.functions.limits || {} });
    if (!dryRun) {
      db.run('INSERT INTO fn_runs (id, project, user_id, change_id, name, trigger, status, ms, logs, error, result, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        uid('fnr_'), project, userId, changeId, name, trigger, r.ok ? 'ok' : 'error', r.ms, j(r.logs), r.error || null, r.ok ? j(r.result)?.slice(0, 4000) : null, now());
    }
    return dryRun ? { ...r, simulated: captured } : r;
  }

  // ---------- schedules ----------
  function unschedule(changeId) {
    for (const [key, job] of jobs) if (key.startsWith(`${changeId}:`)) { job.stop(); jobs.delete(key); }
  }

  function schedule(changeId) {
    unschedule(changeId);
    const c = changes.get(changeId);
    if (!c || c.scope !== 'user' || !c.enabled || !['active', 'broken', 'repairing'].includes(c.status) || !c.current_version) return [];
    const cfg = cfgFor(c.project);
    if (!cfg.functions || cfg.functions.enabled === false) return [];
    const v = changes.versionOf(changeId, c.current_version);
    const u = userRow(c.project, c.user_id);
    const out = [];
    for (const fn of v.server || []) {
      if (!fn.schedule) continue;
      const timezone = fn.timezone || u.timezone || cfg.functions.defaultTimezone || 'UTC';
      try {
        const job = new Cron(fn.schedule, { timezone, protect: true, catch: (e) => log.error('[liquid] schedule error', e) }, async () => {
          try {
            const r = await invoke({ project: c.project, userId: c.user_id, changeId, name: fn.name, trigger: 'schedule' });
            if (!r.ok) notify(c.project, c.user_id, { title: `“${c.title}” could not run`, body: r.error, source: 'Liquid', changeId });
          } catch (e) { log.error('[liquid] scheduled function failed', e.message); }
        });
        jobs.set(`${changeId}:${fn.name}`, job);
        out.push({ name: fn.name, schedule: fn.schedule, timezone, next: job.nextRun() ? job.nextRun().toISOString() : null });
      } catch (e) { log.error('[liquid] bad schedule', fn.schedule, e.message); }
    }
    return out;
  }

  function scheduleAll() {
    const rows = db.all("SELECT id FROM changes WHERE scope = 'user' AND enabled = 1 AND status IN ('active','broken','repairing') AND current_version IS NOT NULL");
    for (const r of rows) schedule(r.id);
    return jobs.size;
  }

  function listSchedules(project) {
    const out = [];
    for (const [key, job] of jobs) {
      const [changeId, name] = key.split(':');
      const c = changes.get(changeId);
      if (!c || (project && c.project !== project)) continue;
      out.push({ changeId, name, title: c.title, userId: c.user_id, pattern: job.getPattern(), next: job.nextRun() ? job.nextRun().toISOString() : null });
    }
    return out;
  }

  function stopAll() { for (const job of jobs.values()) job.stop(); jobs.clear(); }

  return { invoke, schedule, unschedule, scheduleAll, listSchedules, stopAll, notify };
}
