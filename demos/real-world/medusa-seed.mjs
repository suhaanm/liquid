// Seed realistic shopping history into the local Medusa store through its Store API: customers register,
// fill carts and check out with the built-in manual payment provider. Test data only.
// Usage: node demos/real-world/medusa-seed.mjs   (backend on :9000, publishable key read from the storefront env)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.MEDUSA_URL || 'http://localhost:9000';
const envText = fs.readFileSync(path.join(here, 'medusa/apps/storefront/.env.local'), 'utf8');
const KEY = (envText.match(/^NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY=(.+)$/m) || [])[1];
if (!KEY) throw new Error('no publishable key in the storefront env');
const loginFile = path.join(here, 'medusa/liquid-test-login.json');
const logins = JSON.parse(fs.readFileSync(loginFile, 'utf8'));

async function call(method, p, body, token) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', 'x-publishable-api-key': KEY, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch (_) { data = text; }
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${typeof data === 'string' ? data.slice(0, 200) : JSON.stringify(data).slice(0, 300)}`);
  return data;
}

const people = [
  { first: 'Maya', last: 'Lindqvist', email: 'maya@liquid.test' },
  { first: 'Jonas', last: 'Berg', email: 'jonas@liquid.test' },
  { first: 'Aiko', last: 'Tanaka', email: 'aiko@liquid.test' },
  { first: 'Sam', last: 'Okafor', email: 'sam@liquid.test' },
];
logins.customers = logins.customers || {};

const { regions } = await call('GET', '/store/regions');
const region = regions.find((r) => (r.countries || []).some((c) => c.iso_2 === 'dk')) || regions[0];
const country = (region.countries || [])[0]?.iso_2 || 'dk';
const { products } = await call('GET', `/store/products?limit=50&region_id=${region.id}&fields=*variants`);
const variants = products.flatMap((p) => (p.variants || []).map((v) => ({ id: v.id, title: `${p.title} · ${v.title}` })));
console.log(`region ${region.name}, ${products.length} products, ${variants.length} variants`);

let orders = 0;
for (const [i, person] of people.entries()) {
  const password = logins.customers[person.email] || `Lq-${crypto.randomBytes(9).toString('base64url')}`;
  logins.customers[person.email] = password;
  fs.writeFileSync(loginFile, JSON.stringify(logins, null, 2), { mode: 0o600 });
  let token;
  try { token = (await call('POST', '/auth/customer/emailpass/register', { email: person.email, password })).token; await call('POST', '/store/customers', { email: person.email, first_name: person.first, last_name: person.last }, token); }
  catch (e) { if (!/exist/i.test(e.message)) throw e; }
  token = (await call('POST', '/auth/customer/emailpass', { email: person.email, password })).token;
  const count = 2 + (i % 3);
  for (let o = 0; o < count; o++) {
    const { cart } = await call('POST', '/store/carts', { region_id: region.id, email: person.email }, token);
    const picks = [variants[(i + o) % variants.length], variants[(i * 3 + o * 2 + 1) % variants.length]];
    for (const [k, v] of picks.entries()) await call('POST', `/store/carts/${cart.id}/line-items`, { variant_id: v.id, quantity: 1 + ((i + o + k) % 3) }, token);
    const address = { first_name: person.first, last_name: person.last, address_1: `${10 + i} Bakery Lane`, city: 'Copenhagen', country_code: country, postal_code: '1050' };
    await call('POST', `/store/carts/${cart.id}`, { shipping_address: address, billing_address: address }, token);
    const { shipping_options } = await call('GET', `/store/shipping-options?cart_id=${cart.id}`, null, token);
    await call('POST', `/store/carts/${cart.id}/shipping-methods`, { option_id: shipping_options[0].id }, token);
    const { payment_collection } = await call('POST', '/store/payment-collections', { cart_id: cart.id }, token);
    await call('POST', `/store/payment-collections/${payment_collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, token);
    const done = await call('POST', `/store/carts/${cart.id}/complete`, {}, token);
    if (done.type !== 'order') throw new Error(`checkout did not create an order: ${JSON.stringify(done).slice(0, 200)}`);
    orders++;
  }
  console.log(`${person.first}: ${count} orders`);
}
console.log(`${orders} orders created; logins kept in ${path.relative(process.cwd(), loginFile)}`);
