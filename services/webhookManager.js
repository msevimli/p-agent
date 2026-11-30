/**
 * services/webhookManager.js — webhook endpoints for the plife agent.
 *
 * INBOUND webhooks let external services trigger agent runs over HTTP:
 *   POST /api/webhooks/:slug  (signed with the webhook's secret)
 * External payloads are mapped into a prompt (structured fields event /
 * message / context, or a {{placeholder}} template) and dispatched through
 * the SAME agentic pipeline the browser uses (chatLoopback → /api/chat →
 * tool loop + queue), asynchronously — the HTTP response never blocks on
 * long agent runs. Every delivery is recorded in a bounded log (timestamp,
 * status, summary/error, target session id) served back to the dashboard.
 *
 * OUTBOUND webhooks notify remote receivers about agent events (task
 * completed / task error). Payloads are signed with HMAC-SHA256 (header
 * `X-PAgent-Signature: sha256=<hex>`), delivered with bounded timeout +
 * retries, and never break agent execution if the receiver is down.
 *
 * Persistence: <dataDir>/webhooks-state.json (endpoints metadata + the
 * delivery log). Secrets NEVER live there: each webhook's secret is stored
 * in the gitignored .env via modelManager.writeDotEnvVar (WEBHOOK_SECRET_<SLUG>
 * for inbound, WEBHOOK_OUT_SECRET_<ID> for outbound), exactly like model API
 * keys. The state file is re-read on every operation, so external edits or
 * concurrent dashboard changes are picked up immediately.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const modelManager = require('./modelManager');
const sessionStore = require('./sessionStore');
const { runAgentSession } = require('./chatLoopback');

const STATE_FILE = config.webhooksStateFile;
const MAX_LOGS = 50; // delivery entries kept per webhook
const MAX_TOTAL_DELIVERIES = 2000; // global cap (oldest trimmed)
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const OUTBOUND_EVENTS = ['task.completed', 'task.error', 'test.ping'];
const SECRET_PREFIX = 'whsec_';
const RETRY_DELAYS = [1000, 5000, 15000];

// =====================================================================
// Secrets (.env, never in the state file)
// =====================================================================

/** Inbound secret env var: WEBHOOK_SECRET_<SLUG_UPPER>. */
function inboundSecretVar(slug) {
  return 'WEBHOOK_SECRET_' + String(slug || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
}

/** Outbound secret env var: WEBHOOK_OUT_SECRET_<ID_UPPER>. */
function outboundSecretVar(id) {
  return 'WEBHOOK_OUT_SECRET_' + String(id || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
}

function inboundSecret(slug) {
  return String(process.env[inboundSecretVar(slug)] || '').trim();
}

function outboundSecret(id) {
  return String(process.env[outboundSecretVar(id)] || '').trim();
}

function generateSecret() {
  return SECRET_PREFIX + crypto.randomBytes(32).toString('base64url');
}

function writeSecret(varName) {
  const secret = generateSecret();
  const r = modelManager.writeDotEnvVar(varName, secret);
  return r.ok ? secret : null;
}

// =====================================================================
// State store
// =====================================================================
function loadState() {
  let raw = null;
  try { raw = fs.readFileSync(STATE_FILE, 'utf8'); } catch { /* first run */ }
  let o = {};
  if (raw) {
    try { o = JSON.parse(raw); } catch { o = {}; }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) o = {};
  if (!Array.isArray(o.inbound)) o.inbound = [];
  if (!Array.isArray(o.outbound)) o.outbound = [];
  if (!Array.isArray(o.deliveries)) o.deliveries = [];
  return o;
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

// =====================================================================
// Helpers
// =====================================================================
function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Look up a dotted path (e.g. 'context.repository.owner') in a payload. */
function lookupPath(payload, key) {
  if (key === 'raw') return JSON.stringify(payload !== undefined ? payload : {});
  let cur = payload;
  for (const seg of String(key).split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * Fill {{placeholder}} tokens from the payload. Supports dotted paths and
 * the special key `raw` (the whole JSON payload). Missing paths → ''.
 * Object values are JSON-stringified; arrays joined with ', '.
 */
function fillTemplate(tpl, payload) {
  return String(tpl).replace(/\{\{\s*([\w.$]+)\s*\}\}/g, (_m, key) => {
    let v;
    try { v = lookupPath(payload, key.trim()); } catch { v = undefined; }
    if (v === undefined || v === null) return '';
    if (Array.isArray(v)) return v.join(', ');
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  });
}

function firstString(...cands) {
  for (const c of cands) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

/**
 * Build the agent prompt for an inbound payload: the webhook's
 * promptTemplate when configured, else structured fields
 * (message → event → context → raw JSON fallback).
 */
function buildPrompt(wh, payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (wh.promptTemplate && String(wh.promptTemplate).trim()) {
    const t = fillTemplate(wh.promptTemplate, p).trim();
    if (t) return t.slice(0, config.webhookPromptMaxChars);
  }
  const parts = [];
  const msg = firstString(p.message, p.text, p.content, p.body);
  if (msg) parts.push(msg);
  const ev = lookupPath(p, 'event');
  if (ev !== undefined && ev !== null) parts.push(`Event: ${typeof ev === 'object' ? JSON.stringify(ev) : ev}`);
  const ctx = lookupPath(p, 'context');
  if (ctx !== undefined && ctx !== null) {
    parts.push(`Context: ${typeof ctx === 'object' ? JSON.stringify(ctx) : ctx}`);
  }
  if (!parts.length) {
    const raw = JSON.stringify(p);
    parts.push(raw && raw !== '{}' ? raw.slice(0, 4000) : '(empty payload)');
  }
  return parts.join('\n\n').slice(0, config.webhookPromptMaxChars);
}

/**
 * Resolve the target session id for a delivery. A configured
 * sessionTemplate (literal or {{placeholder}}) produces a shared session
 * (conversation memory across deliveries); the default is one fresh session
 * per delivery (`wh-<slug>-<ts>`), so concurrent/external plife browsers see
 * each webhook turn as its own chat.
 */
function resolveSessionId(wh, payload) {
  if (wh.sessionTemplate && String(wh.sessionTemplate).trim()) {
    const v = fillTemplate(wh.sessionTemplate, payload).trim();
    if (v) return v.slice(0, 120);
  }
  return `wh-${wh.slug}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function clip(text, n) {
  const s = String(text || '');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/** Constant-time string comparison (via hashing, so lengths don't leak). */
function safeEqual(a, b) {
  try {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
  } catch {
    return false;
  }
}

// =====================================================================
// Delivery log
// =====================================================================
function recordDelivery(entry) {
  const state = loadState();
  const rec = {
    id: entry.id,
    direction: entry.direction,
    webhookId: entry.webhookId,
    event: entry.event || null,
    at: entry.at || new Date().toISOString(),
    status: entry.status || 'accepted', // accepted | success | error
    httpStatus: entry.httpStatus || null,
    durationMs: entry.durationMs != null ? entry.durationMs : null,
    attempts: entry.attempts != null ? entry.attempts : 1,
    summary: entry.summary ? clip(entry.summary, 300) : '',
    detail: entry.detail ? clip(entry.detail, 1000) : '',
    sessionId: entry.sessionId || null,
  };
  state.deliveries.unshift(rec);
  // Bound per-webhook history and the global list.
  const forWh = state.deliveries.filter((d) => d.webhookId === rec.webhookId);
  for (const stale of forWh.slice(MAX_LOGS)) {
    const i = state.deliveries.indexOf(stale);
    if (i >= 0) state.deliveries.splice(i, 1);
  }
  if (state.deliveries.length > MAX_TOTAL_DELIVERIES) {
    state.deliveries = state.deliveries.slice(0, MAX_TOTAL_DELIVERIES);
  }
  // Touch the owning endpoint's lastDeliveryAt / count.
  const list = rec.direction === 'out' ? state.outbound : state.inbound;
  const owner = list.find((w) => w.id === rec.webhookId);
  if (owner) {
    owner.lastDeliveryAt = rec.at;
    owner.deliveryCount = (owner.deliveryCount || 0) + 1;
  }
  saveState(state);
  return rec;
}

function updateDelivery(id, patch) {
  const state = loadState();
  const rec = state.deliveries.find((d) => d.id === id);
  if (!rec) return null;
  Object.assign(rec, patch, { at: rec.at });
  saveState(state);
  return rec;
}

function listDeliveries(opts) {
  const state = loadState();
  let out = state.deliveries;
  if (opts && opts.webhookId) out = out.filter((d) => d.webhookId === opts.webhookId);
  if (opts && opts.direction) out = out.filter((d) => d.direction === opts.direction);
  return out;
}

function clearDeliveries(opts) {
  const state = loadState();
  const full = !opts || (!opts.webhookId && !opts.direction);
  const prevLen = state.deliveries.length;
  if (full) {
    state.deliveries = [];
  } else {
    state.deliveries = state.deliveries.filter((d) => {
      if (opts.webhookId && d.webhookId === opts.webhookId) return false;
      if (opts.direction && d.direction === opts.direction) return false;
      return true;
    });
  }
  saveState(state);
  return { ok: true, cleared: prevLen - state.deliveries.length };
}

// =====================================================================
// Inbound webhook CRUD
// =====================================================================
function publicInbound(w) {
  return {
    id: w.id,
    slug: w.slug,
    name: w.name,
    description: w.description || '',
    enabled: w.enabled !== false,
    promptTemplate: w.promptTemplate || '',
    sessionTemplate: w.sessionTemplate || '',
    maxTokens: w.maxTokens || config.webhookDefaultMaxTokens,
    hasSecret: !!inboundSecret(w.slug),
    lastDeliveryAt: w.lastDeliveryAt || null,
    deliveryCount: w.deliveryCount || 0,
    createdAt: w.createdAt || null,
    updatedAt: w.updatedAt || null,
  };
}

function validateInbound(body, existing) {
  const b = body && typeof body === 'object' ? body : {};
  const errs = [];
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) errs.push('name is required');
  let slug = typeof b.slug === 'string' && b.slug.trim() ? b.slug.trim() : slugify(name || 'webhook');
  if (existing) slug = existing.slug; // slug (the id) is immutable after create
  if (!slug || !ID_RE.test(slug)) errs.push('slug (letters/digits/dot/dash/underscore) is required and may not start with a digit-separator');
  // A small blocklist keeps management endpoints from being shadowed.
  if (['deliveries', 'pause'].includes(slug)) errs.push(`slug "${slug}" is reserved`);
  const maxTokens = Number(b.maxTokens);
  if (b.maxTokens !== undefined && b.maxTokens !== null && b.maxTokens !== '' &&
      (!Number.isFinite(maxTokens) || maxTokens < 1 || maxTokens > 8192)) {
    errs.push('maxTokens must be between 1 and 8192');
  }
  const description = typeof b.description === 'string' ? b.description.trim() : '';
  const promptTemplate = typeof b.promptTemplate === 'string' ? b.promptTemplate.trim() : '';
  if (promptTemplate.length > 8000) errs.push('promptTemplate is too long (max 8000 chars)');
  const sessionTemplate = typeof b.sessionTemplate === 'string' ? b.sessionTemplate.trim() : '';
  if (sessionTemplate.length > 500) errs.push('sessionTemplate is too long (max 500 chars)');
  if (errs.length) return { ok: false, errors: errs };
  return {
    ok: true,
    id: slug,
    slug,
    name,
    description,
    promptTemplate,
    sessionTemplate,
    maxTokens: Number.isFinite(maxTokens) && maxTokens >= 1 ? Math.floor(maxTokens) : config.webhookDefaultMaxTokens,
  };
}

function createInbound(body) {
  const v = validateInbound(body, null);
  if (!v.ok) return { ok: false, errors: v.errors };
  const state = loadState();
  if (state.inbound.some((w) => w.slug === v.slug)) {
    return { ok: false, errors: [`webhook already exists: ${v.slug}`] };
  }
  const now = new Date().toISOString();
  const entry = {
    id: v.slug,
    slug: v.slug,
    name: v.name,
    description: v.description,
    enabled: body && body.enabled === false ? false : true,
    promptTemplate: v.promptTemplate,
    sessionTemplate: v.sessionTemplate,
    maxTokens: v.maxTokens,
    lastDeliveryAt: null,
    deliveryCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  const secret = writeSecret(inboundSecretVar(v.slug));
  if (!secret) return { ok: false, errors: ['could not write webhook secret to .env'] };
  state.inbound.push(entry);
  saveState(state);
  return { ok: true, webhook: publicInbound(entry), secret };
}

function updateInbound(id, body) {
  const state = loadState();
  const idx = state.inbound.findIndex((w) => w.slug === id);
  if (idx === -1) return { ok: false, error: `webhook not found: ${id}` };
  const existing = state.inbound[idx];
  const v = validateInbound({ ...existing, ...(body || {}) }, existing);
  if (!v.ok) return { ok: false, errors: v.errors };
  const merged = {
    ...existing,
    name: v.name,
    description: v.description,
    promptTemplate: v.promptTemplate,
    sessionTemplate: v.sessionTemplate,
    maxTokens: v.maxTokens,
    enabled: body && typeof body.enabled === 'boolean' ? body.enabled : existing.enabled !== false,
    updatedAt: new Date().toISOString(),
  };
  state.inbound[idx] = merged;
  saveState(state);
  return { ok: true, webhook: publicInbound(merged) };
}

function setInboundEnabled(id, enabled) {
  const state = loadState();
  const w = state.inbound.find((x) => x.slug === id);
  if (!w) return { ok: false, error: `webhook not found: ${id}` };
  w.enabled = enabled !== false;
  w.updatedAt = new Date().toISOString();
  saveState(state);
  return { ok: true, webhook: publicInbound(w) };
}

function rotateInboundSecret(id) {
  const state = loadState();
  const w = state.inbound.find((x) => x.slug === id);
  if (!w) return { ok: false, error: `webhook not found: ${id}` };
  const secret = writeSecret(inboundSecretVar(w.slug));
  if (!secret) return { ok: false, error: 'could not write webhook secret to .env' };
  w.updatedAt = new Date().toISOString();
  saveState(state);
  return { ok: true, webhook: publicInbound(w), secret };
}

function removeInbound(id) {
  const state = loadState();
  const idx = state.inbound.findIndex((w) => w.slug === id);
  if (idx === -1) return { ok: true, deleted: false, error: `webhook not found: ${id}` };
  state.inbound.splice(idx, 1);
  saveState(state);
  modelManager.writeDotEnvVar(inboundSecretVar(id), null);
  return { ok: true, deleted: true, id };
}

function findInbound(slug) {
  const state = loadState();
  const w = state.inbound.find((x) => x.slug === slug);
  return w ? { ...w } : null;
}

// =====================================================================
// Request verification (HMAC-SHA256 signature and/or bearer token)
// =====================================================================
/** EOF-safe raw body reader: used under an express.json verify hook. */

/**
 * Verify an inbound trigger request against the webhook's secret.
 * Accepted credentials (either one is sufficient):
 *   - `X-PAgent-Signature: sha256=<hex>` — HMAC-SHA256 of the RAW body
 *   - `Authorization: Bearer <secret>` or `X-PAgent-Token: <secret>`
 * A webhook without a configured secret can never authenticate (401).
 * Returns { ok:true } | { ok:false, status, error } — status is 401 for
 * missing/invalid credentials, 403 for a disabled webhook (route maps it).
 */
function verifyRequest(slug, rawBody, headers) {
  const w = findInbound(slug);
  if (!w) return { ok: false, status: 404, error: 'webhook not found' };
  if (w.enabled === false) return { ok: false, status: 403, error: 'webhook is disabled' };
  const secret = inboundSecret(slug);
  if (!secret) {
    return { ok: false, status: 401, error: 'webhook has no secret configured — rotate one in the dashboard' };
  }
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || '');
  const sig = String(headers['x-pagent-signature'] || '');
  const m = /^sha256=([0-9a-fA-F]{64})$/.exec(sig.trim());
  if (m) {
    const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
    if (safeEqual(expected, m[1].toLowerCase())) return { ok: true };
  }
  const bearer =
    String(headers['authorization'] || '').replace(/^Bearer\s+/i, '') ||
    String(headers['x-pagent-token'] || '');
  if (bearer && safeEqual(bearer, secret)) return { ok: true };
  return { ok: false, status: 401, error: 'invalid signature or token' };
}

/** Public URL for an inbound webhook (for the dashboard copy button). */
function publicUrl(slug, req) {
  const host = req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host);
  return `${req && req.headers && req.headers['x-forwarded-proto'] ? req.headers['x-forwarded-proto'] : 'http'}://${host || 'localhost'}/api/webhooks/${encodeURIComponent(slug)}`;
}

// =====================================================================
// Inbound dispatch (async, never blocks the HTTP response)
// =====================================================================

// Per-webhook FIFO chains: deliveries to the same webhook run one after
// another so shared-session history appends can never interleave.
const chains = new Map();

function chainFor(slug, fn) {
  const prev = chains.get(slug) || Promise.resolve();
  const next = prev.then(fn, fn);
  chains.set(slug, next.catch(() => {})); // a failed link never poisons the chain
  return next;
}

function makeDeliveryId() {
  return 'd_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * Fire one inbound delivery (already verified). Records an 'accepted'
 * entry, appends the prompt to the webhook's session, runs the agent in the
 * background, then records success/error and emits outbound events
 * (task.completed / task.error). Resolves immediately after acceptance.
 */
function dispatchInbound(slug, payload, meta) {
  const w = findInbound(slug);
  if (!w) return { ok: false, status: 404, error: 'webhook not found' };
  if (w.enabled === false) return { ok: false, status: 403, error: 'webhook is disabled' };

  const prompt = buildPrompt(w, payload);
  const sessionId = resolveSessionId(w, payload);
  const deliveryId = makeDeliveryId();

  recordDelivery({
    id: deliveryId,
    direction: 'in',
    webhookId: w.slug,
    event: (meta && meta.event) || (payload && payload.event) || 'inbound',
    status: 'accepted',
    summary: prompt ? clip(prompt.split('\n')[0], 120) : '(empty payload)',
    sessionId,
  });

  // Queued on the webhook's own chain: this call returns immediately, the
  // agent turn runs later and its outcome lands in the delivery log.
  chainFor(slug, async () => {
    const started = Date.now();
    try {
      const sessions = sessionStore.load();
      let session = sessions.find((s) => s && s.id === sessionId);
      if (!session) {
        session = {
          id: sessionId,
          title: (w.name || prompt || 'Webhook').slice(0, 60),
          messages: [],
          createdAt: started ? new Date(started).toISOString() : null,
          updatedAt: new Date().toISOString(),
        };
        sessions.unshift(session);
        sessionStore.save(sessions);
      }
      const userMsg = { role: 'user', content: prompt };
      const history = session.messages.slice(-40);
      const result = await api.dispatchToAgent({
        messages: [...history, userMsg],
        generation: { temperature: 0.4, top_p: 0.95, max_tokens: w.maxTokens || config.webhookDefaultMaxTokens },
      });
      const answer = String((result && result.text) || '').trim();
      const durationMs = Date.now() - started;
      if (!answer) {
        updateDelivery(deliveryId, {
          status: 'error',
          durationMs,
          summary: 'agent returned an empty response',
          detail: '',
        });
        emitOutbound('task.error', {
          slug: w.slug,
          webhookId: w.slug,
          sessionId,
          deliveryId,
          error: 'agent returned an empty response',
        });
        return;
      }
      session.messages.push(userMsg, { role: 'assistant', content: answer });
      session.updatedAt = new Date().toISOString();
      sessionStore.save(sessions);
      updateDelivery(deliveryId, {
        status: 'success',
        durationMs,
        summary: clip(answer.split('\n')[0] || answer, 200),
        detail: clip(answer, 900),
        sessionId,
      });
      emitOutbound('task.completed', {
        slug: w.slug,
        webhookId: w.slug,
        sessionId,
        deliveryId,
        result: { summary: clip(answer.split('\n')[0] || answer, 200) },
      });
    } catch (e) {
      const errMsg = (e && e.message) || String(e);
      updateDelivery(deliveryId, {
        status: 'error',
        durationMs: Date.now() - started,
        summary: clip(errMsg, 200),
        detail: clip(errMsg, 900),
        sessionId,
      });
      emitOutbound('task.error', {
        slug: w.slug,
        webhookId: w.slug,
        sessionId,
        deliveryId,
        error: clip(errMsg, 500),
      });
    }
  });

  return { ok: true, accepted: true, deliveryId, sessionId };
}

/** Dashboard "Test" trigger: runs the full dispatch pipeline with a sample
 * payload (no auth — management API). */
function testInbound(id) {
  const w = findInbound(id);
  if (!w) return { ok: false, error: `webhook not found: ${id}` };
  const payload = {
    event: 'test.ping',
    message: 'Test delivery from the P-Agent dashboard',
    context: { source: 'dashboard', webhookId: id },
  };
  const r = dispatchInbound(id, payload, { event: 'test.ping' });
  return r.ok
    ? { ok: true, accepted: true, deliveryId: r.deliveryId, sessionId: r.sessionId }
    : { ok: false, error: r.error };
}

// =====================================================================
// Outbound webhooks (event notifications)
// =====================================================================
function publicOutbound(w) {
  return {
    id: w.id,
    name: w.name,
    description: w.description || '',
    url: w.url,
    enabled: w.enabled !== false,
    events: Array.isArray(w.events) ? w.events : [],
    hasSecret: !!outboundSecret(w.id),
    lastDeliveryAt: w.lastDeliveryAt || null,
    deliveryCount: w.deliveryCount || 0,
    createdAt: w.createdAt || null,
    updatedAt: w.updatedAt || null,
  };
}

function validateOutbound(body, existing) {
  const b = body && typeof body === 'object' ? body : {};
  const errs = [];
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) errs.push('name is required');
  const url = typeof b.url === 'string' ? b.url.trim() : '';
  if (!url) errs.push('url is required');
  else if (!URL_RE.test(url)) errs.push('url must be a valid http(s) URL');
  let events = Array.isArray(b.events) ? b.events.map(String).filter(Boolean) : [];
  events = events.filter((e) => OUTBOUND_EVENTS.includes(e));
  if (!b.events || (Array.isArray(b.events) && b.events.length === 0)) errs.push('at least one event is required (task.completed, task.error, test.ping)');
  else if (events.length === 0) errs.push(`events must be one of: ${OUTBOUND_EVENTS.join(', ')}`);
  const description = typeof b.description === 'string' ? b.description.trim() : '';
  if (errs.length) return { ok: false, errors: errs };
  return { ok: true, name, description, url, events: [...new Set(events)] };
}

function createOutbound(body) {
  const v = validateOutbound(body, null);
  if (!v.ok) return { ok: false, errors: v.errors };
  const state = loadState();
  const base = slugify(v.name) || 'webhook';
  let id = 'owh-' + base;
  let n = 2;
  while (state.outbound.some((w) => w.id === id)) id = `owh-${base}-${n++}`;
  const now = new Date().toISOString();
  const entry = {
    id,
    name: v.name,
    description: v.description,
    url: v.url,
    enabled: body && body.enabled === false ? false : true,
    events: v.events,
    lastDeliveryAt: null,
    deliveryCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  const secret = writeSecret(outboundSecretVar(id));
  if (!secret) return { ok: false, errors: ['could not write webhook secret to .env'] };
  state.outbound.push(entry);
  saveState(state);
  return { ok: true, webhook: publicOutbound(entry), secret };
}

function updateOutbound(id, body) {
  const state = loadState();
  const idx = state.outbound.findIndex((w) => w.id === id);
  if (idx === -1) return { ok: false, error: `webhook not found: ${id}` };
  const existing = state.outbound[idx];
  const v = validateOutbound({ ...existing, ...(body || {}) }, existing);
  if (!v.ok) return { ok: false, errors: v.errors };
  const merged = {
    ...existing,
    name: v.name,
    description: v.description,
    url: v.url,
    events: v.events,
    enabled: body && typeof body.enabled === 'boolean' ? body.enabled : existing.enabled !== false,
    updatedAt: new Date().toISOString(),
  };
  state.outbound[idx] = merged;
  saveState(state);
  return { ok: true, webhook: publicOutbound(merged) };
}

function setOutboundEnabled(id, enabled) {
  const state = loadState();
  const w = state.outbound.find((x) => x.id === id);
  if (!w) return { ok: false, error: `webhook not found: ${id}` };
  w.enabled = enabled !== false;
  w.updatedAt = new Date().toISOString();
  saveState(state);
  return { ok: true, webhook: publicOutbound(w) };
}

function rotateOutboundSecret(id) {
  const state = loadState();
  const w = state.outbound.find((x) => x.id === id);
  if (!w) return { ok: false, error: `webhook not found: ${id}` };
  const secret = writeSecret(outboundSecretVar(id));
  if (!secret) return { ok: false, error: 'could not write webhook secret to .env' };
  w.updatedAt = new Date().toISOString();
  saveState(state);
  return { ok: true, webhook: publicOutbound(w), secret };
}

function removeOutbound(id) {
  const state = loadState();
  const idx = state.outbound.findIndex((w) => w.id === id);
  if (idx === -1) return { ok: true, deleted: false, error: `webhook not found: ${id}` };
  state.outbound.splice(idx, 1);
  saveState(state);
  modelManager.writeDotEnvVar(outboundSecretVar(id), null);
  return { ok: true, deleted: true, id };
}

/** Sign a JSON body with the webhook's secret: `sha256=<hex>`. */
function signPayload(secret, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

/** Deliver one outbound event to one webhook with timeout + bounded retries.
 * Fire-and-forget: never throws; outcome lands in the delivery log. */
async function deliverOutbound(webhook, event, data) {
  const id = webhook.id;
  const deliveryId = makeDeliveryId();
  const payload = {
    event,
    webhook: { id: webhook.id, name: webhook.name },
    delivery: { id: deliveryId, at: new Date().toISOString() },
    data: data || {},
  };
  const body = JSON.stringify(payload);
  const secret = outboundSecret(id);
  const totalAttempts = Math.max(1, Math.floor(config.webhookOutRetries) || 1);
  recordDelivery({
    id: deliveryId,
    direction: 'out',
    webhookId: id,
    event,
    status: 'accepted',
    summary: `POST ${webhook.url}`,
  });

  let lastErr = '';
  let lastStatus = null;
  const started = Date.now();
  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.webhookOutTimeoutMs);
    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-PAgent-Event': event,
        'X-PAgent-Delivery-Id': deliveryId,
        'Content-Length': Buffer.byteLength(body),
      };
      if (secret) headers['X-PAgent-Signature'] = signPayload(secret, body);
      const res = await fetch(webhook.url, { method: 'POST', headers, body, signal: controller.signal });
      lastStatus = res.status;
      if (res.status >= 200 && res.status < 300) {
        updateDelivery(deliveryId, {
          status: 'success',
          httpStatus: res.status,
          attempts: attempt,
          durationMs: Date.now() - started,
          summary: `${webhook.name} acknowledged (HTTP ${res.status})`,
        });
        clearTimeout(timer);
        return { ok: true, deliveryId, attempts: attempt };
      }
      lastErr = `HTTP ${res.status}`;
      let detail = '';
      try { detail = (await res.text()).slice(0, 200); } catch { /* body optional */ }
      if (detail) lastErr += ` — ${detail}`;
    } catch (e) {
      lastErr = e && e.name === 'AbortError' ? `timed out after ${config.webhookOutTimeoutMs}ms` : ((e && e.message) || String(e));
    } finally {
      clearTimeout(timer);
    }
    if (attempt < totalAttempts) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)]));
    }
  }
  updateDelivery(deliveryId, {
    status: 'error',
    httpStatus: lastStatus,
    attempts: totalAttempts,
    durationMs: Date.now() - started,
    summary: clip(lastErr, 200),
    detail: `giving up after ${totalAttempts} attempts: ${clip(lastErr, 500)}`,
  });
  return { ok: false, deliveryId, attempts: totalAttempts, error: lastErr };
}

