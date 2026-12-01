'use strict';
/**
 * routes/browser.js — dashboard browser console API.
 *
 * Drives the SAME browser manager + tools the agent uses, under a dedicated
 * 'dashboard' session so the manual console never shares a context with
 * chat sessions. Each handler runs the corresponding browser tool under
 * withSession('dashboard', …), so behaviour (URL validation, output caps,
 * crash recovery, timeouts, asset blocking) is identical to the agent tools.
 * Responses are {ok, ...} / {ok:false, error} — short messages, no stack.
 */
const express = require('express');
const browser = require('../services/browserManager');
const browserTools = require('../tools/browserTools');

const DASH_KEY = 'dashboard';
const tool = (name) => browserTools.tools.find((t) => t.name === name);
const runTool = (name, args) => browser.withSession(DASH_KEY, () => tool(name).execute(args || {}));

const router = express.Router();

/** Live status for the view header. */
router.get('/status', async (req, res) => {
  try {
    const s = browser.stats();
    res.json({ ok: true, up: s.up, busy: s.busy, maxPages: s.maxPages, contexts: s.contexts, disconnects: s.disconnects });
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
  }
});

router.post('/goto', async (req, res) => {
  try {
    res.json(await runTool('browser_goto', { url: req.body && req.body.url }));
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
  }
});

router.post('/read', async (req, res) => {
  try {
    res.json(await runTool('browser_read', {}));
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
  }
});

router.post('/click', async (req, res) => {
  try {
    res.json(await runTool('browser_click', { selector: req.body && req.body.target }));
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
  }
});

router.post('/type', async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await runTool('browser_type', { selector: b.selector, text: b.text, submit: b.submit === true || b.submit === 'true' }));
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
  }
});

router.post('/close', async (req, res) => {
  try {
    const r = await browser.closeContext(DASH_KEY);
    res.json(r.ok ? { ok: true, closed: true } : { ok: true, closed: false, note: 'no session was open' });
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
  }
});

module.exports = router;