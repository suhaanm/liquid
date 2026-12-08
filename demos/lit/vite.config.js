import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';

// DEMO_VERSION=2 (or VITE_DEMO_VERSION=2) ships the "v2 release" markup. Read at dev/build time.
const DEMO_VERSION = process.env.DEMO_VERSION === '2' || process.env.VITE_DEMO_VERSION === '2' ? 2 : 1;
const API = process.env.OPS_API_URL || 'http://localhost:5100';
const USER_IDS = JSON.parse(readFileSync(new URL('../shared/orders.json', import.meta.url), 'utf8')).users.map((u) => u.id);

// `?as=u_2` on any page sets the demo_user cookie (the API reads it through the proxy).
function demoUserSwitch() {
  const middleware = (req, res, next) => {
    const url = new URL(req.url, 'http://localhost');
    const as = url.searchParams.get('as');
    if (as && USER_IDS.includes(as) && !url.pathname.startsWith('/api')) {
      res.setHeader('Set-Cookie', `demo_user=${as}; Path=/; SameSite=Lax`);
    }
    next();
  };
  return {
    name: 'ops-desk-demo-user',
    configureServer(server) { server.middlewares.use(middleware); },
    configurePreviewServer(server) { server.middlewares.use(middleware); },
  };
}

const proxy = { '/api': { target: API, changeOrigin: true } };

export default defineConfig({
  plugins: [demoUserSwitch()],
  define: { __DEMO_VERSION__: JSON.stringify(DEMO_VERSION) },
  server: { port: 5107, strictPort: true, host: 'localhost', proxy },
  preview: { port: 5107, strictPort: true, host: 'localhost', proxy },
});
