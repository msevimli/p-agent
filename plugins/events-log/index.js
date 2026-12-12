'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

/**
 * events-log plugin backend ("Quant Terminal" dashboard).
 *
 * It proxies the trading terminal's Server-Sent Events feed
 * (GET <baseUrl>/api/events) and re-serves it to the plugin dashboard on
 * its own /stream endpoint. This keeps the sandboxed dashboard (hosted on
 * the p-agent origin :8888) from hitting the terminal's origin (:3777)
 * directly, which a cross-origin EventSource would refuse.
 *
 * The upstream listener is ALWAYS-ON: it starts at register() (server boot /
 * plugin enable / reload) and runs independently of any browser client —
 * events are appended to a persisted ring buffer (data/events-log-records.json
 * by default; override with PLUGIN_EVENTS_LOG_FILE or config.eventsLogFile)
 * so the log survives browser closes and server restarts. /history serves
 * the stored log to a freshly-opened dashboard.
 *
 * SSE heartbeat comments (": keep-alive" etc.) and events named
 * keep-alive/ping/heartbeat are NEVER stored, broadcast or counted against
 * the "Max events to keep" cap — they only update a lastHeartbeatAt liveness
 * timestamp.
 *
 * Event types surfaced by the terminal: alert, condition_log, paper_bot,
 * trade_upsert, trade_deleted.
 */

// Map of active downstream clients (their HTTP responses).
const clients = new Set();

// Our own upstream connection to the terminal's /api/events.
let upstream = null;
let reconnecting = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let baseUrl = null;
let upstreamAlive = false; // explicit state: set on a live chunk, cleared on end/error/destroy
let lastHeartbeatAt = null; // ISO timestamp of the newest heartbeat/comment, for status only
let lastConnectedAt = null;

// Ring buffer of real (non-heartbeat) events, persisted to disk.
let records = [];
let maxEvents = 2000;
let storePath = null;
let persistTimer = null;

// Last events per type, so a freshly-connected dashboard immediately shows
// recent history instead of starting empty.
const recentByType = new Map();

const HEARTBEAT_EVENTS = new Set(['keep-alive', 'ping', 'heartbeat']);
const MAX_EVENTS_MIN = 10;
const MAX_EVENTS_MAX = 5000;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 30000;

function defaultBaseUrl() {
  return 'http://localhost:3777';
}

// ---------------------------------------------------------------------------
// storage
// ---------------------------------------------------------------------------

function resolveStorePath(ctx) {
  if (process.env.PLUGIN_EVENTS_LOG_FILE) return process.env.PLUGIN_EVENTS_LOG_FILE;
  const cfg = ctx && ctx.config;
  if (cfg && typeof cfg.eventsLogFile === 'string' && cfg.eventsLogFile) return cfg.eventsLogFile;
  return path.join(process.cwd(), 'data', 'events-log-records.json');
}

function isRealEvent(eventName) {
  return !HEARTBEAT_EVENTS.has(String(eventName || '').toLowerCase());
}

function loadStored() {
  try {
    const raw = fs.readFileSync(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.events) ? parsed.events : [];
    return list
      .filter((r) => r && r.event && isRealEvent(r.event) && r.data !== undefined)
      .slice(-maxEvents);
  } catch {
    return []; // missing / corrupt store -> start fresh
  }
}

function schedulePersist(force) {
  if (persistTimer) clearTimeout(persistTimer);
  if (force) {
    persistTimer = null;
    persistNow();
    return;
  }
  persistTimer = setTimeout(persistNow, 250); // debounce bursts
}

function persistNow() {
  persistTimer = null;
  if (!storePath) return;
  try {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const tmp = storePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), maxEvents, events: records }));
    fs.renameSync(tmp, storePath); // atomic swap: a crash never leaves a torn file
  } catch (e) {
    // Storage must never take the live feed down.
    try { console.error(`[plugin:events-log] persist failed: ${e.message}`); } catch {}
  }
}

function trimRecords() {
  const max = Math.max(MAX_EVENTS_MIN, Math.min(MAX_EVENTS_MAX, Number(maxEvents) || 2000));
  if (records.length > max) records.splice(0, records.length - max);
}

// ---------------------------------------------------------------------------
// upstream (always-on listener)
// ---------------------------------------------------------------------------

// Single reconnect funnel with exponential backoff: every way the upstream can
// die (clean EOF, stream error, request error, non-200) lands here, so a dead
// feed always recovers. Backoff resets on the first live chunk of a new
// connection.
function scheduleReconnect() {
  if (reconnecting) return;
  reconnecting = true;
  const delay = Math.min(RETRY_BASE_MS * 2 ** reconnectAttempts, RETRY_MAX_MS);
  reconnectAttempts += 1;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnecting = false;
    connectUpstream(baseUrl || defaultBaseUrl());
  }, delay);
}

function recordEvent(eventName, payload) {
  const rec = { event: eventName, data: payload, at: Date.now() };
  recentByType.set(eventName, rec);
  records.push(rec);
  trimRecords();
  schedulePersist(false);
  broadcast(rec);
}

