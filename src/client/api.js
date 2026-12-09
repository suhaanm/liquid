// Talks to the Liquid server: sessions, JSON requests, and server-sent event streams over fetch
// (so the session token travels in a header, never in a URL).
//
// Built for hostile networks: sessions renew themselves before they expire (and on a 401), a stream that goes quiet
// for 45 seconds is replaced, and when a proxy buffers or blocks event streams altogether, streams fall back to
// polling. Hidden tabs let their stream go after a minute and catch up when they come back.
import { stringify } from './json.js';
const nativeFetch = typeof window !== 'undefined' && window.fetch ? window.fetch.bind(window) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// One session per tab and person: each page of a multi-page app (every navigation a fresh load) reuses it while it is
// valid instead of signing in again, which matters when thousands of people share one address behind a NAT. The
// identity is kept only as a hash; a different person or token gets a new session.
function fingerprint(parts) {
  const s = stringify(parts);
  let a = 0x811c9dc5; let b = 0x9747b28c ^ s.length;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 0x5bd1e995); b ^= b >>> 13; }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}
const store = () => { try { return window.sessionStorage; } catch (_) { return null; } };

export class LiquidApi {
  // A small request that outlives the page (sent while it unloads), with the session.
  beacon(path, body) {
    if (!nativeFetch || !this.token) return;
    nativeFetch(this.server + path, { method: 'POST', keepalive: true, mode: 'cors', credentials: this.credentials, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` }, body: stringify(body) }).catch(() => {});
  }

  constructor({ server, project, credentials = 'omit' }) {
    this.server = String(server).replace(/\/$/, '');
    this.project = project;
    this.credentials = credentials === 'include' ? 'include' : 'omit';
    this.token = null;
    this.session = null;
    this.identity = null;
    this.reauth = null; // optional async () => identity: a fresh token from the app when the old one expired
    this.online = true;
    this.listeners = new Set();
    this.renewTimer = null;
    this.renewing = null;
  }

  onStatus(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  setOnline(v) { if (this.online !== v) { this.online = v; for (const fn of this.listeners) try { fn(v); } catch (_) {} } }

  get sessionKey() { return `liquid:session:${this.project}`; }

  async start(identity) {
    const fp = fingerprint([this.server, this.project, identity || null]);
    try {
      const c = JSON.parse((store() && store().getItem(this.sessionKey)) || 'null');
      // reused for at most ten minutes, so a change of role, tenant or claims reaches the next page load soon
      if (c && c.fp === fp && c.res && c.res.session && c.res.expiresIn && Date.now() < c.at + Math.min(c.res.expiresIn * 750, 10 * 60000)) { this.adopt(c.res, identity, c.at); return c.res; }
    } catch (_) { /* no usable saved session */ }
    const body = { project: this.project, ...identity };
    const res = await this.request('POST', '/v1/session', body, { auth: false, retries: 2 });
    this.adopt(res, identity);
    return res;
  }

  adopt(res, identity, at = Date.now()) {
    this.token = res.session;
    this.session = res;
    this.identity = identity;
    try { if (store()) store().setItem(this.sessionKey, stringify({ fp: fingerprint([this.server, this.project, identity || null]), at, res })); } catch (_) {}
    clearTimeout(this.renewTimer);
    // Renew at 80% of the session's life, so a tab left open all day keeps working.
    if (res.expiresIn) { const due = res.expiresIn * 800 - (Date.now() - at); this.renewTimer = setTimeout(() => { this.renew().catch(() => {}); }, Math.max(60000, due)); if (this.renewTimer.unref) this.renewTimer.unref(); }
  }

  // A new session for the same person: the same identity first, then a fresh one from the app (reauth) if the old
  // token was refused (it had expired, or the person signed in again).
  renew() {
    if (this.renewing) return this.renewing;
    this.renewing = (async () => {
      const attempts = [this.identity];
      if (this.reauth) attempts.push(null);
      let lastErr;
      for (const a of attempts) {
        try {
          const ident = a || (await this.reauth());
          if (!ident) continue;
          const res = await this.request('POST', '/v1/session', { project: this.project, ...ident }, { auth: false, retries: 1 });
          this.adopt(res, ident);
          return res;
        } catch (e) { lastErr = e; if (!e.status || e.status >= 500) throw e; }
      }
      throw lastErr || new Error('could not renew the Liquid session');
    })().finally(() => { this.renewing = null; });
    return this.renewing;
  }

  async request(method, path, body, { auth = true, timeout = 20000, retries = 0, signal } = {}) {
    if (!nativeFetch) throw new Error('fetch is not available');
    let attempt = 0; let renewed = false;
    for (;;) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeout);
      if (signal) signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
      try {
        const headers = { Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
        const res = await nativeFetch(this.server + path, { method, headers, body: body === undefined ? undefined : stringify(body), signal: ctrl.signal, credentials: this.credentials, mode: 'cors' });
        this.setOnline(true);
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (_) { data = { error: text }; }
        if (!res.ok) {
          const err = new Error((data && (data.error || data.message)) || `Liquid server error ${res.status}`);
          err.status = res.status; err.data = data;
          throw err;
        }
        return data;
      } catch (e) {
        // An expired session is renewed once, then the request is sent again.
        if (e.status === 401 && auth && this.identity && !renewed) { renewed = true; try { await this.renew(); continue; } catch (_) { throw e; } }
        const network = !e.status;
        if (network) this.setOnline(false);
        if (network && attempt < retries && !(signal && signal.aborted)) { attempt++; await sleep(400 * 2 ** attempt); continue; }
        throw e;
      } finally { clearTimeout(timer); }
    }
  }

  get(p, o) { return this.request('GET', p, undefined, o); }
  post(p, b, o) { return this.request('POST', p, b ?? {}, o); }
  put(p, b, o) { return this.request('PUT', p, b, o); }
  patch(p, b, o) { return this.request('PATCH', p, b, o); }
  del(p, o) { return this.request('DELETE', p, undefined, o); }

  // Server-sent events with automatic reconnect. onEvent(type, data, id). Returns a stop function.
  //   poll(lastId) -> { events: [{type, data, id}], done }: used when streams don't get through (buffering proxies).
  //   pauseWhenHidden: let the stream go after a minute in a background tab; onResume runs when it comes back.
  stream(path, onEvent, { reconnect = true, onOpen, onError, poll = null, pollMs = 2000, pauseWhenHidden = false, onResume } = {}) {
    let stopped = false; let ctrl = null; let lastId = null; let backoff = 800; let silentFailures = 0; let polling = false;
    let hiddenTimer = null; let paused = false; let wake = null;
    const deliver = (type, parsed, id) => {
      if (id != null) lastId = id;
      if (type === 'ping') return;
      if (type === 'end') { stopped = true; return; }
      try { onEvent(type, parsed, id); } catch (e) { console.error('[liquid] stream handler', e); }
    };
    const waitForWake = () => new Promise((r) => { wake = r; });
    const onVisibility = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        clearTimeout(hiddenTimer);
        hiddenTimer = setTimeout(() => { paused = true; try { ctrl && ctrl.abort(new Error('hidden')); } catch (_) {} }, 60000);
      } else {
        clearTimeout(hiddenTimer);
        if (paused) { paused = false; if (wake) { const w = wake; wake = null; w(); } if (onResume) try { onResume(); } catch (_) {} }
      }
    };
    // Leaving the page (or entering the back/forward cache) closes the stream; coming back reopens it.
    const onPageHide = () => { paused = true; try { ctrl && ctrl.abort(new Error('pagehide')); } catch (_) {} };
    const onPageShow = (e) => { if (e.persisted && paused) { paused = false; if (wake) { const w = wake; wake = null; w(); } if (onResume) try { onResume(); } catch (_) {} } };
    if (typeof window !== 'undefined') {
      if (pauseWhenHidden) document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('pageshow', onPageShow);
    }

    const once = async () => {
      ctrl = new AbortController();
      let gotBytes = false; let watchdog = null;
      const arm = (ms) => { clearTimeout(watchdog); watchdog = setTimeout(() => { try { ctrl.abort(new Error('idle')); } catch (_) {} }, ms); };
      try {
        // The server sends 2 KB at once and a ping every 15 s: nothing within 10 s means a proxy is holding the
        // stream back; 45 s of silence later means it died without closing.
        arm(10000);
        const sep = path.includes('?') ? '&' : '?';
        const url = this.server + path + (lastId != null ? `${sep}after=${encodeURIComponent(lastId)}` : '');
        const res = await nativeFetch(url, { headers: { Accept: 'text/event-stream', Authorization: `Bearer ${this.token}` }, signal: ctrl.signal, credentials: this.credentials, mode: 'cors', cache: 'no-store' });
        if (!res.ok || !res.body) { const e = new Error(`stream ${res.status}`); e.status = res.status; throw e; }
        this.setOnline(true); backoff = 800;
        onOpen && onOpen();
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          gotBytes = true; silentFailures = 0; arm(45000);
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
            let type = 'message'; let data = ''; let id = null;
            for (const line of chunk.split('\n')) {
              if (line.startsWith(':')) continue;
              const c = line.indexOf(':');
              const k = c < 0 ? line : line.slice(0, c);
              const v = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
              if (k === 'event') type = v; else if (k === 'data') data += (data ? '\n' : '') + v; else if (k === 'id') id = v;
            }
            if (!data && type === 'message') continue;
            let parsed = data;
            try { parsed = data ? JSON.parse(data) : null; } catch (_) {}
            deliver(type, parsed, id);
            if (stopped) break;
          }
          if (stopped) break;
        }
        return 'closed';
      } catch (e) {
        if (stopped || paused) return 'stopped';
        if (e.status === 401 && this.identity) { try { await this.renew(); return 'retry'; } catch (_) { onError && onError(e); return 'fatal'; } }
        if (e.status === 401 || e.status === 403 || e.status === 404) { onError && onError(e); return 'fatal'; }
        if (!gotBytes) silentFailures++;
        if (!e.status && !gotBytes) this.setOnline(false);
        onError && onError(e);
        return 'error';
      } finally { clearTimeout(watchdog); }
    };

    const pollOnce = async () => {
      try {
        const r = await poll(lastId);
        this.setOnline(true);
        for (const ev of (r && r.events) || []) deliver(ev.type, ev.data, ev.id);
        if (r && r.done) stopped = true;
      } catch (e) {
        if (e.status === 401 || e.status === 403 || e.status === 404) { onError && onError(e); stopped = true; return; }
      }
    };

    const run = async () => {
      while (!stopped) {
        if (paused) { await waitForWake(); continue; }
        if (polling) { await pollOnce(); if (!stopped) await sleep(pollMs); continue; }
        const r = await once();
        if (r === 'fatal' || stopped) return;
        if (r === 'stopped') continue;
        if (r === 'retry') continue;
        // Two streams in a row that never delivered a byte: something in between buffers them. Poll instead.
        if (poll && silentFailures >= 2) { polling = true; if (typeof console !== 'undefined') console.info('[liquid] live updates are blocked on this network; polling instead'); continue; }
        if (!reconnect) return;
        if (r === 'closed') { backoff = 800; await sleep(300); continue; }
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30000);
      }
    };
    run().finally(() => {
      clearTimeout(hiddenTimer);
      if (typeof window !== 'undefined') {
        if (pauseWhenHidden) document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
      }
    });
    return () => { stopped = true; if (wake) { const w = wake; wake = null; w(); } try { ctrl && ctrl.abort(); } catch (_) {} };
  }
}