/** Fan an event out to every enabled outbound webhook subscribed to it.
 * Never throws (a down receiver must not break the agent). */
function emitOutbound(event, data) {
  const state = loadState();
  for (const w of state.outbound) {
    if (w.enabled === false) continue;
    if (!Array.isArray(w.events) || !w.events.includes(event)) continue;
    deliverOutbound(w, event, data).catch((e) => {
      console.error('[webhooks] outbound delivery crashed:', e && e.message ? e.message : e);
    });
  }
  return state.outbound.filter((w) => w.enabled !== false && Array.isArray(w.events) && w.events.includes(event)).length;
}

/** Dashboard "Test" trigger for an outbound webhook: sends a synthetic
 * test.ping event through the real delivery pipeline. */
async function testOutbound(id) {
  const state = loadState();
  const w = state.outbound.find((x) => x.id === id);
  if (!w) return { ok: false, error: `webhook not found: ${id}` };
  const r = await deliverOutbound(w, 'test.ping', { source: 'dashboard', message: 'Test delivery from the P-Agent dashboard' });
  return r.ok
    ? { ok: true, deliveryId: r.deliveryId, attempts: r.attempts }
    : { ok: false, error: r.error, deliveryId: r.deliveryId };
}

// =====================================================================
// Public API
// =====================================================================
function list() {
  const state = loadState();
  return {
    inbound: state.inbound.map(publicInbound),
    outbound: state.outbound.map(publicOutbound),
  };
}

