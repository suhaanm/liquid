// Test fixture: the global side effects of Prototype.js 1.7.0 (Magento 1 / OpenMage, old Rails + script.aculo.us)
// that matter to a script sharing the page: Array.from = $A, Enumerable mixed into Array.prototype (map, filter,
// entries… replaced), Array#toJSON, String#toJSON, Element methods (remove, scrollTo…) on HTMLElement.prototype,
// Object.values replaced. Written for test/e2e-frameworks.mjs (round 8 L1); not the library itself.
(function () {
  function $A(iterable) { if (!iterable) return []; if ('toArray' in Object(iterable)) return iterable.toArray(); var length = iterable.length || 0, results = new Array(length); while (length--) results[length] = iterable[length]; return results; }
  window.$A = $A;
  Object.extend = function (d, s) { for (var p in s) d[p] = s[p]; return d; };
  var K = function (x) { return x; };
  var $break = {};
  var each = function (it, c) { try { for (var i = 0; i < this.length; i++) it.call(c, this[i], i); } catch (e) { if (e != $break) throw e; } return this; };
  var collect = function (it, c) { it = it || K; var r = []; for (var i = 0; i < this.length; i++) r.push(it.call(c, this[i], i)); return r; };
  var all = function (it, c) { it = it || K; for (var i = 0; i < this.length; i++) if (!it.call(c, this[i], i)) return false; return true; };
  var any = function (it, c) { it = it || K; for (var i = 0; i < this.length; i++) if (it.call(c, this[i], i)) return true; return false; };
  var detect = function (it, c) { for (var i = 0; i < this.length; i++) if (it.call(c, this[i], i)) return this[i]; };
  var findAll = function (it, c) { var r = []; for (var i = 0; i < this.length; i++) if (it.call(c, this[i], i)) r.push(this[i]); return r; };
  var toArray = function () { var r = []; for (var i = 0; i < this.length; i++) r.push(this[i]); return r; };
  var include = function (o) { for (var i = 0; i < this.length; i++) if (this[i] == o) return true; return false; };
  var Enumerable = { each: each, collect: collect, map: collect, all: all, every: all, any: any, some: any, detect: detect, find: detect, findAll: findAll, select: findAll, filter: findAll, include: include, member: include, toArray: toArray, entries: toArray,
    inject: function (m, it, c) { for (var i = 0; i < this.length; i++) m = it.call(c, m, this[i], i); return m; }, pluck: function (p) { return collect.call(this, function (x) { return x[p]; }); }, invoke: function () { return []; }, size: function () { return this.length; }, inspect: function () { return '#<Enumerable>'; }, zip: function () { return []; }, grep: function () { return []; }, max: function () {}, min: function () {}, partition: function () { return [[], []]; }, reject: function () { return []; }, sortBy: function () { return this; }, inGroupsOf: function () { return []; }, eachSlice: function () { return []; } };
  window.Enumerable = Enumerable;
  Object.extend(Array.prototype, Enumerable);
  Object.extend(Array.prototype, { _reverse: Array.prototype.reverse, clear: function () { this.length = 0; return this; }, first: function () { return this[0]; }, last: function () { return this[this.length - 1]; }, compact: function () { return this.filter(function (v) { return v != null; }); }, flatten: function () { return this; }, without: function () { return this; }, uniq: function () { return this; }, intersect: function () { return []; }, clone: function () { return this.slice(); }, toArray: function () { return this.slice(); } });
  Array.from = $A;
  // Element.Methods copied onto HTMLElement.prototype (methodized; overrides native remove/scrollTo)
  var methods = {
    remove: function (element) { element.parentNode.removeChild(element); return element; },
    scrollTo: function (element) { var r = element.getBoundingClientRect(); window.scrollTo(r.left + window.pageXOffset, r.top + window.pageYOffset); return element; },
    hide: function (e) { e.style.display = 'none'; return e; }, show: function (e) { e.style.display = ''; return e; }, update: function (e, c) { e.innerHTML = c == null ? '' : c; return e; },
    observe: function (e, n, h) { e.addEventListener(n, h, false); return e; }, fire: function (e) { return e; }, up: function (e) { return e.parentNode; }, down: function (e) { return e.firstElementChild; }, identify: function (e) { return e.id; }
  };
  for (var k in methods) (function (fn) { HTMLElement.prototype[k] = function () { return fn.apply(null, [this].concat($A(arguments))); }; })(methods[k]);
  String.prototype.strip = function () { return this.replace(/^\s+/, '').replace(/\s+$/, ''); };
  Function.prototype.argumentNames = function () { return []; }; Function.prototype.delay = function () {}; Function.prototype.defer = function () {}; Function.prototype.methodize = function () { return this; };
  Object.values = function (object) { var results = []; for (var property in object) results.push(object[property]); return results; };
  window.$ = function (id) { return typeof id == 'string' ? document.getElementById(id) : id; }; window.$$ = function (s) { return $A(document.querySelectorAll(s)); };
  window.Prototype = { Version: '1.7' };

  // (Prototype's own JSON: an array turns into a string first, so JSON.stringify([1]) is '"[1]"')
  Array.prototype.toJSON = function () { var r = []; for (var i = 0; i < this.length; i++) { var v = JSON.stringify(this[i]); if (v !== undefined) r.push(v); } return '[' + r.join(', ') + ']'; };
  String.prototype.toJSON = function () { return '"' + this + '"'; };
})();
