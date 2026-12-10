/**
 * Webhook support — full-stack tests (manager, verification, mapping,
 * async dispatch, outbound notifications, routes).
 *
 * HERMETIC: redirects the webhook state file, the .env (secrets), and the
 * work root into a throwaway scratch dir BEFORE requiring anything, and
 * backs up + restores the REAL data/sessions.json (the session store has no
 * env override — webhook dispatches append sessions there). A local HTTP
 * server captures outbound deliveries (retries, signatures, timeouts are
 * exercised against real HTTP). The agent loop is stubbed via
 * webhookManager.dispatchToAgent — no model server is contacted.
 *
 * Run: node workspaces/scripts/webhook-tests.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-tests-'));
process.env.PLIFE_WORK_ROOT = SCRATCH;
process.env.PLIFE_DOTENV_FILE = path.join(SCRATCH, '.env');
process.env.SESSIONS_FILE = path.join(SCRATCH, 'sessions.json');
process.env.WEBHOOKS_STATE_FILE = path.join(SCRATCH, 'webhooks-state.json');
process.env.WEBHOOK_OUT_TIMEOUT_MS = '1500';
process.env.WEBHOOK_OUT_RETRIES = '3';
process.env.WEBHOOK_PROMPT_MAX_CHARS = '2000';
process.env.WEBHOOK_SCRIPTS_DIR = path.join(SCRATCH, 'wh-scripts');

const ROOT = path.resolve(__dirname, '..', '..');
const express = require(path.join(ROOT, 'node_modules', 'express'));

const manager = require(path.join(ROOT, 'services', 'webhookManager'));
const sessionStore = require(path.join(ROOT, 'services', 'sessionStore'));

const results = [];
const t = (name, pass, info) => {
  results.push(`${pass ? 'PASS' : 'FAIL'} ${name}${info ? ' | ' + String(info) : ''}`);
};

const SESSIONS_FILE = sessionStore.file;

// ------------------------------------------------------------------ helpers

// ------------------------------------------------------------------ helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hmac(secret, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

/** Poll the delivery log until a delivery leaves 'accepted' or timeout. */
async function waitDelivery(id, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const d = manager.listDeliveries().find((x) => x.id === id);
    if (d && d.status !== 'accepted') return d;
    await sleep(40);
  }
  return manager.listDeliveries().find((x) => x.id === id) || null;
}

/** Count deliveries for a webhook with a status. */
function countOf(webhookId, status) {
  return manager.listDeliveries({ webhookId }).filter((d) => d.status === status).length;
}

