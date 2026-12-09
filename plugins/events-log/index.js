'use strict';

const http = require('http');

/**
 * events-log plugin backend.
 *
 * It proxies the trading terminal's Server-Sent Events feed
 * (GET <baseUrl>/api/events) and re-serves it to the plugin dashboard on
 * its own /stream endpoint. This keeps the sandboxed dashboard (hosted on
 * the p-agent origin :8888) from hitting the terminal's origin (:3777)
 * directly, which a cross-origin EventSource would refuse.
 *
 * Event types surfaced by the terminal: alert, condition_log, paper_bot,
 * trade_upsert, trade_deleted.
 */

// Map of active downstream clients (their HTTP responses).
const clients = new Set();

// Our own upstream connection to the terminal's /api/events.
let upstream = null;
let reconnecting = false;
let upstreamAlive = false; // explicit state: set on a live chunk, cleared on end/error/destroy

// Last events per type, so a freshly-connected dashboard immediately shows
// recent history instead of starting empty.
const recentByType = new Map();

function defaultBaseUrl() {
  return 'http://localhost:3777';
}

function connectUpstream(baseUrl) {
  if (upstream) { try { upstream.destroy(); } catch {} upstream = null; }

  let url;
  try {
    // Tolerate a baseUrl that already ends with /api/events so the setting is
    // not double-appended (would otherwise request /api/events/api/events).
    const u = new URL(baseUrl);
    if (!u.pathname.endsWith('/api/events')) u.pathname = '/api/events';
    url = u;
  } catch { return; }

  const req = http.get(url, { headers: { Accept: 'text/event-stream' } }, (res) => {
    if (res.statusCode !== 200) {
      // Retry later; do not spam.
      setTimeout(() => connectUpstream(baseUrl), 5000);
      return;
    }
    res.setEncoding('utf8');
    let buffer = '';
    res.on('data', (chunk) => {
      upstreamAlive = true; // terminal is responding (SSE feeds drip chunks)
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const lines = block.split('\n');
        let event = 'message';
        let data = null;
        for (const line of lines) {
          if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) data = line.slice(6).trim();
        }
        if (data !== null) {
          let payload = data;
          try { payload = JSON.parse(data); } catch { /* keep raw */ }
          const rec = { event, data: payload, at: Date.now() };
          recentByType.set(event, rec);
          broadcast(rec);
        }
      }
    });
    res.on('end', () => {
      // Reconnect on a clean EOF (server restart).
      upstreamAlive = false;
      if (!reconnecting) { reconnecting = true; setTimeout(() => { reconnecting = false; connectUpstream(baseUrl); }, 2000); }
    });
    res.on('error', () => { upstreamAlive = false; });
  });
  req.on('error', () => {
    upstreamAlive = false;
    setTimeout(() => connectUpstream(baseUrl), 5000);
  });
  upstream = req;
}

function broadcast(rec) {
  const frame = `event: ${rec.event}\ndata: ${JSON.stringify(rec)}\n\n`;
  for (const res of clients) {
    try { res.write(frame); } catch { clients.delete(res); }
  }
}

module.exports = {
  register(ctx) {
    ctx.log('register() — subscribing to terminal /api/events');
    const router = ctx.createRouter();

    // /stream — Server-Sent Events endpoint for this dashboard.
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

    // /health — connection + counts for the UI.
    router.get('/health', (_req, res) => {
      res.json({
        ok: true,
        plugin: ctx.id,
        baseUrl: ctx.settings().baseUrl || defaultBaseUrl(),
        upstreamConnected: upstreamAlive,
        clientCount: clients.size,
        recentByType: [...recentByType.entries()].map(([t, r]) => ({ event: t, at: r.at })),
      });
    });

    // Keep the upstream feed alive while the plugin is loaded.
    connectUpstream(ctx.settings().baseUrl || defaultBaseUrl());

    return router;
  },

  onDisable() {
    for (const res of clients) { try { res.end(); } catch {} }
    clients.clear();
    if (upstream) { try { upstream.destroy(); } catch {} upstream = null; }
    console.log('[plugin:events-log] disabled — released SSE upstream');
  },
};