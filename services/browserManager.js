'use strict';
/**
 * services/browserManager.js — single shared headless Chromium instance.
 *
 * One Browser is launched lazily on first use and reused for every request.
 * Each chat session ("task") gets its own browser CONTEXT (cookies, cache,
 * localStorage isolated); pages are capped globally (BROWSER_MAX_PAGES,
 * default 2). The browser auto-closes after BROWSER_IDLE_MS of inactivity
 * and is relaunched lazily when needed; a crashed/disconnected browser is
 * detected and relaunched on the next call instead of failing permanently.
 *
 * Session scoping: routes/chat.js calls browserSessions.enterSession(id)
 * at the top of every chat request, so browser tools inside one agent turn
 * share a context and different sessions never share cookies/pages.
 *
 * Asset blocking: while BROWSER_BLOCK_ASSETS !== '0' (default) every context
 * aborts image/media/font requests — read live per context so tests can
 * flip it between sessions.
 *
 * Launch: headless, --disable-gpu --disable-dev-shm-usage --disable-extensions
 * --mute-audio. --no-sandbox is NOT used (we never run as root).
 *
 * Graceful shutdown: process SIGTERM/SIGINT/exit close the browser.
 */
const { AsyncLocalStorage } = require('async_hooks');
const config = require('../config');

const als = new AsyncLocalStorage();

// --- crash classification ---------------------------------------------------
const CRASH_RE =
  /browser has disconnected|browser\(s\) closed|Target closed|Target page, context or browser has been closed|session with target .* is closed|Protocol error|chrome failed to start|Process failed to launch/i;

let browser = null; // Browser instance or null when down
let launchPromise = null; // single-flight launch
let launchCount = 0;
let disconnects = 0;
let lastUsedAt = 0;
let idleTimer = null;
let contexts = new Map(); // sessionKey -> { context, page, busy, lastUsed }
let shuttingDown = false;

function liveMaxPages() {
  const n = Number(process.env.BROWSER_MAX_PAGES || config.browserMaxPages);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2;
}
function liveBlockAssets() {
  return (process.env.BROWSER_BLOCK_ASSETS == null ? config.browserBlockAssets : process.env.BROWSER_BLOCK_ASSETS !== '0');
}

/** Playwright is a lazy dependency — importing it must never break boot. */
function playwright() {
  try {
    return require('playwright');
  } catch (e) {
    throw new Error('browser tools unavailable: playwright is not installed on this server');
  }
}

async function newBrowser() {
  const pw = playwright();
  const b = await pw.chromium.launch({
    headless: true,
    args: ['--disable-gpu', '--disable-dev-shm-usage', '--disable-extensions', '--mute-audio'],
  });
  b.on('disconnected', () => {
    // The Chromium process died or was killed. Mark the instance dead so the
    // next call relaunches; in-flight operations get a crash-class error and
    // (for idempotent ops) an automatic one-shot retry.
    disconnects += 1;
    if (browser === b) browser = null;
    launchPromise = null;
    for (const [key, entry] of contexts) {
      if (entry && entry.context) {
        try { entry.context.close().catch(() => {}); } catch { /* already dead */ }
      }
      contexts.delete(key);
    }
  });
  return b;
}

/** Ensure a live browser instance (single-flight launch). */
async function ensureBrowser() {
  if (browser && browser.isConnected()) {
    ensureIdleTimer();
    return browser;
  }
  if (shuttingDown) throw new Error('browser is shutting down — try again in a moment');
  if (!launchPromise) {
    launchPromise = newBrowser()
      .then((b) => {
        browser = b;
        launchCount += 1;
        lastUsedAt = Date.now();
        ensureIdleTimer();
        return b;
      })
      .finally(() => {
        launchPromise = null;
      });
  }
  return launchPromise;
}

/** How many page slots are in use right now (contexts count, max 1 page each). */
function activeSlots() {
  let n = 0;
  for (const entry of contexts.values()) if (entry.busy || entry.page) n += 1;
  return n;
}

