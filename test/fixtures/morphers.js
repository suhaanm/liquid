// Faithful plain-JS reproductions of the two DOM morphers server-driven frameworks use.
// morphdom 2.7 (Phoenix LiveView, many Rails/Django "live" libs): keyed by id, unkeyed siblings matched in order.
// idiomorph 0.3/0.7 (Turbo 8 morphing refreshes, htmx morph swaps): id-set matching, then a forward "soft match"
// (same nodeType + tagName, no conflicting id).
(function () {
  const ELEMENT_NODE = 1, TEXT_NODE = 3, COMMENT_NODE = 8;
  function morphAttrs(fromNode, toNode) {
    const toAttrs = toNode.attributes;
    for (let i = toAttrs.length - 1; i >= 0; i--) { const a = toAttrs[i]; if (fromNode.getAttribute(a.name) !== a.value) fromNode.setAttribute(a.name, a.value); }
    const fromAttrs = fromNode.attributes;
    for (let d = fromAttrs.length - 1; d >= 0; d--) { const a = fromAttrs[d]; if (!toNode.hasAttribute(a.name)) fromNode.removeAttribute(a.name); }
  }
  function compareNodeNames(a, b) { return a.nodeName === b.nodeName; }
  function morphdom(fromNode, toNode, options = {}) {
    if (typeof toNode === 'string') { const t = document.createElement('template'); t.innerHTML = toNode; toNode = t.content.firstElementChild; }
    const getNodeKey = options.getNodeKey || ((n) => (n && n.getAttribute ? n.getAttribute('id') : undefined) || n.id);
    const onBeforeElUpdated = options.onBeforeElUpdated || (() => true);
    const childrenOnly = options.childrenOnly === true;
    const fromNodesLookup = Object.create(null);
    const keyedRemovalList = [];
    function addKeyedRemoval(key) { keyedRemovalList.push(key); }
    function walkDiscardedChildNodes(node, skipKeyedNodes) {
      if (node.nodeType === ELEMENT_NODE) { let c = node.firstChild; while (c) { let key; if (skipKeyedNodes && (key = getNodeKey(c))) addKeyedRemoval(key); else if (c.firstChild) walkDiscardedChildNodes(c, skipKeyedNodes); c = c.nextSibling; } }
    }
    function removeNode(node, parentNode, skipKeyedNodes) { if (parentNode) parentNode.removeChild(node); walkDiscardedChildNodes(node, skipKeyedNodes); }
    function indexTree(node) { if (node.nodeType === ELEMENT_NODE || node.nodeType === 11) { let c = node.firstChild; while (c) { const key = getNodeKey(c); if (key) fromNodesLookup[key] = c; indexTree(c); c = c.nextSibling; } } }
    indexTree(fromNode);
    function handleNodeAdded(el) { let c = el.firstChild; while (c) { const next = c.nextSibling; const key = getNodeKey(c); if (key) { const unmatched = fromNodesLookup[key]; if (unmatched && compareNodeNames(c, unmatched)) { c.parentNode.replaceChild(unmatched, c); morphEl(unmatched, c); } else handleNodeAdded(c); } else handleNodeAdded(c); c = next; } }
    function cleanupFromEl(fromEl, curFromNodeChild, curFromNodeKey) { while (curFromNodeChild) { const next = curFromNodeChild.nextSibling; if ((curFromNodeKey = getNodeKey(curFromNodeChild))) addKeyedRemoval(curFromNodeKey); else removeNode(curFromNodeChild, fromEl, true); curFromNodeChild = next; } }
    function morphEl(fromEl, toEl, childrenOnlyArg) {
      const toElKey = getNodeKey(toEl);
      if (toElKey) delete fromNodesLookup[toElKey];
      if (!childrenOnlyArg) { if (onBeforeElUpdated(fromEl, toEl) === false) return; morphAttrs(fromEl, toEl); }
      if (fromEl.nodeName !== 'TEXTAREA') morphChildren(fromEl, toEl); else if (fromEl.value !== toEl.value) fromEl.value = toEl.value;
    }
    function morphChildren(fromEl, toEl) {
      let curToNodeChild = toEl.firstChild; let curFromNodeChild = fromEl.firstChild; let curToNodeKey, curFromNodeKey, fromNextSibling, toNextSibling, matchingFromEl;
      outer: while (curToNodeChild) {
        toNextSibling = curToNodeChild.nextSibling; curToNodeKey = getNodeKey(curToNodeChild);
        while (curFromNodeChild) {
          fromNextSibling = curFromNodeChild.nextSibling;
          if (curToNodeChild.isSameNode && curToNodeChild.isSameNode(curFromNodeChild)) { curToNodeChild = toNextSibling; curFromNodeChild = fromNextSibling; continue outer; }
          curFromNodeKey = getNodeKey(curFromNodeChild);
          const curFromNodeType = curFromNodeChild.nodeType;
          let isCompatible;
          if (curFromNodeType === curToNodeChild.nodeType) {
            if (curFromNodeType === ELEMENT_NODE) {
              if (curToNodeKey) {
                if (curToNodeKey !== curFromNodeKey) {
                  if ((matchingFromEl = fromNodesLookup[curToNodeKey])) {
                    if (fromNextSibling === matchingFromEl) isCompatible = false;
                    else { fromEl.insertBefore(matchingFromEl, curFromNodeChild); if (curFromNodeKey) addKeyedRemoval(curFromNodeKey); else removeNode(curFromNodeChild, fromEl, true); curFromNodeChild = matchingFromEl; curFromNodeKey = getNodeKey(curFromNodeChild); }
                  } else isCompatible = false;
                }
              } else if (curFromNodeKey) isCompatible = false;
              isCompatible = isCompatible !== false && compareNodeNames(curFromNodeChild, curToNodeChild);
              if (isCompatible) morphEl(curFromNodeChild, curToNodeChild);
            } else if (curFromNodeType === TEXT_NODE || curFromNodeType === COMMENT_NODE) {
              isCompatible = true;
              if (curFromNodeChild.nodeValue !== curToNodeChild.nodeValue) curFromNodeChild.nodeValue = curToNodeChild.nodeValue;
            }
          }
          if (isCompatible) { curToNodeChild = toNextSibling; curFromNodeChild = fromNextSibling; continue outer; }
          if (curFromNodeKey) addKeyedRemoval(curFromNodeKey); else removeNode(curFromNodeChild, fromEl, true);
          curFromNodeChild = fromNextSibling;
        }
        if (curToNodeKey && (matchingFromEl = fromNodesLookup[curToNodeKey]) && compareNodeNames(matchingFromEl, curToNodeChild)) { fromEl.appendChild(matchingFromEl); morphEl(matchingFromEl, curToNodeChild); }
        else { fromEl.appendChild(curToNodeChild); handleNodeAdded(curToNodeChild); }
        curToNodeChild = toNextSibling; curFromNodeChild = fromNextSibling;
      }
      cleanupFromEl(fromEl, curFromNodeChild, curFromNodeKey);
    }
    morphEl(fromNode, toNode, childrenOnly);
    for (const k of keyedRemovalList) { const el = fromNodesLookup[k]; if (el) removeNode(el, el.parentNode, false); }
    return fromNode;
  }

  // ---- idiomorph 0.3.0 (the version Turbo 8.0 vendors) ----
  function idiomorph(oldNode, newContent, config = {}) {
    if (typeof newContent === 'string') { const t = document.createElement('template'); t.innerHTML = newContent; newContent = t.content; }
    const morphStyle = config.morphStyle || 'outerHTML';
    const ctx = { idMap: createIdMap(oldNode, newContent), deadIds: new Set() };
    function createIdMap(o, n) { const m = new Map(); populate(o, m); populate(n, m); return m; }
    function populate(node, idMap) { const nodeParent = node.parentElement; const idElements = node.querySelectorAll ? node.querySelectorAll('[id]') : []; for (const elt of idElements) { let current = elt; while (current !== nodeParent && current != null) { let s = idMap.get(current); if (s == null) { s = new Set(); idMap.set(current, s); } s.add(elt.id); current = current.parentElement; } } }
    function getIdIntersectionCount(node1, node2) { const s1 = ctx.idMap.get(node1) || new Set(); const s2 = ctx.idMap.get(node2) || new Set(); let n = 0; for (const id of s1) if (s2.has(id)) n++; return n; }
    function isIdSetMatch(n1, n2) { if (n1 == null || n2 == null) return false; if (n1.nodeType === n2.nodeType && n1.tagName === n2.tagName) { if (n1.id !== '' && n1.id === n2.id) return true; return getIdIntersectionCount(n1, n2) > 0; } return false; }
    function isSoftMatch(n1, n2) { if (n1 == null || n2 == null) return false; return n1.nodeType === n2.nodeType && n1.tagName === n2.tagName; }
    function removeIdsFromConsideration(node) { const s = ctx.idMap.get(node) || new Set(); for (const id of s) ctx.deadIds.add(id); }
    function removeNodesBetween(start, end) { while (start !== end) { const t = start; start = start.nextSibling; t.remove(); } removeIdsFromConsideration(end); return end.nextSibling; }
    function findIdSetMatch(newContent, oldParent, newChild, insertionPoint) {
      let potential = insertionPoint; let nextSibling = newChild.nextSibling; let otherMatchCount = 0;
      const newChildPotentialIdCount = getIdIntersectionCount(newChild, oldParent);
      if (newChildPotentialIdCount > 0) {
        while (potential != null) { if (isIdSetMatch(newChild, potential)) return potential; otherMatchCount += getIdIntersectionCount(potential, newContent); if (otherMatchCount > newChildPotentialIdCount) return null; potential = potential.nextSibling; }
      }
      return null;
    }
    function findSoftMatch(newContent, oldParent, newChild, insertionPoint) {
      let potential = insertionPoint; let nextSibling = newChild.nextSibling; let siblingSoftMatchCount = 0;
      while (potential != null) {
        if (getIdIntersectionCount(potential, newContent) > 0) return null;
        if (isSoftMatch(newChild, potential)) return potential;
        if (isSoftMatch(nextSibling, potential)) { siblingSoftMatchCount++; nextSibling = nextSibling.nextSibling; if (siblingSoftMatchCount >= 2) return null; }
        potential = potential.nextSibling;
      }
      return potential;
    }
    function syncNodeFrom(from, to) {
      if (from.nodeType === 1) { for (const a of Array.from(from.attributes)) if (to.getAttribute(a.name) !== a.value) to.setAttribute(a.name, a.value); for (const a of Array.from(to.attributes)) if (!from.hasAttribute(a.name)) to.removeAttribute(a.name); }
      if (from.nodeType === 3 || from.nodeType === 8) { if (to.nodeValue !== from.nodeValue) to.nodeValue = from.nodeValue; }
    }
    function morphOldNodeTo(oldNode, newContent) {
      if (!isSoftMatch(oldNode, newContent)) { oldNode.parentElement.replaceChild(newContent, oldNode); return newContent; }
      syncNodeFrom(newContent, oldNode); morphChildren(newContent, oldNode); return oldNode;
    }
    function morphChildren(newParent, oldParent) {
      let nextNewChild = newParent.firstChild; let insertionPoint = oldParent.firstChild; let newChild;
      while (nextNewChild) {
        newChild = nextNewChild; nextNewChild = newChild.nextSibling;
        if (insertionPoint == null) { oldParent.appendChild(newChild); removeIdsFromConsideration(newChild); continue; }
        if (isIdSetMatch(newChild, insertionPoint)) { morphOldNodeTo(insertionPoint, newChild); insertionPoint = insertionPoint.nextSibling; removeIdsFromConsideration(newChild); continue; }
        const idSetMatch = findIdSetMatch(newParent, oldParent, newChild, insertionPoint);
        if (idSetMatch) { insertionPoint = removeNodesBetween(insertionPoint, idSetMatch); morphOldNodeTo(idSetMatch, newChild); removeIdsFromConsideration(newChild); continue; }
        const softMatch = findSoftMatch(newParent, oldParent, newChild, insertionPoint);
        if (softMatch) { insertionPoint = removeNodesBetween(insertionPoint, softMatch); morphOldNodeTo(softMatch, newChild); removeIdsFromConsideration(newChild); continue; }
        oldParent.insertBefore(newChild, insertionPoint); removeIdsFromConsideration(newChild);
      }
      while (insertionPoint !== null) { const t = insertionPoint; insertionPoint = insertionPoint.nextSibling; t.remove(); }
    }
    if (morphStyle === 'innerHTML') { morphChildren(newContent, oldNode); return oldNode.children; }
    const newNode = newContent.nodeType === 11 ? newContent.firstElementChild : newContent;
    return morphOldNodeTo(oldNode, newNode);
  }
  window.morphdom = morphdom;
  window.Idiomorph = { morph: idiomorph };
})();
