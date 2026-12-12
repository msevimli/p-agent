#!/usr/bin/env node
/**
 * ui-webhooks-tab-check.cjs — jsdom harness for the sidebar Webhooks tab.
 *
 * Drives the REAL index.html + app.js against a stateful /api/webhooks mock:
 *  - clicking the Webhooks tool opens the view (active nav, header title,
 *    inbound/outbound/deliveries sections),
 *  - inbound + outbound cards render (trigger URL, event chips, delivery rows),
 *  - secrets are masked, Show calls /reveal, Copy/Rotate/Test/Toggle/Delete
 *    all hit the right endpoints,
 *  - the editor modal creates inbound + outbound webhooks (payloads verified),
 *    surfaces server-side validation errors, and shows the fresh secret once,
 *  - edit mode pre-fills and disables the kind selector.
 *
 * Run: NODE_PATH=/home/hermesai/.hermes/hermes-agent/node_modules \
 *        node scripts/ui-webhooks-tab-check.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const results = [];
const t = (name, cond, detail) => results.push(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' | ' + detail : ''}`);

const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:8888/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  if (!window.TextDecoder) { window.TextDecoder = global.TextDecoder; window.TextEncoder = global.TextEncoder; }
  if (!window.ReadableStream) window.ReadableStream = global.ReadableStream;
  if (!window.AbortController) window.AbortController = global.AbortController;
  if (!window.CSS || !window.CSS.escape) window.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&') };

  // ---- stateful mock store ------------------------------------------------
  let webhooks = [
    { id: 'wh_ci', name: 'CI Pipeline', description: 'GitHub Actions -> agent', slug: 'ci-pipe', enabled: true,
      actionType: 'prompt',
      promptTemplate: 'Handle {{event}} on {{context.repo}}', sessionTemplate: 'wh-{{context.repo}}',
      maxTokens: 2048, hasSecret: true, deliveryCount: 3, lastDeliveryAt: 1736000000000 },
    { id: 'wh_deploy', name: 'Deploy hook', description: '', slug: 'deploy', enabled: true,
      actionType: 'script', scriptPath: 'deploy/notify.py', scriptRunner: 'python3', scriptTimeoutMs: 30000,
      hasSecret: true, deliveryCount: 1, lastDeliveryAt: 1736000000500 },
    { id: 'owh_note', name: 'Notify server', description: '', url: 'https://notify.example/hook', enabled: true,
      events: ['task.completed', 'task.error'], hasSecret: true, deliveryCount: 7, lastDeliveryAt: 1736000001000 },
  ];
  let deliveries = [
    { id: 'd-1', webhookId: 'wh_ci', direction: 'in', status: 'success', event: 'task.completed',
      summary: 'Stubbed agent reply', sessionId: 'wh-acme', at: 1736000000000, durationMs: 1234 },
    { id: 'd-4', webhookId: 'wh_deploy', direction: 'in', status: 'success', event: 'deploy.finished',
      summary: 'deploy ok', detail: 'deploy ok\npushed to prod', exitCode: 0, runner: 'python3',
      at: 1736000000500, durationMs: 42, timedOut: false },
    { id: 'd-2', webhookId: 'owh_note', direction: 'out', status: 'success', event: 'task.completed',
      summary: 'HTTP 200', at: 1736000001000, durationMs: 88, httpStatus: 200 },
    { id: 'd-3', webhookId: 'owh_note', direction: 'out', status: 'error', event: 'task.error',
      summary: 'HTTP 500 after 3 attempts', at: 1736000002000, durationMs: 15400, httpStatus: 500, attempts: 3 },
  ];
  const posts = [];   // POST /api/webhooks bodies
  const puts = [];    // PUT /api/webhooks/:id bodies
  const deletes = []; // DELETE ids
  const actions = []; // other POST actions + ids
  const clearCalls = []; // DELETE /api/webhooks/deliveries
  const seq = { n: 0 };

  window.fetch = async (url, opts) => {
    const u = String(url);
    const req = opts || {};
    const json = (obj, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => obj });
    // ---- webhook endpoints --------------------------------------------------
    if (u.includes('/api/webhooks')) {
      const base = u.split('/api/webhooks')[1] || '';
      if (base === '' && (!req.method || req.method === 'GET')) {
        return json({ ok: true, inbound: webhooks.filter((w) => w.slug), outbound: webhooks.filter((w) => !w.slug),
          meta: { scriptsDir: '/home/hermesai/p-agent/workspaces/scripts', scriptTimeoutMs: 30000, skillTimeoutMs: 30000, runners: ['python3', 'node'], actionTypes: ['prompt', 'skill', 'script'] } });
      }
      if (base.split('?')[0] === '/deliveries') {
        const whId = new URLSearchParams(base.split('?')[1] || '').get('webhookId');
        if (req.method === 'DELETE') {
          clearCalls.push(whId || '');
          const before = deliveries.length;
          // Drop the matching rows only (all rows when no id), then recompute
          // the per-webhook counters like the backend does after a filtered clear.
          deliveries = deliveries.filter((d) => (whId ? d.webhookId !== whId : false));
          for (const w of webhooks) {
            const own = deliveries.filter((d) => d.webhookId === w.id);
            w.deliveryCount = own.length;
            w.lastDeliveryAt = own.length ? Math.max(...own.map((d) => d.at)) : null;
          }
          return json({ ok: true, cleared: before - deliveries.length });
        }
        const list = whId ? deliveries.filter((d) => d.webhookId === whId) : deliveries;
        return json({ ok: true, deliveries: list });
      }
      const m = base.match(/^\/([^/]+)(?:\/([a-z]+))?$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const action = m[2];
        const wh = webhooks.find((w) => w.id === id);
        if (req.method === 'DELETE') {
          deletes.push(id);
          webhooks = webhooks.filter((w) => w.id !== id);
          return json({ ok: true, deleted: true, id });
        }
        if (req.method === 'PUT') {
          const body = JSON.parse(req.body);
          puts.push(body);
          const target = webhooks.find((w) => w.id === id);
          if (target) Object.assign(target, body);
          return json({ ok: true, webhook: target });
        }
        // POST sub-actions
        if (action === 'toggle') {
          const body = JSON.parse(req.body);
          if (wh) wh.enabled = body.enabled;
          actions.push(`toggle:${id}:${body.enabled}`);
          return json({ ok: true, webhook: wh });
        }
        if (action === 'test') {
          actions.push(`test:${id}`);
          return json({ ok: true, started: true });
        }
        if (action === 'reveal') {
          actions.push(`reveal:${id}`);
          return json({ ok: true, secret: `whsec_revealed_${id}` });
        }
        if (action === 'rotate') {
          actions.push(`rotate:${id}`);
          return json({ ok: true, secret: `whsec_rotated_${id}` });
        }
      }
      // POST /api/webhooks (create)
      if (!req.method || req.method === 'POST') {
        const body = JSON.parse(req.body);
        posts.push(body);
        if (body.kind === 'outbound' && !body.url) {
          return json({ ok: false, errors: ['url is required'] }, 400);
        }
        if (body.kind === 'outbound' && (!body.events || !body.events.length)) {
          return json({ ok: false, errors: ['at least one event is required'] }, 400);
        }
        if (body.kind === 'inbound' && !body.name) {
          return json({ ok: false, errors: ['name is required'] }, 400);
        }
        seq.n += 1;
        const w = body.kind === 'inbound'
          ? { id: `wh_${seq.n}`, slug: body.slug || body.name.toLowerCase().replace(/\s+/g, '-'), enabled: true,
              promptTemplate: body.promptTemplate || '', sessionTemplate: body.sessionTemplate || '',
              maxTokens: body.maxTokens ?? 2048, hasSecret: true, deliveryCount: 0, lastDeliveryAt: null, ...body }
          : { id: `owh_${seq.n}`, enabled: true, events: body.events || [], hasSecret: true, deliveryCount: 0, lastDeliveryAt: null, ...body };
        webhooks.push(w);
        return json({ ok: true, webhook: { id: w.id, name: w.name, slug: w.slug }, secret: `whsec_new_${w.id}` }, 201);
      }
      return json({ ok: true });
    }
    // ---- boot/default endpoints -------------------------------------------------
    if (!req.method || req.method === 'GET') {
      if (u.includes('/api/sessions')) return json([]);
      if (u.includes('/api/fs/list')) return json({ ok: true, entries: [] });
      if (u.includes('/api/health')) return json({ server: { up: true, port: 8888 }, llama: { up: true }, contextWindow: 500000 });
      if (u.includes('/api/chat/state/')) return json({ ok: false, active: false }, 404);
      if (u.includes('/api/models/status')) return json({ ok: true, models: [], active: null });
      if (u.includes('/api/models')) return json({ models: [], cascade: null });
      if (u.includes('/api/skills')) return json({ skills: [] });
      if (u.includes('/api/automations')) return json({ automations: [], paused: false });
      if (u.includes('/api/system/prompt')) return json({ prompt: '' });
      if (u.includes('/api/system/metrics')) return json({ cpu: 0, ram: 0 });
      if (u.includes('/api/templates')) return json({ templates: [] });
      if (u.includes('/api/channels')) return json({ channels: [] });
      if (u.includes('/api/queue')) return json({ queue: [] });
      return json({ ok: true });
    }
    return json({ ok: true });
  };
  window.marked = { parse: (s) => String(s || ''), setOptions: () => {}, use: () => {} };
  window.confirm = () => true;
  dom.window.eval(appJs);
  await sleep(400); // boot settle

  const $ = (sel) => window.document.querySelector(sel);
  const $$ = (sel) => [...window.document.querySelectorAll(sel)];
  const visible = (el) => !!el && !el.classList.contains('hidden');
  const click = (el) => el && el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const change = (el) => el && el.dispatchEvent(new window.Event('change', { bubbles: true }));
  const submit = (el) => el && el.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  const type = (el, v) => { el.value = v; };

  // ---- 1) tab opening + rendering -------------------------------------------
  t('ui: Webhooks button exists in the Tools sidebar', !!$('#webhooksBtn'), '');
  click($('#webhooksBtn'));
  await sleep(400);
  t('ui: clicking Webhooks opens the view + active nav', visible($('#webhooksView')) && $('#webhooksBtn').classList.contains('active'), '');
  t('ui: header title is Webhooks', ($('#headerSub') && $('#headerSub').textContent) === 'Webhooks', $('#headerSub') && $('#headerSub').textContent);
  t('ui: three sections render', $$('#webhooksList .wh-section-title').length === 3, $$('#webhooksList .wh-section-title').length);
  t('ui: inbound card shows slug + trigger URL', ($('#webhooksInboundList').textContent || '').includes('ci-pipe') && ($('#webhooksInboundList').textContent || '').includes('/api/webhooks/ci-pipe'), '');
  t('ui: prompt template + session template cells render', ($('#webhooksInboundList').textContent || '').includes('Handle {{event}}') && ($('#webhooksInboundList').textContent || '').includes('wh-{{context.repo}}'), '');
  t('ui: outbound card shows URL + event chips', ($('#webhooksOutboundList').textContent || '').includes('notify.example') && $$('#webhooksOutboundList .wh-event-chip').map((c) => c.textContent).includes('task.error'), '');
  t('ui: delivery rows render with IN/OUT badges', $$('#webhooksDeliveriesList .wh-del-row').length === 4 && $$('#webhooksDeliveriesList .wh-del-in').length === 2 && $$('#webhooksDeliveriesList .wh-del-out').length === 2, `${$$('#webhooksDeliveriesList .wh-del-row').length}`);
  t('ui: delivery summary + sessionId visible', ($('#webhooksDeliveriesList').textContent || '').includes('wh-acme') && ($('#webhooksDeliveriesList').textContent || '').includes('3 attempts'), '');

  // ---- 1b) deliveries filter -----------------------------------------------------
  const filterSel = $('#webhooksDeliveriesFilter');
  t('dlv: filter select sits in the Recent deliveries header', !!filterSel && !!filterSel.closest('.wh-deliveries-head'), '');
  const filterOpts = [...(filterSel ? filterSel.options : [])].map((o) => o.value);
  t('dlv: filter lists every webhook (in + out groups)', filterOpts.join(',') === ',wh_ci,wh_deploy,owh_note', filterOpts.join(','));
  t('dlv: delivery rows carry the owning webhook chip', $$('#webhooksDeliveriesList .wh-del-chip').length === 4 && ($('#webhooksDeliveriesList').textContent || '').includes('CI Pipeline') && ($('#webhooksDeliveriesList').textContent || '').includes('Notify server'), `${$$('#webhooksDeliveriesList .wh-del-chip').length}`);
  filterSel.value = 'owh_note';
  change(filterSel);
  await sleep(400);
  t('dlv: selecting a webhook refetches with webhookId and keeps only its rows', $$('#webhooksDeliveriesList .wh-del-row').length === 2 && $$('#webhooksDeliveriesList .wh-del-out').length === 2, `${$$('#webhooksDeliveriesList .wh-del-row').length}`);
  t('dlv: filtered view hides other webhooks rows', !($('#webhooksDeliveriesList').textContent || '').includes('deploy ok'), '');
  filterSel.value = '';
  change(filterSel);
  await sleep(400);
  t('dlv: resetting the filter restores all rows', $$('#webhooksDeliveriesList .wh-del-row').length === 4, `${$$('#webhooksDeliveriesList .wh-del-row').length}`);

  // ---- 2) secret handling ------------------------------------------------------
  t('ui: secret masked by default', ($('#webhooksInboundList').textContent || '').includes('whsec_••••••'), '');
  const showBtn = $$('#webhooksInboundList [data-wh-show]')[0];
  t('ui: Show button present', !!showBtn, '');
  click(showBtn);
  await sleep(300);
  t('ui: Show calls /reveal and reveals the secret', actions.includes('reveal:wh_ci') && ($('#webhooksInboundList').textContent || '').includes('whsec_revealed_wh_ci'), JSON.stringify(actions));
  t('ui: Show toggles to Hide', ($$('#webhooksInboundList [data-wh-show]')[0] || {}).textContent === 'Hide', '');

  // ---- 3) rotate -----------------------------------------------------------------
  const rotateBtn = $$('#webhooksInboundList [data-wh-rotate]')[0];
  click(rotateBtn);
  await sleep(300);
  t('ui: Rotate calls /rotate and shows the new secret', actions.includes('rotate:wh_ci') && ($('#webhooksInboundList').textContent || '').includes('whsec_rotated_wh_ci'), '');

  // ---- 4) toggle -------------------------------------------------------------------
  const toggleIn = $('#webhooksInboundList [data-wh-toggle]');
  t('ui: toggle is checked while enabled', toggleIn.checked, '');
  click(toggleIn); // uncheck -> disable
  await sleep(400);
  t('ui: toggle calls /toggle with enabled:false', actions.some((a) => a === 'toggle:wh_ci:false'), JSON.stringify(actions));
  t('ui: card gains the disabled style after reload', !!$('#webhooksInboundList .wh-card.disabled'), '');

  // ---- 5) test ---------------------------------------------------------------------
  const testBtn = $('#webhooksInboundList [data-wh-test]');
  click(testBtn);
  await sleep(300);
  t('ui: Test calls /test', actions.some((a) => a === 'test:wh_ci'), '');

  // ---- 6) delete -------------------------------------------------------------------
  const delBtn = $('#webhooksInboundList [data-wh-del]');
  click(delBtn); // opens the inline confirm
  t('ui: delete opens confirm bar', !$('#webhooksInboundList [data-wh-confirm]').classList.contains('hidden'), '');
  click($('#webhooksInboundList [data-wh-confirm-del]'));
  await sleep(400);
  t('ui: confirmed delete calls DELETE and removes the card', deletes.includes('wh_ci') && !($('#webhooksInboundList').textContent || '').includes('CI Pipeline'), JSON.stringify(deletes));

  // ---- 7) create inbound via the modal ------------------------------------------------
  click($('#webhooksAddBtn'));
  await sleep(200);
  t('ui: Add opens the modal with inbound selected', visible($('#webhookModal')) && $('#whKindSelect').value === 'inbound' && !$('#whKindSelect').disabled, '');
  t('ui: inbound fields visible, outbound fields hidden', visible($('#whSlug').closest('[data-wh]')) && $('#whUrl').closest('[data-wh]').classList.contains('hidden'), '');
  type($('#whName'), 'Docker Deploy Hook');
  type($('#whSlug'), 'docker-deploy');
  type($('#whPromptTemplate'), 'Deploy {{context.env}} for {{context.repo}}');
  type($('#whSessionTemplate'), 'deploy-{{context.env}}');
  submit($('#webhookForm'));
  await sleep(400);
  t('ui: create posts the inbound payload', posts.length === 1 && posts[0].kind === 'inbound' && posts[0].slug === 'docker-deploy' && posts[0].promptTemplate.includes('{{context.env}}') && posts[0].maxTokens === 2048, JSON.stringify(posts[0]));
  t('ui: secret box shown once with the new secret', !$('#webhookModal').classList.contains('hidden') && !$('.wh-secret-created').classList.contains('hidden') && /whsec_new_wh_/.test($('#whCreatedSecret').textContent || ''), $('#whCreatedSecret').textContent);
  click($('#webhookModalClose'));
  await sleep(400);
  t('ui: closing the modal reloads and lists the new inbound', ($('#webhooksInboundList').textContent || '').includes('Docker Deploy Hook') && visible($('#webhookModal')) === false, '');

  // ---- 8) edit flow ----------------------------------------------------------------------
  const editBtn = $$('#webhooksInboundList [data-wh-edit]').find((b) =>
    b.closest('.wh-card') && b.closest('.wh-card').textContent.includes('Docker Deploy Hook'));
  t('ui: edit button present for the created webhook', !!editBtn, '');
  click(editBtn);
  await sleep(300);
  t('ui: edit pre-fills the form + locks the kind', $('#whName').value === 'Docker Deploy Hook' && $('#whKindSelect').disabled, '');
  type($('#whName'), 'Docker Deploy Hook v2');
  submit($('#webhookForm'));
  await sleep(400);
  t('ui: edit sends PUT with the payload', puts.length === 1 && puts[0].name === 'Docker Deploy Hook v2' && ($('#webhooksInboundList').textContent || '').includes('Docker Deploy Hook v2'), JSON.stringify(puts));

  // ---- 9) create outbound + validation error ------------------------------------------------
  click($('#webhooksAddBtn'));
  await sleep(200);
  $('#whKindSelect').value = 'outbound';
  change($('#whKindSelect'));
  t('ui: kind switch shows outbound fields', visible($('#whUrl').closest('[data-wh]')) && $('#whSlug').closest('[data-wh]').classList.contains('hidden'), '');
  type($('#whName'), 'Slack notifier');
  submit($('#webhookForm')); // no URL -> server-side error
  await sleep(300);
  t('ui: validation error surfaces in the modal', !$('#webhookFormError').classList.contains('hidden') && ($('#webhookFormError').textContent || '').includes('url'), $('#webhookFormError').textContent);
  type($('#whUrl'), 'https://hooks.slack.example/abc');
  submit($('#webhookForm'));
  await sleep(400);
  // The failed attempt (no URL) was also logged, so the successful create is
  // the LAST post.
  const outPost = posts[posts.length - 1];
  t('ui: create posts the outbound payload with checked events', posts.length === 3 && outPost.kind === 'outbound' && outPost.url.includes('hooks.slack') && outPost.events.length === 1 && outPost.events[0] === 'task.completed', JSON.stringify(outPost));
  click($('#webhookModalClose')); // dismiss the secret box -> list refreshes
  await sleep(400);
  t('ui: outbound card rendered with event chips', ($('#webhooksOutboundList').textContent || '').includes('Slack notifier'), '');

  // ---- 10) script/skill action modes ----------------------------------------------
  const inboundText = () => $('#webhooksInboundList').textContent || '';
  t('mode: script card shows action cell + badge', inboundText().includes('deploy/notify.py') && inboundText().includes('inbound · script') && inboundText().includes('python3 · 30000ms'), inboundText().slice(0, 200));
  t('mode: script delivery shows exit code + runner', ($('#webhooksDeliveriesList').textContent || '').includes('exit 0') && ($('#webhooksDeliveriesList').textContent || '').includes('· python3'), '');
  t('mode: script delivery output expandable', !!$('#webhooksDeliveriesList details.wh-del-detail pre') && ($('#webhooksDeliveriesList details.wh-del-detail pre').textContent || '').includes('pushed to prod'), '');

  // create script webhook via the modal
  click($('#webhooksAddBtn'));
  await sleep(200);
  $('#whActionType').value = 'script';
  change($('#whActionType'));
  t('mode: script fields visible, prompt fields hidden', visible($('#whScriptPath').closest('[data-wh]')) && $('#whPromptTemplate').closest('[data-wh]').classList.contains('hidden'), '');
  t('mode: scripts dir hint filled from meta', ($('#whScriptsDirHint').textContent || '').includes('workspaces/scripts'), $('#whScriptsDirHint').textContent);
  type($('#whName'), 'Nightly cleanup');
  type($('#whScriptPath'), 'cleanup.py');
  $('#whScriptRunner').value = 'node';
  change($('#whScriptRunner'));
  type($('#whScriptTimeoutMs'), '15000');
  submit($('#webhookForm'));
  await sleep(400);
  const scriptPost = posts[posts.length - 1];
  t('mode: create posts script payload', posts.length === 4 && scriptPost.actionType === 'script' && scriptPost.scriptPath === 'cleanup.py' && scriptPost.scriptRunner === 'node' && scriptPost.scriptTimeoutMs === 15000, JSON.stringify(scriptPost));
  click($('#webhookModalClose'));
  await sleep(400);

  // skill mode via the modal
  click($('#webhooksAddBtn'));
  await sleep(200);
  $('#whActionType').value = 'skill';
  change($('#whActionType'));
  t('mode: skill field visible', visible($('#whSkill').closest('[data-wh]')) && $('#whScriptPath').closest('[data-wh]').classList.contains('hidden'), '');
  type($('#whName'), 'Notify skill');
  type($('#whSkill'), 'notify-slack');
  submit($('#webhookForm'));
  await sleep(400);
  const skillPost = posts[posts.length - 1];
  t('mode: create posts skill payload', posts.length === 5 && skillPost.actionType === 'skill' && skillPost.skill === 'notify-slack', JSON.stringify(skillPost));
  click($('#webhookModalClose'));
  await sleep(400);

  // edit prefill of the seeded script webhook
  const deployEdit = $$('#webhooksInboundList [data-wh-edit]').find((b) => b.getAttribute('data-wh-edit') === 'wh_deploy');
  t('mode: deploy card has an edit button', !!deployEdit, '');
  click(deployEdit);
  await sleep(300);
  t('mode: edit pre-fills script mode fields', $('#whActionType').value === 'script' && $('#whScriptPath').value === 'deploy/notify.py' && $('#whScriptRunner').value === 'python3', `${$('#whActionType').value} / ${$('#whScriptPath').value}`);
  click($('#webhookModalClose'));
  await sleep(200);

  // ---- 11) split-pane tool switcher includes Webhooks -----------------------------
  t('split: switcher has a Webhooks option', !!$('#splitToolSwitcher option[value="webhooks"]'), '');
  // Close any leftover popovers, then enter split mode and switch the tool pane.
  click($('#splitToggleBtn'));
  await sleep(300);
  t('split: split mode active', !$('#toolPane').classList.contains('hidden'), '');
  $('#splitToolSwitcher').value = 'webhooks';
  $('#splitToolSwitcher').dispatchEvent(new window.Event('change', { bubbles: true }));
  await sleep(400);
  t('split: selecting Webhooks shows the view in the pane', !$('#webhooksView').classList.contains('hidden') && $('#splitToolSwitcher').value === 'webhooks', '');
  t('split: webhook data loads into the pane', ($('#webhooksInboundList').textContent || '').includes('Docker Deploy Hook v2'), ($('#webhooksInboundList').textContent || '').slice(0, 80));
  t('split: header shows the combined title', ($('#headerSub').textContent || '').includes('Webhooks'), $('#headerSub').textContent);
  click($('#splitToggleBtn')); // back to single pane (pre-split view was webhooks)
  await sleep(200);
  t('split: split closes cleanly', !$('#splitRoot').classList.contains('split-active') && !$('#splitToggleBtn').classList.contains('active') && $('#splitDivider').classList.contains('hidden') && !$('#webhooksView').classList.contains('hidden'), '');

  // ---- 12) Clear deliveries (filtered scope + full) -------------------------
  const clearBtn = $('#webhooksClearDeliveries');
  t('clear: button sits in the Recent deliveries header', !!clearBtn && !!clearBtn.closest('.wh-deliveries-head'), '');
  t('clear: enabled while deliveries exist', !!clearBtn && !clearBtn.disabled, `disabled=${clearBtn && clearBtn.disabled}`);
  const clearFilter = $('#webhooksDeliveriesFilter');
  clearFilter.value = 'owh_note';
  change(clearFilter);
  await sleep(400);
  t('clear: filter active before the scoped clear', $$('#webhooksDeliveriesList .wh-del-row').length === 2, `${$$('#webhooksDeliveriesList .wh-del-row').length}`);
  const confirmMsgs = [];
  window.confirm = (m) => { confirmMsgs.push(String(m)); return false; };
  click(clearBtn); // cancelled confirmation -> nothing happens
  await sleep(300);
  t('clear: cancel keeps the log + sends no request', clearCalls.length === 0 && $$('#webhooksDeliveriesList .wh-del-row').length === 2, `clearCalls=${clearCalls.length}`);
  t('clear: confirm warning names the scope + webhooks stay untouched', confirmMsgs.length === 1 && confirmMsgs[0].includes('selected filter') && confirmMsgs[0].includes('untouched'), JSON.stringify(confirmMsgs));
  window.confirm = () => true;
  click(clearBtn);
  await sleep(500);
  t('clear: scoped DELETE sends webhookId', clearCalls.length === 1 && clearCalls[0] === 'owh_note', JSON.stringify(clearCalls));
  t('clear: filtered view empties after the scoped clear', $$('#webhooksDeliveriesList .wh-del-row').length === 0 && !($('#webhooksDeliveriesList').textContent || '').includes('Notify server'), `${$$('#webhooksDeliveriesList .wh-del-row').length}`);
  t('clear: scoped clear zeroes only the affected card counter', ($('#webhooksOutboundList').textContent || '').includes('Notify server') && ($('#webhooksOutboundList').textContent || '').includes('0 · last —'), '');
  t('clear: other webhooks counters untouched by the scoped clear', ($('#webhooksInboundList [data-wh-id="wh_deploy"]').textContent || '').includes('1 · last'), ($('#webhooksInboundList [data-wh-id="wh_deploy"]').textContent || '').slice(0, 80));
  clearFilter.value = '';
  change(clearFilter);
  await sleep(400);
  t('clear: unfiltered view shows the remaining rows', $$('#webhooksDeliveriesList .wh-del-row').length === 2, `${$$('#webhooksDeliveriesList .wh-del-row').length}`);
  click(clearBtn);
  await sleep(500);
  t('clear: full DELETE /api/webhooks/deliveries called', clearCalls.length === 2 && clearCalls[1] === '', JSON.stringify(clearCalls));
  t('clear: list empties immediately', $$('#webhooksDeliveriesList .wh-del-row').length === 0 && ($('#webhooksDeliveriesList').textContent || '').includes('No deliveries yet'), '');
  t('clear: button disables when the list is empty', $('#webhooksClearDeliveries').disabled, '');
  t('clear: cards show zeroed delivery counters', ($('#webhooksInboundList').textContent || '').includes('0 · last —'), ($('#webhooksInboundList').textContent || '').slice(0, 120));
  t('clear: webhook definitions untouched', webhooks.length === 6 && webhooks.some((w) => w.id === 'owh_note') && webhooks[0].id !== 'wh_ci', `len=${webhooks.length}`);
  t('clear: no webhook DELETE issued by the clear flow', deletes.length === 1 && deletes[0] === 'wh_ci', JSON.stringify(deletes));

  // ---- summary ---------------------------------------------------------------------------
  const pass = results.filter((r) => r.startsWith('PASS')).length;
  const fail = results.filter((r) => r.startsWith('FAIL')).length;
  console.log('\n' + results.join('\n'));
  console.log(`\n${fail === 0 ? 'ALL' : ''} ${pass + fail} UI CHECKS — ${pass} PASS / ${fail} FAIL`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((err) => {
  console.error('HARNESS CRASH:', err && err.stack || err);
  process.exit(2);
});