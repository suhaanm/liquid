// Outbound HTTP through a corporate proxy. Node's built-in fetch ignores HTTPS_PROXY, so when one is set Liquid
// sends its own requests (AI providers, server functions, email, JWKS, capabilities) through it, honouring NO_PROXY.
// Custom CA certificates (a proxy that inspects TLS) work as in any Node app: NODE_EXTRA_CA_CERTS=/path/ca.pem.
let done = false;

const redact = (u) => { try { const x = new URL(u); if (x.password) x.password = '***'; if (x.username) x.username = '***'; return x.toString(); } catch (_) { return 'the configured proxy'; } };

export async function setupOutboundProxy({ env = process.env, log = console } = {}) {
  if (done) return null;
  done = true;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  // NODE_USE_ENV_PROXY=1 makes newer Node versions do this themselves.
  if (!proxy || env.LIQUID_PROXY === 'off' || env.NODE_USE_ENV_PROXY === '1') return null;
  try {
    const { fetch: proxiedFetch, EnvHttpProxyAgent } = await import('undici');
    const agent = new EnvHttpProxyAgent();
    globalThis.fetch = (input, init = {}) => proxiedFetch(input, { dispatcher: agent, ...init });
    log.log(`[liquid] outbound requests go through ${redact(proxy)}${env.NO_PROXY || env.no_proxy ? ` (except ${env.NO_PROXY || env.no_proxy})` : ''}`);
    return proxy;
  } catch (e) {
    log.warn(`[liquid] HTTPS_PROXY is set but the proxy could not be set up (${e.message}); requests go direct`);
    return null;
  }
}
