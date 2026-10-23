/**
 * Minimal DOM morphing: patch a live element so its children match new markup, keeping
 * node identity (focus, scroll position, caret, open <details>, typed input values).
 *
 * Rules
 * - Children with data-key are matched by key (moves allowed); others are matched in order
 *   by node type, tag and input type.
 * - Attributes are diffed against what the *previous render* produced (stored on the node),
 *   not against the live DOM, so user-driven changes (an opened <details>, a typed value)
 *   survive re-renders until the template itself changes that attribute.
 * - <textarea> and <select> values follow the same rule. After user input, call
 *   markRendered(el) so a later reset to the same rendered value is still applied.
 * - data-morph="skip" on an element keeps its children untouched after the first render.
 */
const RENDERED_ATTRS = Symbol('ra');
const RENDERED_TEXT = Symbol('rt');
const RENDERED_VALUE = Symbol('rv');

export function morph(root, markup) {
  const tpl = document.createElement('template');
  tpl.innerHTML = String(markup);
  patchChildren(root, tpl.content);
}

/** Record the element's current (user-edited) value as the rendered one. */
export function markRendered(el) {
  if (!el || el.nodeType !== 1) return;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') { el[RENDERED_TEXT] = el.value; return; }
  if (tag === 'SELECT') { el[RENDERED_VALUE] = el.value; return; }
  if (tag === 'INPUT') {
    const ra = el[RENDERED_ATTRS] || (el[RENDERED_ATTRS] = attrsOf(el));
    if (el.type === 'checkbox' || el.type === 'radio') {
      if (el.checked) ra.checked = ''; else delete ra.checked;
    } else {
      ra.value = el.value;
    }
  }
}

const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute('data-key') : null);

function sameKind(a, b) {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  return a.tagName === b.tagName && (a.tagName !== 'INPUT' || a.getAttribute('type') === b.getAttribute('type'));
}

function attrsOf(el) {
  const o = {};
  for (const a of el.attributes) o[a.name] = a.value;
  return o;
}

function stamp(el) {
  el[RENDERED_ATTRS] = attrsOf(el);
  if (el.tagName === 'TEXTAREA') el[RENDERED_TEXT] = el.value;
  else if (el.tagName === 'SELECT') el[RENDERED_VALUE] = el.value;
}

function stampTree(n) {
  if (n.nodeType !== 1) return;
  stamp(n);
  for (const el of n.querySelectorAll('*')) stamp(el);
}

function patchChildren(from, to) {
  const keyed = new Map();
  for (let c = from.firstChild; c; c = c.nextSibling) {
    const k = keyOf(c);
    if (k != null) keyed.set(k, c);
  }
  let cur = from.firstChild;
  for (const nn of Array.from(to.childNodes)) {
    const k = keyOf(nn);
    let match = null;
    if (k != null) {
      const cand = keyed.get(k);
      if (cand && sameKind(cand, nn)) { match = cand; keyed.delete(k); }
    } else if (cur && keyOf(cur) == null && sameKind(cur, nn)) {
      match = cur;
    }
    if (match) {
      if (match === cur) cur = cur.nextSibling;
      else from.insertBefore(match, cur);
      patch(match, nn);
    } else {
      from.insertBefore(nn, cur);
      stampTree(nn);
    }
  }
  while (cur) {
    const next = cur.nextSibling;
    from.removeChild(cur);
    cur = next;
  }
}

function setProp(el, name, value) {
  if (el.tagName !== 'INPUT') return;
  if (name === 'value') {
    const v = value ?? '';
    if (el.value !== v) el.value = v;
  } else if (name === 'checked') {
    el.checked = value != null;
  }
}

function syncAttrs(from, to) {
  const prev = from[RENDERED_ATTRS] || attrsOf(from);
  const next = attrsOf(to);
  for (const name in prev) {
    if (!(name in next)) { from.removeAttribute(name); setProp(from, name, null); }
  }
  for (const name in next) {
    if (prev[name] !== next[name]) { from.setAttribute(name, next[name]); setProp(from, name, next[name]); }
  }
  from[RENDERED_ATTRS] = next;
}

function selectedValueOf(select) {
  const opt = select.querySelector('option[selected]') || select.querySelector('option');
  return opt ? (opt.getAttribute('value') ?? opt.textContent) : '';
}

function patch(from, to) {
  if (from.nodeType !== 1) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  syncAttrs(from, to);
  const tag = from.tagName;
  if (tag === 'TEXTAREA') {
    const text = to.textContent;
    if (from[RENDERED_TEXT] !== text) {
      from[RENDERED_TEXT] = text;
      if (from.value !== text) from.value = text;
    }
    return;
  }
  if (from.getAttribute('data-morph') === 'skip') return;
  // Read the wanted value first: patchChildren moves unmatched new nodes (an <optgroup> holding the
  // selected option) out of `to`, after which `to` would report its first option instead.
  const v = tag === 'SELECT' ? selectedValueOf(to) : null;
  patchChildren(from, to);
  if (tag === 'SELECT') {
    if (from[RENDERED_VALUE] !== v) {
      from[RENDERED_VALUE] = v;
      if (from.value !== v) from.value = v;
    }
  }
}
