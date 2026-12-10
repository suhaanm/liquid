// Zero-setup mode: a reverse proxy in front of any local web app (any language or framework) that
// injects the Liquid script into its HTML pages. Everything else passes through untouched, including
// WebSockets (hot reload), streaming responses and redirects.
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import net from 'node:net';
import tls from 'node:tls';

// A decompressing stream for the encodings browsers send, or null for identity (or one we can't read).
function decoder(encoding) {
  const e = String(encoding || '').toLowerCase().trim();
  if (!e || e === 'identity') return 'identity';
  if (e === 'gzip' || e === 'x-gzip') return zlib.createGunzip();
  if (e === 'br') return zlib.createBrotliDecompress();
  if (e === 'deflate') return zlib.createInflate();
  if (e === 'zstd' && zlib.createZstdDecompress) return zlib.createZstdDecompress();
  return null;
}

// Add the Liquid origin to an existing CSP and return the nonce (if any) to put on the script tag.
export function adjustCsp(header, liquidOrigin) {
  if (!header) return { header, nonce: null };
  let nonce = null;
  const dirs = header.split(';').map((d) => d.trim()).filter(Boolean);
  const map = new Map(dirs.map((d) => { const [k, ...v] = d.split(/\s+/); return [k.toLowerCase(), v]; }));
  const scriptSrc = map.get('script-src') || map.get('default-src');
  if (scriptSrc) { const n = scriptSrc.find((t) => /^'nonce-/.test(t)); if (n) nonce = n.slice(7, -1); }
  for (const k of ['script-src', 'connect-src', 'style-src', 'script-src-elem', 'style-src-elem']) {
    const v = map.get(k) || (['script-src', 'connect-src', 'style-src'].includes(k) && map.has('default-src') ? [...map.get('default-src')] : null);
    if (!v) continue;
    if (v.includes("'none'")) v.splice(v.indexOf("'none'"), 1);
    if (!v.includes(liquidOrigin)) v.push(liquidOrigin);
    if (k.startsWith('style-src') && !v.includes("'unsafe-inline'") && !v.some((t) => /^'nonce-|^'sha/.test(t))) v.push("'unsafe-inline'");
    map.set(k, v);
  }
  return { header: Array.from(map, ([k, v]) => [k, ...v].join(' ')).join('; '), nonce };
}

// Where to put the tag in the start of a page that is still arriving: right after <head> once the whole head is here (so
// a Liquid tag already in it is seen), or after <html>/<body> when the page has no head. -1: not yet (keep reading).
const SNIFF_LIMIT = 256 * 1024;
export function injectionPoint(text, done = false) {
  const headEnd = text.search(/<\/head\s*>|<body[\s>]/i);
  if (headEnd < 0 && !done && text.length < SNIFF_LIMIT) return -1;
  const upTo = headEnd < 0 ? text : text.slice(0, headEnd);
  if (/<script[^>]+\/liquid(\.min)?\.js/.test(upTo)) return null; // already integrated
  for (const re of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<body(\s[^>]*)?>/i]) { const m = re.exec(text); if (m) return m.index + m[0].length; }
  return 0;
}

export function injectScript(html, tag) {
  if (/<script[^>]+\/liquid(\.min)?\.js/.test(html)) return html; // already integrated
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n${tag}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}\n${tag}`);
  if (/<body[^>]*>/i.test(html)) return html.replace(/<body[^>]*>/i, (m) => `${m}\n${tag}`);
  return tag + html;
}

export function createProxy({ target, liquidServer, project, port = 4401, host = '127.0.0.1', log = console, scriptAttrs = {} }) {
  const t = new URL(target);
  const lib = t.protocol === 'https:' ? https : http;
  const liquidOrigin = new URL(liquidServer).origin;
  const attrs = Object.entries({ 'data-project': project, ...scriptAttrs }).filter(([, v]) => v != null).map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('');

  const server = http.createServer((req, res) => {
    const headers = { ...req.headers, host: t.host };
    delete headers['accept-encoding']; // let us read HTML uncompressed when possible (we still handle compressed)
    if (headers.origin) headers.origin = t.origin;
    if (headers.referer) { try { const r = new URL(headers.referer); headers.referer = t.origin + r.pathname + r.search; } catch (_) {} }
    const upstream = lib.request({ protocol: t.protocol, hostname: t.hostname, port: t.port || (t.protocol === 'https:' ? 443 : 80), method: req.method, path: req.url, headers, rejectUnauthorized: false }, (up) => {
      const h = { ...up.headers };
      if (h.location) { try { const loc = new URL(h.location, t); if (loc.host === t.host) h.location = loc.pathname + loc.search + loc.hash; } catch (_) {} }
      // Cookies keep Secure even from an https app: browsers accept Secure cookies on http://localhost, and __Secure-,
      // __Host- and SameSite=None cookies are refused without it. Only the Domain goes (the proxy is another host).
      if (h['set-cookie']) h['set-cookie'] = [].concat(h['set-cookie']).map((c) => c.replace(/;\s*domain=[^;]+/i, ''));
      const type = String(h['content-type'] || '');
      const isHtml = /text\/html/i.test(type) && req.method === 'GET' && up.statusCode !== 204 && up.statusCode !== 304;
      if (!isHtml) { res.writeHead(up.statusCode, h); up.pipe(res); return; }
      const dec = decoder(h['content-encoding']);
      if (!dec) { res.writeHead(up.statusCode, h); up.pipe(res); return; } // an encoding we can't read: untouched
      const csp = adjustCsp(h['content-security-policy'], liquidOrigin);
      if (csp.header) h['content-security-policy'] = csp.header;
      delete h['content-security-policy-report-only'];
      const tag = Buffer.from(`\n<script src="${liquidOrigin}/liquid.js"${attrs}${csp.nonce ? ` nonce="${csp.nonce}"` : ''}></script>`, 'utf8');
      delete h['content-encoding']; delete h['content-length']; delete h['transfer-encoding']; delete h.etag;
      res.writeHead(up.statusCode, h);
      // Streamed pages (React/Next streaming, slow back ends) keep streaming: the start is held only until the head has
      // arrived (usually the first chunk), the tag goes in, and everything after passes straight through.
      const body = dec === 'identity' ? up : up.pipe(dec);
      let held = []; let decided = false;
      const flush = (done) => {
        const buf = Buffer.concat(held); held = [];
        const at = injectionPoint(buf.toString('latin1'), done); // latin1: one character per byte, so offsets are byte offsets
        if (at === -1) { held = [buf]; return; }
        decided = true;
        res.write(at === null ? buf : Buffer.concat([buf.subarray(0, at), tag, buf.subarray(at)]));
      };
      body.on('data', (c) => { if (decided) { res.write(c); return; } held.push(c); flush(false); });
      body.on('end', () => { if (!decided) flush(true); res.end(); });
      body.on('error', () => { try { res.destroy(); } catch (_) {} });
      if (body !== up) up.on('error', () => { try { res.destroy(); } catch (_) {} });
    });
    upstream.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>App not reachable</title><body style="font:15px system-ui;padding:40px;max-width:640px"><h1 style="font-size:20px">Liquid can't reach your app</h1><p>The proxy forwards to <code>${t.origin}</code>, but it isn't responding (${String(e.code || e.message)}). Start your app, then reload.</p></body>`);
    });
    req.pipe(upstream);
  });

  // WebSocket and other upgrades (dev servers' hot reload) are tunnelled byte for byte.
  server.on('upgrade', (req, socket, head) => {
    const portNum = Number(t.port || (t.protocol === 'https:' ? 443 : 80));
    const conn = t.protocol === 'https:' ? tls.connect({ host: t.hostname, port: portNum, servername: t.hostname, rejectUnauthorized: false }) : net.connect(portNum, t.hostname);
    conn.on('connect', () => {});
    const onReady = () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i]; let v = req.rawHeaders[i + 1];
        if (/^host$/i.test(k)) v = t.host;
        if (/^origin$/i.test(k)) v = t.origin;
        lines.push(`${k}: ${v}`);
      }
      conn.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) conn.write(head);
      conn.pipe(socket); socket.pipe(conn);
    };
    if (t.protocol === 'https:') conn.once('secureConnect', onReady); else conn.once('connect', onReady);
    const kill = () => { socket.destroy(); conn.destroy(); };
    conn.on('error', kill); socket.on('error', kill);
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve(`http://${host}:${server.address().port}`)); }),
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections && server.closeAllConnections(); }),
  };
}