(async () => {
  const origDispatch = manager.dispatchToAgent;
  const agentCalls = [];
  manager.dispatchToAgent = async (opts) => {
    agentCalls.push(opts);
    return { text: 'Stubbed agent reply OK', statuses: ['tool step'] };
  };

  // Local capture server for outbound deliveries. Each webhook gets its own
  // path (/hook/<tag>) so in-flight async deliveries from one test can never
  // pollute another test's assertions — outbound fan-out is genuinely async.
  const received = [];
  const server = require('http').createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({ url: req.url, method: req.method, headers: req.headers, body, raw: Buffer.concat(chunks) });
      const fails = server._failsByPath || {};
      const n = (fails[req.url] = (fails[req.url] || 0) + 1);
      if (server._mode === 'fail-twice' && n <= 2) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'retry me' }));
      }
      if (server._mode === 'always-fail') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'nope' }));
      }
      if (server._mode === 'never-respond') return; // hang forever (timeout test)
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const capBase = `http://127.0.0.1:${server.address().port}`;
  const capUrl = (mode, tag) => {
    server._mode = mode || 'ok';
    server._failsByPath = {};
    return `${capBase}/hook/${tag}`;
  };
  /** Requests captured for one receiver path. */
  const byTag = (tag) => received.filter((r) => r.url.endsWith('/' + tag));
  /** Wait for the async outbound fan-out to settle. */
  const flushOut = (ms) => sleep(ms || 500);

  try {
    // ================================================================= SECTION A
    // A1. inbound CRUD + secrets
    const c1 = manager.createInbound({ name: 'CI Pipeline', slug: 'ci-pipe', description: 'repo events', promptTemplate: 'Handle {{event}} from {{context.repo}}' });
    t('A1 create inbound: ok, slug + secret', c1.ok && c1.webhook.slug === 'ci-pipe' && /^whsec_/.test(c1.secret || ''), JSON.stringify(c1.ok ? c1.webhook : c1.errors));
    t('A2 secret persisted to .env (not state)', fs.existsSync(path.join(SCRATCH, '.env')) && fs.readFileSync(path.join(SCRATCH, '.env'), 'utf8').includes('WEBHOOK_SECRET_CI_PIPE=' + c1.secret) && !fs.readFileSync(manager.STATE_FILE, 'utf8').includes(c1.secret), '');
    t('A3 public shape: hasSecret + no secret leakage', c1.webhook.hasSecret === true && !('secret' in c1.webhook), JSON.stringify(c1.webhook));
    t('A4 duplicate slug rejected', !manager.createInbound({ name: 'X', slug: 'ci-pipe' }).ok, JSON.stringify(manager.createInbound({ name: 'X', slug: 'ci-pipe' }).errors));
    t('A5 bad slug rejected', !manager.createInbound({ name: 'X', slug: 'bad slug!' }).ok, '');
    t('A6 name required', !manager.createInbound({ slug: 'noname' }).ok, '');
    t('A7 reserved slug rejected', !manager.createInbound({ name: 'X', slug: 'deliveries' }).ok, '');

    const u1 = manager.updateInbound('ci-pipe', { name: 'CI Pipeline v2' });
    t('A8 update: fields change, enable flag untouched', u1.ok && u1.webhook.name === 'CI Pipeline v2' && u1.webhook.enabled === true, JSON.stringify(u1.webhook));
    const dis1 = manager.setInboundEnabled('ci-pipe', false);
    const dis2 = manager.setInboundEnabled('ci-pipe', true);
    t('A9 enable/disable round-trips', dis1.ok && dis1.webhook.enabled === false && dis2.ok && dis2.webhook.enabled === true, '');
    t('A10 slug immutable on update', manager.get('ci-pipe').webhook.slug === 'ci-pipe', '');

    const rot = manager.rotateInboundSecret('ci-pipe');
    t('A11 rotate: new secret differs + persisted', rot.ok && rot.secret !== c1.secret && process.env[manager.inboundSecretVar('ci-pipe')] === rot.secret, '');

    const cNoSlug = manager.createInbound({ name: 'Auto Slug Webhook' });
    t('A12 slug derived from name', cNoSlug.ok && cNoSlug.webhook.slug === 'auto-slug-webhook', cNoSlug.ok ? cNoSlug.webhook.slug : JSON.stringify(cNoSlug.errors));

    // ================================================================= SECTION B
    // B1. verification: HMAC
    const body1 = JSON.stringify({ event: 'push', message: 'hello world' });
    const envIn = (k) => process.env[manager.inboundSecretVar('ci-pipe')];
    const sec = envIn('ci-pipe');
    const okReq = manager.verifyRequest('ci-pipe', Buffer.from(body1), { 'x-pagent-signature': hmac(sec, body1) });
    t('B1 correct HMAC accepted', okReq.ok, JSON.stringify(okReq));
    t('B2 wrong signature -> 401', manager.verifyRequest('ci-pipe', Buffer.from(body1), { 'x-pagent-signature': hmac('wrong', body1) }).status === 401, '');
    t('B3 missing signature -> 401', manager.verifyRequest('ci-pipe', Buffer.from(body1), {}).status === 401, '');
    t('B4 malformed signature header -> 401', manager.verifyRequest('ci-pipe', Buffer.from(body1), { 'x-pagent-signature': 'sha1=deadbeef' }).status === 401, '');
    t('B5 signature covers exact bytes (trailing space breaks it)', manager.verifyRequest('ci-pipe', Buffer.from(body1 + ' '), { 'x-pagent-signature': hmac(sec, body1) }).status === 401, '');
    t('B6 Authorization Bearer accepted', manager.verifyRequest('ci-pipe', Buffer.from(body1), { authorization: 'Bearer ' + sec }).ok, '');
    t('B7 wrong bearer -> 401', manager.verifyRequest('ci-pipe', Buffer.from(body1), { authorization: 'Bearer nope' }).status === 401, '');
    t('B8 X-PAgent-Token accepted', manager.verifyRequest('ci-pipe', Buffer.from(body1), { 'x-pagent-token': sec }).ok, '');
    manager.setInboundEnabled('ci-pipe', false);
    t('B9 disabled webhook -> 403', manager.verifyRequest('ci-pipe', Buffer.from(body1), { 'x-pagent-signature': hmac(sec, body1) }).status === 403, '');
    manager.setInboundEnabled('ci-pipe', true);
    t('B10 unknown slug -> 404', manager.verifyRequest('nope', Buffer.from(body1), { 'x-pagent-signature': hmac(sec, body1) }).status === 404, '');
    const envVar = manager.inboundSecretVar('ci-pipe');
    const saved = process.env[envVar];
    delete process.env[envVar];
    t('B11 no secret configured -> 401', manager.verifyRequest('ci-pipe', Buffer.from(body1), { 'x-pagent-signature': hmac('x', body1) }).status === 401, '');
    process.env[envVar] = saved;
    t('B12 constant-time compare is length-independent (safeEqual)', manager.safeEqual('a', 'b') === false && manager.safeEqual('a', 'a') === true && manager.safeEqual('a', 'bbbb') === false, '');

    // ================================================================= SECTION C
    // C1. payload mapping
    const payload = { event: 'issue.opened', message: 'Fix the bug', context: { repo: 'acme/app', actor: 'alice' }, extra: [1, 2, 3] };
    t('C1 template: nested + array + raw', manager.fillTemplate('{{event}} / {{context.repo}} / {{context.actor}} / {{missing}} / {{extra}}', payload) === 'issue.opened / acme/app / alice /  / 1, 2, 3', manager.fillTemplate('{{event}}', payload));
    t('C2 template: {{raw}} is the whole JSON', JSON.parse(manager.fillTemplate('{{raw}}', payload)).event === 'issue.opened', '');
    const p1 = manager.buildPrompt({}, payload);
    t('C3 default mapping: message + Event + Context', p1.includes('Fix the bug') && p1.includes('Event: issue.opened') && p1.includes('"actor":"alice"'), p1);
    const p2 = manager.buildPrompt({ promptTemplate: 'Repo {{context.repo}}: {{message}}' }, payload);
    t('C4 promptTemplate override wins', p2 === 'Repo acme/app: Fix the bug', p2);
    t('C5 empty payload fallback', manager.buildPrompt({}, {}).includes('empty payload'), manager.buildPrompt({}, {}));
    const p6 = manager.buildPrompt({ promptTemplate: '{{message}}' }, { message: '' });
    t('C6 blank template result falls back to structured mapping', p6.includes('"message"'), p6);

    const s1 = manager.resolveSessionId({ slug: 'ci-pipe' }, payload);
    const s2 = manager.resolveSessionId({ slug: 'ci-pipe' }, payload);
    const s3 = manager.resolveSessionId({ slug: 'ci-pipe', sessionTemplate: 'wh-{{context.repo}}' }, payload);
    const s4 = manager.resolveSessionId({ slug: 'ci-pipe', sessionTemplate: 'wh-{{context.repo}}' }, payload);
    t('C7 per-event session default (unique ids)', s1 !== s2 && /^wh-ci-pipe-/.test(s1), `${s1} vs ${s2}`);
    t('C8 sessionTemplate: templated shared id', s3 === s4 && s3 === 'wh-acme/app', s3);
    const s5 = manager.resolveSessionId({ slug: 'ci-pipe', sessionTemplate: 'fixed-session' }, payload);
    t('C9 sessionTemplate: literal id', s5 === 'fixed-session', s5);

    // ================================================================= SECTION D
    // D1. inbound dispatch (agent stubbed)
    const d1 = manager.dispatchInbound('ci-pipe', payload, { event: 'issue.opened' });
    t('D1 dispatch accepts immediately (202 semantics)', d1.ok && d1.accepted === true && !!d1.deliveryId, JSON.stringify(d1));
    const log1 = manager.listDeliveries().find((x) => x.id === d1.deliveryId);
    t('D2 accepted delivery logged with session id', log1 && log1.status === 'accepted' && log1.sessionId === d1.sessionId && log1.webhookId === 'ci-pipe' && log1.direction === 'in', JSON.stringify(log1));
    const fin1 = await waitDelivery(d1.deliveryId);
    t('D3 delivery completes: success + summary + duration', fin1 && fin1.status === 'success' && fin1.summary.includes('Stubbed agent reply') && fin1.durationMs != null, JSON.stringify(fin1));
    t('D4 agent got history + prompt + bounded generation', agentCalls.some((c) => c.messages.some((m) => m.content.includes('Handle issue.opened from acme/app'))) && agentCalls[0].generation.max_tokens === 2048, JSON.stringify(agentCalls[0] && agentCalls[0].generation));
    const sess1 = sessionStore.load().find((s) => s.id === d1.sessionId);
    t('D5 session persisted (user + assistant messages)', sess1 && sess1.messages.length >= 2 && sess1.messages[0].role === 'user' && sess1.messages.some((m) => m.role === 'assistant' && m.content.includes('Stubbed agent reply')), sess1 && sess1.id);

    const d2 = manager.dispatchInbound('ci-pipe', { event: 'x', message: 'second' }, {});
    const sessA = d1.sessionId;
    const sessB = d2.sessionId;
    await waitDelivery(d2.deliveryId);
    t('D6 per-event default: second delivery gets its own session', sessA !== sessB, `${sessA} / ${sessB}`);

    const sharedWh = manager.createInbound({ name: 'Shared', slug: 'shared-wh', sessionTemplate: 'shared-wh-session' });
    t('D7 shared webhook created', sharedWh.ok, '');
    const d3 = manager.dispatchInbound('shared-wh', { message: 'one' }, {});
    await waitDelivery(d3.deliveryId);
    const d4 = manager.dispatchInbound('shared-wh', { message: 'two' }, {});
    await waitDelivery(d4.deliveryId);
    const shared = sessionStore.load().find((s) => s.id === 'shared-wh-session');
    t('D8 shared session accumulates history across deliveries', shared && shared.messages.length === 4 && shared.messages[2].content === 'two', shared && shared.messages.length);
    t('D9 second delivery replays prior turns (history > 1)', agentCalls.some((c) => c.messages.some((m) => m.content === 'two') && c.messages.length >= 3), JSON.stringify((agentCalls.find((c) => c.messages.some((m) => m.content === 'two')) || { messages: [] }).messages.map((m) => m.content)));

    // D10. agent failure -> error delivery + outbound task.error event
    const errWh = manager.createInbound({ name: 'Fails', slug: 'fails-wh', sessionTemplate: 'fails-wh-session' });
    const errOut = manager.createOutbound({ name: 'Err sink', url: capUrl('ok', 'errsink'), events: ['task.error'] });
    t('D10 error sink created', errOut.ok, JSON.stringify(errOut.errors));
    const origD = manager.dispatchToAgent;
    manager.dispatchToAgent = async () => { throw new Error('model exploded'); };
    const d5 = manager.dispatchInbound('fails-wh', { message: 'boom' }, {});
    const fin5 = await waitDelivery(d5.deliveryId);
    t('D11 agent error -> delivery status error + summary', fin5 && fin5.status === 'error' && fin5.summary.includes('model exploded'), JSON.stringify(fin5));
    await flushOut(400); // let the outbound fan-out land
    t('D12 task.error emitted to subscribed outbound', byTag('errsink').length === 1 && byTag('errsink')[0].headers['x-pagent-event'] === 'task.error' && byTag('errsink')[0].body.includes('model exploded'), JSON.stringify(received.map((r) => r.headers['x-pagent-event'])));
    manager.dispatchToAgent = async () => ({ text: '   ' });
    const d6 = manager.dispatchInbound('fails-wh', { message: 'empty' }, {});
    const fin6 = await waitDelivery(d6.deliveryId);
    t('D13 empty agent answer -> error delivery', fin6 && fin6.status === 'error' && fin6.summary.includes('empty response'), JSON.stringify(fin6));
    manager.dispatchToAgent = origD;
    await flushOut(600); // let D12/D13's task.error fan-out land before E resets the capture

    const dDisabled = manager.dispatchInbound('fails-wh', { message: 'x' }, {});
    manager.setInboundEnabled('fails-wh', false);
    const dDisabled2 = manager.dispatchInbound('fails-wh', { message: 'x' }, {});
    manager.setInboundEnabled('fails-wh', true);
    t('D14 disabled webhook dispatch rejected', dDisabled.ok === true && dDisabled2.ok === false && dDisabled2.status === 403, JSON.stringify(dDisabled2));

    // ================================================================= SECTION E
    // E1. outbound CRUD + validations
    const e1 = manager.createOutbound({ name: 'Notifier', url: capUrl('ok', 'notifier'), events: ['task.completed'] });
    t('E1 outbound create: id + secret', e1.ok && e1.webhook.id.startsWith('owh-') && /^whsec_/.test(e1.secret || ''), JSON.stringify(e1.webhook));
    t('E2 outbound secret in .env only', fs.readFileSync(path.join(SCRATCH, '.env'), 'utf8').includes('WEBHOOK_OUT_SECRET_' + e1.webhook.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')) && !fs.readFileSync(manager.STATE_FILE, 'utf8').includes(e1.secret), '');
    t('E3 bad url rejected', !manager.createOutbound({ name: 'X', url: 'ftp://x', events: ['task.completed'] }).ok, '');
    t('E4 unknown event rejected', !manager.createOutbound({ name: 'X', url: capUrl('ok', 'bad'), events: ['task.wat'] }).ok, '');
    t('E5 no events rejected', !manager.createOutbound({ name: 'X', url: capUrl('ok', 'bad') }).ok, '');

    // E6. real delivery + signature
    const emitted1 = manager.emitOutbound('task.completed', { sessionId: 's-1', result: { summary: 'done' } });
    await flushOut(400);
    t('E6 fan-out count = 1', emitted1 === 1, String(emitted1));
    const cap1 = byTag('notifier')[0];
    t('E7 delivered POST with event header', cap1 && cap1.method === 'POST' && cap1.headers['x-pagent-event'] === 'task.completed', JSON.stringify(cap1 && cap1.headers));
    const outSec = process.env[manager.outboundSecretVar(e1.webhook.id)];
    const expectSig = 'sha256=' + crypto.createHmac('sha256', outSec).update(cap1.raw).digest('hex');
    t('E8 payload signed with the outbound secret', cap1 && cap1.headers['x-pagent-signature'] === expectSig, cap1 && cap1.headers['x-pagent-signature']);
    const parsed = JSON.parse(cap1.body);
    t('E9 payload shape: event/webhook/delivery/data', parsed.event === 'task.completed' && parsed.webhook.id === e1.webhook.id && parsed.delivery.id && parsed.data.sessionId === 's-1', cap1.body);
    const outD = manager.listDeliveries({ webhookId: e1.webhook.id })[0];
    t('E10 outbound delivery logged success', outD && outD.status === 'success' && outD.httpStatus === 200 && outD.direction === 'out', JSON.stringify(outD));

    // E11. event filter: notifier (task.completed only) must NOT receive
    // task.error; the task.error sink MUST (fan-out still works).
    const notifBefore = byTag('notifier').length;
    const errBefore = byTag('errsink').length;
    manager.emitOutbound('task.error', {});
    await flushOut(300);
    t('E11 event filter: unsubscribed webhook skipped, subscribed one called', byTag('notifier').length === notifBefore && byTag('errsink').length === errBefore + 1, `${byTag('notifier').length}/${byTag('errsink').length}`);

    // E12. retries (500, 500, 200)
    const retryWh = manager.createOutbound({ name: 'Retry', url: capUrl('fail-twice', 'retry'), events: ['task.completed'] });
    manager.emitOutbound('task.completed', {});
    await waitDelivery(manager.listDeliveries({ webhookId: retryWh.webhook.id })[0].id, 8000);
    const retryDel = manager.listDeliveries({ webhookId: retryWh.webhook.id })[0];
    t('E12 500->500->200 succeeds with 3 attempts', retryDel && retryDel.status === 'success' && retryDel.attempts === 3, JSON.stringify(retryDel));
    t('E13 exactly 3 HTTP requests hit the receiver', byTag('retry').length === 3, String(byTag('retry').length));

    // E14. give up after retries
    const failWh = manager.createOutbound({ name: 'Fail', url: capUrl('always-fail', 'fail'), events: ['task.completed'] });
    manager.emitOutbound('task.completed', {});
    await waitDelivery(manager.listDeliveries({ webhookId: failWh.webhook.id })[0].id, 12000);
    const failDel = manager.listDeliveries({ webhookId: failWh.webhook.id })[0];
    t('E14 gives up -> error + attempts + httpStatus recorded', failDel && failDel.status === 'error' && failDel.attempts === 3 && failDel.httpStatus === 500 && failDel.summary.includes('HTTP 500'), JSON.stringify(failDel));

    // E15. timeout
    const hung = manager.createOutbound({ name: 'Hung', url: capUrl('never-respond', 'hung'), events: ['task.completed'] });
    manager.emitOutbound('task.completed', {});
    const hungDel = await waitDelivery(manager.listDeliveries({ webhookId: hung.webhook.id })[0].id, 12000);
    t('E15 receiver hang -> timeout error, no crash', hungDel && hungDel.status === 'error' && hungDel.summary.includes('timed out'), JSON.stringify(hungDel));

    // E16. dead URL (connection refused)
    const dead = manager.createOutbound({ name: 'Dead', url: 'http://127.0.0.1:1/hook', events: ['task.completed'] });
    const deadCountBefore = manager.listDeliveries({ webhookId: dead.webhook.id }).length;
    manager.emitOutbound('task.completed', {});
    let dl;
    for (let i = 0; i < 100; i++) { // 10s budget (3 attempts + 1s/5s backoff)
      dl = manager.listDeliveries({ webhookId: dead.webhook.id })[0];
      if (dl && dl.status !== 'accepted') break;
      await sleep(100);
    }
    t('E16 refused connection -> error delivery, pipeline alive', dl && dl.status === 'error' && deadCountBefore === 0, JSON.stringify(dl));

    // E17. disabled outbound not called + remove cleans env
    const notifCountBefore = byTag('notifier').length;
    const dlCountBefore = manager.listDeliveries({ webhookId: e1.webhook.id }).length;
    manager.setOutboundEnabled(e1.webhook.id, false);
    manager.emitOutbound('task.completed', {});
    await flushOut(300);
    t('E17 disabled outbound skipped', byTag('notifier').length === notifCountBefore && manager.listDeliveries({ webhookId: e1.webhook.id }).length === dlCountBefore, `${byTag('notifier').length} vs ${notifCountBefore}`);
    manager.setOutboundEnabled(e1.webhook.id, true);
    const delOut = manager.removeOutbound(e1.webhook.id);
    t('E18 outbound delete cleans its env secret', delOut.ok && !process.env[manager.outboundSecretVar(e1.webhook.id)], JSON.stringify(delOut));

    const testOut = manager.createOutbound({ name: 'Test sink', url: capUrl('ok', 'testsink'), events: ['test.ping'] });
    const to = await manager.testOutbound(testOut.webhook.id);
    await flushOut(300);
    t('E19 outbound test sends test.ping through the real pipeline', to.ok && byTag('testsink').length === 1 && byTag('testsink')[0].headers['x-pagent-event'] === 'test.ping', JSON.stringify(to) + ' ' + JSON.stringify(byTag('testsink').map((r) => r.headers['x-pagent-event'])));

    // ================================================================= SECTION G
    // G. script + skill action modes (sandboxed subprocess execution)
    const gScripts = manager.SCRIPTS_DIR;
    fs.mkdirSync(gScripts, { recursive: true });
    fs.writeFileSync(path.join(gScripts, 'echo.py'),
      'import sys, json, os\np = json.load(sys.stdin)\nprint("echo:", p["message"], "on", p["context"]["repo"])\nprint("env-event:", os.environ.get("WEBHOOK_EVENT", ""))\n');
    fs.writeFileSync(path.join(gScripts, 'fail.py'),
      'import sys\nprint("boom", file=sys.stderr)\nsys.exit(3)\n');
    fs.writeFileSync(path.join(gScripts, 'slow.py'), 'import time\ntime.sleep(60)\n');
    fs.writeFileSync(path.join(gScripts, 'echo.mjs'),
      'let s="";\nprocess.stdin.on("data",(d)=>s+=d);\nprocess.stdin.on("end",()=>{const p=JSON.parse(s);console.log("node-sees:",p.event);});\n');

    const origRunSkill = manager.runSkill;
    const skillCalls = [];
    manager.runSkill = async (name, args, opts) => {
      skillCalls.push({ name, args, opts });
      return { ok: true, code: 0, stdout: 'skill accomplished', stderr: '' };
    };
    const agentCallsAtG = agentCalls.length;

    const g1 = manager.createInbound({ name: 'Echo script', slug: 'g-echo', actionType: 'script', scriptPath: 'echo.py', scriptTimeoutMs: 5000 });
    t('G1 script webhook created with fields', g1.ok && g1.webhook.actionType === 'script' && g1.webhook.scriptPath === 'echo.py' && g1.webhook.scriptRunner === '', JSON.stringify(g1.ok ? g1.webhook : g1.errors));

    const g2 = manager.dispatchInbound('g-echo', { message: 'shipit', context: { repo: 'acme/app' } });
    const g2d = await waitDelivery(g2.deliveryId, 8000);
    t('G2 script runs: success + exit 0 + stdout summary', g2d && g2d.status === 'success' && g2d.exitCode === 0 && (g2d.summary || '').includes('echo: shipit on acme/app'), JSON.stringify(g2d && { status: g2d.status, exitCode: g2d.exitCode, summary: g2d.summary }));
    t('G3 script: duration + runner + no session', g2d && g2d.durationMs != null && g2d.runner === 'python3' && g2d.sessionId === null, JSON.stringify(g2d && { durationMs: g2d.durationMs, runner: g2d.runner, sessionId: g2d.sessionId }));
    t('G4 script mode never calls the agent', agentCalls.length === agentCallsAtG, `${agentCalls.length} vs ${agentCallsAtG}`);
    t('G5 env context reaches the child', (g2d.detail || '').includes('env-event: inbound'), (g2d.detail || '').slice(0, 90));

    const g6 = manager.createInbound({ name: 'Node echo', slug: 'g-node', actionType: 'script', scriptPath: 'echo.mjs', scriptTimeoutMs: 5000 });
    const g6d = manager.dispatchInbound('g-node', { event: 'nightly' });
    const g6rec = await waitDelivery(g6d.deliveryId, 8000);
    t('G6 node runner: auto-detected + stdin output', g6rec && g6rec.status === 'success' && g6rec.runner === 'node' && (g6rec.summary || '').includes('node-sees: nightly'), JSON.stringify(g6rec && { status: g6rec.status, runner: g6rec.runner, summary: g6rec.summary }));

    const g7 = manager.createInbound({ name: 'Wrong runner', slug: 'g-wrong', actionType: 'script', scriptPath: 'echo.py', scriptRunner: 'node', scriptTimeoutMs: 5000 });
    const g7d = manager.dispatchInbound('g-wrong', {});
    const g7rec = await waitDelivery(g7d.deliveryId, 8000);
    t('G7 explicit runner honored (python under node fails cleanly)', g7rec && g7rec.status === 'error' && g7rec.runner === 'node' && g7rec.exitCode !== 0, JSON.stringify(g7rec && { status: g7rec.status, runner: g7rec.runner, exitCode: g7rec.exitCode }));

    const g8 = manager.createInbound({ name: 'Fail script', slug: 'g-fail', actionType: 'script', scriptPath: 'fail.py', scriptTimeoutMs: 5000 });
    const g8d = manager.dispatchInbound('g-fail', {});
    const g8rec = await waitDelivery(g8d.deliveryId, 8000);
    t('G8 failing script: error + exit code + stderr detail', g8rec && g8rec.status === 'error' && g8rec.exitCode === 3 && (g8rec.detail || '').includes('boom'), JSON.stringify(g8rec && { status: g8rec.status, exitCode: g8rec.exitCode, detail: (g8rec.detail || '').slice(0, 40) }));

    const g9 = manager.createInbound({ name: 'Slow script', slug: 'g-slow', actionType: 'script', scriptPath: 'slow.py', scriptTimeoutMs: 500 });
    const g9d = manager.dispatchInbound('g-slow', {});
    const g9rec = await waitDelivery(g9d.deliveryId, 8000);
    t('G9 timeout: flagged + error + bounded duration', g9rec && g9rec.timedOut === true && g9rec.status === 'error' && (g9rec.summary || '').includes('timed out') && g9rec.durationMs < 6000, JSON.stringify(g9rec && { timedOut: g9rec.timedOut, durationMs: g9rec.durationMs, summary: g9rec.summary }));

    t('G10 traversal/absolute/space paths rejected at create',
      !manager.createInbound({ name: 'X', slug: 'g-evil1', actionType: 'script', scriptPath: '../escape.sh' }).ok &&
      !manager.createInbound({ name: 'X', slug: 'g-evil2', actionType: 'script', scriptPath: '/etc/passwd' }).ok &&
      !manager.createInbound({ name: 'X', slug: 'g-evil3', actionType: 'script', scriptPath: 'a/../../escape.sh' }).ok &&
      !manager.createInbound({ name: 'X', slug: 'g-evil4', actionType: 'script', scriptPath: 'has space.py' }).ok, '');
    t('G11 bad runner rejected at create', !manager.createInbound({ name: 'X', slug: 'g-badrun', actionType: 'script', scriptPath: 'echo.py', scriptRunner: 'bash' }).ok, '');
    let gLinkOk = true;
    try {
      fs.symlinkSync('/etc/hostname', path.join(manager.SCRIPTS_DIR, 'link.py'));
      gLinkOk = !manager.createInbound({ name: 'X', slug: 'g-link', actionType: 'script', scriptPath: 'link.py' }).ok;
    } catch { /* symlinks unsupported on this FS — nothing to assert */ }
    t('G12 symlink escape rejected at create', gLinkOk, '');

    const g13 = manager.createInbound({ name: 'Skill hook', slug: 'g-skill', actionType: 'skill', skill: 'deploy-skill', scriptTimeoutMs: 5000 });
    t('G13 skill webhook created', g13.ok && g13.webhook.actionType === 'skill' && g13.webhook.skill === 'deploy-skill', JSON.stringify(g13.ok ? g13.webhook : g13.errors));
    t('G14 skill name required', !manager.createInbound({ name: 'X', slug: 'g-noskill', actionType: 'skill' }).ok, '');

    const g15 = manager.dispatchInbound('g-skill', { event: 'deploy', message: 'go' });
    const g15rec = await waitDelivery(g15.deliveryId, 8000);
    t('G15 skill dispatch: payload as single JSON arg', skillCalls.length === 1 && skillCalls[0].name === 'deploy-skill' && JSON.parse(skillCalls[0].args[0]).message === 'go', JSON.stringify(skillCalls));
    t('G16 skill success mapped to delivery', g15rec && g15rec.status === 'success' && (g15rec.summary || '').includes('skill accomplished'), JSON.stringify(g15rec && { status: g15rec.status, summary: g15rec.summary }));
    t('G17 skill mode never calls the agent', agentCalls.length === agentCallsAtG, `${agentCalls.length} vs ${agentCallsAtG}`);

    manager.runSkill = async () => ({ ok: false, error: 'skill not found: deploy-skill' });
    const g18 = manager.dispatchInbound('g-skill', {});
    const g18rec = await waitDelivery(g18.deliveryId, 5000);
    t('G18 skill runner error -> error delivery', g18rec && g18rec.status === 'error' && (g18rec.summary || '').includes('skill not found'), JSON.stringify(g18rec && { status: g18rec.status, summary: g18rec.summary }));
    manager.runSkill = origRunSkill;

    const stateG = JSON.parse(fs.readFileSync(manager.STATE_FILE, 'utf8'));
    const gEcho = stateG.inbound.find((w) => w.slug === 'g-echo');
    const gSkill = stateG.inbound.find((w) => w.slug === 'g-skill');
    t('G19 script fields persist in state', gEcho && gEcho.actionType === 'script' && gEcho.scriptPath === 'echo.py' && gEcho.scriptTimeoutMs === 5000, JSON.stringify(gEcho && { actionType: gEcho.actionType, scriptPath: gEcho.scriptPath, scriptTimeoutMs: gEcho.scriptTimeoutMs }));
    t('G20 skill fields persist in state', gSkill && gSkill.actionType === 'skill' && gSkill.skill === 'deploy-skill', JSON.stringify(gSkill && { actionType: gSkill.actionType, skill: gSkill.skill }));

    const g21 = manager.updateInbound('g-echo', { actionType: 'prompt', promptTemplate: 'Handle {{event}}' });
    t('G21 update switches action mode + clears script refs', g21.ok && g21.webhook.actionType === 'prompt' && g21.webhook.scriptPath === '', JSON.stringify(g21.ok ? g21.webhook : g21.errors));

    const g22 = manager.createInbound({ name: 'Missing', slug: 'g-missing', actionType: 'script', scriptPath: 'nope.py', scriptTimeoutMs: 5000 });
    const g22d = manager.dispatchInbound('g-missing', {});
    const g22rec = await waitDelivery(g22d.deliveryId, 5000);
    t('G22 missing script file -> clean error delivery', g22rec && g22rec.status === 'error' && (g22rec.summary || '').includes('not found'), JSON.stringify(g22rec && g22rec.summary));

    // ================================================================= SECTION F
        // F1. routes: full management + public trigger flow on a real app
      const agentCalls2 = [];
      manager.dispatchToAgent = async (opts) => { agentCalls2.push(opts); return { text: 'Route test reply', statuses: [] }; };
      const app = express();
      app.use(express.json({ limit: '64mb', verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }));
      app.use('/api/webhooks', require(path.join(ROOT, 'routes', 'webhooks.js')));
      app.use((err, _req, res, next) => {
        if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'invalid JSON body' });
        next(err);
      });
      let srv = null;
      srv = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
    const base = `http://127.0.0.1:${srv.address().port}/api/webhooks`;

    let res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'inbound', name: 'Route WH', promptTemplate: 'Do {{event}}', maxTokens: 512 }) });
    let data = await res.json();
    const routeSlug = data.webhook && data.webhook.slug;
    t('F1 create via API -> 201 + secret once', res.status === 201 && data.ok && data.secret && routeSlug === 'route-wh', JSON.stringify(data));

    res = await fetch(base);
    data = await res.json();
    t('F2 list: inbound + outbound arrays', res.status === 200 && Array.isArray(data.inbound) && Array.isArray(data.outbound) && data.inbound.length >= 3, JSON.stringify(data.inbound.length));

    res = await fetch(`${base}/route-wh`);
    data = await res.json();
    t('F3 single webhook', res.status === 200 && data.webhook.id === routeSlug, '');

    res = await fetch(`${base}/route-wh`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Route WH v2' }) });
    data = await res.json();
    t('F4 update via API', res.status === 200 && data.webhook.name === 'Route WH v2', '');

    const pubBody = JSON.stringify({ event: 'deploy', message: 'ship it', context: { env: 'prod' } });
    const pubSec = process.env[manager.inboundSecretVar(routeSlug)];
    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pagent-signature': hmac(pubSec, pubBody) }, body: pubBody });
    data = await res.json();
    t('F5 signed public trigger -> 202 + deliveryId', res.status === 202 && data.accepted === true && !!data.deliveryId, `${res.status} ${JSON.stringify(data)}`);
    const fd5 = await waitDelivery(data.deliveryId);
    t('F6 async completion lands in the log (summary + session)', fd5 && fd5.status === 'success' && fd5.summary.includes('Route test reply') && /^wh-route-wh-/.test(fd5.sessionId || ''), JSON.stringify(fd5));
    t('F7 agent received the templated prompt', agentCalls2.length >= 1 && agentCalls2[agentCalls2.length - 1].messages.some((m) => m.content === 'Do deploy'), JSON.stringify(agentCalls2.map((c) => c.messages.map((m) => m.content))));

    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: pubBody });
    t('F8 unsigned trigger -> 401', res.status === 401, String(res.status));

    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pagent-signature': hmac('nope', pubBody) }, body: pubBody });
    t('F9 wrong signature -> 401', res.status === 401, String(res.status));

    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + pubSec }, body: pubBody });
    t('F10 bearer trigger -> 202', res.status === 202, String(res.status));

    res = await fetch(`${base}/does-not-exist`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pagent-signature': hmac(pubSec, pubBody) }, body: pubBody });
    t('F11 unknown slug -> 404', res.status === 404, String(res.status));

    res = await fetch(`${base}/route-wh/toggle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
    data = await res.json();
    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pagent-signature': hmac(pubSec, pubBody) }, body: pubBody });
    t('F12 disabled webhook -> 403 after toggle', data.ok && res.status === 403, `${res.status}`);
    await fetch(`${base}/route-wh/toggle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });

    res = await fetch(`${base}/route-wh/rotate`, { method: 'POST' });
    data = await res.json();
    const newSec = data.secret;
    t('F13 rotate -> 200 + new secret', res.status === 200 && data.ok && newSec !== pubSec, JSON.stringify(data));
    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pagent-signature': hmac(newSec, pubBody) }, body: pubBody });
    t('F14 new secret verifies after rotation', res.status === 202, String(res.status));
    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pagent-signature': hmac(pubSec, pubBody) }, body: pubBody });
    t('F15 revoked (old) secret -> 401', res.status === 401, String(res.status));

    res = await fetch(`${base}/route-wh/reveal`, { method: 'POST' });
    data = await res.json();
    t('F16 reveal returns the current secret', res.status === 200 && data.secret === newSec, '');

    res = await fetch(`${base}/route-wh/test`, { method: 'POST' });
    data = await res.json();
    t('F17 inbound test -> 202 + deliveryId', res.status === 202 && data.ok && !!data.deliveryId, JSON.stringify(data));

    res = await fetch(`${base}/deliveries?webhookId=route-wh`);
    data = await res.json();
    t('F18 deliveries filtered by webhookId', res.status === 200 && data.deliveries.length > 0 && data.deliveries.every((d) => d.webhookId === 'route-wh'), JSON.stringify(data.deliveries && data.deliveries.length));

    res = await fetch(`${base}/deliveries?direction=out`);
    data = await res.json();
    t('F19 deliveries filtered by direction', res.status === 200 && data.deliveries.every((d) => d.direction === 'out'), '');

    res = await fetch(`${base}/deliveries?webhookId=route-wh`, { method: 'DELETE' });
    data = await res.json();
    res = await fetch(`${base}/deliveries?webhookId=route-wh`);
    data = await res.json();
    t('F20 clear deliveries for one webhook', res.status === 200 && data.deliveries.length === 0, JSON.stringify(data.deliveries && data.deliveries.length));

    const obBody = JSON.stringify({ kind: 'outbound', name: 'Route out', url: capUrl('ok', 'routeout'), events: ['task.completed'] });
    res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: obBody });
    data = await res.json();
    const outId = data.webhook && data.webhook.id;
    t('F21 outbound create via API -> 201', res.status === 201 && outId, JSON.stringify(data));
    res = await fetch(`${base}/${outId}/test`, { method: 'POST' });
    await flushOut(300);
    t('F22 outbound test -> 202 + delivered (signed)', res.status === 202 && byTag('routeout').length >= 1 && byTag('routeout')[byTag('routeout').length - 1].headers['x-pagent-event'] === 'test.ping', `${res.status} ${JSON.stringify(byTag('routeout').map((r) => r.headers['x-pagent-event']))}`);

    res = await fetch(`${base}/${routeSlug}`, { method: 'DELETE' });
    data = await res.json();
    res = await fetch(`${base}/route-wh`);
    t('F23 delete -> 200, then 404 on fetch', data.ok && res.status === 404, `${data.ok} / ${res.status}`);

    res = await fetch(`${base}/${routeSlug}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pagent-signature': hmac(newSec, pubBody) }, body: pubBody });
    t('F24 deleted webhook -> 404 on public route', res.status === 404, String(res.status));

    res = await fetch(`${base}/route-wh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    t('F25 malformed JSON -> clean 400', res.status === 400, String(res.status));

    res = await fetch(`${base}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'inbound', name: 'Route evil', slug: 'route-evil', actionType: 'script', scriptPath: '../escape.sh' }) });
    data = await res.json();
    t('F26 route rejects traversal script path -> 400', res.status === 400 && data.ok === false && Array.isArray(data.errors), JSON.stringify(data));

    // ============================================================= SECTION H
    // H: delivery-log clear — filtered + full, metadata consistency, secrets safe
    const hClear = manager.createInbound({ name: 'Clear WH', slug: 'clear-wh', promptTemplate: 'x' });
    t('H0 clear-wh created', hClear.ok, JSON.stringify(hClear.errors));
    const hd1 = manager.dispatchInbound('clear-wh', { n: 1 });
    const hd2 = manager.dispatchInbound('clear-wh', { n: 2 });
    const hd3 = manager.dispatchInbound('ci-pipe', { n: 3 });
    await waitDelivery(hd1.deliveryId);
    await waitDelivery(hd2.deliveryId);
    await waitDelivery(hd3.deliveryId);
    const hBefore = (await (await fetch(`${base}/ci-pipe`)).json()).webhook;
    t('H1 deliveries land on clear-wh + ci-pipe', manager.listDeliveries({ webhookId: 'clear-wh' }).length === 2 && hBefore.deliveryCount >= 1, `clear-wh=${manager.listDeliveries({ webhookId: 'clear-wh' }).length} ci=${hBefore.deliveryCount}`);

    res = await fetch(`${base}/deliveries?webhookId=clear-wh`, { method: 'DELETE' });
    data = await res.json();
    t('H2 filtered clear -> ok + cleared exactly 2', res.status === 200 && data.ok && data.cleared === 2, JSON.stringify(data));
    res = await fetch(`${base}/deliveries?webhookId=clear-wh`);
    data = await res.json();
    t('H3 filtered clear empties that webhook only', data.deliveries.length === 0, String(data.deliveries.length));
    let hw = (await (await fetch(`${base}/clear-wh`)).json()).webhook;
    t('H4 filtered clear resets owner count + lastDeliveryAt', hw.deliveryCount === 0 && hw.lastDeliveryAt === null, JSON.stringify({ c: hw.deliveryCount, l: hw.lastDeliveryAt }));
    const hOther = (await (await fetch(`${base}/ci-pipe`)).json()).webhook;
    t('H5 other webhook untouched by the filtered clear', hOther.deliveryCount >= 1 && !!hOther.lastDeliveryAt, JSON.stringify({ c: hOther.deliveryCount, l: hOther.lastDeliveryAt }));

    const allBefore = await (await fetch(`${base}/deliveries`)).json();
    res = await fetch(`${base}/deliveries`, { method: 'DELETE' });
    data = await res.json();
    t('H6 full clear -> ok + clears the remaining log', res.status === 200 && data.ok && data.cleared === allBefore.deliveries.length, JSON.stringify({ got: data.cleared, had: allBefore.deliveries.length }));
    res = await fetch(`${base}/deliveries`);
    data = await res.json();
    t('H7 full clear empties the deliveries list', data.deliveries.length === 0, String(data.deliveries.length));

    const wsH = JSON.parse(fs.readFileSync(manager.STATE_FILE, 'utf8'));
    t('H8 persisted state has no deliveries (reload-safe)', wsH.deliveries.length === 0, String(wsH.deliveries.length));
    t('H9 every owner metadata reset on disk', [...wsH.inbound, ...wsH.outbound].every((w) => w.deliveryCount === 0 && w.lastDeliveryAt === null), JSON.stringify([...wsH.inbound, ...wsH.outbound].map((w) => [w.slug || w.id, w.deliveryCount, w.lastDeliveryAt])));
    t('H10 webhook definitions intact + still enabled', wsH.inbound.some((w) => w.slug === 'clear-wh' && w.enabled !== false) && wsH.inbound.some((w) => w.slug === 'ci-pipe') && wsH.outbound.some((w) => w.id === outId && w.enabled !== false), `in=${wsH.inbound.length} out=${wsH.outbound.length}`);
    const envH = fs.readFileSync(path.join(SCRATCH, '.env'), 'utf8');
    t('H11 .env secrets intact after both clears', envH.includes('WEBHOOK_SECRET_CLEAR_WH=') && envH.includes('WEBHOOK_SECRET_CI_PIPE='), '');
    t('H12 no secret values anywhere in the state file', !/whsec_[A-Za-z0-9]+/.test(fs.readFileSync(manager.STATE_FILE, 'utf8')), '');

    srv.close();
  } catch (e) {
    results.push('FAIL harness crashed: ' + ((e && e.stack) || e));
  } finally {
    manager.dispatchToAgent = origDispatch;
    try { server.closeAllConnections?.(); } catch {}
    try { srv && srv.closeAllConnections?.(); } catch {}
    try { server.close(); } catch {}
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* tmp cleanup best effort */ }
  }

  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL'));
  if (failed.length) {
    console.log(`\n${failed.length} FAILED`);
    process.exitCode = 1;
  } else {
    console.log(`\nALL ${results.length} PASSED`);
  }
})();