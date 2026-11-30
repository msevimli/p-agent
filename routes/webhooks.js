/**
 * /api/webhooks — inbound webhook triggers + webhook management UI API.
 *
 * PUBLIC (trigger):
 *   POST /api/webhooks/:slug     dispatch a signed payload to the agent
 *                                (202 Accepted — the agent run is async and
 *                                its outcome lands in the delivery log)
 *
 * MANAGEMENT (same-origin dashboard):
 *   GET    /api/webhooks                      list inbound + outbound
 *   POST   /api/webhooks                      create (kind: 'inbound'|'outbound')
 *   GET    /api/webhooks/deliveries           delivery log (?webhookId=&direction=)
 *   DELETE /api/webhooks/deliveries           clear the delivery log (?webhookId=)
 *   GET    /api/webhooks/:id                  single webhook
 *   PUT    /api/webhooks/:id                  update
 *   DELETE /api/webhooks/:id                  delete
 *   POST   /api/webhooks/:id/toggle           enable/disable { enabled }
 *   POST   /api/webhooks/:id/rotate           new secret (returned once)
 *   POST   /api/webhooks/:id/reveal           show the current secret
 *   POST   /api/webhooks/:id/test             synthetic delivery through the
 *                                             real pipeline (no auth needed)
 *
 * Verification: HMAC-SHA256 via `X-PAgent-Signature: sha256=<hex>` over the
 * RAW body, or `Authorization: Bearer <secret>` / `X-PAgent-Token`. Unknown
 * slug → 404, disabled webhook → 403, missing/bad credentials → 401.
 *
 * Secrets never travel through list/GET responses — only create/rotate/reveal
 * return them, and only to the management caller.
 */
const express = require('express');
const manager = require('../services/webhookManager');

const router = express.Router();

// The signature covers the EXACT request bytes, so the raw body is buffered
// here. On the main server the capture already happened inside express.json's
// verify hook (req.rawBody is set before this router runs); this middleware
// is the safety net for non-JSON bodies (text/plain etc.), which express.json
// leaves unconsumed — only then is the stream still live and worth listening
// to. Works for any content type; a webhook sender is not required to send
// JSON (but HMAC verification then needs req.rawBody from this listener).
router.use((req, _res, next) => {
  if (req.rawBody) return next(); // JSON body already captured by express.json
  if (req.readableEnded) return next(); // stream already consumed elsewhere — nothing to capture
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    try {
      req.rawBody = Buffer.concat(chunks);
    } catch {
      req.rawBody = Buffer.alloc(0);
    }
    next();
  });
});

// ------------------------------------------------------------------ management
// GET /api/webhooks — inbound + outbound endpoints (never the secrets).
router.get('/', (_req, res) => {
  res.json({ ok: true, ...manager.list(), meta: manager.meta() });
});

// POST /api/webhooks — create an inbound or outbound webhook. The
// freshly-generated secret is returned exactly once in the response body.
router.post('/', (req, res) => {
  const body = req.body || {};
  const kind = body.kind === 'outbound' ? 'outbound' : 'inbound';
  const r = kind === 'outbound' ? manager.createOutbound(body) : manager.createInbound(body);
  res.status(r.ok ? 201 : 400).json(r);
});

// GET /api/webhooks/deliveries — bounded recent-delivery log for debugging
// in the UI. Registered before /:id (path-parity would swallow it).
router.get('/deliveries', (req, res) => {
  const webhookId = req.query.webhookId ? String(req.query.webhookId) : null;
  const direction = req.query.direction === 'in' || req.query.direction === 'out' ? req.query.direction : null;
  res.json({ ok: true, deliveries: manager.listDeliveries({ webhookId, direction }) });
});

// DELETE /api/webhooks/deliveries(?webhookId=) — clear the log.
router.delete('/deliveries', (req, res) => {
  const webhookId = req.query.webhookId ? String(req.query.webhookId) : null;
  const direction = req.query.direction === 'in' || req.query.direction === 'out' ? req.query.direction : null;
  res.json(manager.clearDeliveries({ webhookId, direction }));
});

