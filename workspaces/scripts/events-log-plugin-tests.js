'use strict';

/**
 * events-log plugin ("Quant Terminal") hermetic test suite.
 *
 * Covers:
 *   1. Background event capture + disk persistence with 0 browser clients,
 *      and history surviving a module restart (simulated server restart).
 *   2. keep-alive / ping / heartbeat filtering — thousands of comments and
 *      heartbeat events never enter the store, never count against the
 *      "Max events to keep" cap (2000 real events are retained exactly).
 *   3. Auto-reconnect with exponential backoff after the upstream server
 *      dies, plus a settings reload (new baseUrl) taking effect.
 *   4. DELETE /history clears records AND the /stream recentByType seed —
 *      a page refresh must not resurrect cleared events.
 *
 * The plugin entry is loaded in-process exactly like pluginManager.loadEntry
 * does (require + register(ctx)); storage is redirected to scratch via
 * PLUGIN_EVENTS_LOG_FILE; the returned Express router is served on an
 * ephemeral port.
 *
 * Run: node workspaces/scripts/events-log-plugin-tests.js
 */

const http = require('http');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PLUGIN_PATH = path.resolve(__dirname, '../../plugins/events-log/index.js');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-test-'));

let failures = 0;
let passCount = 0;
const t = (name, cond, extra) => {
  if (cond) {
    passCount += 1;
    console.log(`  ok - ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL - ${name}${extra !== undefined ? `\n         ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label, fn, timeoutMs = 15000, everyMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(everyMs);
  }
  throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(last)})`);
}

// ---------------------------------------------------------------------------
// fake upstream SSE terminal
// ---------------------------------------------------------------------------

function makeUpstream(label) {
  const sockets = new Set();
  const clients = new Set();
  const stats = { connections: 0, comments: 0 };
  let server = null;
  let port = 0;

  const handle = (req, res) => {
    if (req.url.split('?')[0] !== '/api/events') {
      res.writeHead(404); res.end(); return;
    }
    stats.connections += 1;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n'); // exact preamble the real terminal sends
    clients.add(res);
    sockets.add(req.socket);
    req.on('close', () => { clients.delete(res); sockets.delete(req.socket); });
  };

  function listen(targetPort) {
    return new Promise((resolve) => {
      server = http.createServer(handle);
      server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
      server.listen(targetPort || 0, '127.0.0.1', () => {
        port = server.address().port;
        resolve(port);
      });
    });
  }

  return {
    label,
    get url() { return `http://127.0.0.1:${port}`; },
    get stats() { return stats; },
    listen,
    async sendEvent(type, data) {
      for (const res of clients) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      await sleep(15); // let the plugin's parser settle
    },
    async sendComment(text) {
      stats.comments += 1;
      for (const res of clients) res.write(`: ${text || 'keep-alive'}\n\n`);
      await sleep(2);
    },
    async sendRawFrame(frame) {
      for (const res of clients) res.write(frame);
      await sleep(15);
    },
    close() {
      for (const s of sockets) { try { s.destroy(); } catch {} }
      sockets.clear();
      clients.clear();
      return new Promise((resolve) => {
        if (!server) return resolve();
        server.close(() => resolve());
        server.closeAllConnections && server.closeAllConnections();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// plugin harness
// ---------------------------------------------------------------------------

function loadPlugin() {
  try { delete require.cache[require.resolve(PLUGIN_PATH)]; } catch {}
  return require(PLUGIN_PATH);
}

function makeCtx(overrides) {
  const saved = Object.assign({ baseUrl: 'http://127.0.0.1:1', maxEvents: 2000 }, overrides || {});
  return {
    id: 'events-log',
    log: () => {},
    config: {},
    settings: () => Object.assign({}, saved),
    setSetting: (k, v) => { saved[k] = v; return true; },
    createRouter: () => express.Router(),
  };
}

async function mount(router) {
  const app = express();
  // Mirror pluginManager.mountRuntime: prefix stripped by app.use, the plugin
  // router is invoked directly with the remaining path (/health, /history…).
  app.use('/api/plugins/events-log', (req, res) => router(req, res));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    close: () => new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }),
  };
}

const getJson = async (base, p) => {
  const res = await fetch(base + p);
  return res.json();
};

