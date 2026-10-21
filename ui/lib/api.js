/**
 * The one way the UI talks to the hub. Adds `Authorization: Bearer <token>` when the page
 * was opened with ?token=…, parses JSON, and turns non-2xx answers into ApiError with the
 * hub's own `{ error }` text.
 */
const params = new URLSearchParams(location.search);
export const token = params.get('token') || null;

export class ApiError extends Error {
  constructor(message, status = 0, body = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

export const enc = encodeURIComponent;

export async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal, cache: 'no-store' });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError("Can't reach the hub. Check that it is running.", 0);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) {
    let msg = (data && typeof data === 'object' && data.error) || (typeof data === 'string' && data.trim().slice(0, 200)) || res.statusText || 'request failed';
    if (res.status === 401) msg = 'The hub needs a token. Open the UI with ?token=<AGENT_HUB_TOKEN>.';
    if (res.status === 404 && /^not found$/i.test(String(msg))) msg = `This hub has no ${method} ${path.split('?')[0]} endpoint (older hub version?)`;
    throw new ApiError(String(msg), res.status, data);
  }
  return data;
}

export function eventsUrl() {
  return token ? `/events?token=${enc(token)}` : '/events';
}
