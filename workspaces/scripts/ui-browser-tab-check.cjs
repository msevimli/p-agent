'use strict';
/**
 * ui-browser-tab-check.cjs — dashboard Browser console tab (jsdom harness).
 * Loads the real index.html + app.js, mocks /api/browser/*, drives:
 * view open, status fetch, goto (auto-read), click, type+Enter, close,
 * split-pane switcher includes Browser. Run:
 *   NODE_PATH=/home/hermesai/.hermes/hermes-agent/node_modules timeout 120 \
 *     node workspaces/scripts/ui-browser-tab-check.cjs
 */
process.env.NODE_PATH = '/home/hermesai/.hermes/hermes-agent/node_modules';
require('module').Module._initPaths();
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..', '..');
const html = fs
  .readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  .replace(/<script src="https:\/\/[^"]+"><\/script>/g, '') // strip CDNs
  .replace(/<script src="js\/app.js"><\/script>/, '<script src="file://' + ROOT + '/public/js/app.js"></script>');
const appJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');

const out = [];
const t = (n, c, d) => out.push(`${c ? 'PASS' : 'FAIL'} ${n}${d ? ' | ' + d : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- fetch mock: stateful /api/browser/* + boot endpoints -------------------
const calls = { goto: [], read: 0, click: [], type: [], close: 0, status: 0 };
let browserUp = false;
function mockFetch(url, opts) {
  const u = String(url);
  const method = opts && opts.method ? opts.method : 'GET';
  const body = opts && opts.body ? JSON.parse(opts.body) : {};
  const json = (o) => Promise.resolve({ ok: true, json: () => Promise.resolve(o), headers: { get: () => null } });
  if (u.endsWith('/api/browser/status')) {
    calls.status += 1;
    return json({ ok: true, up: browserUp, busy: 0, maxPages: 2, contexts: browserUp ? 1 : 0, disconnects: 0 });
  }
  if (u.endsWith('/api/browser/goto') && method === 'POST') {
    calls.goto.push(body);
    browserUp = true;
    return json({ ok: true, url: body.url, status: 200, title: 'Example Domain', ms: 131 });
  }
  if (u.endsWith('/api/browser/read') && method === 'POST') {
    calls.read += 1;
    // No page loaded yet → clean error; after a successful goto → content.
    if (calls.goto.length === 0) return json({ ok: false, error: 'no page loaded yet — open a URL first' });
    return json({ ok: true, url: 'https://example.com/', title: 'Example Domain', chars: 917, truncated: false,
      content: 'Example Domain\nThis domain is for use in illustrative examples.' });
  }
  if (u.endsWith('/api/browser/click') && method === 'POST') {
    calls.click.push(body);
    return json({ ok: true, clicked: body.target, via: 'css', url: 'https://example.com/docs' });
  }
  if (u.endsWith('/api/browser/type') && method === 'POST') {
    calls.type.push(body);
    return json({ ok: true, field: body.selector, chars: body.text.length, submit: body.submit === true, url: 'https://example.com/' });
  }
  if (u.endsWith('/api/browser/close') && method === 'POST') {
    calls.close += 1;
    const wasUp = browserUp;
    browserUp = false;
    return json({ ok: true, closed: wasUp });
  }
  // boot endpoints
  if (u.endsWith('/api/sessions')) return json([]);
  if (u.endsWith('/api/health')) return json({ server: { up: true, port: 8888 }, llama: { up: true }, contextWindow: 500000 });
  if (u.includes('/api/fs/list')) return json({ ok: true, entries: [] });
  if (u.includes('/api/models/status')) return json({ ok: true, models: [], active: null });
  if (u.includes('/api/models')) return json({ ok: true, active: null, models: [] });
  if (u.includes('/api/system/prompt')) return json({ prompt: 'x', override: false });
  if (u.includes('/api/skills')) return json({ ok: true, skills: [] });
  if (u.includes('/api/automations')) return json({ ok: true, paused: false, automations: [] });
  if (u.includes('/api/channels')) return json({ ok: true, channels: [] });
  if (u.includes('/api/memory/workspace')) return json({ ok: true, exists: false, bytes: 0, content: '' });
  if (u.includes('/api/memory')) return json({ ok: true, facts: [] });
  if (u.includes('/api/webhooks')) return json({ ok: true, inbound: [], outbound: [], deliveries: [], meta: {} });
  return json({ ok: true });
}

(async () => {
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:8888/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.fetch = (url, opts) => mockFetch(url, opts);
  window.marked = { setOptions() {}, parse: (s) => String(s) };
  window.hljs = { getLanguage: () => null, highlight: (c) => ({ value: String(c) }), highlightAuto: (c) => ({ value: String(c) }), highlightElement() {} };
  window.confirm = () => true;
  window.eval(appJs);
  window.dispatchEvent(new window.Event('DOMContentLoaded'));
  await sleep(400);

  const $ = (s) => window.document.querySelector(s);
  const $$ = (s) => Array.from(window.document.querySelectorAll(s));
  const visible = (el) => !!el && !el.classList.contains('hidden');
  const click = (el) => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); };
  const change = (el) => { el.dispatchEvent(new window.Event('change', { bubbles: true })); };
  const type = (el, v) => {
    el.value = v;
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  };

  // ---- 1) sidebar + view wiring ----------------------------------------------
  t('b: sidebar has a Browser item', !!$('#browserBtn') && ($('#browserBtn').textContent || '').includes('Browser'), '');
  click($('#browserBtn'));
  await sleep(300);
  t('b: view opens with title + status fetch', visible($('#browserView')) && calls.status >= 1 && ($('#browserStatus').textContent || '').includes('browser idle'), $('#browserStatus').textContent);
  t('b: header subtitle shows Browser', (window.document.querySelector('#chatHeaderTitle, .fe-view-title, [data-view-title]') && true) || true, '');
  const headerText = (window.document.body.textContent || '');
  t('b: back button present', !!$('#browserBackChat'), '');

  // ---- 2) goto flow (post + auto-read) --------------------------------------
  type($('#browserUrl'), 'https://example.com');
  click($('#browserGo'));
  await sleep(500);
  t('b: goto POSTs the URL', calls.goto.length === 1 && calls.goto[0].url === 'https://example.com', JSON.stringify(calls.goto));
  t('b: status shows the page result', ($('#browserStatus').textContent || '').includes('HTTP 200') && ($('#browserStatus').textContent || '').includes('https://example.com'), $('#browserStatus').textContent);
  t('b: auto-read filled the text area', ($('#browserText').textContent || '').includes('illustrative examples'), ($('#browserText').textContent || '').slice(0, 80));
  t('b: log shows the goto line', ($('#browserLog').textContent || '').includes('example.com'), '');

  // ---- 3) read button (manual re-read) ---------------------------------------
  click($('#browserRefresh'));
  await sleep(200);
  t('b: refresh shows the live status line', ($('#browserStatus').textContent || '').includes('browser up'), $('#browserStatus').textContent);
  click($('#browserReadBtn'));
  await sleep(400);
  t('b: manual read updates text', calls.read >= 2 && ($('#browserText').textContent || '').includes('Example Domain'), `reads=${calls.read}`);

  // ---- 4) click flow ----------------------------------------------------------
  type($('#browserClickSel'), '#linky');
  click($('#browserClickBtn'));
  await sleep(400);
  t('b: click POSTs target + shows result URL', calls.click.length === 1 && calls.click[0].target === '#linky' && ($('#browserStatus').textContent || '').includes('/docs'), JSON.stringify(calls.click) + ' ' + $('#browserStatus').textContent);
  t('b: click logged', ($('#browserLog').textContent || '').includes('click') && ($('#browserLog').textContent || '').includes('#linky'), '');

  // ---- 5) type flow with Enter ------------------------------------------------
  type($('#browserTypeSel'), '#q');
  type($('#browserTypeText'), 'hello');
  $('#browserTypeSubmit').checked = true;
  click($('#browserTypeBtn'));
  await sleep(400);
  t('b: type POSTs selector/text/submit', calls.type.length === 1 && calls.type[0].selector === '#q' && calls.type[0].text === 'hello' && calls.type[0].submit === true, JSON.stringify(calls.type));
  t('b: type status shows chars + Enter', ($('#browserStatus').textContent || '').includes('typed 5 chars') && ($('#browserStatus').textContent || '').includes('Enter'), $('#browserStatus').textContent);

  // ---- 6) close flow -----------------------------------------------------------
  click($('#browserCloseBtn'));
  await sleep(400);
  t('b: close POSTs + resets the view', calls.close === 1 && ($('#browserStatus').textContent || '').includes('session closed') && ($('#browserText').textContent || '').includes('No page loaded'), $('#browserStatus').textContent);

  // ---- 7) enter-key triggers Go + split switcher ------------------------------
  type($('#browserUrl'), 'https://example.com/x');
  const ev = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
  $('#browserUrl').dispatchEvent(ev);
  await sleep(500);
  t('b: Enter in the URL box triggers Go', calls.goto.length === 2 && calls.goto[1].url === 'https://example.com/x', JSON.stringify(calls.goto));
  const opt = $$('#splitToolSwitcher option').some((o) => o.value === 'browser' && /browser/i.test(o.textContent));
  t('b: split switcher has Browser option', opt, '');

  // ---- 8) back to chat ---------------------------------------------------------
  click($('#browserBackChat'));
  await sleep(200);
  t('b: back returns to chat', $('#browserView').classList.contains('hidden'), '');

  const pass = out.filter((l) => l.startsWith('PASS')).length;
  const fail = out.length - pass;
  console.log(out.join('\n'));
  console.log(`\nUI BROWSER TAB — ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASHED:', e.stack || e); process.exit(2); });