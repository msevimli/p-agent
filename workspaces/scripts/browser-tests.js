'use strict';
/**
 * workspaces/scripts/browser-tests.js — headless-browser tool integration tests.
 *
 * Real Chromium (installed via `npx playwright install chromium`) against a
 * local HTTP server — hermetic, no external network, no live model server.
 * Exercises the FULL registered path (toolLoop.executeTool → validateArgs →
 * browserTools → browserManager) plus crash recovery, concurrency and idle
 * auto-close. Run: node workspaces/scripts/browser-tests.js
 */
const http = require('http');
const crypto = require('crypto');

// --- env BEFORE requires (config binds at require time) ---------------------
process.env.BROWSER_MAX_PAGES = '2';
process.env.BROWSER_NAV_TIMEOUT_MS = '5000';
process.env.BROWSER_ACTION_TIMEOUT_MS = '3000';
process.env.BROWSER_IDLE_MS = '1500';

const toolLoop = require('../../services/toolLoop');
const browser = require('../../services/browserManager');
const { OUTPUT_CAP, TRUNC_MARKER } = require('../../tools/browserTools');

// --- tiny metrics -----------------------------------------------------------
const out = [];
const t = (n, c, d) => out.push(`${c ? 'PASS' : 'FAIL'} ${n}${d ? ' | ' + d : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// --- local page server ------------------------------------------------------
let pixelHits = 0;
const heavyBody =
  '<h1>Heavy Page</h1>' +
  Array.from({ length: 600 }, (_, i) => `<div class="row">Row ${i}: ${'lorem ipsum dolor sit amet '.repeat(8)}</div>`).join('') +
  '<img src="/pixel.png" alt="px">';
const pages = {
  '/': '<!doctype html><title>Test Page</title><h1>Test Page</h1><p id="greet">Hello World</p>' +
    '<a href="/next" id="linky">Go next</a>' +
    '<form action="/next" method="get"><input id="q" name="q"><button id="go">Search</button></form>',
  '/next': '<!doctype html><title>Next Page</title><h1>Next Page</h1><p>You arrived.</p>',
  '/heavy': '<!doctype html><title>Heavy Page</title>' + heavyBody,
};
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/pixel.png') {
    pixelHits += 1;
    res.writeHead(200, { 'content-type': 'image/png' });
    return res.end(crypto.createHash('sha256').update('px').digest()); // fake png bytes
  }
  if (url === '/slow') {
    // Never respond — forces the navigation timeout.
    return; // socket stays open
  }
  if (url === '/delay300') {
    return setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>Delayed</title><p>done</p>'); }, 300);
  }
  const body = pages[url];
  if (body) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(body); }
  res.writeHead(404); res.end('nope');
});

// --- helpers ----------------------------------------------------------------
const BASE = () => `http://127.0.0.1:${server.address().port}`;
const exec = (name, args, key) => browser.withSession(key || 'default', () => toolLoop.executeTool(name, args));
const goto = (path, key) => exec('browser_goto', { url: BASE() + path }, key);
const read = (key) => exec('browser_read', {}, key);
const NO_STACK = (r) => !/at (async )?[A-Za-z0-9_.-]+\.js:\d+/.test((r && r.error) || '') && !/^\s*Error:/.test((r && r.error) || '');

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

// ---- R1. goto + read happy path ------------------------------------------
  const r1 = await goto('/');
  t('R1 goto: status 200 + title + final URL', r1.ok && r1.status === 200 && r1.title === 'Test Page' && /\/$/.test(r1.url), JSON.stringify(r1));
  const r1b = await read();
  t('R1 read: visible text, no truncation, url+title', r1b.ok && r1b.truncated === false && r1b.content.includes('Hello World') && r1b.content.includes('Go next') && r1b.title === 'Test Page', JSON.stringify(r1b && { chars: r1b.chars }));

// ---- R2. read truncation cap (4000 chars + [truncated]) ------------------
  await goto('/heavy');
  const r2 = await read();
  t('R2 read truncates at cap with marker', r2.ok && r2.truncated === true && r2.content.length === OUTPUT_CAP && r2.content.endsWith(TRUNC_MARKER), JSON.stringify(r2 && { len: r2.content && r2.content.length, chars: r2.chars }));
  t('R2 raw page text exceeds the cap', r2.chars > OUTPUT_CAP, String(r2.chars));

// ---- R3. click by CSS selector -------------------------------------------
  await goto('/');
  const r3 = await exec('browser_click', { selector: '#linky' });
  t('R3 click by CSS navigates', r3.ok && /\/next$/.test(r3.url), JSON.stringify(r3));
  const r3b = await read();
  t('R3 read after click shows the new page', r3b.ok && r3b.content.includes('Next Page'), '');

  // ---- R4. click by visible text -------------------------------------------
  await goto('/');
  const r4 = await exec('browser_click', { selector: 'Go next' });
  t('R4 click by text navigates', r4.ok && /\/next$/.test(r4.url), JSON.stringify(r4));

// ---- R5. click missing element -> clean error ----------------------------
  const r5 = await exec('browser_click', { selector: '#does-not-exist' });
  t('R5 missing element: clean error, no stack', !r5.ok && /no clickable element/.test(r5.error) && NO_STACK(r5), r5.error);

// ---- R6. type + submit ----------------------------------------------------
  await goto('/');
  const r6 = await exec('browser_type', { selector: '#q', text: 'playwright' });
  t('R6 type fills the field', r6.ok && r6.chars === 10 && r6.submit === false, JSON.stringify(r6));
  const r6b = await exec('browser_click', { selector: '#go' });
  t('R6 click submit button navigates with the value', r6b.ok && /\/next\?q=playwright/.test(r6b.url), JSON.stringify(r6b));
  await goto('/');
  const r6c = await exec('browser_type', { selector: '#q', text: 'enter-key', submit: true });
  t('R6 type+Enter submits the form', r6c.ok && r6c.submit === true && /\/next\?q=enter-key/.test(r6c.url), JSON.stringify(r6c));
  const r6d = await exec('browser_type', { selector: '#q', text: '', submit: false });
  t('R6 empty text rejected by validation', !r6d.ok && r6d.invalidArgs === true && /non-empty/.test(r6d.error), r6d.error);

// ---- R7. navigation timeout ----------------------------------------------
  const r7 = await goto('/slow');
  t('R7 slow page: readable timeout error, no stack', !r7.ok && /timed out/.test(r7.error) && NO_STACK(r7), (r7.error || '').slice(0, 140));

// ---- R8. URL validation ---------------------------------------------------
  const r8a = await exec('browser_goto', { url: 'javascript:alert(1)' });
  const r8b = await exec('browser_goto', { url: 'ftp://files.example/x' });
  const r8c = await exec('browser_goto', { url: '  ' });
  const r8d = await exec('browser_goto', { url: 'not a url' });
  t('R8 only http/https accepted', !r8a.ok && !r8b.ok && !r8c.ok && !r8d.ok && /http/.test(r8a.error) && /http/.test(r8b.error), [r8a.error, r8b.error].join(' | '));

// ---- R9. crash recovery ----------------------------------------------------
  const beforeKill = browser.stats().launchCount;
  await goto('/');
  const killed = browser.killBrowserForTest();
  t('R9 killed the browser process', killed === true, String(killed));
  await sleep(400); // let the disconnect propagate
  const r9 = await goto('/next');
  t('R9 next call auto-relaunches and succeeds', r9.ok && r9.title === 'Next Page' && browser.stats().launchCount === beforeKill + 1, JSON.stringify({ ok: r9.ok, launchCount: browser.stats().launchCount, expected: beforeKill + 1 }));
  t('R9 crash was recorded', browser.stats().disconnects >= 1, String(browser.stats().disconnects));

// ---- R10. concurrency limit (max 2 pages) ----------------------------------
  const peak = { busy: 0 };
  const poll = setInterval(() => { peak.busy = Math.max(peak.busy, browser.stats().busy); }, 15);
  const t0 = Date.now();
  const conc = await Promise.all(['cA', 'cB', 'cC', 'cD'].map((k) => goto('/delay300', k).then((r) => r.ok)));
  clearInterval(poll);
  const elapsed = Date.now() - t0;
  t('R10 four concurrent gotos all succeed', conc.every(Boolean), JSON.stringify(conc));
  t('R10 peak concurrent pages <= 2 (BROWSER_MAX_PAGES)', peak.busy <= 2, `peak busy=${peak.busy}`);
  t('R10 work was serialized in ~2 batches', elapsed >= 450 && elapsed < 5000, `${elapsed}ms`);

// ---- R11. session isolation + browser_close --------------------------------
  await goto('/', 'isoA');
  await goto('/next', 'isoB');
  const ctxBefore = browser.stats().contexts;
  t('R11 two sessions have separate contexts', ctxBefore >= 2, String(ctxBefore));
  const r11a = await exec('browser_close', {}, 'isoA');
  t('R11 close session A drops exactly one context', r11a.ok && browser.stats().contexts === ctxBefore - 1, JSON.stringify(r11a) + ' ctx=' + browser.stats().contexts);
  const r11b = await goto('/heavy', 'isoB');
  t('R11 session B untouched by A\'s close', r11b.ok && r11b.title === 'Heavy Page', '');
  const r11c = await exec('browser_close', {}, 'isoA');
  t('R11 close again -> clean already-closed error', !r11c.ok && /no active browser session/.test(r11c.error), r11c.error);
  const r11d = await goto('/');
  t('R11 closed session reopens fresh', r11d.ok && r11d.title === 'Test Page', '');

// ---- R12. asset blocking (env toggleable) ----------------------------------
  const beforeHits = pixelHits;
  await goto('/heavy', 'blk1');
  await sleep(600);
  t('R12 images blocked by default', pixelHits === beforeHits, `hits=${pixelHits}`);
  process.env.BROWSER_BLOCK_ASSETS = '0';
  await goto('/heavy', 'blk2');
  await sleep(600);
  t('R12 BROWSER_BLOCK_ASSETS=0 lets images through', pixelHits === beforeHits + 1, `hits=${pixelHits}`);
  process.env.BROWSER_BLOCK_ASSETS = undefined;

// ---- R13. idle auto-close ---------------------------------------------------
  t('R13 browser is up before idle', browser.stats().up === true, '');
  await sleep(3500); // idle 1500ms, reaper wakes every 750ms
  t('R13 browser auto-closed after idle', browser.stats().up === false, JSON.stringify(browser.stats()));
  const r13 = await goto('/');
  t('R13 idle-closed browser relaunches lazily', r13.ok && r13.title === 'Test Page' && browser.stats().up === true, '');

// ---- R14. registry + validation integration ---------------------------------
  const has = (n) => toolLoop.hasTool(n);
  t('R14 all five browser tools registered', ['browser_goto', 'browser_read', 'browser_click', 'browser_type', 'browser_close'].every(has), '');
  const sel = toolLoop.selectTools([{ role: 'user', content: 'open this url https://example.com with the browser and tell me what it says' }]);
  t('R14 browser topic exposes the tools in the tools array', sel.some((x) => x.function.name === 'browser_goto') && sel.some((x) => x.function.name === 'browser_read'), sel.map((x) => x.function.name).join(','));
  const r14a = await exec('browser_goto', {});
  t('R14 missing url -> validateArgs rejection', !r14a.ok && r14a.invalidArgs === true && /url/.test(r14a.error), r14a.error);
  const r14b = await exec('browser_goto', { url: '<url>' });
  t('R14 placeholder url rejected', !r14b.ok && r14b.invalidArgs === true, r14b.error);
  const r14c = await exec('browser_click', {});
  t('R14 click without selector rejected', !r14c.ok && /selector/.test(r14c.error), r14c.error);

// ---- R15. graceful shutdown -------------------------------------------------
  await browser.shutdown();
  t('R15 shutdown closes everything', browser.stats().up === false && browser.stats().contexts === 0, JSON.stringify(browser.stats()));

  server.close();
  const pass = out.filter((l) => l.startsWith('PASS')).length;
  const fail = out.length - pass;
  console.log(out.join('\n'));
  console.log(`\nBROWSER TOOLS — ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('SUITE CRASHED:', e && e.stack ? e.stack : e);
  server.close();
  browser.shutdown().finally(() => process.exit(2));
});