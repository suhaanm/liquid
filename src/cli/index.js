#!/usr/bin/env node
// The `liquid` command. This file is written in the oldest JavaScript on purpose, with nothing imported: any Node.js can
// read it, so an old one says plainly what Liquid needs instead of stopping at a SyntaxError in newer code or at
// "No such built-in module: node:sqlite". Everything else is loaded from main.js once the check passes.
var parts = String(process.versions.node).split('.');
var major = Number(parts[0]); var minor = Number(parts[1]);
var oldNode = major < 22 || (major === 22 && minor < 13);
var noSqlite = false;
if (!oldNode) {
  // Built without SQLite (some distributions' packages): say that too. Loading it here would print Node's
  // "SQLite is an experimental feature" warning on 22 and 23, so that one warning is dropped, as main.js does.
  var emit = process.emitWarning;
  process.emitWarning = function (w) { if (String(w && w.message ? w.message : w).indexOf('SQLite is an experimental feature') !== -1) return; return emit.apply(process, arguments); };
  try { noSqlite = !(typeof process.getBuiltinModule === 'function' && process.getBuiltinModule('node:sqlite')); } catch (e) { noSqlite = true; }
}
if (oldNode || noSqlite) {
  process.stderr.write('\n  Liquid needs Node.js 22.13 or newer' + (oldNode ? '' : ', with its built-in SQLite') + ' (this is ' + process.versions.node + (oldNode ? '' : ', without node:sqlite') + ').\n' +
    '  Install the current LTS from https://nodejs.org (or `nvm install --lts`, `fnm install --lts`, `volta install node`),\n' +
    '  then run this again. The Docker image (ghcr.io/suhaanm/liquid) needs no Node.js at all.\n\n');
  process.exit(1);
}
import('./main.js');
