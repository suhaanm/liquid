// The dashboard's AI provider card in a real browser: pick a provider, load its models, test the
// connection, save, and see the next request use it. Uses an in-process Liquid server and a fake
// OpenAI-compatible endpoint, so it needs no keys or network.
import { launchBrowser } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const OUT = process.env.OUT || path.join(os.tmpdir(), 'liquid-e2e-dashboard-ai');
fs.mkdirSync(OUT, { recursive: true });
const fake = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const send = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.headers.authorization !== 'Bearer sk-ui-test') return send({ error: { message: 'bad key' } }, 401);
  if (req.url.endsWith('/models')) return send({ data: [{ id: 'house-model-large' }, { id: 'house-model-small' }] });
  const msgs = JSON.parse(body).messages;
  const asked = msgs.some((m) => m.role === 'tool');
  if (!asked) return send({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'report_status', arguments: '{"status":"ok"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 50, completion_tokens: 10 } });
  return send({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: 2 } });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const FAKE = `http://127.0.0.1:${fake.address().port}/v1`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-dash-ai-'));
const app = await createLiquidServer(resolveConfig({ project: 'shop', ai: { provider: 'mock', mock: async () => 'mock' } }, { cwd: dir, env: {} }), { log: { log() {}, warn() {}, error() {} } });
const base = await app.listen(0, '127.0.0.1');
const browser = await launchBrowser();
let failed = 0;
const step = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✕ ${name}\n      ${String(e.message).split('\n')[0]}`); } };
try {
  for (const scheme of ['dark', 'light']) {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2, colorScheme: scheme })).newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/dashboard#token=${app.adminToken}`); await page.waitForTimeout(800);
    await page.goto(`${base}/dashboard#/settings`); await page.locator('.card.ai').waitFor();
    if (scheme === 'dark') {
      await step('the card shows what is in effect', async () => {
        assert.match(await page.locator('.card.ai .card-h').innerText(), /From config file/);
      });
      await step('choosing a provider shows the right fields', async () => {
        await page.locator('.card.ai select.in').first().selectOption('anthropic');
        assert.equal(await page.locator('.card.ai .field', { hasText: 'Effort' }).isVisible(), true);
        assert.equal(await page.locator('.card.ai .field', { hasText: 'Base URL' }).isVisible(), false);
        assert.equal(await page.locator('.card.ai input[list=lq-models]').inputValue(), 'claude-opus-5-5');
        await page.locator('.card.ai select.in').first().selectOption('openai');
        assert.equal(await page.locator('.card.ai .field', { hasText: 'Effort' }).isVisible(), false);
        assert.equal(await page.locator('.card.ai .field', { hasText: 'Base URL' }).isVisible(), true);
        assert.equal(await page.locator('.card.ai input[list=lq-models]').inputValue(), '', 'a Claude model is cleared for OpenAI');
        await page.locator('.card.ai select.in').first().selectOption('anthropic');
        await page.locator('.card.ai select.in').first().selectOption('custom');
        assert.equal(await page.locator('.card.ai input[list=lq-models]').inputValue(), 'claude-opus-5-5', 'a custom gateway may route Claude, so the id is kept');
        assert.equal(await page.locator('.card.ai .field', { hasText: 'Key header' }).isVisible(), true);
      });
      await step('a dated or regional Claude id shows its list price (the server\'s model-id rule), not "Unknown"', async () => {
        await page.locator('.card.ai select.in').first().selectOption('anthropic');
        const model = page.locator('.card.ai input[list=lq-models]');
        const priceIn = page.locator('.card.ai input[aria-label="Price per 1M input tokens ($)"], .card.ai .field:has-text("Price per 1M input tokens") input').first();
        for (const id of ['us.anthropic.claude-opus-5-5-20260101-v1:0', 'claude-opus-5-5@20260101', 'claude-opus-5-5[1m]']) {
          await model.fill(id);
          assert.match(await priceIn.getAttribute('placeholder'), /\$?4.*list price/, id);
        }
        await model.fill('claude-opus-5-5-fast');
        assert.match(await priceIn.getAttribute('placeholder'), /\$?8.*list price/);
        await model.fill('claude-opus-5-5');
        await page.locator('.card.ai select.in').first().selectOption('custom');
      });
      await step('load models, test the connection, save', async () => {
        await page.locator('.card.ai .field', { hasText: 'Base URL' }).locator('input').fill(FAKE);
        await page.locator('.card.ai input[type=password]').fill('sk-ui-test');
        await page.getByRole('button', { name: 'Load models' }).click();
        await page.waitForFunction(() => document.querySelectorAll('#lq-models option').length === 2);
        await page.locator('.card.ai input[list=lq-models]').fill('house-model-large');
        await page.getByRole('button', { name: 'Test connection' }).click();
        await page.locator('.ai-status .pill.ok').waitFor({ timeout: 10000 });
        assert.match(await page.locator('.ai-status').innerText(), /Works/);
        await page.screenshot({ path: path.join(OUT, `settings-${scheme}-tested.png`) });
        await page.getByRole('button', { name: 'Save' }).click();
        await page.locator('.card.ai .card-h', { hasText: 'Set here' }).waitFor();
        assert.match(await page.locator('.card.ai .card-h').innerText(), /house-model-large/);
        assert.match(await page.locator('.card.ai input[type=password]').getAttribute('placeholder'), /Saved \(…test\)/);
      });
      await step('the next request uses the saved provider (no restart)', async () => {
        assert.equal(app.providerFor('shop').name, 'custom');
      });
      await step('a wrong key fails the test with the provider\'s reason', async () => {
        await page.locator('.card.ai input[type=password]').fill('sk-wrong');
        await page.getByRole('button', { name: 'Test connection' }).click();
        await page.locator('.ai-status .pill.bad').waitFor({ timeout: 10000 });
        assert.match(await page.locator('.ai-status').innerText(), /rejected the API key/);
        await page.locator('.card.ai input[type=password]').fill('');
      });
    }
    await page.goto(`${base}/dashboard#/overview`); await page.waitForTimeout(300);
    await page.goto(`${base}/dashboard#/settings`); await page.locator('.card.ai').waitFor(); await page.waitForTimeout(400);
    await page.locator('.card.ai details.adv summary').click();
    await page.screenshot({ path: path.join(OUT, `settings-${scheme}.png`) });
    await step(`no page errors (${scheme})`, async () => { assert.deepEqual(errors, []); });
  }
} finally { await browser.close(); await app.close(); fake.close(); }
console.log(failed ? `\n${failed} failed` : '\nall dashboard AI checks passed');
process.exit(failed ? 1 : 0);