// GET /api/webhooks/:id
router.get('/:id', (req, res) => {
  const found = manager.get(req.params.id);
  if (!found) return res.status(404).json({ ok: false, error: 'webhook not found' });
  res.json({ ok: true, kind: found.kind, webhook: found.webhook });
});

// PUT /api/webhooks/:id
router.put('/:id', (req, res) => {
  const r = manager.update(req.params.id, req.body || {});
  res.status(r.ok ? 200 : r.error && /not found/.test(r.error) ? 404 : 400).json(r);
});

// DELETE /api/webhooks/:id
router.delete('/:id', (req, res) => {
  const r = manager.remove(req.params.id);
  res.status(r.ok ? 200 : 404).json(r);
});

// POST /api/webhooks/:id/toggle — { enabled: boolean }
router.post('/:id/toggle', (req, res) => {
  const r = manager.setEnabled(req.params.id, req.body && req.body.enabled);
  res.status(r.ok ? 200 : 404).json(r);
});

// POST /api/webhooks/:id/rotate — invalidate the old secret, return the new
// one exactly once.
router.post('/:id/rotate', (req, res) => {
  const r = manager.rotateSecret(req.params.id);
  res.status(r.ok ? 200 : 404).json(r);
});

// POST /api/webhooks/:id/reveal — show the CURRENT secret (management-only;
// the dashboard masks it unless the user asks).
router.post('/:id/reveal', (req, res) => {
  const found = manager.get(req.params.id);
  if (!found) return res.status(404).json({ ok: false, error: 'webhook not found' });
  let secret;
  if (found.kind === 'inbound') {
    const v = process.env[manager.inboundSecretVar(found.webhook.slug)];
    secret = v ? String(v).trim() : '';
  } else {
    const v = process.env[manager.outboundSecretVar(found.webhook.id)];
    secret = v ? String(v).trim() : '';
  }
  if (!secret) return res.status(404).json({ ok: false, error: 'no secret configured — rotate one first' });
  res.json({ ok: true, secret });
});

// POST /api/webhooks/:id/test — run a synthetic payload through the real
// delivery pipeline (inbound: agent turn; outbound: signed POST to the URL).
// Accepted asynchronously; the outcome lands in the delivery log.
router.post('/:id/test', (req, res) => {
  const found = manager.get(req.params.id);
  if (!found) return res.status(404).json({ ok: false, error: 'webhook not found' });
  const id = found.webhook.id || found.webhook.slug;
  if (found.kind === 'outbound') {
    manager.testOutbound(id).then((r) => {
      res.status(202).json({ ok: true, ...r });
    });
    return;
  }
  const r = manager.testInbound(id);
  res.status(r.ok ? 202 : 400).json(r);
});

// ------------------------------------------------------------------ public trigger
// POST /api/webhooks/:slug — external trigger. Verified, mapped to a prompt,
// and dispatched asynchronously; the caller gets 202 immediately and can
// track the run via the delivery id (and the dashboard's delivery log).
router.post('/:slug', (req, res) => {
  const slug = String(req.params.slug || '');
  const v = manager.verifyRequest(slug, req.rawBody, {
    'x-pagent-signature': req.get('x-pagent-signature') || '',
    authorization: req.get('authorization') || '',
    'x-pagent-token': req.get('x-pagent-token') || '',
  });
  if (!v.ok) {
    const status = v.status === 403 ? 403 : v.status === 404 ? 404 : 401;
    return res.status(status).json({ ok: false, error: v.error });
  }

  const payload = req.body && typeof req.body === 'object' ? req.body : {};
  const r = manager.dispatchInbound(slug, payload, { event: payload.event });
  if (!r.ok) {
    const status = r.status === 403 ? 403 : r.status === 404 ? 404 : 400;
    return res.status(status).json({ ok: false, error: r.error });
  }
  res.status(202).json({ ok: true, accepted: true, deliveryId: r.deliveryId, sessionId: r.sessionId });
});

module.exports = router;