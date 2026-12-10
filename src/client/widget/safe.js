// Built-ins taken when liquid.js loads, for the owner-click check (realClick in panel.js) and the panel loader. Only
// liquid.js imports this file: the panel, loaded later, gets these from the widget as an argument, so a page script that
// runs in between (a change's code, a tag added later) can't swap them for its own. It is never bundled into the panel
// (scripts/build.mjs refuses a panel bundle that contains it).

// window.open as it was when Liquid loaded: the owner dashboard's address carries the owner's session, and a page
// script that wrapped window.open later never sees it.
export const openWindow = window.open.bind(window);
// What the owner-click check relies on, also taken when Liquid loads and called only through these, so a page script
// that later replaces addEventListener, getComputedStyle, elementFromPoint, getBoundingClientRect, an event's getters or
// IntersectionObserver can't answer for the owner. A made-up event fails the isTrusted getter taken from a real Event:
// it throws on anything that isn't one.
export const grab = (o, k) => { const d = o && Object.getOwnPropertyDescriptor(o, k); const f = d && (d.get || d.value); return typeof f === 'function' ? Function.prototype.call.bind(f) : null; };
// (frozen: whoever gets hold of it can't put a function of their own in it)
export const SAFE = (() => {
  try {
    const E = Event.prototype; const N = Node.prototype; const El = Element.prototype;
    return Object.freeze({
      on: grab(EventTarget.prototype, 'addEventListener'), off: grab(EventTarget.prototype, 'removeEventListener'),
      trusted: grab(new Event('x'), 'isTrusted'), phase: grab(E, 'eventPhase'), target: grab(E, 'target'), current: grab(E, 'currentTarget'),
      x: grab(MouseEvent.prototype, 'clientX'), y: grab(MouseEvent.prototype, 'clientY'), detail: grab(UIEvent.prototype, 'detail'),
      isA: grab(Object.prototype, 'isPrototypeOf'), mouse: MouseEvent.prototype, key: KeyboardEvent.prototype,
      style: window.getComputedStyle.bind(window), val: grab(CSSStyleDeclaration.prototype, 'getPropertyValue'),
      rect: grab(El, 'getBoundingClientRect'), matches: grab(El, 'matches'), docAt: grab(Document.prototype, 'elementFromPoint'),
      rootAt: grab(ShadowRoot.prototype, 'elementFromPoint'), all: grab(Document.prototype, 'querySelectorAll'), len: grab(NodeList.prototype, 'length'),
      contains: grab(N, 'contains'), up: grab(N, 'parentNode'), type: grab(N, 'nodeType'), hostOf: grab(ShadowRoot.prototype, 'host'), rootOf: grab(N, 'getRootNode'),
      adopted: grab(ShadowRoot.prototype, 'adoptedStyleSheets'), rules: grab(window.CSSStyleSheet && CSSStyleSheet.prototype, 'cssRules'), rlen: grab(CSSRuleList.prototype, 'length'), text: grab(CSSRule.prototype, 'cssText'),
      vis: grab(window.IntersectionObserverEntry && IntersectionObserverEntry.prototype, 'isVisible'),
      next: grab(El, 'nextElementSibling'), IO: window.IntersectionObserver, ioOn: grab(window.IntersectionObserver && IntersectionObserver.prototype, 'observe'),
      ioOff: grab(window.IntersectionObserver && IntersectionObserver.prototype, 'disconnect'),
      MO: window.MutationObserver, moOn: grab(MutationObserver.prototype, 'observe'), moOff: grab(MutationObserver.prototype, 'disconnect'), moTake: grab(MutationObserver.prototype, 'takeRecords'),
    });
  } catch (_) { return null; }
})();
// a real event of that kind (a click: MouseEvent or PointerEvent; a key: KeyboardEvent) being dispatched right now
export const real = (e, kind) => { try { return !!SAFE && SAFE.trusted(e) === true && SAFE.isA(kind || SAFE.mouse, e) && SAFE.phase(e) !== 0; } catch (_) { return false; } };
export const addEvt = (t, type, fn, o) => (SAFE && SAFE.on ? SAFE.on(t, type, fn, o) : t.addEventListener(type, fn, o));
export const removeEvt = (t, type, fn, o) => (SAFE && SAFE.off ? SAFE.off(t, type, fn, o) : t.removeEventListener(type, fn, o));
