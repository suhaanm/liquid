// Alerts for the app's owners, sent to a webhook: Slack and Microsoft Teams incoming webhooks, Discord, Google Chat,
// or your own endpoint. Configured per project:
//   "alerts": { "webhook": "env:SLACK_WEBHOOK_URL", "events": ["needs-attention", "request", "suggestion", "budget"] }
// The body has "text" (what chat tools display) plus the details as fields. With alerts.secret set, it is signed
// like Liquid's other webhooks (X-Liquid-Timestamp, X-Liquid-Signature = HMAC-SHA256 of "<timestamp>.<body>").
import crypto from 'node:crypto';
import { resolveRef } from './identity.js';

export const ALERT_EVENTS = ['needs-attention', 'request', 'suggestion', 'budget', 'repair-failed'];

export function createAlerts({ cfgFor, log = console, db = null, cluster = null }) {
  const recent = new Map(); // dedupe: the same alert at most once an hour per server
  return async function alert(project, event, { text, url = null, ...fields } = {}) {
    const cfg = cfgFor(project);
    const a = cfg && cfg.alerts;
    if (!a || !a.webhook) return;
    const events = Array.isArray(a.events) && a.events.length ? a.events : ALERT_EVENTS;
    if (!events.includes(event)) return;
    const key = `${project}:${event}:${fields.changeId || ''}:${text}`;
    if (recent.has(key) && Date.now() - recent.get(key) < 3600000) return;
    recent.set(key, Date.now());
    if (recent.size > 1000) recent.delete(recent.keys().next().value);
    // several servers: only one sends it
    if (db && !(await db.claim(`alert:${crypto.createHash('sha1').update(key).digest('hex')}:${Math.floor(Date.now() / 3600000)}`, cluster ? cluster.id : null))) return;
    const body = JSON.stringify({ text: `Liquid · ${project}: ${text}${url ? `\n${url}` : ''}`, event, project, url, ...fields });
    const secret = resolveRef(a.secret);
    const ts = Date.now();
    const headers = { 'Content-Type': 'application/json', ...(secret ? { 'X-Liquid-Timestamp': String(ts), 'X-Liquid-Signature': crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex') } : {}) };
    try {
      const res = await fetch(resolveRef(a.webhook), { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
      if (!res.ok) log.warn(`[liquid] alert webhook answered ${res.status}`);
    } catch (e) { log.warn(`[liquid] alert webhook failed: ${e.message}`); }
  };
}
