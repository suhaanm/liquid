// useliquid server API.
export { createLiquidServer, VERSION } from './app.js';
export { loadConfigFile, resolveConfig, DEFAULTS } from './config.js';
export { createProxy, injectScript, adjustCsp } from './proxy.js';
export { signJwt, verifyJwt, signRequest, verifyRequestSignature } from './auth.js';
export { validateChange, lintClientCode } from './validate.js';
export { runFunction } from './sandbox.js';

// Start a server from code: const liquid = await startLiquid({ project: 'my-app' })
export async function startLiquid(config = {}, { cwd = process.cwd() } = {}) {
  const { resolveConfig: resolve } = await import('./config.js');
  const { createLiquidServer: create } = await import('./app.js');
  const cfg = resolve(config, { cwd });
  const app = await create(cfg);
  const url = await app.listen();
  return { ...app, url };
}
