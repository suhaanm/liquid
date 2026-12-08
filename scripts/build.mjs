// Builds the browser bundles: dist/liquid.js (script tag) and dist/liquid.mjs (bundlers).
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse((await import('node:fs')).readFileSync(path.join(root, 'package.json'), 'utf8'));
const common = { entryPoints: [path.join(root, 'src/client/index.js')], bundle: true, define: { __LIQUID_VERSION__: JSON.stringify(version) }, target: ['es2020', 'chrome90', 'firefox90', 'safari15'], legalComments: 'none', logLevel: 'warning' };
await build({ ...common, format: 'iife', minify: true, sourcemap: true, outfile: path.join(root, 'dist/liquid.js') });
await build({ ...common, format: 'esm', minify: false, sourcemap: true, outfile: path.join(root, 'dist/liquid.mjs') });
// The owner dashboard (bundled so it can use the icon package).
await build({ entryPoints: [path.join(root, 'dashboard/app.js')], bundle: true, format: 'esm', minify: true, sourcemap: true, target: ['es2020'], legalComments: 'none', logLevel: 'warning', outfile: path.join(root, 'dist/dashboard.js') });
const fs = await import('node:fs');
// The Geist fonts the widget and dashboard use, served by the Liquid server from dist/fonts (SIL Open Font License).
fs.mkdirSync(path.join(root, 'dist/fonts'), { recursive: true });
const geist = path.join(root, 'node_modules/geist');
fs.copyFileSync(path.join(geist, 'dist/fonts/geist-sans/Geist-Variable.woff2'), path.join(root, 'dist/fonts/geist.woff2'));
fs.copyFileSync(path.join(geist, 'dist/fonts/geist-mono/GeistMono-Variable.woff2'), path.join(root, 'dist/fonts/geist-mono.woff2'));
fs.copyFileSync(path.join(geist, 'LICENSE.txt'), path.join(root, 'dist/fonts/OFL.txt'));
const size = (f) => (fs.statSync(path.join(root, f)).size / 1024).toFixed(1) + ' KB';
// stderr, so `npm pack --json` (which runs this through `prepare`) keeps clean JSON on stdout.
console.error('built dist/liquid.js', size('dist/liquid.js'), '· dist/liquid.mjs', size('dist/liquid.mjs'), '· dist/dashboard.js', size('dist/dashboard.js'));
