// Talks to the Liquid server: sessions, JSON requests, and server-sent event streams over fetch
// (so the session token travels in a header, never in a URL).
//
// Built for hostile networks: sessions renew themselves before they expire (and on a 401), a stream that goes quiet
// for 45 seconds is replaced, and when a proxy buffers or blocks event streams altogether, streams fall back to
// polling. Hidden tabs let their stream go after a minute and catch up when they come back.
//
// Every request says which Liquid it comes from (X-Liquid-Client: the version), so a server can tell a page running
// an old copy (a cached script, an app bundle not yet rebuilt) to reload: a 426 answer with code "client-outdated", or
// a "reload" event on a stream, reaches onOutdated().
//
// The session token is kept where nothing else running in the page (an injected script, a change) can reach it, even
// by replacing built-ins after Liquid loaded:
// - it is held under a module-private symbol on the api object, which is never handed out (not on Liquid.core either);
// - request headers and fetch's options are null-prototype objects built in one go, the token last: no setter or
//   getter added to Object.prototype ever sees them (fetch reads its options' missing fields through the prototype);
// - the answer that carries it (POST /v1/session) is read through XMLHttpRequest with the functions the page had when
//   Liquid loaded, never through a promise (a replaced Promise.prototype.constructor or then() would see what it
//   resolves to), and the token is taken out before anything else reads the answer;
// - the fetch, JSON, encodeURIComponent and Reflect.apply used with it are the page's when Liquid loaded.
// An owner's session (or an admin role's, or an owner's away from owners.from) is never kept in sessionStorage either:
// each page signs them in. Guests and people keep theirs for the tab's next page, as before.
import { stringify, parse } from './json.js';
const W = typeof window !== 'undefined' ? window : null;
let nativeFetch = W && typeof W.fetch === 'function' ? W.fetch.bind(W) : null;
// (a page that only gets fetch later, from a polyfill: the one it has at Liquid's first request)
const netFetch = () => nativeFetch || (W && typeof W.fetch === 'function' ? (nativeFetch = W.fetch.bind(W)) : null);
const apply = Reflect.apply; const encode = encodeURIComponent;
const resText = typeof Response === 'function' && Response.prototype && typeof Response.prototype.text === 'function' ? Response.prototype.text : null;
const readText = (res) => (resText ? apply(resText, res, []) : res.text());
const accessor = (o, k, which) => { for (let p = o; p; p = Object.getPrototypeOf(p)) { const d = Object.getOwnPropertyDescriptor(p, k); if (d) return d[which] || null; } return null; };
const XHR = W && typeof W.XMLHttpRequest === 'function' ? W.XMLHttpRequest : null;
const XP = XHR && XHR.prototype;
const xhr = XP && { open: XP.open, send: XP.send, header: XP.setRequestHeader, abort: XP.abort, on: W.EventTarget && W.EventTarget.prototype.addEventListener, status: accessor(XP, 'status', 'get'), text: accessor(XP, 'responseText', 'get'), creds: accessor(XP, 'withCredentials', 'set') };
const xhrOk = !!(xhr && xhr.open && xhr.send && xhr.header && xhr.abort && xhr.on && xhr.status && xhr.text && xhr.creds);
const VAULT = Symbol('session');
const tokenOf = (api) => api[VAULT] || null;
// The session answer as the rest of Liquid (and the app) sees it: without the token.
export function publicSession(res) { if (!res || typeof res !== 'object') return res; const { session: _token, ...rest } = res; return rest; }
// An owner's (or an admin role's, or an owner's away from owners.from) session: never written to storage page scripts can read.
const powerful = (res) => !!(res && (res.owner || res.admin || res.ownerAway));
// A link that signs the owner in with this session (the dashboard): for the widget's own trusted click only.
export function withSession(api, url) { const t = tokenOf(api); return t ? `${url}#session=${encode(t)}` : url; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitterRange = (lo, hi) => lo + Math.random() * (hi - lo);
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
    const f = netFetch(); const t = tokenOf(this);
    if (!f || !t || this.closed) return;
    f(this.server + path, { __proto__: null, method: 'POST', keepalive: true, mode: 'cors', credentials: this.credentials, headers: this.headers('application/json', true, t), body: stringify(body) }).catch(() => {});
  }

  constructor({ server, project, credentials = 'omit', client = null }) {
    this.server = String(server).replace(/\/$/, '');
    this.project = project;
    this.credentials = credentials === 'include' ? 'include' : 'omit';
    this.client = client; // this copy's version, sent as X-Liquid-Client
    this.clientHeader = !!client;
    this.headerProbes = 0; // see request(): tries without X-Liquid-Client after network-type failures
    this.streamsHeld = 0;  // when this page found event streams held back (its streams poll; see stream())
    this[VAULT] = null; // the session token (see the top of this file)
    this.session = null; // the session answer, without the token
    this.identity = null;
    this.reauth = null; // optional async () => identity: a fresh token from the app when the old one expired
    this.online = true;
    this.listeners = new Set();
    this.outdatedListeners = new Set();
    this.outdated = null;
    this.renewTimer = null;
    this.renewing = null;
    this.closed = false;
    this.life = typeof AbortController === 'function' ? new AbortController() : null; // aborted by close()
  }

  // Request headers, built in one go as a null-prototype object, the token last, never assigned to afterwards.
  // (noHeader: this one request goes without X-Liquid-Client; the shared setting only changes once that proves the
  // header was the problem)
  headers(accept, json, tok, noHeader = false) {
    return { __proto__: null, Accept: accept, ...(json ? { __proto__: null, 'Content-Type': 'application/json' } : null), ...(this.clientHeader && !noHeader ? { __proto__: null, 'X-Liquid-Client': `${this.client}` } : null), ...(tok ? { __proto__: null, Authorization: `Bearer ${tok}` } : null) };
  }

  onStatus(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  setOnline(v) { if (this.online !== v) { this.online = v; for (const fn of this.listeners) try { fn(v); } catch (_) {} } }

  // The server says this copy of Liquid is too old for it: told once (details: { minClient, error }).
  onOutdated(fn) { this.outdatedListeners.add(fn); if (this.outdated) try { fn(this.outdated); } catch (_) {} return () => this.outdatedListeners.delete(fn); }
  markOutdated(data) {
    if (this.outdated) return;
    this.outdated = { minClient: (data && data.minClient) || null, error: (data && (data.error || data.message)) || null, client: this.client };
    for (const fn of this.outdatedListeners) try { fn(this.outdated); } catch (_) {}
  }

  // Liquid.destroy(): requests in flight are abandoned and later ones refused, so nothing comes back to life.
  // whether a session is there (the token itself never leaves this module)
  get signedIn() { return !!tokenOf(this); }
  // a session minted elsewhere (liquid check's)
  useToken(t) { this[VAULT] = typeof t === 'string' && t ? t : null; }
  // the person changes (Liquid.identify): nothing of the last one's session stays, nothing renews it
  endSession() { this[VAULT] = null; this.session = null; this.identity = null; clearTimeout(this.renewTimer); }

  close() { this.closed = true; clearTimeout(this.renewTimer); try { if (this.life) this.life.abort(new Error('closed')); } catch (_) {} }

  get sessionKey() { return `liquid:session:${this.project}`; }
  // the next page of this tab signs in afresh (its saved session's answer is out of date)
  forgetSaved() { try { if (store()) store().removeItem(this.sessionKey); } catch (_) {} }

  async start(identity) {
    const fp = fingerprint([this.server, this.project, identity || null]);
    try {
      const c = parse((store() && store().getItem(this.sessionKey)) || 'null');
      // (an owner's session saved by an older Liquid is dropped, never used)
      if (c && powerful(c.res)) this.forgetSaved();
      // reused for at most ten minutes, so a change of role, tenant or claims reaches the next page load soon
      // (marked reused: what it says about the moment it was made, an admin's pause, may be out of date)
      else if (c && c.fp === fp && c.res && c.res.session && c.res.expiresIn && Date.now() < c.at + Math.min(c.res.expiresIn * 750, 10 * 60000)) { const res = publicSession(c.res); this.adopt(res, identity, c.at, c.res.session); return { ...res, reused: true }; }
    } catch (_) { /* no usable saved session */ }
    const body = { project: this.project, ...identity, client: this.client || undefined };
    let tok = null;
    const res = await this.request('POST', '/v1/session', body, { auth: false, retries: 2, onToken: (t) => { tok = t; } });
    this.adopt(res, identity, Date.now(), tok);
    return res;
  }

  // res: the session answer without the token; tok: the token, taken out of it as it arrived
  adopt(res, identity, at = Date.now(), tok = null) {
    this[VAULT] = typeof tok === 'string' && tok ? tok : null;
    this.session = res;
    this.identity = identity;
    // (guests and people keep theirs for the tab's next page; an owner's never goes where page scripts can read it)
    if (powerful(res) || !tok) this.forgetSaved();
    else { try { if (store()) store().setItem(this.sessionKey, stringify({ fp: fingerprint([this.server, this.project, identity || null]), at, res: { ...res, session: tok } })); } catch (_) {} }
    clearTimeout(this.renewTimer);
    // Renew at 80% of the session's life, so a tab left open all day keeps working; a renewal that fails (offline, the
    // server restarting) is tried again later (backing off), unless the server refused the person (401/403).
    if (res.expiresIn) {
      const due = res.expiresIn * 800 - (Date.now() - at);
      const attempt = (wait, first) => { this.renewTimer = setTimeout(() => { this.renew().catch((e) => { if (e && (e.status === 401 || e.status === 403) || this.closed) return; attempt(first ? 5000 : Math.min(wait * 2, 5 * 60000)); }); }, first ? Math.max(60000, due) : wait * (0.5 + Math.random())); if (this.renewTimer.unref) this.renewTimer.unref(); };
      attempt(0, true);
    }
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
          let tok = null;
          const res = await this.request('POST', '/v1/session', { project: this.project, ...ident, client: this.client || undefined }, { auth: false, retries: 1, onToken: (t) => { tok = t; } });
          this.adopt(res, ident, Date.now(), tok);
          return res;
        } catch (e) { lastErr = e; if (!e.status || e.status >= 500) throw e; }
      }
      throw lastErr || new Error('could not renew the Liquid session');
    })().finally(() => { this.renewing = null; });
    return this.renewing;
  }

  // A Liquid server older than 0.4 lets through only the request headers it knows (CORS), so any request carrying
  // X-Liquid-Client fails there like a network error (a session reused from an earlier page skips /v1/session, so
  // every request needs this). After such a failure a GET (or the session request) is tried again with the header (a
  // network blip passes), then without it; only if that one gets a real answer does the header stay off for the rest
  // of the page (a 426 "too old" answer to a request without the header proves nothing). Offline, the extra tries
  // fail too: three times a page at most. Other writes are never sent twice: the page's first requests are GETs.
  // onToken(token): this answer carries the session token (POST /v1/session): it is read through readSecret() and the
  // token handed to onToken, then taken out of what is returned.
  async request(method, path, body, { auth = true, timeout = 20000, retries = 0, signal, probe = true, noHeader = false, onToken = null } = {}) {
    const fetchFn = netFetch();
    if (!fetchFn) throw new Error('fetch is not available');
    let attempt = 0; let renewed = false;
    for (;;) {
      if (this.closed) throw new Error('Liquid was removed from this page');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeout);
      const links = [signal, this.life && this.life.signal].filter(Boolean).map((s) => [s, () => ctrl.abort(s.reason)]);
      for (const [s, fn] of links) s.addEventListener('abort', fn, { once: true });
      try {
        const tok = auth ? tokenOf(this) : null;
        const headers = this.headers('application/json', body !== undefined, tok, noHeader);
        const sentHeader = !!headers['X-Liquid-Client'];
        const payload = body === undefined ? undefined : stringify(body);
        let res; let data = null; let json = true;
        if (onToken && xhrOk) ({ res, data, json } = await this.readSecret(method, this.server + path, headers, payload, ctrl.signal, onToken));
        else {
          res = await fetchFn(this.server + path, { __proto__: null, method, headers, body: payload, signal: ctrl.signal, credentials: this.credentials, mode: 'cors' });
          const text = await readText(res);
          try { data = text ? parse(text) : null; } catch (_) { json = false; }
          if (onToken && data && typeof data === 'object' && typeof data.session === 'string') { onToken(data.session); delete data.session; } // (no XMLHttpRequest here)
        }
        this.setOnline(true);
        // Something between the page and Liquid answered instead (a captive portal, a proxy's or load balancer's error
        // page): never taken as Liquid's answer (an HTML page "succeeding" would empty the change list), never shown.
        if (!json && res.ok) { const e = new Error('The connection to Liquid returned something else (a sign-in page or a proxy\'s page?). Try again in a moment.'); e.code = 'bad-response'; throw e; }
        if (!json) data = { error: `The server answered with an error page (HTTP ${res.status}). Try again in a moment.`, code: 'error-page' };
        if (!res.ok) {
          // (only a request that said which Liquid it is can be told it's too old: a server with a minimum version
          // counts a request without the header as old)
          if ((res.status === 426 || (data && data.code === 'client-outdated')) && sentHeader) this.markOutdated(data);
          const err = new Error((data && (data.error || data.message)) || `Liquid server error ${res.status}`);
          err.status = res.status; err.data = data; if (data && typeof data.code === 'string') err.code = data.code; // (e.g. publish-from-dashboard, with data.url)
          throw err;
        }
        return data;
      } catch (e) {
        if (this.closed) throw e;
        // An expired session is renewed once, then the request is sent again.
        if (e.status === 401 && auth && this.identity && !renewed) { renewed = true; try { await this.renew(); continue; } catch (_) { throw e; } }
        const network = !e.status;
        if (network && probe && e.code !== 'bad-response' && this.clientHeader && this.headerProbes < 3 && !ctrl.signal.aborted && (method === 'GET' || path === '/v1/session')) {
          this.headerProbes++;
          // A blip, or a server that refuses the header? Once more as it was (a blip passes: the header stays), then
          // once without it.
          try { return await this.request(method, path, body, { auth, timeout, retries: 0, signal, probe: false, onToken }); }
          catch (e1) { if (e1.status) throw e1; }
          let out; let answered = false;
          try { out = await this.request(method, path, body, { auth, timeout, retries: 0, signal, probe: false, noHeader: true, onToken }); answered = true; }
          catch (e2) {
            // A 426 (or any "client-outdated") answer without the header says nothing about the header: the server
            // speaks it. Anything else it answers means the header was what it refused.
            const outdatedAnswer = e2.status === 426 || (e2.data && e2.data.code === 'client-outdated');
            if (e2.status && !outdatedAnswer) { this.clientHeader = false; throw e2; }
          }
          if (answered) { this.clientHeader = false; return out; }
        }
        if (network) this.setOnline(false);
        if (network && attempt < retries && !(signal && signal.aborted)) { attempt++; await sleep(400 * 2 ** attempt); continue; }
        throw e;
      } finally { clearTimeout(timer); for (const [s, fn] of links) s.removeEventListener('abort', fn); }
    }
  }

  // An answer that carries the token, read without promises or anything page code could have replaced since Liquid
  // loaded; resolves with { res: { ok, status }, data (the token taken out), json }. Network errors reject without a
  // status, like fetch's.
  readSecret(method, url, headers, payload, signal, onToken) {
    return new Promise((resolve, reject) => {
      const x = new XHR();
      const fail = (msg) => reject(new TypeError(msg));
      try {
        apply(xhr.open, x, [method, url, true]);
        apply(xhr.creds, x, [this.credentials === 'include']);
        for (const k in headers) apply(xhr.header, x, [k, headers[k]]);
        apply(xhr.on, x, ['load', () => {
          const status = apply(xhr.status, x, []); const text = apply(xhr.text, x, []);
          let data = null; let json = true;
          try { data = text ? parse(text) : null; } catch (_) { json = false; }
          if (data && typeof data === 'object') { const t = data.session; if (typeof t === 'string') { onToken(t); delete data.session; } }
          resolve({ res: { ok: status >= 200 && status < 300, status }, data, json });
        }]);
        apply(xhr.on, x, ['error', () => fail('Failed to fetch')]);
        apply(xhr.on, x, ['abort', () => fail('aborted')]);
        if (signal) { if (signal.aborted) { fail('aborted'); return; } signal.addEventListener('abort', () => { try { apply(xhr.abort, x, []); } catch (_) {} }, { once: true }); }
        apply(xhr.send, x, [payload === undefined ? null : payload]);
      } catch (e) { reject(e); }
    });
  }

  get(p, o) { return this.request('GET', p, undefined, o); }
  post(p, b, o) { return this.request('POST', p, b ?? {}, o); }
  put(p, b, o) { return this.request('PUT', p, b, o); }
  patch(p, b, o) { return this.request('PATCH', p, b, o); }
  del(p, o) { return this.request('DELETE', p, undefined, o); }

  // Server-sent events with automatic reconnect. onEvent(type, data, id). Returns a stop function.
  //   poll(lastId) -> { events: [{type, data, id}], done }: used when streams don't get through (buffering proxies).
  //     Only a stream that stays silent (nothing within 10 s, twice) counts as held back, never one that failed fast
  //     (offline, refused, an error status, CORS); the page remembers it (later streams poll at once) and tries
  //     streaming again every 3 to 5 minutes. Polls are 20 s apart ± 25 %.
  //   Reconnects wait a random time up to the current backoff (full jitter), and a server shutting down can ask for a
  //   reconnect within a window ("reconnect" { spreadMs }), so thousands of browsers never come back at once.
  //   pauseWhenHidden: let the stream go after a minute in a background tab; onResume runs when it comes back.
  //   onPause(reason): the stream let go ('hidden', 'pagehide': left or entering the back/forward cache, 'freeze').
  //   onActivity: anything arrived (the server's pings included): the stream is alive.
  //   onEnd: the stream gave up for good by itself (refused, or the server ended it), not stopped by its caller.
  stream(path, onEvent, { reconnect = true, onOpen, onError, poll = null, pollMs = 2000, pauseWhenHidden = false, onResume, onPause, onActivity, onEnd } = {}) {
    if (this.closed) return () => {};
    let byCaller = false;
    let stopped = false; let ctrl = null; let lastId = null; let backoff = 800;
    let polling = !!(poll && this.streamsHeld); let nextStreamTry = polling ? Date.now() + jitterRange(180000, 300000) : 0;
    let silentFailures = polling ? 1 : 0; // (a page that knows: one more silent try is enough to go back to polling)
    let hiddenTimer = null; let paused = false; let wake = null; let reconnectIn = null; let refused401 = 0;
    const alive = () => { if (onActivity) try { onActivity(); } catch (_) {} };
    const deliver = (type, parsed, id) => {
      if (id != null) lastId = id;
      if (type === 'ping') return;
      if (type === 'end') { stopped = true; return; }
      if (type === 'reload') { this.markOutdated(parsed); return; } // the server needs a newer Liquid than this page's
      // the server is going away (a restart, a deploy): come back at a random moment within its window
      if (type === 'reconnect') { reconnectIn = Math.random() * Math.min(Math.max(Number(parsed && parsed.spreadMs) || 0, 0), 60000); try { ctrl && ctrl.abort(new Error('reconnect')); } catch (_) {} return; }
      try { onEvent(type, parsed, id); } catch (e) { console.error('[liquid] stream handler', e); }
    };
    const waitForWake = () => new Promise((r) => { wake = r; });
    const pause = (why) => {
      if (paused || stopped) return;
      paused = true; try { ctrl && ctrl.abort(new Error(why)); } catch (_) {}
      if (onPause) try { onPause(why); } catch (_) {}
    };
    const resume = () => { if (!paused || stopped) return; paused = false; if (wake) { const w = wake; wake = null; w(); } if (onResume) try { onResume(); } catch (_) {} };
    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const onVisibility = () => {
      clearTimeout(hiddenTimer);
      if (hidden()) hiddenTimer = setTimeout(() => pause('hidden'), 60000);
      else resume();
    };
    // Leaving the page (or entering the back/forward cache), or the browser freezing a background tab, closes the
    // stream; coming back reopens it.
    const onPageHide = () => pause('pagehide');
    const onFreeze = () => pause('freeze');
    const onPageShow = (e) => { if (e.persisted) { resume(); if (pauseWhenHidden && hidden()) onVisibility(); } };
    const onWake = () => { resume(); if (pauseWhenHidden && hidden()) onVisibility(); };
    if (typeof window !== 'undefined') {
      if (pauseWhenHidden) { document.addEventListener('visibilitychange', onVisibility); if (hidden()) onVisibility(); } // opened in a background tab
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('pageshow', onPageShow);
      document.addEventListener('freeze', onFreeze);
      document.addEventListener('resume', onWake);
    }

    const once = async () => {
      ctrl = new AbortController();
      let gotBytes = false; let watchdog = null; let silent = false;
      const arm = (ms) => { clearTimeout(watchdog); watchdog = setTimeout(() => { silent = !gotBytes; try { ctrl.abort(new Error('idle')); } catch (_) {} }, ms); };
      try {
        // The server sends 2 KB at once and a ping every 15 s: nothing within 10 s means a proxy is holding the
        // stream back; 45 s of silence later means it died without closing.
        arm(10000);
        const sep = path.includes('?') ? '&' : '?';
        const url = this.server + path + (lastId != null ? `${sep}after=${encodeURIComponent(lastId)}` : '');
        const hdrs = this.headers('text/event-stream', false, tokenOf(this) || 'null');
        const res = await netFetch()(url, { __proto__: null, headers: hdrs, signal: ctrl.signal, credentials: this.credentials, mode: 'cors', cache: 'no-store' });
        if (!res.ok || !res.body) {
          const e = new Error(`stream ${res.status}`); e.status = res.status;
          if (res.status === 426 && hdrs['X-Liquid-Client']) { let data = null; try { data = parse(await readText(res)); } catch (_) {} this.markOutdated(data); }
          throw e;
        }
        this.setOnline(true);
        onOpen && onOpen();
        alive();
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!gotBytes) { backoff = 800; silentFailures = 0; this.streamsHeld = 0; refused401 = 0; }
          gotBytes = true; arm(45000); alive();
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
            try { parsed = data ? parse(data) : null; } catch (_) {}
            deliver(type, parsed, id);
            if (stopped) break;
          }
          if (stopped) break;
        }
        return 'closed';
      } catch (e) {
        if (stopped || paused || this.closed) return 'stopped';
        if (reconnectIn != null) return 'reconnect';
        // a session that expired is renewed; only the server refusing the person ends the stream (a renewal that
        // failed on the network is tried again, backing off)
        // A 401 again right after a renewal that worked (a proxy dropping Authorization on long requests, one server that
        // lost the session) backs off like any error, and ends the stream after five in a row.
        if (e.status === 401 && this.identity) {
          refused401++;
          if (refused401 > 5) { onError && onError(e); return 'fatal'; }
          if (refused401 > 1) return 'error';
          try { await this.renew(); return 'retry'; } catch (re) { if (re && (re.status === 401 || re.status === 403)) { onError && onError(e); return 'fatal'; } return 'error'; }
        }
        if (e.status === 401 || e.status === 403 || e.status === 404 || e.status === 426) { onError && onError(e); return 'fatal'; }
        if (silent) silentFailures++;
        if (!e.status && !gotBytes && !silent) this.setOnline(false);
        onError && onError(e);
        return gotBytes ? 'dropped' : 'error';
      } finally { clearTimeout(watchdog); }
    };

    const pollOnce = async () => {
      try {
        const r = await poll(lastId);
        this.setOnline(true); alive();
        for (const ev of (r && r.events) || []) deliver(ev.type, ev.data, ev.id);
        if (r && r.done) stopped = true;
      } catch (e) {
        if (e.status === 401 || e.status === 403 || e.status === 404 || e.status === 426 || this.closed) { onError && onError(e); stopped = true; return; }
      }
    };

    const run = async () => {
      while (!stopped && !this.closed) {
        if (paused) { await waitForWake(); continue; }
        if (polling) {
          // now and then, streaming is tried again (the network may have changed)
          if (Date.now() >= nextStreamTry) { polling = false; silentFailures = Math.max(silentFailures, 1); }
          else { await pollOnce(); if (!stopped) await sleep(pollMs * (0.75 + Math.random() * 0.5)); continue; }
        }
        const started = Date.now();
        const r = await once();
        if (r === 'fatal' || stopped) return;
        if (r === 'reconnect') { const wait = reconnectIn; reconnectIn = null; await sleep(wait); continue; }
        if (r === 'stopped' || r === 'retry') continue;
        // Two streams in a row that connected but stayed silent: something in between holds them back. Poll instead
        // (this page's other streams too).
        if (poll && silentFailures >= 2) {
          if (!this.streamsHeld && typeof console !== 'undefined') console.info('[liquid] live updates are held back on this network; checking every 20 seconds instead');
          this.streamsHeld = Date.now(); polling = true; nextStreamTry = Date.now() + jitterRange(180000, 300000);
          continue;
        }
        if (!reconnect) return;
        // a stream that lived a while starts over; one that keeps ending at once backs off
        if (r === 'closed' || r === 'dropped') { if (Date.now() - started > 5000) backoff = 800; else backoff = Math.min(backoff * 2, 30000); }
        await sleep(Math.random() * backoff);
        if (r === 'error') backoff = Math.min(backoff * 2, 30000);
      }
    };
    run().finally(() => {
      clearTimeout(hiddenTimer);
      if (typeof window !== 'undefined') {
        if (pauseWhenHidden) document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
        document.removeEventListener('freeze', onFreeze);
        document.removeEventListener('resume', onWake);
      }
      if (!byCaller && !this.closed && onEnd) try { onEnd(); } catch (_) {}
    });
    const lifeStop = () => { stopped = true; try { ctrl && ctrl.abort(); } catch (_) {} if (wake) { const w = wake; wake = null; w(); } };
    if (this.life) this.life.signal.addEventListener('abort', lifeStop, { once: true });
    return () => { byCaller = true; stopped = true; if (this.life) this.life.signal.removeEventListener('abort', lifeStop); if (wake) { const w = wake; wake = null; w(); } try { ctrl && ctrl.abort(); } catch (_) {} };
  }
}
