/**
 * Safe-by-default HTML templating.
 *
 *   html`<b>${userText}</b>`      interpolations are escaped
 *   html`<div>${raw(trusted)}</div>`  only raw() and nested html`` results pass through
 *
 * Arrays are joined, null / undefined / false / true render nothing (so `${cond && html`…`}` works).
 * Always quote attribute values in templates: attr="${value}".
 */
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

export const esc = (v) => String(v ?? '').replace(/[&<>"'`]/g, (c) => ESC[c]);

export class Safe {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}

export const raw = (s) => new Safe(String(s ?? ''));

function flat(v) {
  if (v == null || v === false || v === true) return '';
  if (v instanceof Safe) return v.s;
  if (Array.isArray(v)) {
    let out = '';
    for (const x of v) out += flat(x);
    return out;
  }
  return esc(v);
}

export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += flat(vals[i]) + strings[i + 1];
  return new Safe(out);
}

/** Space-joined class list from strings / falsy values / arrays. */
export const cls = (...xs) => xs.flat(Infinity).filter(Boolean).join(' ');

/** Optional attribute: attr('disabled', cond), attr('title', maybeText). */
export function attr(name, v) {
  if (v == null || v === false) return raw('');
  return v === true ? raw(` ${name}`) : raw(` ${name}="${esc(v)}"`);
}

/** Only http(s) and mailto links (and in-page anchors) survive; everything else becomes null. */
export function safeUrl(u) {
  const s = String(u ?? '').trim();
  if (/^(https?:\/\/|mailto:)/i.test(s)) return s;
  if (s.startsWith('#')) return s;
  return null;
}