function get(id) {
  const state = loadState();
  const i = state.inbound.find((w) => w.slug === id);
  if (i) return { kind: 'inbound', webhook: publicInbound(i) };
  const o = state.outbound.find((w) => w.id === id);
  if (o) return { kind: 'outbound', webhook: publicOutbound(o) };
  return null;
}

function update(id, body) {
  const state = loadState();
  if (state.inbound.some((w) => w.slug === id)) return updateInbound(id, body);
  if (state.outbound.some((w) => w.id === id)) return updateOutbound(id, body);
  return { ok: false, error: `webhook not found: ${id}` };
}

function setEnabled(id, enabled) {
  const state = loadState();
  if (state.inbound.some((w) => w.slug === id)) return setInboundEnabled(id, enabled);
  if (state.outbound.some((w) => w.id === id)) return setOutboundEnabled(id, enabled);
  return { ok: false, error: `webhook not found: ${id}` };
}

function rotateSecret(id) {
  const state = loadState();
  if (state.inbound.some((w) => w.slug === id)) return rotateInboundSecret(id);
  if (state.outbound.some((w) => w.id === id)) return rotateOutboundSecret(id);
  return { ok: false, error: `webhook not found: ${id}` };
}

function remove(id) {
  const state = loadState();
  if (state.inbound.some((w) => w.slug === id)) return removeInbound(id);
  if (state.outbound.some((w) => w.id === id)) return removeOutbound(id);
  return { ok: true, deleted: false, error: `webhook not found: ${id}` };
}

