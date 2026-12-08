// Talks to the Liquid server: sessions, JSON requests, and server-sent event streams over fetch
// (so the session token travels in a header, never in a URL).
const nativeFetch = typeof window !== 'undefined' && window.fetch ? window.fetch.bind(window) : null;

export class LiquidApi {
  constructor({ server, project }) {
    this.server = String(server).replace(/\/$/, '');
    this.project = project;
    this.token = null;
    this.session = null;
    this.online = true;
    this.listeners = new Set();
  }

  onStatus(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  setOnline(v) { if (this.online !== v) { this.online = v; for (const fn of this.listeners) try { fn(v); } catch (_) {} } }

  async start(identity) {
    const body = { project: this.project, ...identity };
    const res = await this.request('POST', '/v1/session', body, { auth: false, retries: 2 });
    this.token = res.session;
    this.session = res;
    return res;
  }

  async request(method, path, body, { auth = true, timeout = 20000, retries = 0, signal } = {}) {
    if (!nativeFetch) throw new Error('fetch is not available');
    let attempt = 0;
    for (;;) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeout);
      if (signal) signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
      try {
        const headers = { Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
        const res = await nativeFetch(this.server + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal, credentials: 'omit', mode: 'cors' });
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
        const network = !e.status;
        if (network) this.setOnline(false);
        if (network && attempt < retries && !(signal && signal.aborted)) { attempt++; await new Promise((r) => setTimeout(r, 400 * 2 ** attempt)); continue; }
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
  stream(path, onEvent, { reconnect = true, onOpen, onError } = {}) {
    let stopped = false;
    let ctrl = null;
    let lastId = null;
    let backoff = 800;
    const run = async () => {
      while (!stopped) {
        ctrl = new AbortController();
        try {
          const sep = path.includes('?') ? '&' : '?';
          const url = this.server + path + (lastId != null ? `${sep}after=${encodeURIComponent(lastId)}` : '');
          const res = await nativeFetch(url, { headers: { Accept: 'text/event-stream', Authorization: `Bearer ${this.token}` }, signal: ctrl.signal, credentials: 'omit', mode: 'cors', cache: 'no-store' });
          if (!res.ok || !res.body) { const e = new Error(`stream ${res.status}`); e.status = res.status; throw e; }
          this.setOnline(true); backoff = 800;
          onOpen && onOpen();
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
              let type = 'message', data = '', id = null;
              for (const line of chunk.split('\n')) {
                if (line.startsWith(':')) continue;
                const c = line.indexOf(':');
                const k = c < 0 ? line : line.slice(0, c);
                const v = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
                if (k === 'event') type = v; else if (k === 'data') data += (data ? '\n' : '') + v; else if (k === 'id') id = v;
              }
              if (id != null) lastId = id;
              let parsed = data;
              try { parsed = data ? JSON.parse(data) : null; } catch (_) {}
              if (type === 'end') { stopped = true; break; }
              try { onEvent(type, parsed, id); } catch (e) { console.error('[liquid] stream handler', e); }
            }
            if (stopped) break;
          }
        } catch (e) {
          if (stopped || (ctrl && ctrl.signal.aborted && stopped)) return;
          if (e.status === 401 || e.status === 403 || e.status === 404) { onError && onError(e); return; }
          this.setOnline(false);
          onError && onError(e);
        }
        if (!reconnect || stopped) return;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30000);
      }
    };
    run();
    return () => { stopped = true; try { ctrl && ctrl.abort(); } catch (_) {} };
  }
}
