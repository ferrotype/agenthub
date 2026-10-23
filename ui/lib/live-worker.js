/**
 * Shared live-event stream: one `/events` EventSource for every AgentHub tab of this origin that
 * uses the same token, fanned out over MessagePorts. Browsers allow ~6 HTTP/1.1 connections per
 * host, so one EventSource per tab starved page loads once a few tabs were open.
 *
 * ui/lib/ops.js names the worker after a SHA-256 of the tab's token, so tabs with different tokens
 * (or none) get separate workers; the worker also refuses a port whose token differs from its own.
 *
 * Tab → worker: { type: 'hello', token, events: [names] } | { type: 'bye' } | { type: 'reconnect' }
 * Worker → tab: { type: 'status', conn: 'connecting' | 'live' | 'down', epoch }
 *               { type: 'event', event, data } (data is the raw SSE text)
 *               { type: 'refused', reason } (the tab falls back to its own EventSource)
 * `epoch` counts stream opens: a tab that sees a new one resyncs what it may have missed.
 */
const ports = new Set();
const events = new Set();
let token; // undefined until the first hello; then fixed for this worker's life
let es = null;
let conn = 'connecting';
let epoch = 0;
let retry = 0;
let retryTimer = null;
let idleTimer = null;
const IDLE_CLOSE_MS = 5000; // a reloading tab says bye and hello again: keep the stream across that gap

const status = () => ({ type: 'status', conn, epoch });

function broadcast(msg) {
  for (const port of ports) { try { port.postMessage(msg); } catch { ports.delete(port); } }
}

function setConn(next) {
  conn = next;
  broadcast(status());
}

function listen(source, type) {
  source.addEventListener(type, (ev) => { if (es === source) broadcast({ type: 'event', event: type, data: ev.data }); });
}

function open() {
  clearTimeout(retryTimer);
  retryTimer = null;
  try { es?.close(); } catch { /* already closed */ }
  es = null;
  setConn('connecting');
  let source;
  try {
    source = new EventSource(token ? `/events?token=${encodeURIComponent(token)}` : '/events');
  } catch {
    setConn('down');
    scheduleRetry();
    return;
  }
  es = source;
  for (const type of events) listen(source, type);
  source.onopen = () => {
    if (es !== source) return;
    retry = 0;
    epoch += 1;
    setConn('live');
  };
  source.onerror = () => {
    if (es !== source) return;
    if (source.readyState === EventSource.CLOSED) {
      es = null;
      setConn('down');
      scheduleRetry();
    } else {
      setConn('connecting'); // the browser retries on its own; onopen bumps the epoch
    }
  };
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  const delay = Math.min(15000, 1000 * 2 ** retry);
  retry += 1;
  retryTimer = setTimeout(() => { retryTimer = null; if (ports.size) open(); }, delay);
}

function close() {
  clearTimeout(retryTimer);
  retryTimer = null;
  try { es?.close(); } catch { /* already closed */ }
  es = null;
  conn = 'connecting';
  retry = 0;
}

function drop(port) {
  if (!ports.delete(port)) return;
  if (ports.size) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!ports.size) close(); }, IDLE_CLOSE_MS);
}

function hello(port, m) {
  if (typeof EventSource !== 'function') { port.postMessage({ type: 'refused', reason: 'EventSource is not available in workers here' }); return; }
  const t = typeof m.token === 'string' && m.token ? m.token : null;
  if (token === undefined) token = t;
  else if (t !== token) { port.postMessage({ type: 'refused', reason: 'token mismatch' }); return; }
  clearTimeout(idleTimer);
  ports.add(port);
  for (const type of Array.isArray(m.events) ? m.events : []) {
    if (typeof type !== 'string' || events.has(type)) continue;
    events.add(type);
    if (es) listen(es, type);
  }
  if (!es && !retryTimer) open();
  port.postMessage(status());
}

self.onconnect = (e) => {
  const port = e.ports[0];
  port.onmessage = (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hello') hello(port, m);
    else if (m.type === 'bye') drop(port);
    else if (m.type === 'reconnect' && ports.has(port) && conn !== 'live') open();
  };
  port.addEventListener('close', () => drop(port)); // where MessagePort close events exist
  port.start();
};