function connectUpstream(urlBase) {
  baseUrl = urlBase || defaultBaseUrl();
  if (upstream) { try { upstream.destroy(); } catch {} upstream = null; }

  let url;
  try {
    // Tolerate a baseUrl that already ends with /api/events so the setting is
    // not double-appended (would otherwise request /api/events/api/events).
    const u = new URL(baseUrl);
    if (!u.pathname.endsWith('/api/events')) u.pathname = '/api/events';
    url = u;
  } catch { scheduleReconnect(); return; }

  const req = http.get(url, { headers: { Accept: 'text/event-stream' } }, (res) => {
    if (res.statusCode !== 200) {
      // Drain the body so the socket is released, then retry later; do not spam.
      res.resume();
      scheduleReconnect();
      return;
    }
    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', (chunk) => {
      upstreamAlive = true; // terminal is responding (SSE feeds drip chunks)
      if (lastConnectedAt === null) lastConnectedAt = new Date().toISOString();
      reconnectAttempts = 0; // we got bytes: the backoff is back to zero
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const lines = block.split('\n');
        let event = null;
        let data = null;
        let isComment = false;
        for (const line of lines) {
          if (line.startsWith(':')) isComment = true;            // ": keep-alive" comment line
          else if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) data = line.slice(6).trim();
        }
        if (isComment || !isRealEvent(event)) {
          // Heartbeat/preamble: liveness only — never stored, never broadcast,
          // never counted against "Max events to keep".
          lastHeartbeatAt = new Date().toISOString();
          continue;
        }
        if (data === null) {
          // A real event type with no data: still a liveness signal, no record.
          lastHeartbeatAt = new Date().toISOString();
          continue;
        }
        let payload = data;
        try { payload = JSON.parse(data); } catch { /* keep raw */ }
        recordEvent(event || 'message', payload);
      }
    });
    res.on('end', () => {
      // Reconnect on a clean EOF (server restart).
      upstreamAlive = false;
      scheduleReconnect();
    });
    res.on('error', () => {
      // A stream error (e.g. ECONNRESET when the terminal restarts) must also
      // reconnect — before, the feed died here permanently ("upstream down").
      upstreamAlive = false;
      scheduleReconnect();
    });
  });
  req.on('error', () => {
    upstreamAlive = false;
    scheduleReconnect();
  });
  upstream = req;
}

function teardownUpstream() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnecting = false;
  if (upstream) { try { upstream.destroy(); } catch {} upstream = null; }
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  persistNow();
  records = [];
  recentByType.clear();
  upstreamAlive = false;
  lastConnectedAt = null;
}

// ---------------------------------------------------------------------------
// downstream
// ---------------------------------------------------------------------------

function broadcast(rec) {
  const frame = `event: ${rec.event}\ndata: ${JSON.stringify(rec)}\n\n`;
  for (const res of clients) {
    try { res.write(frame); } catch { clients.delete(res); }
  }
}

module.exports = {
  register(ctx) {
    ctx.log('register() — always-on listener on terminal /api/events (persisted log)');
    const baseUrlSetting = ctx.settings().baseUrl || defaultBaseUrl();
    maxEvents = Number(ctx.settings().maxEvents) || 2000;
    storePath = resolveStorePath(ctx);
    records = loadStored();

    const router = ctx.createRouter();

    // /stream — Server-Sent Events endpoint for this dashboard (live only;
    // stored history is served by /history).
    router.get('/stream', (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      // Seed recent events so a fresh page is not blank.
      for (const rec of recentByType.values()) {
        res.write(`event: ${rec.event}\ndata: ${JSON.stringify(rec)}\n\n`);
      }
      clients.add(res);
      req.on('close', () => clients.delete(res));
    });

    // /history — persisted log (oldest -> newest), served immediately on open.
    router.get('/history', (_req, res) => {
      res.json({ ok: true, plugin: ctx.id, maxEvents, total: records.length, events: records });
    });

    // DELETE /history — clears in-memory AND persisted log.
    router.delete('/history', (_req, res) => {
      const cleared = records.length;
      records = [];
      // The /stream seed must go too, or a page refresh resurrects the
      // cleared history (one record per event type comes back).
      recentByType.clear();
      schedulePersist(true);
      res.json({ ok: true, cleared });
    });

    // /health — connection + counts + storage status for the UI.
    router.get('/health', (_req, res) => {
      res.json({
        ok: true,
        plugin: ctx.id,
        baseUrl: baseUrlSetting,
        upstreamConnected: upstreamAlive,
        clientCount: clients.size,
        storedCount: records.length,
        maxEvents,
        lastHeartbeatAt,
        lastConnectedAt,
        recentByType: [...recentByType.entries()].map(([t, r]) => ({ event: t, at: r.at })),
      });
    });

    // /status — alias of /health.
    router.get('/status', (_req, res) => {
      res.json({
        ok: true,
        plugin: ctx.id,
        baseUrl: baseUrlSetting,
        upstreamConnected: upstreamAlive,
        clientCount: clients.size,
        storedCount: records.length,
        maxEvents,
        lastHeartbeatAt,
        lastConnectedAt,
      });
    });

    // Keep the upstream feed alive while the plugin is loaded — regardless of
    // how many (or how few) browser clients are connected.
    connectUpstream(baseUrlSetting);

    return router;
  },

  onDisable() {
    for (const res of clients) { try { res.end(); } catch {} }
    clients.clear();
    teardownUpstream();
    console.log('[plugin:events-log] disabled — upstream released, log persisted');
  },
};