const waiters = [];
let granted = 0; // slot-holderships (granted at acquire, released on op end)
function acquireSlot(maxPages, timeoutMs) {
  return new Promise((resolve, reject) => {
    let waiter = null;
    const tryTake = () => {
      if (shuttingDown) return reject(new Error('browser is shutting down — try again in a moment'));
      // Slot accounting = granted in-flight operations (NOT persistent
      // contexts, which live for the whole chat session).
      if (granted < maxPages) {
        granted += 1;
        if (waiter) clearTimeout(waiter.timer);
        return resolve();
      }
      if (!waiter) {
        waiter = { tryTake, timer: null };
        waiter.timer = setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`browser busy: ${maxPages} of ${maxPages} pages in use — wait for the current page task to finish, then retry`));
        }, timeoutMs);
        waiters.push(waiter);
      }
    };
    tryTake();
  });
}
function releaseSlot() {
  const w = waiters.shift();
  if (w) {
    clearTimeout(w.timer);
    w.tryTake();
  }
}

async function ensureContext(key) {
  const b = await ensureBrowser();
  let entry = contexts.get(key);
  if (entry && (!entry.context || !entry.page || entry.page.isClosed())) {
    contexts.delete(key);
    entry = null;
  }
  if (!entry) {
    const pw = playwright();
    const context = await b.newContext({
      viewport: { width: 1280, height: 800 },
    });
    if (liveBlockAssets()) {
      // Abort heavy, non-essential resource types — a lightweight CPU box
      // shares cores with llama.cpp.
      await context.route('**/*', (route) => {
        const t = route.request().resourceType();
        if (t === 'image' || t === 'media' || t === 'font') return route.abort();
        return route.continue();
      });
    }
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(config.browserNavTimeoutMs);
    page.setDefaultTimeout(config.browserActionTimeoutMs);
    entry = { context, page, busy: false, lastUsed: Date.now() };
    contexts.set(key, entry);
  }
  return entry;
}

/** Sanitize a Playwright error into a short, actionable message. */
function friendly(e) {
  let m = String((e && e.message) || e);
  m = m.replace(/^page\.goto:\s*/i, '').replace(/^locator\.click:\s*/i, '').replace(/^locator\.fill:\s*/i, '').replace(/^locator\.press:\s*/i, '');
  m = m.replace(/Timeout (\d+)ms exceeded/i, (_, ms) => `timed out after ${Math.round(Number(ms) / 1000)}s`);
  m = m.split('\n')[0].trim().replace(/[.]+$/, '');
  return m.length > 220 ? m.slice(0, 217) + '…' : m;
}

/**
 * Run one browser operation: acquire a page slot, ensure the session
 * context, run fn(page, entry). On a crash-class failure, relaunch the
 * browser once and — when retryOnCrash is set (safe, idempotent ops) —
 * re-run fn automatically.
 */
async function withPage(key, fn, { retryOnCrash = true, slotTimeoutMs = 30000 } = {}) {
  const maxPages = liveMaxPages();
  await acquireSlot(maxPages, slotTimeoutMs);
  let entry = null;
  try {
    entry = await ensureContext(key);
    entry.busy = true;
    entry.lastUsed = Date.now();
    lastUsedAt = Date.now();
    return await runGuarded(key, fn, entry, retryOnCrash);
  } finally {
    if (entry) entry.busy = false;
    granted = Math.max(0, granted - 1);
    releaseSlot();
  }
}

async function runGuarded(key, fn, entry, retryOnCrash) {
  try {
    return await fn(entry.page, entry);
  } catch (e) {
    if (CRASH_RE.test(String((e && e.message) || e))) {
      // Browser died mid-operation. Purge this key's context, relaunch, and
      // retry once for idempotent ops (goto/read); interactive ops get a
      // clean error so a repeated click/type can never double-fire.
      try { if (browser) browser.close().catch(() => {}); } catch { /* already dead */ }
      browser = null;
      launchPromise = null;
      contexts.delete(key);
      await ensureBrowser();
      if (retryOnCrash && key) {
        const entry2 = await ensureContext(key);
        entry2.busy = true;
        entry2.lastUsed = Date.now();
        lastUsedAt = Date.now();
        try {
          return await fn(entry2.page, entry2);
        } finally {
          entry2.busy = false;
        }
      }
      throw new Error('the browser crashed mid-operation — the browser has been restarted; re-run the call');
    }
    throw e;
  }
}

