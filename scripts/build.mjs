// Builds the browser bundles:
// - dist/liquid.panel.js: the widget's panel (src/client/widget/panel.js), which the script tag's liquid.js loads the
//   first time the panel opens, so people who never open it never download it;
// - dist/liquid.js (script tag), with the panel's Subresource Integrity hash built in; both hashes in
//   dist/liquid.integrity.json;
// - dist/liquid.mjs (bundlers: one file, the panel included; its dynamic import of panel.js is inlined).
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const client = path.join(root, 'src/client');
const dist = (f) => path.join(root, 'dist', f);
const target = ['es2020', 'chrome90', 'firefox90', 'safari15'];
const define = { __LIQUID_VERSION__: JSON.stringify(version) };
const base = { bundle: true, target, legalComments: 'none', logLevel: 'warning', absWorkingDir: root };

// ---------- the panel ----------
// Wrapped so the file's only act is to hand liquid.js a function (see src/client/widget/panel-entry.js and
// load-script.js): none of its code runs until liquid.js has checked where the call came from. It must hold only the
// panel's own files: everything else (the words, the core, and above all the built-ins the owner's confirmation
// relies on, taken when liquid.js loaded) it gets from liquid.js. A second copy of those, taken later, would be the
// page's to swap.
const PANEL_OWN = /^(src\/client\/widget\/(panel|panel-entry|panel-styles|panel-icons)\.js|node_modules\/lucide\/)/;
const panel = await build({
  ...base, entryPoints: [path.join(client, 'widget/panel-entry.js')], format: 'iife', minify: true, sourcemap: true, metafile: true,
  banner: { js: 'window.__liquidPanel(function(__liquidReceive){"use strict";' }, footer: { js: '});' }, outfile: dist('liquid.panel.js'),
});
const strays = Object.keys(panel.metafile.inputs).filter((f) => !PANEL_OWN.test(f.split(path.sep).join('/')));
if (strays.length) throw new Error(`dist/liquid.panel.js may hold only the panel's own files (it gets the rest from liquid.js), not: ${strays.join(', ')}`);
const panelBody = fs.readFileSync(dist('liquid.panel.js'));
const panelIntegrity = `sha384-${createHash('sha384').update(panelBody).digest('base64')}`;
// (its address changes with its content: liquid.panel.js?v=<tag>, cached for good; the server says the same tag)
const panelTag = createHash('sha384').update(panelBody).digest('base64url').slice(0, 16);

// ---------- the script tag's liquid.js ----------
// load.js (a dynamic import, for bundlers) becomes load-script.js (the script element that loads liquid.panel.js).
const byScript = { name: 'panel-by-script', setup(b) { b.onResolve({ filter: /^\.\/load\.js$/ }, (a) => (path.basename(a.importer) === 'widget.js' ? { path: path.join(client, 'widget/load-script.js') } : undefined)); } };
const iife = await build({
  ...base, entryPoints: [path.join(client, 'index.js')], format: 'iife', minify: true, sourcemap: true, metafile: true, plugins: [byScript],
  define: { ...define, __LIQUID_PANEL__: JSON.stringify({ file: 'liquid.panel.js', integrity: panelIntegrity, tag: panelTag }) }, outfile: dist('liquid.js'),
});
const inMain = Object.keys(iife.metafile.inputs).filter((f) => /widget\/(panel|panel-entry|panel-styles|panel-icons)\.js$/.test(f.split(path.sep).join('/')));
if (inMain.length) throw new Error(`dist/liquid.js must not carry the panel (it loads on first open): ${inMain.join(', ')}`);
// ---------- bundlers ----------
await build({ ...base, entryPoints: [path.join(client, 'index.js')], define, format: 'esm', minify: false, sourcemap: true, outfile: dist('liquid.mjs') });
// The owner dashboard (bundled so it can use the icon package).
await build({ ...base, entryPoints: [path.join(root, 'dashboard/app.js')], format: 'esm', minify: true, sourcemap: true, target: ['es2020'], outfile: dist('dashboard.js') });
// The script tag's Subresource Integrity hash, for <script integrity="…"> pinned to this version (the Liquid server
// serves it at /liquid.js.json too), and the panel's, which liquid.js carries (pinning liquid.js pins the panel). They
// match only this build: upgrade the server and the tag's hash together.
const integrity = `sha384-${createHash('sha384').update(fs.readFileSync(dist('liquid.js'))).digest('base64')}`;
fs.writeFileSync(dist('liquid.integrity.json'), `${JSON.stringify({ version, integrity, panel: { file: 'liquid.panel.js', integrity: panelIntegrity, tag: panelTag } }, null, 2)}\n`);
// The Geist fonts the widget and dashboard use, served by the Liquid server from dist/fonts (SIL Open Font License).
fs.mkdirSync(dist('fonts'), { recursive: true });
const geist = path.join(root, 'node_modules/geist');
fs.copyFileSync(path.join(geist, 'dist/fonts/geist-sans/Geist-Variable.woff2'), dist('fonts/geist.woff2'));
fs.copyFileSync(path.join(geist, 'dist/fonts/geist-mono/GeistMono-Variable.woff2'), dist('fonts/geist-mono.woff2'));
fs.copyFileSync(path.join(geist, 'LICENSE.txt'), dist('fonts/OFL.txt'));
const size = (f) => `${(fs.statSync(dist(f)).size / 1024).toFixed(1)} KB`;
// stderr, so `npm pack --json` (which runs this through `prepare`) keeps clean JSON on stdout.
console.error('built dist/liquid.js', size('liquid.js'), '· dist/liquid.panel.js', size('liquid.panel.js'), '· dist/liquid.mjs', size('liquid.mjs'), '· dist/dashboard.js', size('dashboard.js'));
