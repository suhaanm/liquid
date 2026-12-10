// The agent's code tools on a large monorepo: complete file lists far past a few thousand files, .gitignore
// honoured, secret files never listed or searched, and a search that leaves the server responsive.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { codeTools, listFiles, isSecretPath, safeResolve } from '../src/server/agent/tools.js';

let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

// 25,000 files across 50 packages; the interesting ones sort last.
function makeRepo({ git }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-mono-'));
  for (let p = 0; p < 50; p++) {
    const dir = path.join(root, 'packages', `pkg-${String(p).padStart(2, '0')}`, 'src');
    fs.mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 500; f++) fs.writeFileSync(path.join(dir, `file-${f}.ts`), `export const value${f} = ${f};\n`);
  }
  fs.mkdirSync(path.join(root, 'zz-app/src/components'), { recursive: true });
  fs.writeFileSync(path.join(root, 'zz-app/src/components/InvoiceTable.tsx'), 'export function InvoiceTable() {\n  return <table className="needle-invoices" />;\n}\n');
  fs.writeFileSync(path.join(root, 'zz-app/.env.production'), 'NEEDLE_SECRET=do-not-read\n');
  fs.mkdirSync(path.join(root, 'generated'), { recursive: true });
  fs.writeFileSync(path.join(root, 'generated/needle-invoices.ts'), 'needle-invoices generated\n');
  fs.mkdirSync(path.join(root, 'node_modules/lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules/lib/index.js'), 'needle-invoices\n');
  if (git) {
    fs.writeFileSync(path.join(root, '.gitignore'), 'generated/\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
  }
  return root;
}

for (const git of [true, false]) {
  const root = makeRepo({ git });
  const [listTool, readTool, searchTool] = codeTools(root);
  await t(`${git ? 'a git repository' : 'a plain folder'}: every file is listed, not just the first few thousand`, async () => {
    const files = await listFiles(root);
    assert.ok(files.length >= 25001, `listed ${files.length}`);
    assert.match(await listTool.handler({ pattern: 'zz-app/**/*.tsx' }), /zz-app\/src\/components\/InvoiceTable\.tsx/);
    assert.ok(!files.some((f) => f.includes('node_modules')), 'dependencies are skipped');
    assert.ok(!files.some((f) => f.endsWith('.env.production')), 'secret files are never listed');
    if (git) assert.ok(!files.some((f) => f.startsWith('generated/')), '.gitignore is honoured');
  });
  await t(`${git ? 'a git repository' : 'a plain folder'}: search finds a match in the last package and never reads secrets`, async () => {
    const out = await searchTool.handler({ pattern: 'needle-invoices' });
    assert.match(out, /zz-app\/src\/components\/InvoiceTable\.tsx:2:/);
    assert.doesNotMatch(out, /node_modules/);
    assert.doesNotMatch(await searchTool.handler({ pattern: 'NEEDLE_SECRET' }), /do-not-read/);
    assert.match(await searchTool.handler({ pattern: 'InvoiceTable', glob: 'zz-app/**' }), /InvoiceTable\.tsx:1:/);
    assert.match(await readTool.handler({ path: 'zz-app/src/components/InvoiceTable.tsx' }), /needle-invoices/);
    assert.match(await searchTool.handler({ pattern: '^export function InvoiceTable', glob: 'zz-app/**' }), /InvoiceTable\.tsx:1:/, 'anchored patterns match per line');
    await assert.rejects(readTool.handler({ path: 'zz-app/.env.production' }), /secrets/);
  });
  await t(`${git ? 'a git repository' : 'a plain folder'}: the server keeps answering while a search reads 25,000 files`, async () => {
    let worst = 0; let last = Date.now();
    const tick = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now; }, 10);
    await searchTool.handler({ pattern: 'value499\\b' });
    clearInterval(tick);
    assert.ok(worst < 250, `the event loop stalled for ${worst}ms`);
  });
  fs.rmSync(root, { recursive: true, force: true });
}

await t('code in a folder that an enclosing repository ignores is still listed (walked instead)', async () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-outer-'));
  execFileSync('git', ['init', '-q'], { cwd: outer });
  fs.writeFileSync(path.join(outer, '.gitignore'), 'app/\n');
  fs.mkdirSync(path.join(outer, 'app/src'), { recursive: true });
  fs.writeFileSync(path.join(outer, 'app/src/main.ts'), 'export const x = 1;\n');
  assert.match(await codeTools(path.join(outer, 'app'))[0].handler({ pattern: '**/*.ts' }), /src\/main\.ts/);
  fs.rmSync(outer, { recursive: true, force: true });
});

await t('secrets stay unreadable under another spelling, through a symlink, or in a data directory with any name', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-secrets-'));
  fs.mkdirSync(path.join(root, '.git')); fs.writeFileSync(path.join(root, '.git/config'), '[remote] url = https://token@host\n');
  fs.mkdirSync(path.join(root, '.liquid')); fs.writeFileSync(path.join(root, '.liquid/admin-token'), 'adm\n');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  fs.mkdirSync(path.join(root, 'config')); fs.symlinkSync('../.env', path.join(root, 'config/app.yml'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-elsewhere-')); fs.writeFileSync(path.join(elsewhere, 'notes.txt'), 'not yours');
  fs.symlinkSync(elsewhere, path.join(root, 'outside'));
  fs.mkdirSync(path.join(root, 'var/liquid-data'), { recursive: true }); fs.writeFileSync(path.join(root, 'var/liquid-data/liquid.db'), 'x'); fs.writeFileSync(path.join(root, 'var/liquid-data/notes.txt'), 'private');
  fs.writeFileSync(path.join(root, 'app.js'), 'ok\n');
  const blocked = [path.join(root, 'var/liquid-data')];
  const [listTool, readTool] = codeTools(root, { blocked });
  for (const p of ['.GIT/config', '.Liquid/admin-token', '.git/CONFIG', 'config/app.yml']) await assert.rejects(readTool.handler({ path: p }), /secrets/, p);
  await assert.rejects(readTool.handler({ path: 'outside/notes.txt' }), /outside the project/);
  await assert.rejects(readTool.handler({ path: 'var/liquid-data/notes.txt' }), /Liquid's own data/);
  assert.ok(isSecretPath('.\\config\\database.yml') && isSecretPath('.Docker/config.json') && isSecretPath('a/.SSH/id_rsa'), 'backslashes and other cases count');
  assert.throws(() => safeResolve(root, '.GIT/config'), /secrets/);
  assert.match(await readTool.handler({ path: 'app.js' }), /ok/);
  const listed = await listTool.handler({ pattern: '**' });
  assert.doesNotMatch(listed, /liquid-data/); assert.match(listed, /app\.js/);
  fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(elsewhere, { recursive: true, force: true });
});

console.log(`code tools: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
