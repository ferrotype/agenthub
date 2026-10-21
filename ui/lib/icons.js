/** Inline stroke icons on a 16 px grid. icon(name, size?) returns safe SVG markup. */
import { raw } from './html.js';

const P = {
  overview: '<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.2"/><rect x="9" y="2.25" width="4.75" height="4.75" rx="1.2"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.2"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.2"/>',
  sessions: '<path d="M6 4h7.5M6 8h7.5M6 12h7.5"/><circle cx="3" cy="4" r=".9" fill="currentColor" stroke="none"/><circle cx="3" cy="8" r=".9" fill="currentColor" stroke="none"/><circle cx="3" cy="12" r=".9" fill="currentColor" stroke="none"/>',
  conversations: '<path d="M2.5 3.75c0-.83.67-1.5 1.5-1.5h5.5c.83 0 1.5.67 1.5 1.5v3.5c0 .83-.67 1.5-1.5 1.5H6l-2.5 2v-2H4c-.83 0-1.5-.67-1.5-1.5z"/><path d="M12.5 6.25h.5c.55 0 1 .45 1 1v3.5c0 .55-.45 1-1 1h-.5v1.75l-2.25-1.75H8.5c-.55 0-1-.45-1-1v-.5"/>',
  flows: '<circle cx="3.75" cy="3.75" r="1.75"/><circle cx="12.25" cy="12.25" r="1.75"/><path d="M5.5 3.75h4.75a2.25 2.25 0 0 1 0 4.5h-4.5a2.25 2.25 0 0 0 0 4.5h4.75"/>',
  repos: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5" r="1.5"/><path d="M4.5 5v6M11.5 6.5c0 2.75-7 1.75-7 4.5"/>',
  activity: '<path d="M1.5 8.5h2.75L6 4l3.25 8.5L11 8.5h3.5"/>',
  search: '<circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.5 3.5"/>',
  send: '<path d="M13.75 2.25 7 9M13.75 2.25 9.5 13.75 7 9 2.25 6.5z"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  x: '<path d="m4 4 8 8M12 4l-8 8"/>',
  check: '<path d="m3.25 8.5 3 3 6.5-7"/>',
  chevR: '<path d="m6 3.5 4.5 4.5L6 12.5"/>',
  chevD: '<path d="m3.5 6 4.5 4.5L12.5 6"/>',
  chevU: '<path d="m3.5 10 4.5-4.5 4.5 4.5"/>',
  refresh: '<path d="M13.25 4.5v3h-3"/><path d="M12.9 7.5A5 5 0 1 0 12 10.75"/>',
  external: '<path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5"/><path d="M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/>',
  play: '<path d="M4.75 3.25v9.5l8-4.75z"/>',
  stop: '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>',
  swap: '<path d="M2.5 5.5h10l-2.5-2.5M13.5 10.5h-10l2.5 2.5"/>',
  retry: '<path d="M2.75 4.5v3h3"/><path d="M3.1 7.5A5 5 0 1 1 4 10.75"/>',
  skip: '<path d="M3.5 3.5 9 8l-5.5 4.5zM12 3.5v9"/>',
  branch: '<circle cx="4.5" cy="3.5" r="1.4"/><circle cx="4.5" cy="12.5" r="1.4"/><circle cx="11.5" cy="5" r="1.4"/><path d="M4.5 4.9v6.2M11.5 6.4c0 2.6-7 1.8-7 4.7"/>',
  worktree: '<path d="M2.5 4.5c0-.55.45-1 1-1h3l1.25 1.5h4.75c.55 0 1 .45 1 1v6c0 .55-.45 1-1 1h-9c-.55 0-1-.45-1-1z"/><path d="M8 7.25v3.5M6.25 9H9.75"/>',
  terminal: '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5"/><path d="m4.5 6.25 2 1.75-2 1.75M8 10h3.5"/>',
  trash: '<path d="M2.75 4.25h10.5M6.25 4.25V3c0-.41.34-.75.75-.75h2c.41 0 .75.34.75.75v1.25M4 4.25l.6 8.6c.04.52.48.9 1 .9h4.8c.52 0 .96-.38 1-.9l.6-8.6"/>',
  edit: '<path d="M10.25 2.75 13.25 5.75 6 13H3v-3z"/><path d="m8.75 4.25 3 3"/>',
  sun: '<circle cx="8" cy="8" r="2.75"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06"/>',
  moon: '<path d="M13.25 9.5A5.5 5.5 0 0 1 6.5 2.75a5.5 5.5 0 1 0 6.75 6.75z"/>',
  alert: '<path d="M8 2.25 14.25 13.25H1.75z"/><path d="M8 6.5v3"/><circle cx="8" cy="11.4" r=".7" fill="currentColor" stroke="none"/>',
  info: '<circle cx="8" cy="8" r="5.75"/><path d="M8 7.25v4"/><circle cx="8" cy="5.1" r=".7" fill="currentColor" stroke="none"/>',
  pause: '<path d="M5.75 3.5v9M10.25 3.5v9"/>',
  unlock: '<rect x="3" y="7.25" width="10" height="6.5" rx="1.5"/><path d="M5.5 7.25V5a2.5 2.5 0 0 1 4.9-.7"/>',
  user: '<circle cx="8" cy="5.5" r="2.75"/><path d="M2.75 13.75c.6-2.6 2.75-4 5.25-4s4.65 1.4 5.25 4"/>',
  hub: '<circle cx="8" cy="8" r="2.25"/><circle cx="2.75" cy="3.75" r="1.5"/><circle cx="13.25" cy="12.25" r="1.5"/><path d="m4 4.75 2.4 1.9M12 11.25 9.6 9.4"/>',
  sum: '<path d="M2.75 4h10.5M2.75 7.25h10.5M2.75 10.5h6.5"/><path d="m11.5 10.25.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" fill="currentColor" stroke-width="1"/>',
  file: '<path d="M4 1.75h5l3.25 3.25v8.5c0 .41-.34.75-.75.75h-7.5a.75.75 0 0 1-.75-.75V2.5c0-.41.34-.75.75-.75z"/><path d="M8.75 1.75v3.5h3.5M5.5 8.5h5M5.5 11h5"/>',
  dots: '<circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none"/>',
  keyboard: '<rect x="1.5" y="3.75" width="13" height="8.5" rx="1.5"/><path d="M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M4.5 9.5h7"/>',
  code: '<path d="m5.5 4.5-3.25 3.5 3.25 3.5M10.5 4.5l3.25 3.5-3.25 3.5"/>',
  copy: '<rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.5"/><path d="M10.75 5.25V3.5c0-.69-.56-1.25-1.25-1.25H3.5c-.69 0-1.25.56-1.25 1.25v6c0 .69.56 1.25 1.25 1.25h1.75"/>',
  pr: '<circle cx="4" cy="3.5" r="1.4"/><circle cx="4" cy="12.5" r="1.4"/><circle cx="12" cy="12.5" r="1.4"/><path d="M4 4.9v6.2M12 11.1V6.5c0-1.1-.9-2-2-2H7.5M9 3l-1.5 1.5L9 6"/>',
  commit: '<circle cx="8" cy="8" r="2.5"/><path d="M1.5 8h4M10.5 8h4"/>',
  clock: '<circle cx="8" cy="8" r="5.75"/><path d="M8 4.75V8l2.25 1.5"/>',
  question: '<circle cx="8" cy="8" r="5.75"/><path d="M6.25 6.25a1.75 1.75 0 1 1 2.5 1.6c-.5.25-.75.6-.75 1.15v.25"/><circle cx="8" cy="11.25" r=".7" fill="currentColor" stroke="none"/>',
};

export function icon(name, size = 16, cls = '') {
  const body = P[name];
  if (!body) return raw('');
  return raw(`<svg class="ic${cls ? ` ${cls}` : ''}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`);
}
