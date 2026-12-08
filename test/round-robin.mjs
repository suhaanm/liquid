// A tiny load balancer for tests: each HTTP request goes to the next Liquid server in turn (no stickiness), so every
// browser flow crosses servers. Streams (server-sent events) are piped through as they arrive.
// Usage: node test/round-robin.mjs <port> <target> <target>...
import http from 'node:http';

export function roundRobin(port, targets) {
  let i = 0;
  const server = http.createServer((req, res) => {
    const target = new URL(targets[i++ % targets.length]);
    const up = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, 'x-forwarded-host': req.headers.host, 'x-forwarded-proto': 'http' } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end(`upstream ${target.host}: ${e.message}`); });
    req.pipe(up);
    res.on('close', () => up.destroy());
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [port, ...targets] = process.argv.slice(2);
  await roundRobin(Number(port), targets);
  console.log(`round robin on ${port} → ${targets.join(', ')}`);
}