/** Close the current session's context (browser_close). */
async function closeContext(key) {
  if (!key) return { ok: false, error: 'no active browser session' };
  const entry = contexts.get(key);
  if (!entry) return { ok: false, error: 'no active browser session' };
  contexts.delete(key);
  try { await entry.context.close(); } catch { /* already gone */ }
  return { ok: true, closed: true };
}

/** Close everything (SIGTERM / idle timeout / manual). */
async function shutdown() {
  shuttingDown = true;
  for (const [key, entry] of contexts) {
    contexts.delete(key);
    try { await entry.context.close(); } catch { /* already gone */ }
  }
  if (browser) {
    const b = browser;
    browser = null;
    launchPromise = null;
    try { await b.close(); } catch { /* already gone */ }
  }
  shuttingDown = false;
}

/** Idle reaper: close the browser after BROWSER_IDLE_MS without a call. */
function ensureIdleTimer() {
  if (idleTimer) return;
  // Wake often enough to honor short idle settings (tests use ~1.5s) without
  // hammering the box: interval = idle/2, clamped to [500ms, 60s].
  const interval = Math.max(500, Math.min(60000, Math.floor(config.browserIdleMs / 2)));
  idleTimer = setInterval(() => {
    if (!browser || shuttingDown) return;
    // An op in flight IS activity — never idle-close mid-operation.
    if (granted > 0) return;
    if (Date.now() - lastUsedAt > config.browserIdleMs) {
      shutdown().catch(() => {});
    }
  }, interval);
  if (idleTimer.unref) idleTimer.unref();
}

// Global shutdown hooks — p-agent restarts (SIGTERM/SIGINT), never leak
// orphan Chromium processes. 'exit' is best-effort (async close may not
// finish, but Chromium children die with the closed pipe).
process.on('SIGTERM', () => { shutdown().then(() => process.exit(0)).catch(() => process.exit(0)); });
process.on('SIGINT', () => { shutdown().then(() => process.exit(0)).catch(() => process.exit(0)); });
process.on('exit', () => { if (browser) { try { browser.process() && browser.process().kill(); } catch { /* ignore */ } } });
process.on('beforeExit', () => { if (browser) shutdown().catch(() => {}); });

// --- session scoping ---------------------------------------------------------
function enterSession(key) {
  als.enterWith(key || 'default');
}
function currentSession() {
  const k = als.getStore();
  return typeof k === 'string' && k.length ? k : 'default';
}
async function withSession(key, fn) {
  return als.run(key || 'default', fn);
}

function busyCount() {
  let n = 0;
  for (const entry of contexts.values()) if (entry.busy) n += 1;
  return n;
}

function stats() {
  return {
    up: !!(browser && browser.isConnected()),
    launchCount,
    disconnects,
    contexts: contexts.size,
    pages: activeSlots(),
    busy: busyCount(),
    maxPages: liveMaxPages(),
    lastUsedAt,
  };
}

/** Kill the underlying Chromium processes (crash-recovery tests). */
function killBrowserForTest() {
  // Playwright 1.6x no longer exposes browser.process() on the headless
  // shell — find this node instance's chromium children via /proc (single
  // chromium on the host by design) and SIGKILL them.
  const fs = require('fs');
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return false; }
  let killed = 0;
  for (const d of pids) {
    let cmd = '';
    try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { continue; }
    if (/chrome|headless_shell/i.test(cmd)) {
      try { process.kill(Number(d), 'SIGKILL'); killed += 1; } catch { /* already gone */ }
    }
  }
  return killed > 0;
}

module.exports = {
  withPage,
  closeContext,
  shutdown,
  enterSession,
  currentSession,
  withSession,
  stats,
  killBrowserForTest,
  friendly,
  CRASH_RE,
};