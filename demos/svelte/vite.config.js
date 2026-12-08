import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// DEMO_VERSION=2 (or VITE_DEMO_VERSION=2) ships the "Version 2" markup described in demos/SPEC.md.
const DEMO_VERSION = String(process.env.DEMO_VERSION || process.env.VITE_DEMO_VERSION || '1').trim() === '2' ? 2 : 1;
const PORT = 5105;
// The shared API (demos/api). OPS_DESK_API_URL is an optional override, e.g. for an isolated test API.
const API = process.env.OPS_DESK_API_URL || 'http://localhost:5100';

// `?as=u_2` on any page switches the demo user by setting the demo_user cookie
// (the shared API reads that cookie for GET /api/me).
function demoUserSwitch() {
  const middleware = (req, res, next) => {
    if (!req.url.startsWith('/api')) {
      const as = new URL(req.url, 'http://localhost').searchParams.get('as');
      if (as && /^u_\d+$/.test(as)) res.setHeader('Set-Cookie', `demo_user=${as}; Path=/; SameSite=Lax`);
    }
    next();
  };
  return {
    name: 'ops-desk-demo-user',
    configureServer(server) { server.middlewares.use(middleware); },
    configurePreviewServer(server) { server.middlewares.use(middleware); },
    configResolved(config) { config.logger.info(`  Ops Desk (svelte) demo version ${DEMO_VERSION}`); },
  };
}

export default defineConfig({
  plugins: [svelte(), demoUserSwitch()],
  define: { __DEMO_VERSION__: JSON.stringify(DEMO_VERSION) },
  server: { port: PORT, strictPort: true, proxy: { '/api': API } },
  preview: { port: PORT, strictPort: true, proxy: { '/api': API } },
});
