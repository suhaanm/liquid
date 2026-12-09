// Server functions: the sandbox's host bindings (allowlisted fetch with secrets, per-person store,
// the host app's server capabilities, notifications, email), invocation, logging and schedules.
import { Cron } from 'croner';
import { runFunction } from './sandbox.js';
import { signRequest } from './auth.js';
import crypto from 'node:crypto';
import { uid, now, j, pj } from './db.js';
import { resolveRef } from './identity.js';

function hostAllowed(u, allowHosts) {
  return allowHosts.some((h) => {
    const rule = String(h).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const host = u.host.toLowerCase(); const name = u.hostname.toLowerCase();
    if (rule.startsWith('*.')) return name.endsWith(rule.slice(1)) || name === rule.slice(2);
    return rule === host || rule === name;
  });
}

export function createFunctions({ db, changes, cfgFor, pushUser, data = null, personOf = null, cluster = null, onRun = null, log = console }) {
  const jobs = new Map(); // `${changeId}:${fn}` -> { job, signature }

  function secretsFor(cfg, host) {
    const out = {};
    for (const [name, def] of Object.entries((cfg.functions && cfg.functions.secrets) || {})) {
      // "env:NAME" and "file:/path" keep secret values out of liquid.config.json
      const value = resolveRef(typeof def === 'string' ? def : def && def.value);
      const hosts = typeof def === 'object' && def && def.hosts ? def.hosts : null;
      if (value && (!hosts || hosts.some((h) => h === host || (h.startsWith('*.') && host.endsWith(h.slice(1)))))) out[name] = value;
    }
    return out;
  }
  const allSecretValues = (cfg) => Object.values((cfg.functions && cfg.functions.secrets) || {}).map((d) => resolveRef(typeof d === 'string' ? d : d && d.value)).filter((v) => v && v.length >= 4);

  // Email: "outbox" (kept for the dashboard, shown to the person as a notification), Resend, SMTP (any provider:
  // Office 365, Google Workspace, Amazon SES, SendGrid, Postmark, Mailgun…), or a webhook to your own backend,
  // signed with X-Liquid-Signature (HMAC-SHA256 of the body) so it can check the call came from Liquid.
  const transports = new Map();
  function smtpTransport(e) {
    const key = JSON.stringify([e.smtp]);
    if (!transports.has(key)) {
      transports.set(key, import('nodemailer').then(({ default: nodemailer }) => {
        const s = typeof e.smtp === 'string' ? resolveRef(e.smtp) : { ...e.smtp, auth: e.smtp && e.smtp.auth ? { user: resolveRef(e.smtp.auth.user), pass: resolveRef(e.smtp.auth.pass) } : undefined };
        return nodemailer.createTransport(s);
      }));
    }
    return transports.get(key);
  }
  async function deliverEmail(cfg, row) {
    const e = cfg.email || {};
    try {
      if (e.provider === 'resend' && e.resendApiKey) {
        const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${resolveRef(e.resendApiKey)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: e.from, to: [row.to_addr], subject: row.subject, text: row.text || undefined, html: row.html || undefined }), signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
      } else if (e.provider === 'smtp' && e.smtp) {
        const t = await smtpTransport(e);
        await t.sendMail({ from: e.from, to: row.to_addr, subject: row.subject, text: row.text || undefined, html: row.html || undefined });
      } else if (e.provider === 'webhook' && e.webhook) {
        const body = JSON.stringify({ to: row.to_addr, from: e.from, subject: row.subject, text: row.text, html: row.html, id: row.id, project: row.project, userId: row.user_id });
        const secret = resolveRef(e.webhookSecret) || cfg.identity.secret;
        const ts = Date.now();
        const headers = { 'Content-Type': 'application/json', ...(secret ? { 'X-Liquid-Timestamp': String(ts), 'X-Liquid-Signature': crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex') } : {}) };
        const res = await fetch(resolveRef(e.webhook), { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`webhook ${res.status}`);
      } else {
        await db.run("UPDATE outbox SET status = 'stored' WHERE id = ?", row.id);
        return;
      }
      await db.run("UPDATE outbox SET status = 'sent', error = NULL WHERE id = ?", row.id);
    } catch (err) {
      await db.run("UPDATE outbox SET status = 'failed', error = ?, attempts = COALESCE(attempts, 0) + 1 WHERE id = ?", String(err.message || err).slice(0, 500), row.id);
    }
  }
  // Failed emails are tried again (5, 30 and 120 minutes later) by whichever server claims the retry.
  async function retryEmails() {
    const rows = await db.all("SELECT * FROM outbox WHERE status = 'failed' AND COALESCE(attempts, 0) < 4 AND created_at > ? ORDER BY created_at LIMIT 50", now() - 86400000);
    const waits = [0, 5, 30, 120];
    for (const row of rows) {
      const a = row.attempts || 1;
      if (now() - row.created_at < waits[Math.min(a, 3)] * 60000) continue;
      if (!(await db.claim(`email:${row.id}:${a}`, cluster ? cluster.id : null))) continue;
      const cfg = cfgFor(row.project);
      if (cfg) await deliverEmail(cfg, row);
    }
  }
  if (cluster) cluster.every(60000, retryEmails, 'email retry');

  async function notify(project, userId, { title, body, source, changeId }) {
    const n = { id: uid('ntf_'), title: String(title).slice(0, 200), body: String(body || '').slice(0, 4000), source: source || 'Liquid', changeId: changeId || null, read: false, createdAt: now() };
    await db.run('INSERT INTO notifications (id, project, user_id, title, body, source, change_id, read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)', n.id, project, userId, n.title, n.body, n.source, n.changeId, n.createdAt);
    pushUser(project, userId, 'notification', n);
    return n;
  }

  function makeHost({ project, user, person = null, owner = false, changeId, changeTitle, dryRun, captured }) {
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
          const r = await db.get('SELECT value FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', project, user.id, changeId, key);
          return r ? pj(r.value) : null;
        },
        async set(k, v) {
          const key = storeKey(k); const val = j(v ?? null);
          if (val.length > 100_000) throw new Error('store values are limited to 100 KB');
          if (dryRun) { overlay.set(key, v); captured.store.push({ key, value: v }); return true; }
          await db.run('INSERT INTO store (project, user_id, change_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', project, user.id, changeId, key, val, now());
          pushUser(project, user.id, 'store', { changeId, key, value: v });
          return true;
        },
        async delete(k) {
          const key = storeKey(k);
          if (dryRun) { overlay.set(key, null); captured.store.push({ key, deleted: true }); return true; }
          await db.run('DELETE FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key = ?', project, user.id, changeId, key);
          pushUser(project, user.id, 'store', { changeId, key, value: undefined });
          return true;
        },
        async list(prefix = '') {
          const rows = await db.all("SELECT key, value FROM store WHERE project = ? AND user_id = ? AND change_id = ? AND key LIKE ? ESCAPE '\\' ORDER BY key LIMIT 500", project, user.id, changeId, `${String(prefix).replace(/[\\%_]/g, '\\$&')}%`);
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
        const r = await data.run(project, { user: person || user, owner, changeId: changeId === 'test' ? null : changeId, dryRun, source: 'server function' }, String(name), op || {});
        if (dryRun && ['insert', 'update', 'delete'].includes(op && op.kind)) captured.data = (captured.data || []).concat([{ connector: name, kind: op.kind, table: op.table, count: r.count }]);
        return r;
      },
      async notify(title, body) {
        if (dryRun) { captured.notifications.push({ title, body }); return { simulated: true }; }
        await notify(project, user.id, { title, body, source: changeTitle, changeId });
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
        const count = ((await db.get('SELECT COUNT(*) AS n FROM outbox WHERE project = ? AND user_id = ? AND created_at > ?', project, user.id, since)) || {}).n || 0;
        if (count >= (fcfg.maxEmailsPerDay || 20)) throw new Error('daily email limit reached for this person');
        const row = { id: uid('eml_'), to_addr: user.email, subject: subject.slice(0, 200), text: text.slice(0, 50000), html: html.slice(0, 100000) };
        await db.run('INSERT INTO outbox (id, project, user_id, to_addr, subject, text, html, change_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', row.id, project, user.id, row.to_addr, row.subject, row.text, row.html, changeId, 'queued', now());
        await deliverEmail(cfg, row);
        const status = ((await db.get('SELECT status FROM outbox WHERE id = ?', row.id)) || {}).status;
        if (status === 'stored') await notify(project, user.id, { title: `Email: ${row.subject}`, body: text || html.replace(/<[^>]+>/g, ' '), source: changeTitle, changeId });
        return { sent: status === 'sent', status, to: user.email };
      },
    };
  }

  async function callCapability(cfg, name, payload, user, kind) {
    const cap = (cfg.capabilities || []).find((c) => c.name === name);
    if (!cap) throw new Error(`the app has no server capability "${name}". Available: ${(cfg.capabilities || []).map((c) => c.name).join(', ') || 'none'}`);
    // Signed with backendSecret (LIQUID_BACKEND_SECRET) when set: a secret your backend only uses to verify Liquid,
    // which can't mint user tokens. identity.secret (LIQUID_SECRET) otherwise, as before.
    const secret = resolveRef(cfg.backendSecret) || cfg.identity.secret;
    if (!secret) throw new Error('server capabilities need a shared secret so the app can verify Liquid\'s requests: set LIQUID_BACKEND_SECRET (backendSecret), or LIQUID_SECRET');
    const method = String(cap.method || (kind === 'call' ? 'POST' : 'GET')).toUpperCase();
    const url = new URL(cap.url);
    let body = '';
    if (method === 'GET') { for (const [k, v] of Object.entries(payload || {})) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
    else body = JSON.stringify(payload || {});
    const headers = { ...signRequest(secret, { userId: user.id, body, method, path: url.pathname + url.search, email: user.email, tenant: user.tenant, name: user.name }), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const res = await fetch(url, { method, headers, body: body || undefined, signal: AbortSignal.timeout(Math.min(Number(cap.timeoutMs) || 8000, 60000)) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${name} failed with ${res.status}: ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch (_) { return text; }
  }

  async function userRow(project, userId) {
    return (await db.get('SELECT * FROM users WHERE project = ? AND id = ?', project, userId)) || { id: userId, name: userId };
  }

  async function invoke({ project, userId, changeId, name, input = null, trigger = 'call', version = null, code = null, dryRun = false }) {
    const cfg = cfgFor(project);
    if (!cfg.functions || cfg.functions.enabled === false) throw Object.assign(new Error('server functions are turned off for this project'), { status: 403 });
    const c = changeId ? await changes.get(changeId) : null;
    let fnCode = code;
    if (!fnCode) {
      if (!c) throw Object.assign(new Error('no such change'), { status: 404 });
      const v = await changes.versionOf(changeId, version || c.current_version || (await changes.latestVersionNumber(changeId)));
      const fn = v && v.server.find((f) => f.name === name);
      if (!fn) throw Object.assign(new Error(`this change has no server function "${name}"`), { status: 404 });
      fnCode = fn.code;
    }
    const u = await userRow(project, userId);
    const user = { id: u.id, name: u.name || u.id, email: u.email || null, tenant: u.tenant || null, timezone: u.timezone || cfg.functions.defaultTimezone || 'UTC' };
    const captured = { emails: [], notifications: [], store: [], actions: [] };
    const owner = !!u.owner || ((cfg.identity && cfg.identity.owners) || []).includes(u.id);
    // Previews (a version that is not live yet) never write real data either.
    const person = personOf ? await personOf(project, userId) : null;
    const host = makeHost({ project, user, person, owner, changeId: changeId || 'test', changeTitle: c ? c.title : 'Test', dryRun: dryRun || trigger === 'preview', captured });
    const r = await runFunction({ code: fnCode, name, input, user, change: { id: changeId, title: c ? c.title : '' }, host, limits: cfg.functions.limits || {} });
    if (onRun) { try { onRun({ trigger, ok: r.ok, ms: r.ms, dryRun: !!dryRun }); } catch (_) {} }
    if (!dryRun) {
      await db.run('INSERT INTO fn_runs (id, project, user_id, change_id, name, trigger, status, ms, logs, error, result, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        uid('fnr_'), project, userId, changeId, name, trigger, r.ok ? 'ok' : 'error', r.ms, j(r.logs), r.error || null, r.ok ? j(r.result)?.slice(0, 4000) : null, now());
    }
    return dryRun ? { ...r, simulated: captured } : r;
  }

  // ---------- schedules ----------
  // Every server keeps the jobs in memory, but each firing is claimed in the database first, so with several servers
  // a job runs once. Edits on one server reach the others over the cluster bus, and a periodic resync catches anything
  // missed.
  const SCHEDULED_ROWS = "SELECT c.id, c.project, c.user_id, c.title, c.current_version, v.server FROM changes c JOIN versions v ON v.change_id = c.id AND v.version = c.current_version WHERE c.scope = 'user' AND c.enabled = 1 AND c.status IN ('active','broken','repairing') AND c.current_version IS NOT NULL";
  const MIN_INTERVAL_MS = 60000;

  function stopJobs(changeId) {
    for (const [key, j2] of jobs) if (key.startsWith(`${changeId}:`)) { j2.job.stop(); jobs.delete(key); }
  }

  // Scheduled functions share a few slots per server (limits.maxConcurrentScheduled), and each firing waits a random
  // moment within its minute (functions.scheduleJitterMs), so "every weekday at 9:00" for thousands of people is a
  // steady trickle rather than one burst of sandboxes (each holds WebAssembly memory that is never given back).
  let schedActive = 0; const schedWaiting = [];
  const schedAcquire = (limit) => new Promise((resolve) => { if (schedActive < limit) { schedActive++; resolve(); } else schedWaiting.push(resolve); });
  const schedRelease = () => { const next = schedWaiting.shift(); if (next) next(); else schedActive--; };
  async function fire(c, fn) {
    // one firing per minute slot across every server sharing this database
    const slot = Math.floor(Date.now() / MIN_INTERVAL_MS);
    const cfg0 = cfgFor(c.project) || {};
    const jv = cfg0.functions && cfg0.functions.scheduleJitterMs;
    const jitter = jv == null ? 15000 : Math.max(0, Number(jv) || 0);
    if (jitter) await new Promise((r) => { const tm = setTimeout(r, Math.floor(Math.random() * Math.min(jitter, 50000))); tm.unref?.(); });
    if (!(await db.claim(`fire:${c.id}:${fn.name}:${slot}`, cluster ? cluster.id : null))) return;
    await schedAcquire(Math.max(1, Number(cfg0.limits && cfg0.limits.maxConcurrentScheduled) || 8));
    try { await fireNow(c, fn); } finally { schedRelease(); }
  }
  async function fireNow(c, fn) {
    // the change may have been switched off or edited on another server since this job was set up
    const cur = await db.get(`${SCHEDULED_ROWS} AND c.id = ?`, c.id);
    const still = cur && (pj(cur.server, []) || []).find((f) => f.name === fn.name && f.schedule === fn.schedule);
    if (!still) { await scheduleLocal(c.id); return; }
    try {
      const r = await invoke({ project: c.project, userId: c.user_id, changeId: c.id, name: fn.name, trigger: 'schedule' });
      if (!r.ok) await notify(c.project, c.user_id, { title: `“${c.title}” could not run`, body: r.error, source: 'Liquid', changeId: c.id });
    } catch (e) { log.error('[liquid] scheduled function failed', e.message); }
  }

  async function addJobs(row) {
    const cfg = cfgFor(row.project);
    if (!cfg || !cfg.functions || cfg.functions.enabled === false) return [];
    const fns = (pj(row.server, []) || []).filter((f) => f && f.schedule);
    if (!fns.length) return [];
    const u = await userRow(row.project, row.user_id);
    const out = [];
    for (const fn of fns) {
      const timezone = fn.timezone || u.timezone || cfg.functions.defaultTimezone || 'UTC';
      const signature = `${row.current_version}|${fn.schedule}|${timezone}`;
      const key = `${row.id}:${fn.name}`;
      const have = jobs.get(key);
      if (have && have.signature === signature) { out.push({ name: fn.name, schedule: fn.schedule, timezone, next: have.job.nextRun() ? have.job.nextRun().toISOString() : null }); continue; }
      if (have) { have.job.stop(); jobs.delete(key); }
      try {
        const job = new Cron(fn.schedule, { timezone, protect: true, catch: (e) => log.error('[liquid] schedule error', e) }, () => fire(row, fn));
        const a = job.nextRun(); const b = a && job.nextRuns(2)[1];
        if (a && b && b - a < MIN_INTERVAL_MS) { job.stop(); log.warn(`[liquid] schedule "${fn.schedule}" runs more than once a minute; ignored`); continue; }
        jobs.set(key, { job, signature, project: row.project, title: row.title, userId: row.user_id, changeId: row.id, name: fn.name });
        out.push({ name: fn.name, schedule: fn.schedule, timezone, next: a ? a.toISOString() : null });
      } catch (e) { log.error('[liquid] bad schedule', fn.schedule, e.message); }
    }
    return out;
  }

  async function scheduleLocal(changeId) {
    const row = await db.get(`${SCHEDULED_ROWS} AND c.id = ?`, changeId);
    if (!row) { stopJobs(changeId); return []; }
    const keep = new Set((pj(row.server, []) || []).filter((f) => f && f.schedule).map((f) => `${changeId}:${f.name}`));
    for (const [key, j2] of jobs) if (key.startsWith(`${changeId}:`) && !keep.has(key)) { j2.job.stop(); jobs.delete(key); }
    return addJobs(row);
  }

  async function schedule(changeId) {
    const out = await scheduleLocal(changeId);
    if (cluster) cluster.publish('schedule', { changeId }).catch(() => {});
    return out;
  }
  async function unschedule(changeId) {
    stopJobs(changeId);
    if (cluster) cluster.publish('schedule', { changeId, stop: true }).catch(() => {});
  }
  if (cluster) cluster.on('schedule', (m, meta) => { if (!meta.local) return m.stop ? stopJobs(m.changeId) : scheduleLocal(m.changeId); });

  async function scheduleAll() {
    const rows = await db.all(`${SCHEDULED_ROWS} AND c.has_schedule = 1`);
    const seen = new Set();
    for (const r of rows) { seen.add(r.id); await addJobs(r); }
    for (const [key, j2] of jobs) if (!seen.has(j2.changeId)) { j2.job.stop(); jobs.delete(key); }
    return jobs.size;
  }

  function listSchedules(project) {
    const out = [];
    for (const j2 of jobs.values()) {
      if (project && j2.project !== project) continue;
      out.push({ changeId: j2.changeId, name: j2.name, title: j2.title, userId: j2.userId, pattern: j2.job.getPattern(), next: j2.job.nextRun() ? j2.job.nextRun().toISOString() : null });
    }
    return out;
  }

  function stopAll() { for (const j2 of jobs.values()) j2.job.stop(); jobs.clear(); }

  return { invoke, schedule, unschedule, scheduleAll, listSchedules, stopAll, notify };
}
