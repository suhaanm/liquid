// What a change may never put on the page, shared by the server's lint (src/server/validate.js) and the browser's
// runtime guards (src/client/runtime.js, dom.js). Neither is a sandbox: change code runs with the page's powers, and
// these are layered defences against code an injected instruction talked the agent into (docs/security.md).
// (Browser bundle: no regex lookbehind.)

// Elements that run code, load another document or plugin, decide where the page's links and forms go, or refresh and
// redirect the page. A stylesheet from the app's own files goes through ctx.css; a search box needs no <form>.
export const FORBIDDEN_TAGS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'base', 'meta', 'link', 'form']);
export function tagProblem(tag) {
  const t = String(tag || '').toLowerCase().replace(/^[a-z]+:/, '');
  if (!FORBIDDEN_TAGS.has(t)) return null;
  if (t === 'form') return '<form> elements are not allowed in changes (a form posts what people type); use inputs and a button with ctx.on(button, "click", …)';
  if (t === 'link') return '<link> elements are not allowed in changes; put styles in the change\'s css (or ctx.css)';
  return `<${t}> elements are not allowed in changes`;
}

// Attributes whose value is an address. A browser drops tabs and newlines anywhere in one and spaces and control
// characters around it before it reads the scheme ("java\tscript:" is javascript:).
const URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'data', 'poster', 'background', 'codebase', 'cite', 'lowsrc', 'dynsrc', 'longdesc', 'manifest', 'itemtype']);
export function urlScheme(value) {
  const v = String(value ?? '').replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+/, '');
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(v);
  return m ? m[1].toLowerCase() : '';
}
// Why an attribute (name and value, on an element of this tag) is refused, or null.
export function attrProblem(name, value, tag) {
  const n = String(name || '').toLowerCase();
  const t = String(tag || '').toLowerCase();
  if (/^on/.test(n)) return `event handler attributes (${n}) are not allowed; use ctx.on(el, event, fn)`;
  if (n === 'srcdoc') return 'srcdoc is not allowed in changes';
  if (n === 'action' || n === 'formaction') return `${n} is not allowed in changes (it decides where a form sends what people type)`;
  if (n === 'ping') return 'link pings are not allowed in changes';
  if (value == null) return null;
  if (URL_ATTRS.has(n)) {
    const s = urlScheme(value);
    if (s === 'javascript' || s === 'vbscript') return `${s}: URLs are not allowed in changes`;
    if (s === 'data' && (n === 'href' || n === 'xlink:href')) return 'data: links are not allowed in changes';
  }
  // SVG animation can set an element's link or handler after the markup was checked
  if (/^(animate|set|animatemotion|animatetransform)$/.test(t)) {
    if (n === 'attributename' && /^(xlink:)?href$|^on/i.test(String(value).trim())) return `animating ${String(value).trim()} is not allowed in changes`;
    if (/^(to|from|values|by)$/.test(n) && /(java|vb)script:/i.test(String(value).replace(/[\s\u0000-\u001f]/g, ''))) return 'javascript: URLs are not allowed in changes';
  }
  return null;
}
