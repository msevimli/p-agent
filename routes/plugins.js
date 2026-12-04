/**
 * /api/plugins — Plugin Manager REST API.
 *
 *   GET    /api/plugins                 list every installed plugin with
 *                                       manifest + live status (enabled /
 *                                       disabled / error) + error text
 *   GET    /api/plugins/:id             single plugin record
 *   POST   /api/plugins/:id/enable      enable (loads the backend entry)
 *   POST   /api/plugins/:id/disable     disable (unloads the entry)
 *   POST   /api/plugins/:id/reload      re-require the entry, swap the router
 *   GET    /api/plugins/:id/settings    merged saved settings (defaults over)
 *   PUT    /api/plugins/:id/settings    validate + persist a settings patch
 *   POST   /api/plugins/install         {source} local dir or archive
 *                                       (zip/tar.gz/tgz/NEW plugin dir)
 *   POST   /api/plugins/scaffold        {id, name, withUi} starter plugin
 *   DELETE /api/plugins/:id             uninstall (built-ins are protected)
 *
 * Plugin runtime routes live under /api/plugins/<id>/... — they are served
 * by the swappable per-plugin dispatcher (services/pluginManager.js) which
 * is mounted AFTER this router, so manager routes always win. A disabled or
 * errored plugin answers 404 JSON on its runtime namespace.
 */
const express = require('express');
const manager = require('../services/pluginManager');

const router = express.Router();

router.get('/', (_req, res) => {
  res.json({ ok: true, plugins: manager.listPlugins() });
});

router.get('/:id', (req, res) => {
  const p = manager.getPlugin(req.params.id);
  if (!p) return res.status(404).json({ ok: false, error: 'plugin not found' });
  res.json({ ok: true, plugin: p });
});

// POST /install — registered before any /:id route so a plugin id can never
// shadow it (plugin ids are validated against the reserved name list too).
router.post('/install', async (req, res) => {
  const source = req.body && req.body.source;
  const r = manager.installFrom(source);
  if (!r.ok) return res.status(400).json(r);
  manager.mountRuntime(null, r.id); // live app: add the dispatcher
  await manager.setEnabled(r.id, true); // load the entry — plugin is live now
  const rec = manager.getPlugin(r.id) || r;
  res.status(201).json({ ok: true, ...rec });
});

// POST /scaffold — create a starter plugin directory.
router.post('/scaffold', async (req, res) => {
  const body = req.body || {};
  const r = manager.scaffold({
    id: body.id,
    name: body.name,
    withUi: body.withUi !== false,
  });
  if (!r.ok) return res.status(400).json(r);
  manager.mountRuntime(null, r.id);
  await manager.setEnabled(r.id, true); // load the scaffolded entry
  const rec = manager.getPlugin(r.id) || r;
  res.status(201).json({ ok: true, ...rec });
});

router.post('/:id/enable', async (req, res) => {
  const r = await manager.setEnabled(req.params.id, true);
  res.status(r.ok ? 200 : 404).json(r);
});

router.post('/:id/disable', async (req, res) => {
  const r = await manager.setEnabled(req.params.id, false);
  res.status(r.ok ? 200 : 404).json(r);
});

router.post('/:id/reload', async (req, res) => {
  const r = await manager.reload(req.params.id);
  res.status(r.ok ? 200 : 404).json(r);
});

router.get('/:id/settings', (req, res) => {
  const r = manager.getSettings(req.params.id);
  res.status(r.ok ? 200 : 404).json(r);
});

router.put('/:id/settings', (req, res) => {
  const r = manager.setSettings(req.params.id, req.body);
  res.status(r.ok ? 200 : r.error && /not found/.test(r.error) ? 404 : 400).json(r);
});

router.delete('/:id', (req, res) => {
  const r = manager.uninstall(req.params.id);
  res.status(r.ok ? 200 : 400).json(r);
});

module.exports = router;