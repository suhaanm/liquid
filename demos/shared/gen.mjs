// Deterministic demo data for every Ops Desk demo app.
let seed = 42; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const pick = (a) => a[Math.floor(rnd() * a.length)];
const first = ['Ava','Noah','Maya','Liam','Zara','Ethan','Isla','Omar','Priya','Leo','Chloe','Arjun','Sofia','Kai','Nora','Ravi'];
const last = ['Patel','Nguyen','Okafor','Silva','Kim','Garcia','Haddad','Müller','Rossi','Tanaka','Cohen','Mensah'];
const companies = ['Northwind','Bluefin Labs','Acme Foods','Kite & Co','Orbital','Juniper Health','Fable Studio','Lumen Retail','Harbor Freight Co','Quarry Tools'];
const products = [['SKU-101','Desk lamp',39],['SKU-204','Ergo chair',289],['SKU-310','Monitor arm',119],['SKU-415','USB-C dock',149],['SKU-522','Standing mat',59],['SKU-618','Webcam 4K',179],['SKU-730','Noise headset',229],['SKU-845','Cable kit',19]];
const statuses = ['pending','paid','shipped','refunded']; const weights = [0.3,0.3,0.32,0.08];
const status = () => { let r = rnd(), a = 0; for (let i = 0; i < 4; i++) { a += weights[i]; if (r < a) return statuses[i]; } return 'paid'; };
const orders = [];
for (let i = 0; i < 48; i++) {
  const f = pick(first), l = pick(last), company = pick(companies);
  const items = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => { const [sku, name, price] = pick(products); return { sku, name, qty: 1 + Math.floor(rnd() * 3), price }; });
  const amount = Math.round(items.reduce((s, it) => s + it.qty * it.price, 0) * 100) / 100;
  const day = 1 + Math.floor(rnd() * 30), hour = Math.floor(rnd() * 24), min = Math.floor(rnd() * 60);
  orders.push({ id: `ORD-${1001 + i}`, customer: { name: `${f} ${l}`, email: `${f}.${l}`.toLowerCase().replace(/ü/g, 'u') + '@' + company.toLowerCase().replace(/[^a-z]/g, '') + '.test', company },
    amount, currency: 'USD', status: status(), createdAt: new Date(Date.UTC(2026, 10, day, hour, min)).toISOString(), items, country: pick(['GB','US','IN','DE','FR','JP','NG','BR']), channel: pick(['web','phone','partner']) });
}
orders.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
const users = [{ id: 'u_1', name: 'Sam Rivera', email: 'sam@opsdesk.test', role: 'ops' }, { id: 'u_2', name: 'Jo Park', email: 'jo@opsdesk.test', role: 'ops' }];
const fx = { base: 'USD', rates: { GBP: 0.79, EUR: 0.92, INR: 83.2, JPY: 151.4 }, at: '2026-12-01T00:00:00Z' };
const fs = await import('node:fs');
fs.writeFileSync(new URL('./orders.json', import.meta.url), JSON.stringify({ orders, users, fx }, null, 2));
console.log('wrote', orders.length, 'orders');
