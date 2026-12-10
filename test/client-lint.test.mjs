// Fast checks (no browser) on the browser code itself: what host pages break if Liquid uses it.
// - Array.from: Prototype.js (Magento 1 / OpenMage, old Rails) replaces it with $A, which turns a Set, a Map or an
//   iterator into []; MooTools (Joomla 3) wraps them in an array. Liquid's code uses spread ([...set]) or
//   Array.prototype.slice.call instead. Checked in src/client and in the built dist/liquid.js (`npm run build` first),
//   comments left out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };

// Code without comments (string contents stay: a template that builds code counts too). Good enough for this check:
// it only has to tell `// Array.from(` in a comment from a call.
function code(src) {
  let out = ''; let i = 0; let q = null;
  while (i < src.length) {
    const c = src[i]; const d = src[i + 1];
    if (q) { out += c; if (c === '\\') { out += d || ''; i += 2; continue; } if (c === q) q = null; i++; continue; }
    if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === '"' || c === "'" || c === '`') q = c;
    out += c; i++;
  }
  return out;
}
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.m?js$/.test(e.name) ? [path.join(dir, e.name)] : []));
const uses = (file) => {
  const src = code(fs.readFileSync(file, 'utf8'));
  const out = [];
  for (const m of src.matchAll(/Array\.from\s*\(/g)) out.push(`${path.relative(root, file)}:${src.slice(0, m.index).split('\n').length}`);
  return out;
};

t('no Array.from in the browser code (src/client and the shared code it bundles)', () => {
  const shared = ['routes.js', 'text.js', 'selectors.js', 'safety.js'].map((f) => path.join(root, 'src/shared', f)).filter((f) => fs.existsSync(f));
  const found = [...files(path.join(root, 'src/client')), ...shared].flatMap(uses);
  assert.deepEqual(found, [], `Array.from is replaced on Prototype.js and MooTools pages; use [...x] or Array.prototype.slice.call(x):\n  ${found.join('\n  ')}`);
});

t('no Array.from in the built bundles (dist/liquid.js and the panel it loads, dist/liquid.panel.js)', () => {
  for (const f of ['liquid.js', 'liquid.panel.js']) {
    const dist = path.join(root, 'dist', f);
    if (!fs.existsSync(dist)) { console.log(`  (dist/${f} not built: npm run build)`); continue; }
    const found = uses(dist);
    assert.deepEqual(found, [], `dist/${f} calls Array.from (${found.length}×): rebuild after fixing src/client`);
  }
});

// - Regular expression lookbehind ((?<=…), (?<!…)): Safari before 16.4 can't parse it, and the whole script fails to
//   load (a syntax error, not a missing feature). esbuild can't lower it for the safari15 target either.
t('no regex lookbehind in the browser code or the built bundles (Safari 15)', () => {
  const look = /\(\?<[=!]/;
  const shared = ['routes.js', 'text.js', 'selectors.js', 'safety.js'].map((f) => path.join(root, 'src/shared', f)).filter((f) => fs.existsSync(f));
  const built = ['liquid.js', 'liquid.panel.js'].map((f) => path.join(root, 'dist', f)).filter((f) => fs.existsSync(f));
  const found = [...files(path.join(root, 'src/client')), ...shared, ...built].filter((f) => look.test(code(fs.readFileSync(f, 'utf8')))).map((f) => path.relative(root, f));
  assert.deepEqual(found, [], `lookbehind breaks Liquid on Safari 15: ${found.join(', ')}`);
});

// - The panel (dist/liquid.panel.js) gets everything outside its own files from liquid.js, above all the built-ins the
//   owner's confirmation relies on, which liquid.js took when it loaded (scripts/build.mjs refuses to build it
//   otherwise): no file of the panel imports anything else, and the bundle starts by handing liquid.js a function.
t('the panel imports only its own files; its bundle hands itself to liquid.js before any of its code runs', () => {
  const own = /^\.\/(panel|panel-styles|panel-icons)\.js$|^lucide$/;
  for (const f of ['panel.js', 'panel-entry.js', 'panel-styles.js', 'panel-icons.js']) {
    const src = code(fs.readFileSync(path.join(root, 'src/client/widget', f), 'utf8'));
    const imports = [...src.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1] || m[2]);
    assert.deepEqual(imports.filter((i) => !own.test(i)), [], `src/client/widget/${f} imports what liquid.js should hand it`);
  }
  const dist = path.join(root, 'dist/liquid.panel.js');
  if (!fs.existsSync(dist)) return;
  const body = fs.readFileSync(dist, 'utf8');
  assert.match(body.slice(0, 80), /^window\.__liquidPanel\(function\(__liquidReceive\)\{"use strict";/);
  for (const taken of ['isTrusted', 'getOwnPropertyDescriptor', 'elementFromPoint']) assert.ok(!body.includes(taken), `dist/liquid.panel.js mentions ${taken}: it must use the built-ins liquid.js hands it`);
});

t('the comment stripper tells comments from code', () => {
  assert.equal(code('a // Array.from(x)\nb /* Array.from(y) */ c'), 'a \nb  c');
  assert.equal(code("s = '// not a comment'; Array.from(z)"), "s = '// not a comment'; Array.from(z)");
});

console.log(`client lint: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
