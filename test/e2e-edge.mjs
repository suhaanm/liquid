// useliquid/edge in a JavaScript engine with no Node APIs at all (no node:crypto, no Buffer, no process): a real
// browser stands in for Vercel Edge / Cloudflare Workers / Deno. It must sign tokens the Liquid server accepts and
// check Liquid's signed calls (non-ASCII people included) exactly like the Node helper.
// Usage: node test/e2e-edge.mjs   (BROWSER=firefox | webkit too)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, BROWSER } from './helpers.mjs';
import { signRequest, verifyJwt } from '../src/server/auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '../src/adapters/edge.js'), 'utf8');
const body = JSON.stringify({ sku: 'A-1', note: 'ü' });
const headers = signRequest('k', { userId: 'u_7', body, method: 'POST', path: '/api/liquid/orders?x=1', email: 'zoë@example.de', tenant: '東京支社', name: 'Zoë' });

const browser = await launchBrowser();
let failed = false;
try {
  const page = await browser.newPage();
  // WebCrypto needs a secure context (as on every edge runtime): a routed https page, no network involved.
  await page.route('https://edge.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>edge</title>' }));
  await page.goto('https://edge.test/');
  await page.addScriptTag({ type: 'module', content: `${source}\nwindow.edge = { signUserToken, verifyLiquidSignature, liquidRequest };` });
  await page.waitForFunction(() => window.edge);
  const out = await page.evaluate(async ({ headers, body }) => {
    const e = window.edge;
    return {
      noNode: typeof Buffer === 'undefined' && typeof process === 'undefined',
      ok: await e.verifyLiquidSignature(headers, body, 'k', { method: 'POST', path: '/api/liquid/orders?x=1' }),
      bytes: await e.verifyLiquidSignature(new Headers(headers), new TextEncoder().encode(body), ['old', 'k'], { method: 'POST', path: '/api/liquid/orders?x=1' }),
      tampered: await e.verifyLiquidSignature(headers, body.replace('A-1', 'A-2'), 'k', { method: 'POST', path: '/api/liquid/orders?x=1' }),
      otherPath: await e.verifyLiquidSignature(headers, body, 'k', { method: 'POST', path: '/api/liquid/orders?x=2' }),
      request: await e.liquidRequest(new Request('https://app.example/api/liquid/orders?x=1', { method: 'POST', headers, body }), { secret: 'k' }),
      token: await e.signUserToken({ id: 'u_7', email: 'zoë@example.de', tenant: 'acme', owner: true }, 's3cret'),
    };
  }, { headers, body });
  assert.equal(out.noNode, true);
  assert.deepEqual({ ...out.ok, requestId: undefined }, { userId: 'u_7', email: 'zoë@example.de', tenant: '東京支社', name: 'Zoë', requestId: undefined, v2: true, v3: true });
  assert.equal(out.bytes.userId, 'u_7');
  assert.equal(out.tampered, null); assert.equal(out.otherPath, null);
  assert.equal(out.request.body, body); assert.equal(out.request.tenant, '東京支社');
  const claims = verifyJwt(out.token, 's3cret');
  assert.deepEqual([claims.sub, claims.email, claims.tenant, claims.liquid_role], ['u_7', 'zoë@example.de', 'acme', 'owner']);
  console.log(`  ✓ useliquid/edge signs and verifies without Node APIs (${BROWSER})`);
} catch (e) { failed = true; console.log(`  ✕ useliquid/edge (${BROWSER})\n      ${e.message}`); } finally { await browser.close(); }
if (failed) process.exitCode = 1;
