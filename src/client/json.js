// JSON.stringify that ignores toJSON methods old libraries add to built-in prototypes. Prototype.js (≤ 1.6) and some
// MooTools builds define Array.prototype.toJSON (and String/Number/Boolean ones) that turn arrays into strings, so
// every request body and cached list would come out wrong on those pages.
// JSON.parse / JSON.stringify are the ones the page had when Liquid loaded: a script that replaces them later (a change,
// an injected script) never sees what Liquid reads from or sends to its server.
const PROTOS = [Array.prototype, String.prototype, Number.prototype, Boolean.prototype, Object.prototype];
const jsonStringify = JSON.stringify; const jsonParse = JSON.parse;
export const parse = (text, reviver) => jsonParse(text, reviver);
export function stringify(value, replacer, space) {
  const saved = [];
  for (const p of PROTOS) {
    if (Object.prototype.hasOwnProperty.call(p, 'toJSON')) {
      const d = Object.getOwnPropertyDescriptor(p, 'toJSON');
      if (d.configurable) { saved.push([p, d]); delete p.toJSON; }
    }
  }
  try { return jsonStringify(value, replacer, space); }
  finally { for (const [p, d] of saved) Object.defineProperty(p, 'toJSON', d); }
}
