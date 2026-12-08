// Fetches the third-party apps the real-world tests run on, at the exact commits they were tested at, and applies
// the small changes Liquid's tests need (the script tag, fixed ports, self-hosted fonts, a start script…), kept in
// patches/<name>.patch. The apps keep their own licenses and are not part of the Liquid repository.
//
//   node demos/real-world/clones.mjs              # all of them
//   node demos/real-world/clones.mjs medusa mosaic
//   CLONES_DIR=/tmp/zoo node demos/real-world/clones.mjs mosaic   # somewhere else
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(process.env.CLONES_DIR || here);
const all = JSON.parse(fs.readFileSync(path.join(here, 'clones.json'), 'utf8'));
const want = process.argv.slice(2);
const unknown = want.filter((n) => !all.some((c) => c.name === n));
if (unknown.length) { console.error(`Unknown app: ${unknown.join(', ')}. Choose from: ${all.map((c) => c.name).join(', ')}`); process.exit(1); }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

for (const c of all.filter((x) => !want.length || want.includes(x.name))) {
  const target = path.join(dir, c.name);
  if (fs.existsSync(target)) { console.log(`· ${c.name}: already there`); continue; }
  console.log(`↓ ${c.name}: cloning ${c.repo} at ${c.commit.slice(0, 8)}`);
  fs.mkdirSync(target, { recursive: true });
  git(target, 'init', '-q');
  git(target, 'remote', 'add', 'origin', c.repo);
  git(target, 'fetch', '-q', '--depth', '1', 'origin', c.commit);
  git(target, 'checkout', '-q', 'FETCH_HEAD');
  git(target, 'apply', '--binary', '--whitespace=nowarn', path.join(here, 'patches', `${c.name}.patch`));
  const shown = target.startsWith(process.cwd()) ? path.relative(process.cwd(), target) : target;
  console.log(`✓ ${c.name}: patched (see: git -C ${shown} status)`);
}
console.log('\nStart the zoo with `node demos/real-world/start.mjs`, and Medusa and the bakery with `node demos/real-world/projects.mjs setup`.');