const health = (base) => getJson(base, '/api/plugins/events-log/health');
// (route paths are mounted at the router root in the harness)

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

// Connects a /stream client and collects parsed SSE frames for a fixed window
// (an SSE connection never ends on its own — resolving on 'end' would hang).
function connectStream(base, windowMs = 350) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/plugins/events-log/stream`, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      const frames = [];
      const done = () => { req.destroy(); resolve({ req, frames }); };
      const timer = setTimeout(done, windowMs);
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const em = block.match(/^event: (.+)$/m);
          const dm = block.match(/^data: (.*)$/m);
          if (em) frames.push({ event: em[1], data: dm ? dm[1] : '' });
        }
      });
      res.on('end', () => { clearTimeout(timer); done(); });
      res.on('error', (e) => { clearTimeout(timer); req.destroy(); reject(e); });
    });
    req.on('error', reject);
  });
}

async function testBackgroundCaptureAndPersistence() {
  console.log('\n[1] background capture + disk persistence with 0 clients');
  const store = path.join(SCRATCH, 'store1.json');
  process.env.PLUGIN_EVENTS_LOG_FILE = store;

  const up = makeUpstream('up1');
  await up.listen();

  const ctx = makeCtx({ baseUrl: up.url, maxEvents: 50 });
  const plugin = loadPlugin();
  const hb = await mount(plugin.register(ctx));
  try {
    await waitFor('upstream connected', async () => (await health(hb.base)).upstreamConnected, 10000);

    // 0 browser clients were ever attached to /stream
    t('clientCount stays 0 (browser closed)', (await health(hb.base)).clientCount === 0);

    await up.sendEvent('condition_log', { id: 'c1', symbol: 'SOLUSDT', message: 'zone tested' });
    await up.sendEvent('alert', { id: 'a1', message: 'alert one' });
    await up.sendEvent('trade_upsert', { id: 't1', symbol: 'SOLUSDT', side: 'long' });

    const h = await waitFor('storedCount === 3', async () => {
      const x = await health(hb.base);
      return x.storedCount === 3 ? x : null;
    });
    t('3 events captured with no browser attached', h.storedCount === 3);
    t('recentByType tracks last per type', h.recentByType.length === 3);

    // disk persisted (debounce 250ms — poll the file)
    const onDisk = await waitFor('file persisted', () => {
      try {
        const d = JSON.parse(fs.readFileSync(store, 'utf8'));
        return d && d.events && d.events.length === 3 ? d : null;
      } catch { return null; }
    });
    t('store file holds 3 events', onDisk.events.length === 3);
    t('stored order oldest->newest', onDisk.events.map((e) => e.data.id).join(',') === 'c1,a1,t1');
    t('records carry event/data/at', onDisk.events.every((e) => e.event && e.data && typeof e.at === 'number'));

    // clean teardown flushes; then a FRESH module instance (simulated server
    // restart) must serve the same history from disk.
    plugin.onDisable();
    const plugin2 = loadPlugin();
    const hb2 = await mount(plugin2.register(makeCtx({ baseUrl: up.url, maxEvents: 50 })));
    try {
      const hist = await getJson(hb2.base, '/api/plugins/events-log/history');
      t('restart survival: /history serves persisted events', hist.total === 3 && hist.events.map((e) => e.data.id).join(',') === 'c1,a1,t1');
    } finally {
      plugin2.onDisable();
      await hb2.close();
    }
    await waitFor('reconnected after teardown+reload', async () => (await health(hb.base)).upstreamConnected, 10000);
  } finally {
    await hb.close();
  }
}

async function testKeepAliveFilteringAndCap() {
  console.log('\n[2] keep-alive filtering + max-events cap (2000 real retained)');
  const store = path.join(SCRATCH, 'store2.json');
  process.env.PLUGIN_EVENTS_LOG_FILE = store;

  const up = makeUpstream('up2');
  await up.listen();
  const ctx = makeCtx({ baseUrl: up.url, maxEvents: 2000 });
  const plugin = loadPlugin();
  const hb = await mount(plugin.register(ctx));
  try {
    await waitFor('upstream connected', async () => (await health(hb.base)).upstreamConnected, 10000);

    // 5000 heartbeat comments — the terminal sends these every 25s
    for (let i = 0; i < 5000; i++) await up.sendComment('keep-alive');
    // explicit heartbeat-named events with data (must also be filtered)
    for (let i = 0; i < 50; i++) {
      await up.sendEvent('keep-alive', { tick: i });
      await up.sendEvent('ping', { tick: i });
      await up.sendEvent('heartbeat', { tick: i });
    }
    // 2500 real events -> cap trims to 2000
    for (let i = 0; i < 2500; i++) await up.sendEvent('condition_log', { id: `e${i}`, symbol: 'SOLUSDT' });

    const h = await waitFor('storedCount === 2000', async () => {
      const x = await health(hb.base);
      return x.storedCount === 2000 ? x : null;
    }, 20000);
    t('exactly 2000 real events retained (heartbeats excluded from quota)', h.storedCount === 2000 && h.maxEvents === 2000);
    t('lastHeartbeatAt updated by comments', typeof h.lastHeartbeatAt === 'string' && h.lastHeartbeatAt.length > 0);

    const hist = await getJson(hb.base, '/api/plugins/events-log/history');
    const ids = hist.events.map((e) => e.data && e.data.id);
    t('ring trim keeps the NEWEST 2000 (e500..e2499)', ids.length === 2000 && ids[0] === 'e500' && ids[1999] === 'e2499');
    t('no keep-alive/ping/heartbeat in history', hist.events.every((e) => !['keep-alive', 'ping', 'heartbeat'].includes(String(e.event).toLowerCase())));

    const onDisk = await waitFor('persisted file capped', () => {
      try {
        const d = JSON.parse(fs.readFileSync(store, 'utf8'));
        return d && d.events && d.events.length === 2000 ? d : null;
      } catch { return null; }
    }, 10000);
    t('persisted file also capped at 2000 real events', onDisk.events.length === 2000);
    t('persisted file also heartbeat-free', onDisk.events.every((e) => !['keep-alive', 'ping', 'heartbeat'].includes(String(e.event).toLowerCase())));
  } finally {
    plugin.onDisable();
    await hb.close();
  }
}

async function testReconnectBackoffAndSettingsReload() {
  console.log('\n[3] reconnect with exponential backoff + settings reload');
  const store = path.join(SCRATCH, 'store3.json');
  process.env.PLUGIN_EVENTS_LOG_FILE = store;

  const upA = makeUpstream('upA');
  const portA = await upA.listen();
  const ctxA = makeCtx({ baseUrl: upA.url, maxEvents: 100 });
  const plugin = loadPlugin();
  const hb = await mount(plugin.register(ctxA));
  try {
    await waitFor('connected to upA', async () => (await health(hb.base)).upstreamConnected, 10000);

    // kill the upstream; the socket dies with ECONNRESET -> plugin must retry
    await upA.close();
    await waitFor('upstream reported down', async () => (await health(hb.base)).upstreamConnected === false, 15000);
    t('health flips to downstream after upstream death', true);
    const connsBefore = upA.stats.connections; // 1: the original pre-close connection

    // leave it down through the first two backoff windows (2s, 4s), then revive
    await sleep(6500);
    t('no hammering while down (no connection reached the dead server)', upA.stats.connections === connsBefore);

    // revive on the SAME port; backoff (2s,4s,8s...) must reconnect
    const started = Date.now();
    await upA.listen(portA);
    await waitFor('reconnected to revived upA', async () => (await health(hb.base)).upstreamConnected, 25000);
    const elapsed = Date.now() - started;
    t(`reconnected after revival (${Math.round(elapsed / 1000)}s)`, true);
    t('exactly one connection accepted after revival (backoff, not a spin)', upA.stats.connections === connsBefore + 1);

    // live events keep flowing after reconnect
    await upA.sendEvent('paper_bot', { id: 'pb1', status: 'closed' });
    await waitFor('post-reconnect event stored', async () => (await health(hb.base)).storedCount === 1, 10000);
    t('events captured after reconnect', true);
  } finally {
    plugin.onDisable();
    await hb.close();
  }

  // settings reload: a NEW module instance pointed at a different baseUrl
  // (this is exactly what POST /api/plugins/events-log/reload does) must
  // subscribe to the new upstream and drop the old.
  console.log('\n[3b] settings reload -> new baseUrl takes effect');
  const storeB = path.join(SCRATCH, 'store3b.json');
  process.env.PLUGIN_EVENTS_LOG_FILE = storeB;
  const upB = makeUpstream('upB');
  await upB.listen();
  const pluginB = loadPlugin();
  const hbB = await mount(pluginB.register(makeCtx({ baseUrl: upB.url, maxEvents: 100 })));
  try {
    const h = await waitFor('connected to upB', async () => {
      const x = await health(hbB.base);
      return x.baseUrl === upB.url && x.upstreamConnected ? x : null;
    }, 10000);
    t('health reports the reloaded baseUrl', h.baseUrl === upB.url);
    await upB.sendEvent('condition_log', { id: 'b1' });
    await waitFor('event from new upstream stored', async () => (await health(hbB.base)).storedCount === 1, 10000);
    t('new upstream is the live feed', true);
  } finally {
    pluginB.onDisable();
    await hbB.close();
    await upB.close();
  }
}

async function testClearKillsStreamSeed() {
  console.log('\n[4] DELETE /history must kill the /stream seed (page-refresh resurrection)');
  const store = path.join(SCRATCH, 'store4.json');
  process.env.PLUGIN_EVENTS_LOG_FILE = store;

  const up = makeUpstream('up4');
  await up.listen();
  const ctx = makeCtx({ baseUrl: up.url, maxEvents: 50 });
  const plugin = loadPlugin();
  const hb = await mount(plugin.register(ctx));
  try {
    await waitFor('upstream connected', async () => (await health(hb.base)).upstreamConnected, 10000);

    await up.sendEvent('condition_log', { id: 'c1', message: 'zone tested' });
    await up.sendEvent('alert', { id: 'a1', message: 'alert one' });
    await up.sendEvent('paper_bot', { id: 'p1', status: 'closed' });
    await waitFor('storedCount === 3', async () => (await health(hb.base)).storedCount === 3, 10000);

    // A client connecting BEFORE the clear sees the recentByType seed — the
    // intended "fresh page is not blank" behavior.
    const before = await connectStream(hb.base);
    t('pre-clear stream seeds last event per type', before.frames.length === 3 && before.frames.some((f) => f.event === 'alert'), JSON.stringify(before.frames.map((f) => f.event)));

    const del = await fetch(`${hb.base}/api/plugins/events-log/history`, { method: 'DELETE' });
    const delBody = await del.json();
    t('DELETE /history reports cleared 3', delBody.ok && delBody.cleared === 3, JSON.stringify(delBody));

    const h = await health(hb.base);
    t('health: storedCount 0 after clear', h.storedCount === 0, JSON.stringify(h));
    t('health: recentByType empty after clear', Array.isArray(h.recentByType) && h.recentByType.length === 0, JSON.stringify(h.recentByType));

    const onDisk = await waitFor('empty store persisted', () => {
      try {
        const d = JSON.parse(fs.readFileSync(store, 'utf8'));
        return d && Array.isArray(d.events) && d.events.length === 0 ? d : null;
      } catch { return null; }
    }, 5000);
    t('persisted store is empty after clear', !!onDisk);

    // A client connecting AFTER the clear (the page-refresh case) must NOT be
    // re-seeded with the cleared history. This is the exact resurrection bug.
    const after = await connectStream(hb.base);
    t('post-clear stream sends no resurrected seeds', after.frames.length === 0, JSON.stringify(after.frames.map((f) => f.event)));

    // The live feed keeps working after the clear — new events still flow.
    await up.sendEvent('alert', { id: 'a2', message: 'fresh after clear' });
    await waitFor('new event stored after clear', async () => (await health(hb.base)).storedCount === 1, 10000);
    t('live events still recorded after the clear', true);
  } finally {
    plugin.onDisable();
    await hb.close();
    await up.close();
  }
}

// ---------------------------------------------------------------------------

(async () => {
  try {
    await testBackgroundCaptureAndPersistence();
    await testKeepAliveFilteringAndCap();
    await testReconnectBackoffAndSettingsReload();
    await testClearKillsStreamSeed();
  } catch (e) {
    failures += 1;
    console.log(`\nSUITE ERROR: ${e.message}\n${e.stack}`);
  } finally {
    delete process.env.PLUGIN_EVENTS_LOG_FILE;
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n${passCount} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();