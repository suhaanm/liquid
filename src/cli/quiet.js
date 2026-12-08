// Imported first by the CLI: Node 22 and 23 print an ExperimentalWarning the first time node:sqlite loads. Liquid
// depends on it knowingly (it is stable from Node 24), so that one warning is dropped; every other warning still shows.
const emit = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  if (String(warning && warning.message ? warning.message : warning).includes('SQLite is an experimental feature')) return;
  return emit.call(process, warning, ...rest);
};
