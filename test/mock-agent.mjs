// A scripted "agent" for fast, deterministic end-to-end tests of the plumbing (no model calls).
// The request text picks a canned behaviour.
const req = (prompt) => ((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '').toLowerCase();

export default async function mock({ prompt, call }) {
  const r = req(prompt);
  const repair = /<repair /.test(prompt);
  const route = (prompt.match(/<page route="([^"]*)"/) || [])[1] || '/';
  if (r.includes('slowly')) await new Promise((res) => setTimeout(res, 4000));

  if (repair) {
    // repair: the v2 apps rename table classes; target any table instead
    const out = await call('submit_change', { title: 'Highlight big orders', summary: 'Rows over $500 are tinted.', routes: ['/orders'], css: '', js: `ctx.watch('table tbody tr', (tr) => { const cells = Array.from(tr.children).filter((c) => !c.hasAttribute('data-liquid')); const amt = cells.map((c) => ctx.parseNumber(c.textContent)).find((n, i) => /\\$/.test(cells[i].textContent)); if (amt > 500) return ctx.patch(tr, { classes: { add: ['lq-big'] } }); }, { track: 'text' }); ctx.css('tr.lq-big td { background: #fff1f2 !important; }');`, anchors: [{ selector: 'table tbody', description: 'orders table' }], checks: [{ type: 'exists', selector: 'tr.lq-big' }] });
    return /PASSED/.test(out) ? 'Repaired.' : 'Could not repair.';
  }
  if (/Change to build in:/.test(prompt)) {
    // promote: implement natively in the repo
    const files = await call('list_files', { pattern: '**/*.css' });
    const target = (files.split('\n').find((f) => f.endsWith('.css')) || 'styles.css').trim();
    const before = await call('read_file', { path: target }).catch(() => '');
    await call('write_file', { path: target, content: `${before}\n/* Highlight big orders (promoted from Liquid) */\n.orders-table__row.is-big td { background: #fff1f2; }\n` });
    await call('finish', { summary: `Added an .is-big row style to ${target}.` });
    return 'done';
  }
  if (r.includes('stack probe')) {
    const table = r.includes('table');
    const out = await call('submit_change', {
      title: 'Stack probe', summary: 'Probe.', routes: [route],
      css: '.lq-probe { color: rgb(1, 2, 3); }',
      js: `const n = (await ctx.store.get('probe', 0)) + 1; await ctx.store.set('probe', n);
ctx.watch('>>> h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-probe', text: 'probe ' + n })));
${table ? "ctx.table('>>> table').addColumn('Probe', (row) => 'P:' + row.text(0), { className: 'lq-col' });" : ''}
ctx.keys('shift+?', () => ctx.toast('probe shortcut'));`,
      checks: [{ type: 'exists', selector: '>>> .lq-probe' }, ...(table ? [{ type: 'count', selector: '>>> td.lq-col', min: 1 }] : [])],
    });
    return /PASSED/.test(out) ? 'probe ok' : `probe failed: ${out}`;
  }
  if (r.includes('just answer')) return 'You already have this. Your **Highlight big orders** change does it.\n\n- It tints rows over `$500`\n- It keeps working after sorting';
  if (r.includes('data probe')) {
    // data connectors: explore with the agent tools, then read in the browser and in a server function
    const tables = await call('describe_data', {});
    if (!/orders/.test(tables)) throw new Error(`describe_data saw no orders table: ${tables}`);
    const q = await call('query_data', { connector: 'ops', select: { table: 'orders', groupBy: ['status'], aggregates: { n: { fn: 'count' } } } });
    if (!/"n"/.test(q)) throw new Error(`query_data failed: ${q}`);
    const out = await call('submit_change', {
      title: 'Order stats from data', summary: 'Shows order counts by status from the data connector.', routes: [route],
      js: `const r = await ctx.db('ops').select({ table: 'orders', groupBy: ['status'], aggregates: { n: { fn: 'count' } }, orderBy: 'status' });
const total = await ctx.server.call('total');
let ro = false; try { await ctx.db('ops').insert('orders', { id: 'X' }); } catch (e) { ro = /read-only/.test(e.message); }
ctx.watch('h1', (h) => ctx.inject(h, 'after', ctx.create('div', { class: 'lq-data', text: r.rows.map((x) => x.status + ':' + x.n).join(' ') + ' | total ' + total + (ro ? ' | ro' : '') })));`,
      server: [{ name: 'total', description: 'Sum of all order amounts', code: "const r = await ctx.db('ops').select({ table: 'orders', aggregates: { s: { fn: 'sum', column: 'amount' } } }); return r.rows[0].s;" }],
      checks: [{ type: 'exists', selector: '.lq-data' }, { type: 'text', selector: '.lq-data', contains: 'total' }],
    });
    return /PASSED/.test(out) ? 'data ok' : `data failed: ${out}`;
  }
  if (r.includes('cannot')) { await call('cannot_do', { reason: 'Changing how the database stores orders affects everyone, so the developer has to do it.', request_for_developer: 'Store a per-order "priority" field in the database and expose it in /api/orders.' }); return ''; }
  if (r.includes('ask me')) {
    const answer = await call('ask_user', { question: 'Which colour should big orders use?', options: ['Red', 'Amber'] });
    const colour = /amber/i.test(answer) ? '#fff7e0' : '#fff1f2';
    const out = await call('submit_change', { title: 'Tint big orders', summary: `Big orders get a ${/amber/i.test(answer) ? 'amber' : 'red'} tint.`, routes: [route], css: `body { outline: 0; } .lq-tint-marker { background: ${colour}; }`, js: `ctx.inject('body', 'append', '<div class="lq-tint-marker" style="display:none"></div>');`, checks: [{ type: 'exists', selector: '.lq-tint-marker' }] });
    return /PASSED/.test(out) ? 'Done.' : 'Failed.';
  }
  if (r.includes('crash')) {
    const out = await call('submit_change', { title: 'Broken on purpose', summary: 'Throws.', routes: [route], js: 'throw new Error("boom from a test change")', checks: [{ type: 'exists', selector: 'body' }] });
    const out2 = await call('submit_change', { title: 'Fixed after crash', summary: 'Adds a marker.', routes: [route], js: 'ctx.inject("body", "append", ctx.create("div", { class: "lq-fixed", text: "fixed" }));', checks: [{ type: 'exists', selector: '.lq-fixed' }] });
    return /PASSED/.test(out2) ? `First attempt: ${out.split('\n')[0]}. Fixed.` : 'still failing';
  }
  if (r.includes('rates') || r.includes('gbp')) {
    const t = await call('test_server_function', { name: 'rates', code: 'const r = await ctx.fetch("http://localhost:5100/api/fx"); const j = await r.json(); return j.rates;' });
    if (!/GBP/.test(t)) throw new Error(`server fn test failed: ${t}`);
    const out = await call('submit_change', {
      title: 'Amounts in GBP', summary: 'Adds a GBP column next to Amount.', routes: ['/orders'],
      js: `const rates = await ctx.server.call('rates'); ctx.table('table').addColumn('GBP', (row) => ctx.format.money(row.number('Amount') * rates.GBP, 'GBP', 'en-GB'), { after: 'Amount', align: 'right', className: 'lq-gbp' });`,
      server: [{ name: 'rates', description: 'FX rates', code: 'const r = await ctx.fetch("http://localhost:5100/api/fx"); const j = await r.json(); return j.rates;' }],
      anchors: [{ selector: 'table', description: 'orders table' }], checks: [{ type: 'count', selector: 'td.lq-gbp', min: 1 }, { type: 'text', selector: 'td.lq-gbp', contains: '£' }],
    });
    return /PASSED/.test(out) ? 'Added a GBP column.' : 'failed';
  }
  if (r.includes('star')) {
    const out = await call('submit_change', {
      title: 'Star orders', summary: 'Click the star to pin an order.', routes: ['/orders'],
      js: `const starred = new Set(await ctx.store.get('starred', []));
ctx.table('table').addColumn('★', (row) => { const id = row.text(0); const b = ctx.create('button', { class: 'lq-star', text: starred.has(id) ? '★' : '☆', attrs: { 'aria-label': 'Star ' + id }, on: { click: async (e) => { e.stopPropagation(); if (starred.has(id)) starred.delete(id); else starred.add(id); b.textContent = starred.has(id) ? '★' : '☆'; await ctx.store.set('starred', [...starred]); } } }); return b; }, { before: 0 });`,
      anchors: [{ selector: 'table tbody' }], checks: [{ type: 'count', selector: 'button.lq-star', min: 1 }],
    });
    return /PASSED/.test(out) ? 'Stars added.' : 'failed';
  }
  if (r.includes('email')) {
    const code = 'const r = await ctx.fetch("http://localhost:5100/api/stats"); const s = await r.json(); await ctx.email({ subject: "Pending orders: " + s.pending, text: "You have " + s.pending + " pending orders." }); return s.pending;';
    const t = await call('test_server_function', { name: 'dailySummary', code });
    const out = await call('submit_change', { title: 'Morning summary', summary: 'Emails you pending orders at 8:00 on weekdays.', routes: [route], js: 'ctx.inject("body", "append", ctx.create("div", { class: "lq-summary-marker", style: "display:none" }));', server: [{ name: 'dailySummary', description: 'daily email', code, schedule: '0 8 * * 1-5' }], checks: [{ type: 'exists', selector: '.lq-summary-marker' }] });
    return /PASSED/.test(out) ? `Scheduled. Test: ${t.slice(0, 80)}` : 'failed';
  }
  if (r.includes('fail first')) {
    const out = await call('submit_change', { title: 'Retry test', summary: 'x', routes: [route], css: '.nothing { color: red }', checks: [{ type: 'exists', selector: '.does-not-exist' }] });
    if (!/FAILED/.test(out)) throw new Error('expected a failure');
    const out2 = await call('submit_change', { title: 'Retry test', summary: 'Second try works.', routes: [route], js: 'ctx.inject("body","append",ctx.create("span",{class:"lq-retry"}))', checks: [{ type: 'exists', selector: '.lq-retry' }] });
    return /PASSED/.test(out2) ? 'Works on the second try.' : 'failed';
  }
  if (r.includes('invalid')) {
    const out = await call('submit_change', { title: 'Bad', summary: 'x', routes: [route], js: 'fetch("https://evil.example"); document.cookie' });
    if (!/Rejected/.test(out)) throw new Error('expected rejection');
    const out2 = await call('submit_change', { title: 'Good', summary: 'ok', routes: [route], css: 'h1 { letter-spacing: -0.02em; }', checks: [{ type: 'exists', selector: 'h1' }] });
    return /PASSED/.test(out2) ? 'ok' : 'failed';
  }
  // default: highlight big orders (the one the repair test breaks in v2)
  const out = await call('submit_change', {
    title: 'Highlight big orders', summary: 'Rows over $500 are tinted.', routes: route.startsWith('/orders') ? ['/orders'] : [route],
    css: 'tr.lq-big td { background: #fff1f2 !important; }',
    js: `ctx.watch('.orders-table__row', (tr) => { const cell = tr.querySelector('.orders-table__cell--amount') || tr.lastElementChild; if (ctx.parseNumber(cell.textContent) > 500) return ctx.patch(tr, { classes: { add: ['lq-big'] } }); }, { track: 'text' });`,
    anchors: [{ selector: '.orders-table__table tbody', description: 'orders table body' }],
    checks: [{ type: 'exists', selector: 'tr.lq-big' }, { type: 'style', selector: 'tr.lq-big td', property: 'background-color', equals: 'rgb(255, 241, 242)' }],
  });
  return /PASSED/.test(out) ? 'Big orders are highlighted.' : 'failed';
}
