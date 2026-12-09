// Performance: a change watching every row of a large table that updates 4x a second must not jank the page.
// Usage: node test/perf.mjs [rows] [server]   (needs a Liquid server; exits 1 below 55 fps or with long tasks)
import { launchBrowser } from './helpers.mjs';
import http from 'node:http';
const ROWS = Number(process.argv[2] || 5000);
const SERVER = process.argv[3] || 'http://127.0.0.1:4410';
const html = `<!doctype html><html><head><title>perf</title><script>window.liquidSettings={server:'${SERVER}',user:{id:'perf'},widget:true}</script><script src="${SERVER}/liquid.js"></script></head><body><table id="t"><thead><tr><th>ID</th><th>Name</th><th>Value</th><th>Delta</th></tr></thead><tbody></tbody></table>
<script>
const tb = document.querySelector('tbody'); const rows = [];
for (let i = 0; i < ${ROWS}; i++) { const tr = document.createElement('tr'); tr.innerHTML = '<td>R'+i+'</td><td>Item '+i+'</td><td>'+(Math.random()*1000).toFixed(2)+'</td><td>0</td>'; tb.appendChild(tr); rows.push(tr); }
setInterval(() => { for (let k = 0; k < 50; k++) { const tr = rows[(Math.random()*rows.length)|0]; tr.cells[2].textContent = (Math.random()*1000).toFixed(2); tr.cells[3].textContent = (Math.random()*10-5).toFixed(1); } }, 250);
</script></body></html>`;
const srv = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end(html); }).listen(5299);
const b = await launchBrowser(); const p = await (await b.newContext()).newPage();
await p.goto('http://localhost:5299/');
await p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 15000 });
const measure = () => p.evaluate(() => new Promise((res) => {
  let frames = 0; let long = 0; let longMs = 0; const t0 = performance.now();
  const obs = new PerformanceObserver((l) => { for (const e of l.getEntries()) { long++; longMs += e.duration; } }); obs.observe({ entryTypes: ['longtask'] });
  const f = () => { frames++; if (performance.now() - t0 < 5000) requestAnimationFrame(f); else { obs.disconnect(); res({ fps: Math.round(frames / 5), longTasks: long, longMs: Math.round(longMs) }); } };
  requestAnimationFrame(f);
}));
const base = await measure();
const applied = await p.evaluate(async () => {
  const t0 = performance.now();
  const r = await window.Liquid.core.runtime.preview({ id: 'perf_change', title: 'perf', version: { version: 1, routes: ['**'], css: 'tr.hot td { background: #fee; }', js: "ctx.watch('tbody tr', (tr) => { const v = parseFloat(tr.cells[3].textContent); if (v > 2) return ctx.patch(tr, { classes: { add: ['hot'] } }); }, { track: 'text' }); ctx.table('#t').addColumn('Flag', (row) => row.number('Value') > 900 ? '▲' : '', { className: 'lq-flag' });", anchors: [{ selector: '#t' }], checks: [{ type: 'count', selector: 'td.lq-flag', min: 100 }] } });
  return { ok: r.ok, applyMs: Math.round(performance.now() - t0), checks: r.checks.map((c) => c.status + ' ' + c.detail), errors: r.errors, anchors: r.anchors, route: r.route };
});
const withChange = await measure();
const snap = await p.evaluate(() => { const t0 = performance.now(); const c = window.Liquid.core.buildPageContext(); return { ms: Math.round(performance.now() - t0), chars: c.snapshot.length, truncated: c.snapshotTruncated }; });
const hot = await p.evaluate(() => document.querySelectorAll('tr.hot').length);
console.log(JSON.stringify({ rows: ROWS, baseline: base, applied, withChange, hotRows: hot, snapshot: snap }, null, 1));
await b.close(); srv.close();
// 55+ fps, or (in a browser that caps frames itself, like headless WebKit at 30) within 3 fps of the page without the change
const target = Math.min(55, base.fps - 3);
const ok = applied.ok && withChange.fps >= target && withChange.longTasks === 0;
console.log(ok ? `perf ok: ${ROWS} live rows at ${withChange.fps} fps (the page alone: ${base.fps}), no long tasks` : `perf FAILED: ${withChange.fps} fps against ${target}, ${withChange.longTasks} long tasks`);
process.exit(ok ? 0 : 1);
