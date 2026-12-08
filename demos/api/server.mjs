// Ops Desk shared JSON API on http://localhost:5100 (node:http only).
import { createServer } from 'node:http';
import { createApi, sendJson } from './core.mjs';

const PORT = Number(process.env.PORT) || 5100;
const VERSION = process.env.DEMO_VERSION === '2' ? 2 : 1;
const api = createApi();

const server = createServer(async (req, res) => {
  try {
    if (await api.handle(req, res)) return;
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/') {
      api.applyUserSwitch(req, res);
      return sendJson(res, 200, {
        name: 'Ops Desk API',
        version: VERSION,
        endpoints: [
          'GET /api/me',
          'GET /api/orders?status=&q=&sort=&dir=',
          'GET /api/orders/:id',
          'POST /api/orders/:id/ship',
          'GET /api/stats',
          'GET /api/activity',
          'GET /api/fx',
        ],
      });
    }
    sendJson(res, 404, { error: `Not found: ${pathname}` });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else res.end();
  }
});

server.listen(PORT, () => console.log(`Ops Desk API (v${VERSION}) listening on http://localhost:${PORT}`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
