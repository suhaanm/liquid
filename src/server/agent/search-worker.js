// The code search without ripgrep, in a worker thread: a regular expression that backtracks badly (or a huge file)
// can only ever stall this thread, which the server stops after its time budget. Matches are sent back in batches
// so a stopped search still returns what it found.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';

const { root, files, pattern, max } = workerData;
const BINARY = /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|mp[34]|webm|zip|gz|tgz|pdf|lock|map|wasm|bin|exe|dll|so|dylib|jar|class)$/i;
const re = new RegExp(pattern, 'i');
const whole = new RegExp(pattern, 'im');
let batch = []; let found = 0;
const flush = () => { if (batch.length) { parentPort.postMessage({ lines: batch }); batch = []; } };
let last = Date.now();
for (const f of files) {
  if (found >= max) break;
  if (BINARY.test(f)) continue;
  let text;
  // symlinks are skipped (as ripgrep does): one could point at a secret outside the checks
  try { const abs = path.join(root, f); const st = fs.lstatSync(abs); if (st.isSymbolicLink() || st.size > 1_000_000) continue; text = fs.readFileSync(abs, 'utf8'); } catch (_) { continue; }
  if (!whole.test(text)) continue; // ^ and $ per line, as in the line search below
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && found < max; i++) {
    if (re.test(lines[i])) { batch.push(`${f}:${i + 1}: ${lines[i].trim().slice(0, 200)}`); found++; }
  }
  if (Date.now() - last > 200) { flush(); last = Date.now(); }
}
flush();
parentPort.postMessage({ done: true });