// The `api` object is both the export and the internal call seam: the
// dispatch pipeline calls `api.dispatchToAgent(...)` at runtime, so tests
// can stub the agent loop by reassigning webhookManager.dispatchToAgent.
const api = {
  STATE_FILE,
  OUTBOUND_EVENTS,
  inboundSecretVar,
  outboundSecretVar,
  generateSecret,
  // verification + mapping (exported for unit tests)
  verifyRequest,
  fillTemplate,
  buildPrompt,
  resolveSessionId,
  safeEqual,
  signPayload,
  lookupPath,
  // inbound CRUD
  list,
  get,
  update,
  setEnabled,
  rotateSecret,
  remove,
  createInbound,
  createOutbound,
  updateInbound,
  setInboundEnabled,
  rotateInboundSecret,
  removeInbound,
  findInbound,
  updateOutbound,
  setOutboundEnabled,
  rotateOutboundSecret,
  removeOutbound,
  dispatchInbound,
  testInbound,
  testOutbound,
  // outbound
  emitOutbound,
  // deliveries
  listDeliveries,
  clearDeliveries,
  // agent-loop seam (defaults to the chat loopback — the same pipeline the
  // browser and Telegram use; tests swap it to avoid a live model)
  dispatchToAgent: (opts) => runAgentSession(opts),
};

module.exports = api;