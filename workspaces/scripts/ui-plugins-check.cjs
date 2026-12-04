#!/usr/bin/env node
/**
 * ui-plugins-check.cjs — jsdom harness for the Plugin Manager UI.
 *
 * Drives the REAL index.html + app.js against a stateful /api/plugins mock:
 *  - Tools -> Plugins collapsible parent menu (badge, collapse persistence)
 *  - Plugin Manager view: cards with status/version/permissions/error,
 *    enable/disable hits the right endpoints and re-registers nav items
 *  - dynamic dashboard sub-menu items + dedicated view panels (iframe with
 *    the correct /plugin-assets src)
 *  - split-window compatibility (split pane shows the plugin dashboard,
 *    quick switcher lists plugin views)
 *  - the real window.PAgentPluginSDK bridge: getSettings/saveSettings /
 *    triggerAgent / notify / openView over postMessage (SDK eval'ed inside
 *    the iframe's own window, same as a real plugin page)
 *  - the settings modal (schema-driven fields, PUT payload)
 *
 * Run: NODE_PATH=/home/hermesai/.hermes/hermes-agent/node_modules \
 *        node workspaces/scripts/ui-plugins-check.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const results = [];
const t = (name, cond, detail) => results.push(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  // strip CDN <script src="https://..."> tags (jsdom cannot load them)
  .replace(/<script src="https:[^"]*"><\/script>/g, '');
const appJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
const sdkJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'plugin-sdk.js'), 'utf8');

(async () => {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:8888/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  if (!window.TextDecoder) { window.TextDecoder = global.TextDecoder; window.TextEncoder = global.TextEncoder; }
  if (!window.ReadableStream) window.ReadableStream = global.ReadableStream;
  if (!window.AbortController) window.AbortController = global.AbortController;
  if (!window.CSS || !window.CSS.escape) window.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&') };
  if (!window.fetch) {
    // jsdom has no fetch — polyfill with Node's, resolving relative URLs.
    window.fetch = (url, opts) => fetch(new URL(url, window.location.href), opts);
  }
  window.confirm = () => true;

  // ---- stateful plugin fixtures -----------------------------------------
  let plugins = [
    { id: 'hello-dashboard', status: 'enabled', enabled: true, error: null,
      manifest: {
        id: 'hello-dashboard', name: 'Hello Dashboard', version: '1.0.0', builtin: true,
        description: 'Starter plugin', author: 'P-Agent', icon: '👋',
        ui: { entry: 'index.html', navLabel: 'Hello Dashboard' },
        permissions: ['chat'],
        settingsSchema: [
          { key: 'greeting', label: 'Greeting text', type: 'text', default: 'hi' },
          { key: 'bling', label: 'Show sparkle', type: 'boolean', default: true },
          { key: 'color', label: 'Accent color', type: 'select', default: 'violet',
            options: [{ value: 'violet', label: 'Violet' }, { value: 'amber', label: 'Amber' }] },
        ],
      } },
    { id: 'ticker', status: 'disabled', enabled: false, error: null,
      manifest: {
        id: 'ticker', name: 'Ticker', version: '0.4.1', builtin: false,
        description: 'Shows a scrolling feed', author: 'dev', icon: '📈',
        ui: { entry: 'index.html', navLabel: 'Ticker' },
      } },
    { id: 'ghost', status: 'error', enabled: true, error: 'register() threw: boom', manifest: null },
  ];
  const settings = {
    'hello-dashboard': { greeting: 'hi', bling: true, color: 'violet' },
    ticker: { speed: 3 },
  };
  const calls = { // endpoint call log for wire-contract asserts
    enable: 0, disable: 0, settingsPut: [], chatPosts: [],
  };

  const sse = () => {
    const enc = new TextEncoder();
    const body = [
      'data: {"type":"round","final":true}\n\n',
      'data: {"choices":[{"delta":{"content":"Hi from the agent"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new window.ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(body));
        controller.close();
      },
    });
  };

  window.fetch = async (input, opts = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, 'http://127.0.0.1:8888/');
    const p = url.pathname;
    const m = (re) => { const r = p.match(re); return r ? r[1] : null; };
    const json = (code, data) => ({ status: code, ok: code < 400, json: async () => data, text: async () => JSON.stringify(data), headers: { get: () => null } });

    if (p === '/api/plugins' && opts.method !== 'POST') return json(200, { ok: true, plugins });
    let id;
    if ((id = m(/^\/api\/plugins\/([^/]+)\/(enable|disable)$/))) {
      const pl = plugins.find((x) => x.id === id);
      if (!pl) return json(404, { ok: false, error: 'not found' });
      const enable = p.endsWith('/enable');
      if (opts.method === 'POST') {
        calls[enable ? 'enable' : 'disable']++;
        pl.enabled = enable;
        pl.status = enable ? 'enabled' : 'disabled';
        pl.error = null;
        pl.manifest = enable && !pl.manifest ? {
          id, name: 'Ticker', version: '0.4.1', icon: '📈', ui: { entry: 'index.html', navLabel: 'Ticker' },
        } : pl.manifest;
      }
      return json(200, { ok: true, id, enabled: enable });
    }
    if ((id = m(/^\/api\/plugins\/([^/]+)\/reload$/))) return json(200, { ok: true, id, reloaded: true });
    if ((id = m(/^\/api\/plugins\/([^/]+)\/settings$/))) {
      if (opts.method === 'PUT') {
        const body = JSON.parse(opts.body || '{}');
        calls.settingsPut.push({ id, body });
        settings[id] = { ...(settings[id] || {}), ...body };
        if (id === 'hello-dashboard' && body.greeting !== undefined) {
          plugins.find((x) => x.id === id).manifest.settingsSchema[0].default = body.greeting;
        }
        return json(200, { ok: true, settings: settings[id] });
      }
      return json(200, { ok: true, settings: settings[id] || {} });
    }
    if (p === '/api/plugins/ticker/health') return json(200, { ok: true, plugin: 'ticker', upstreamConnected: true, clientCount: 1, baseUrl: 'http://localhost:3777' });
    if (p === '/api/sessions' && opts.method === 'POST') return json(200, { ok: true, id: 's1' });
    if (p === '/api/sessions') return json(200, []);
    if (p === '/api/chat') {
      calls.chatPosts.push(JSON.parse(opts.body || '{}'));
      return { status: 200, ok: true, headers: { get: () => null }, body: sse() };
    }
    if (p === '/api/health') return json(200, { ok: true, status: 'ok', contextWindow: 8192 });
    if (p === '/api/models/status') return json(200, { ok: true, models: [], active: null });
    if (p === '/api/models') return json(200, { ok: true, active: null, models: [] });
    if (p === '/api/system/metrics') return json(200, { ok: true, cpu: 0, mem: 0 });
    if (p === '/api/skills') return json(200, { ok: true, skills: [] });
    return json(404, { ok: false, error: 'unmocked ' + p });
  };

  // stub markdown/highlight before app.js eval (must include setOptions)
  window.marked = { setOptions() {}, parse: (s) => `<p>${String(s)}</p>` };
  window.hljs = {
    getLanguage: () => null,
    highlight: (c) => ({ value: String(c) }),
    highlightAuto: (c) => ({ value: String(c) }),
    highlightElement() {},
  };

  const evalApp = () => window.eval(appJs);
  try { evalApp(); } catch (e) { console.error('app.js eval failed:', e); process.exit(1); }
  const $ = (sel) => window.document.querySelector(sel);
  const $$ = (sel) => [...window.document.querySelectorAll(sel)];
  const click = (el) => { if (!el) throw new Error('missing element'); el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); };
  const waitFor = async (fn, ms = 3000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = fn();
      if (v) return v;
      await sleep(25);
    }
    return null;
  };
  const ww = (el) => ({ ...el.classList }); // not used; keep simple

  // ------------------------------------------------------------- 1. boot nav
  await waitFor(() => $('#pluginNavItems') && $('#pluginNavItems').children.length === 1);
  t('A1 plugin nav renders enabled+ui plugins only', $('#pluginNavItems').children.length === 1 && $('#pluginNavItems').children[0].dataset.pluginView === 'plugin:hello-dashboard');
  t('A2 badge shows dashboard count', $('#pluginNavBadge').textContent === '1' && !$('#pluginNavBadge').classList.contains('hidden'));
  const navHeader = $('[data-section="plugin-nav"]');
  const navBody = navHeader.nextElementSibling;
  t('A3 plugin nav expanded by default', navHeader.classList.contains('open') && navBody.classList.contains('open'));

  click(navHeader);
  t('A4 plugin nav collapses + persists', !navBody.classList.contains('open') && window.localStorage.getItem('pagent.pluginNavCollapsed') === '1');
  click(navHeader);
  t('A5 plugin nav re-expands', navBody.classList.contains('open') && window.localStorage.getItem('pagent.pluginNavCollapsed') === '0');

  // ------------------------------------------------------------- 2. manager view
  click($('#pluginsBtn'));
  t('B1 Plugin Manager view opens', !$('#pluginsView').classList.contains('hidden') && $('#headerSub').textContent === 'Plugin Manager');
  await waitFor(() => $$('.plugin-card').length === 3);
  const cards = $$('.plugin-card');
  const helloCard = cards.find((c) => c.textContent.includes('Hello Dashboard'));
  const tickerCard = cards.find((c) => c.textContent.includes('Ticker'));
  const ghostCard = cards.find((c) => c.textContent.includes('ghost'));
  t('B2 cards: name/version/description/builtin', helloCard && helloCard.textContent.includes('v1.0.0') && helloCard.textContent.includes('Starter plugin') && helloCard.textContent.includes('built-in'));
  t('B3 status badges render', !!helloCard.querySelector('.plugin-status.ok') && !!tickerCard.querySelector('.plugin-status.off') && !!ghostCard.querySelector('.plugin-status.err'));
  t('B4 permissions chips', helloCard.querySelectorAll('.plugin-chip').length === 1 && helloCard.querySelector('.plugin-chip').textContent === 'chat');
  t('B5 error card surfaces the error text', ghostCard && ghostCard.textContent.includes('boom'));
  t('B6 built-in has no uninstall, others do', !helloCard.querySelector('[data-plugin-action="uninstall"]') && !!tickerCard.querySelector('[data-plugin-action="uninstall"]'));

  // ------------------------------------------------------------- 3. enable flow
  click(tickerCard.querySelector('[data-plugin-action="toggle"]'));
  await waitFor(() => calls.enable === 1);
  await waitFor(() => $('#pluginNavItems').children.length === 2);
  t('C1 enable posts + nav re-registers the dashboard item', calls.enable === 1 && $('#pluginNavItems').children.length === 2 && $('#pluginNavBadge').textContent === '2');

  // ------------------------------------------------------------- 4. dashboard view
  const tickerNavBtn = $('#pluginNavItems').children[1];
  click(tickerNavBtn);
  const tickerFrame = $('#pluginView-ticker iframe');
  t('D1 sub-menu click opens the dedicated view', !$('#pluginView-ticker').classList.contains('hidden') && !!tickerFrame);
  t('D2 iframe src points at the plugin asset', tickerFrame && tickerFrame.getAttribute('src') === '/plugin-assets/ticker/index.html');
  t('D3 header sub matches the plugin label', $('#headerSub').textContent.includes('Ticker'));
  t('D4 nav sub-item receives the active highlight', tickerNavBtn.classList.contains('active'));

  // ------------------------------------------------------------- 5. split window
  click($('#splitToggleBtn'));
  t('E1 split mode keeps chat + plugin pane side by side', $('#splitRoot').classList.contains('split-active') && !$('#chatPane').classList.contains('hidden') && !$('#pluginView-ticker').classList.contains('hidden'));
  const switcher = $('#splitToolSwitcher');
  const swOpts = [...switcher.options].map((o) => o.value);
  t('E2 quick switcher lists plugin views', swOpts.includes('plugin:ticker') && swOpts.includes('plugin:hello-dashboard'));
  t('E3 split header names the plugin', $('#splitToolName').textContent.includes('Ticker'));
  click($('#splitCloseBtn'));
  t('E4 closing the split returns to the plugin view', !$('#pluginView-ticker').classList.contains('hidden') && !$('#splitRoot').classList.contains('split-active'));

  // ------------------------------------------------------------- 6. SDK bridge
  const fw = tickerFrame.contentWindow;
  t('F0 iframe has a real contentWindow (jsdom)', !!fw);
  fw.PAGENT_PLUGIN_ID = 'ticker'; // jsdom cannot load /plugin-assets — real pages derive it from the URL
  fw.eval(sdkJs);
  t('F1 SDK injected into the plugin window', !!fw.PAgentPluginSDK && fw.PAgentPluginSDK.pluginId === 'ticker');

  const got = await fw.PAgentPluginSDK.getSettings();
  t('F2 SDK getSettings round-trips through the host', got && got.speed === 3);

  const saved = await fw.PAgentPluginSDK.saveSettings({ speed: 9 });
  t('F3 SDK saveSettings PUTs + returns merged', saved && saved.speed === 9 && calls.settingsPut.some((c) => c.id === 'ticker' && c.body.speed === 9));

  const manifested = await fw.PAgentPluginSDK.getManifest();
  t('F4 SDK getManifest returns the manifest', manifested && manifested.name === 'Ticker');

  const apiResp = await fw.PAgentPluginSDK.api('/api/plugins', {});
  t('F5 SDK api() proxies host fetches', apiResp && apiResp.ok === true && Array.isArray(apiResp.data.plugins));

  // The dashboard-health pattern that broke: api() resolves to {status, ok,
  // data} — fields must be read off .data, never off the wrapper.
  const health = await fw.PAgentPluginSDK.api('/api/plugins/ticker/health', {});
  t('F5b SDK api() unwraps .data for dashboard health', health && health.ok === true && health.data && health.data.upstreamConnected === true && health.data.clientCount === 1);

  const notifyP = fw.PAgentPluginSDK.notify('toasted!');
  await notifyP;
  t('F6 SDK notify shows the host toast', !!$('#pluginToast') && $('#pluginToast').classList.contains('show') && $('#pluginToast').textContent === 'toasted!');

  await fw.PAgentPluginSDK.openView('files');
  t('F7 SDK openView switches the main workspace', !$('#fileExplorerView').classList.contains('hidden') && $('#headerSub').textContent.includes('File Explorer'));

  // triggerAgent — a real chat turn through the app (completes; SSE mock)
  await fw.PAgentPluginSDK.triggerAgent('hello there');
  await waitFor(() => calls.chatPosts.length === 1);
  t('F8 SDK triggerAgent fills compose + sends the turn', $('#promptInput').value === '' && calls.chatPosts.length === 1 && calls.chatPosts[0].messages.some((mm) => mm.role === 'user' && mm.content === 'hello there'));
  await waitFor(() => $('#messages') && $('#messages').textContent.includes('Hi from the agent'));
  t('F9 agent reply streamed into the chat', $('#messages').textContent.includes('Hi from the agent'));

  // ------------------------------------------------------------- 7. settings modal
  await fw.PAgentPluginSDK.openView('plugins');
  await waitFor(() => $$('.plugin-card').length === 3);
  click($$('.plugin-card').find((c) => c.textContent.includes('Hello Dashboard')).querySelector('[data-plugin-action="settings"]'));
  await waitFor(() => !$('#pluginSettingsModal').classList.contains('hidden'));
  t('G1 settings modal opens with schema fields', $$('#pluginSettingsFields [data-sk]').length === 3 && JSON.stringify([...$$('#pluginSettingsFields [data-sk]')].map((f) => f.dataset.sk)) === JSON.stringify(['greeting', 'bling', 'color']));
  const greetingInput = $('#pluginSettingsFields [data-sk="greeting"]');
  const colorSelect = $('#pluginSettingsFields [data-sk="color"]');
  t('G2 fields pre-fill saved values', greetingInput.value === 'hi' && colorSelect.value === 'violet');
  greetingInput.value = 'hey there';
  colorSelect.value = 'amber';
  $('#pluginSettingsForm').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => $('#pluginSettingsModal').classList.contains('hidden'));
  t('G3 save closes modal + PUTs the patch', $("#pluginSettingsModal").classList.contains('hidden') && calls.settingsPut.some((c) => c.id === 'hello-dashboard' && c.body.greeting === 'hey there' && c.body.color === 'amber' && c.body.bling === true));

  const failed = results.filter((r) => r.startsWith('FAIL'));
  console.log(results.join('\n'));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('harness crashed:', e);
  process.exit(1);
});