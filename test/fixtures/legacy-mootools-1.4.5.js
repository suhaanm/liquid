// Test fixture: the global side effects of MooTools Core 1.4.5 (Joomla 3's behavior.framework) that matter to a
// script sharing the page: Array.from wrapping anything that is not an array-like (a Set becomes [set]),
// Function/String/Array extensions, Element methods overriding natives, window.Element replaced, $ and $$.
// Written for test/e2e-frameworks.mjs (round 8 L1); not the library itself.
(function () {
  var slice = Array.prototype.slice, toString = Object.prototype.toString;
  var isEnumerable = function (item) { return item != null && typeof item.length == 'number' && toString.call(item) != '[object Function]'; };
  var typeOf = function (item) { return Array.isArray(item) ? 'array' : typeof item; };
  Array.from = function (item) { if (item == null) return []; return (isEnumerable(item) && typeof item != 'string') ? (typeOf(item) == 'array') ? item : slice.call(item) : [item]; };
  Function.from = function (item) { return typeof item == 'function' ? item : function () { return item; }; };
  ['each', 'clean', 'invoke', 'associate', 'link', 'contains', 'append', 'getLast', 'getRandom', 'include', 'combine', 'erase', 'empty', 'flatten', 'pick', 'hexToRgb', 'rgbToHex'].forEach(function (n) { if (!(n in Array.prototype)) Array.prototype[n] = function () { return this; }; });
  ['test', 'contains', 'clean', 'camelCase', 'hyphenate', 'capitalize', 'escapeRegExp', 'toInt', 'toFloat', 'substitute'].forEach(function (n) { if (!(n in String.prototype)) String.prototype[n] = function () { return this; }; });
  ['extend', 'implement', 'hide', 'protect', 'attempt', 'pass', 'delay', 'periodical'].forEach(function (n) { if (!(n in Function.prototype)) Function.prototype[n] = function () { return this; }; });
  // Element.implement overrides same-named native methods (Element natives aren't protected)
  Element.prototype.scrollTo = function (x, y) { this.scrollLeft = x; this.scrollTop = y; return this; };
  Element.prototype.getElement = function (s) { return this.querySelector(s); }; Element.prototype.getElements = function (s) { return this.querySelectorAll(s); };
  ['set', 'get', 'erase', 'match', 'grab', 'adopt', 'inject', 'wraps', 'appendText', 'dispose', 'destroy', 'hasClass', 'addClass', 'removeClass', 'toggleClass', 'addEvent', 'removeEvent', 'fireEvent', 'store', 'retrieve'].forEach(function (n) { Element.prototype[n] = function () { return this; }; });
  var NativeElement = window.Element; var El = function (tag) { return document.createElement(tag); }; El.prototype = NativeElement.prototype; window.Element = El;
  window.$ = function (id) { return typeof id == 'string' ? document.getElementById(id) : id; }; window.$$ = function (s) { return document.querySelectorAll(s); };
  window.MooTools = { version: '1.4.5' };
})();
