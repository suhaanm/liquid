// Prometheus metrics (text exposition format 0.0.4), with no dependencies. Counters and histograms are kept per
// server process (Prometheus sums them across servers); gauges that describe the whole deployment are read at
// scrape time.
import { monitorEventLoopDelay } from 'node:perf_hooks';

const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const labelText = (labels) => { const e = Object.entries(labels || {}); return e.length ? `{${e.map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}` : ''; };
const key = (labels) => JSON.stringify(Object.entries(labels || {}).sort());

// Process-wide metrics that modules register themselves (db.js: liquid_database_writable, cluster.js:
// liquid_timer_stalls_total, agent/providers.js: liquid_ai_breaker_open): every createMetrics() includes them, so the
// app needs no wiring for them. One entry per name (the last registration wins); read(): [{ labels, value }].
const processMetrics = new Map();
export function processMetric(name, type, help, read) { processMetrics.set(name, { name, type, help, read }); }

export function createMetrics() {
  const families = new Map();
  const family = (name, type, help, extra = {}) => {
    if (!families.has(name)) families.set(name, { name, type, help, values: new Map(), ...extra });
    return families.get(name);
  };
  const counter = (name, help) => {
    const f = family(name, 'counter', help);
    return { inc(labels = {}, n = 1) { const k = key(labels); const cur = f.values.get(k); if (cur) cur.v += n; else f.values.set(k, { labels, v: n }); } };
  };
  const histogram = (name, help, buckets) => {
    const f = family(name, 'histogram', help, { buckets });
    return {
      observe(labels = {}, v) {
        const k = key(labels);
        let cur = f.values.get(k);
        if (!cur) { cur = { labels, counts: buckets.map(() => 0), sum: 0, count: 0 }; f.values.set(k, cur); }
        for (let i = 0; i < buckets.length; i++) if (v <= buckets[i]) cur.counts[i]++;
        cur.sum += v; cur.count++;
      },
    };
  };
  const gauges = []; // [name, help, async () => [{ labels, value }]]
  const gauge = (name, help, read) => { gauges.push({ name, help, read }); };

  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  gauge('nodejs_eventloop_lag_p99_seconds', 'Event loop delay, 99th percentile since the last scrape', () => { const v = loop.percentile(99) / 1e9; loop.reset(); return [{ value: Number.isFinite(v) ? v : 0 }]; });
  gauge('process_resident_memory_bytes', 'Resident memory', () => [{ value: process.memoryUsage().rss }]);
  gauge('nodejs_heap_used_bytes', 'V8 heap in use', () => [{ value: process.memoryUsage().heapUsed }]);
  gauge('process_uptime_seconds', 'Seconds since the process started', () => [{ value: Math.round(process.uptime()) }]);

  async function render() {
    const out = [];
    for (const f of families.values()) {
      out.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} ${f.type}`);
      for (const v of f.values.values()) {
        if (f.type === 'counter') out.push(`${f.name}${labelText(v.labels)} ${v.v}`);
        else {
          for (let i = 0; i < f.buckets.length; i++) out.push(`${f.name}_bucket${labelText({ ...v.labels, le: f.buckets[i] })} ${v.counts[i]}`);
          out.push(`${f.name}_bucket${labelText({ ...v.labels, le: '+Inf' })} ${v.count}`, `${f.name}_sum${labelText(v.labels)} ${v.sum}`, `${f.name}_count${labelText(v.labels)} ${v.count}`);
        }
      }
    }
    const own = new Set(gauges.map((g) => g.name).concat(Array.from(families.keys())));
    for (const g of [...gauges, ...Array.from(processMetrics.values()).filter((m) => !own.has(m.name))]) {
      let rows = [];
      try { rows = await g.read(); } catch (_) { continue; }
      out.push(`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} ${g.type || 'gauge'}`);
      for (const r of rows || []) out.push(`${g.name}${labelText(r.labels)} ${Number(r.value) || 0}`);
    }
    return `${out.join('\n')}\n`;
  }
  return { counter, histogram, gauge, render, close() { loop.disable(); } };
}
