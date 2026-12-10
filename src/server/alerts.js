// Alerts for the app's owners, sent to a webhook: Slack and Microsoft Teams incoming webhooks, Discord, Google Chat,
// or your own endpoint. Configured per project:
//   "alerts": { "webhook": "env:SLACK_WEBHOOK_URL", "events": ["needs-attention", "request", "suggestion", "budget", "budget-warning", "environment"] }
// The body has "text" (what chat tools display) plus the details as fields. With alerts.secret set, it is signed
// like Liquid's other webhooks (X-Liquid-Timestamp, X-Liquid-Signature = HMAC-SHA256 of "<timestamp>.<body>").
import crypto from 'node:crypto';
import { resolveRef } from './identity.js';
import { brandName } from './policy.js';

// (repair-ready: a repaired change for everyone is waiting for an owner to use it; until then it stays broken for everyone;
// budget: a daily AI limit (app, tenant, owner, server) is used up; budget-warning: one is 80 % used, once a day each;
// environment: pages report something in the browser stops changes from running (Trusted Types or CSP refusing them,
// storage blocked): the page's setup, not a broken change, so nothing is repaired; once a day per project)
export const ALERT_EVENTS = ['needs-attention', 'request', 'suggestion', 'budget', 'budget-warning', 'repair-failed', 'repair-ready', 'environment'];
// every event Liquid can send; config naming any other is refused at start
export const ALL_ALERT_EVENTS = [...ALERT_EVENTS];

// Which chat tool a webhook belongs to, by its address: how text from people and the agent (a request, a change's
// title, a person's id) must be escaped so it can't become markup there.
export function alertChannel(url) {
  let u; try { u = new URL(String(url)); } catch (_) { return 'generic'; }
  const h = u.hostname.toLowerCase();
  // (Discord's Slack-compatible endpoints end in /slack; Mattermost's incoming webhooks are /hooks/<id> and take Slack's format)
  if (h === 'hooks.slack.com' || h.endsWith('.slack.com') || /\/slack\/?$/.test(u.pathname) || /^\/hooks\/[A-Za-z0-9]+\/?$/.test(u.pathname)) return 'slack';
  if (h === 'chat.googleapis.com') return 'google-chat';
  if (h === 'discord.com' || h === 'discordapp.com' || h.endsWith('.discord.com')) return 'discord';
  if (h.endsWith('.webhook.office.com') || h === 'outlook.office.com' || h.endsWith('.logic.azure.com') || h.endsWith('.powerplatform.com') || h.endsWith('.office365.com')) return 'teams';
  return 'generic';
}
// Text made safe for a channel. Slack (and Slack-compatible): &, <, > escaped and <!channel>, <@user>, <#channel>
// sequences removed (no mass mentions, no disguised <url|text> links); Google Chat (no entity decoding): the angle
// brackets become look-alikes; Teams and Discord (markdown): link syntax escaped, Discord's @everyone/@here defused;
// email: HTML-escaped; anything else (your own endpoint, which may pass it on to one of those): Slack's special
// sequences removed and angle brackets made look-alikes.
export function escapeAlertText(text, channel = 'generic') {
  let t = String(text ?? '');
  const strip = (x) => x.replace(/<\s*[!@#][^>]*>/g, '');
  if (channel === 'slack') return strip(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (channel === 'google-chat' || channel === 'generic') return strip(t).replace(/</g, '‹').replace(/>/g, '›');
  if (channel === 'teams' || channel === 'discord') {
    t = strip(t).replace(/([\\[\]()`*_~|])/g, '\\$1').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (channel === 'discord') t = t.replace(/@(everyone|here)\b/gi, '@\u200b$1').replace(/&lt;/g, '\\<').replace(/&gt;/g, '\\>');
    return t;
  }
  if (channel === 'email') return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  return strip(t).replace(/</g, '‹').replace(/>/g, '›');
}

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
    // the prefix is the product's name: Liquid, or brand.name when the owner white-labels it. The text (which carries
    // what people and the agent wrote) is escaped for the chat tool the webhook belongs to; the fields stay as they are
    // (for your own endpoint), except names chat tools act on.
    const hookUrl = resolveRef(a.webhook);
    const channel = alertChannel(hookUrl);
    const safe = { ...fields };
    for (const k of ['channel', 'username', 'icon_url', 'icon_emoji', 'blocks', 'attachments', 'embeds', 'content', 'avatar_url', 'tts', 'allowed_mentions']) delete safe[k];
    const body = JSON.stringify({ text: escapeAlertText(`${brandName(cfg)} · ${project}: ${text}${url ? `\n${url}` : ''}`, channel), event, project, url, ...safe, ...(channel === 'discord' ? { allowed_mentions: { parse: [] } } : {}) });
    const secret = resolveRef(a.secret);
    const ts = Date.now();
    const headers = { 'Content-Type': 'application/json', ...(secret ? { 'X-Liquid-Timestamp': String(ts), 'X-Liquid-Signature': crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex') } : {}) };
    try {
      const res = await fetch(hookUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
      if (!res.ok) log.warn(`[liquid] alert webhook answered ${res.status}`);
    } catch (e) { log.warn(`[liquid] alert webhook failed: ${e.message}`); }
  };
}
