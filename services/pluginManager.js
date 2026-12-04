/**
 * services/pluginManager.js — modular plugin runtime for p-agent.
 *
 * A plugin is a directory <pluginsDir>/<plugin-id>/ containing a plugin.json
 * manifest. This manager provides:
 *
 *  - DISCOVERY + VALIDATION: scans the plugins dir on demand; a manifest that
 *    fails validation gets status 'error' with a human-readable message and
 *    is otherwise inert — a broken plugin can never take the server down.
 *  - PERSISTENCE: enabled/disabled state + per-plugin settings live in
 *    <dataDir>/plugins-state.json (re-read per call — hot, like the other
 *    state files). A plugin that was never persisted defaults to ENABLED.
 *  - ERROR ISOLATION: the backend `entry` module is loaded through a strict
 *    boundary — synchronous throws, async rejections and register() hangs
 *    are caught (register is bounded by config.pluginRegisterTimeoutMs) and
 *    surface as status 'error'; every other plugin keeps working.
 *  - ROUTE MOUNTING: each loaded entry may return an Express Router, mounted
 *    under /api/plugins/<id>/… through a swappable dispatcher — reload and
 *    enable/disable hot-swap the router without re-registering paths on the
 *    app (no duplicate-route shadowing, no memory leak on repeated reloads).
 *  - AGENT TOOLS: entry.tools ([{name, description, parameters, execute}])
 *    are appended to the SHARED tool registry on load and removed on unload,
 *    so the same executeTool/selectTools pipeline serves them. They enter
 *    the advertised tools set only when the user mentions the tool name
 *    (selectTools' existing explicit-mention rule), keeping the llama.cpp KV
 *    prefix byte-stable across plugin toggles.
 *  - LIFECYCLE API: enable/disable/reload/install (local dir or archive)/
 *    scaffold/uninstall + settings get/set, all exposed via routes/plugins.js.
 *
 * ENTRY MODULE CONTRACT (module.exports may be):
 *   function (ctx)                              — register; may return an
 *     Express Router (synchronous or as a Promise)
 *   { register(ctx), onDisable(), tools: […], name }
 *
 *   ctx = { id, plugin (manifest object), app (Express app), config,
 *           log(msg), agent: { runAgentSession(opts) }, settings: fn,
 *           setSetting(key, value), createRouter() }
 *   register(ctx) is required for a backend load; onDisable() (if present)
 *   runs best-effort on disable/reload/uninstall — always isolated.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const config = require('../config');

const registry = require('../tools'); // shared tool registry (sorted array)
const express = require('express');

// --------------------------------------------------------------------
// constants
// --------------------------------------------------------------------
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
// Manager REST paths that must never be plugin ids (they would shadow the
// manager API routes at /api/plugins/...).
const RESERVED_IDS = new Set(['install', 'scaffold', 'deliveries']);
const KNOWN_PERMISSIONS = new Set([
  'chat', 'files', 'skills', 'memory', 'models', 'library', 'automations',
  'channels', 'webhooks', 'browser', 'system', 'plugins', 'agent',
]);
const SETTING_TYPES = new Set(['text', 'number', 'boolean', 'select']);
const ASSET_EXTS = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.json', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.txt', '.md', '.webmanifest']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.webmanifest': 'application/manifest+json',
};

// --------------------------------------------------------------------
// internal state
// --------------------------------------------------------------------
// id -> { router } — the runtime for a loaded entry. The router is swapped
// atomically on reload; the dispatcher middleware reads this per request.
const runtimes = new Map();
// id -> last entry-load error message (surfaces as status 'error' in the UI).
const loadErrors = new Map();
// id -> true if the dispatcher middleware has been mounted on the app.
const mounted = new Set();
// id -> manifest cache (used by the assets router + settings typing).
const manifestCache = new Map();
// Express app reference (set by init/mountRuntime) so route modules can
// mount dispatchers for plugins installed at runtime.
let appRef = null;

// --------------------------------------------------------------------
// small helpers
// --------------------------------------------------------------------
function msg(e) {
  if (e instanceof Error) return e.message || String(e);
  try { return JSON.stringify(e); } catch { return String(e); }
}

function readState() {
  try {
    const raw = fs.readFileSync(config.pluginsStateFile, 'utf8');
    const st = JSON.parse(raw);
    return {
      enabled: st && typeof st.enabled === 'object' && st.enabled ? st.enabled : {},
      settings: st && typeof st.settings === 'object' && st.settings ? st.settings : {},
    };
  } catch {
    return { enabled: {}, settings: {} };
  }
}

function writeState(state) {
  const dir = path.dirname(config.pluginsStateFile);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
  fs.writeFileSync(config.pluginsStateFile, JSON.stringify(state, null, 2));
}

/** Strip an absolute manifest path down to the manifest object for the wire. */
function publicManifest(manifest) {
  if (!manifest) return null;
  const m = { ...manifest };
  delete m._dir;
  delete m._entryPath;
  return m;
}

/** Validate every manifest field. Returns { ok, error } (error = human text). */
function validateManifest(id, dir, manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, error: 'plugin.json must contain a JSON object' };
  }
  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id)) {
    return { ok: false, error: `id must match ${ID_RE} (got ${JSON.stringify(manifest.id)})` };
  }
  if (manifest.id !== id) {
    return { ok: false, error: `manifest id "${manifest.id}" does not match the directory name "${id}"` };
  }
  if (RESERVED_IDS.has(String(manifest.id).toLowerCase())) {
    return { ok: false, error: `"${manifest.id}" is a reserved name (used by the manager API)` };
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
    return { ok: false, error: 'manifest.name (display name) is required' };
  }
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+/.test(manifest.version)) {
    return { ok: false, error: 'manifest.version must look like a version (e.g. "1.0.0")' };
  }
  if (manifest.description !== undefined && typeof manifest.description !== 'string') {
    return { ok: false, error: 'manifest.description must be a string' };
  }
  if (manifest.author !== undefined && typeof manifest.author !== 'string') {
    return { ok: false, error: 'manifest.author must be a string' };
  }
  if (manifest.icon !== undefined && typeof manifest.icon !== 'string') {
    return { ok: false, error: 'manifest.icon must be a string (emoji, URL or asset path)' };
  }
  if (manifest.entry !== undefined) {
    if (typeof manifest.entry !== 'string' || !manifest.entry.trim()) {
      return { ok: false, error: 'manifest.entry must be a module path relative to the plugin dir' };
    }
    const p = path.resolve(dir, manifest.entry);
    if (p !== dir && !p.startsWith(dir + path.sep)) {
      return { ok: false, error: 'manifest.entry escapes the plugin directory' };
    }
    if (!fs.existsSync(p)) {
      return { ok: false, error: `manifest.entry module not found: ${manifest.entry}` };
    }
  }
  if (manifest.ui !== undefined) {
    if (!manifest.ui || typeof manifest.ui !== 'object' || Array.isArray(manifest.ui)) {
      return { ok: false, error: 'manifest.ui must be an object { entry?, navLabel, defaultRoute? }' };
    }
    if (manifest.ui.navLabel !== undefined && typeof manifest.ui.navLabel !== 'string') {
      return { ok: false, error: 'manifest.ui.navLabel must be a string' };
    }
    const entry = manifest.ui.entry === undefined ? 'index.html' : manifest.ui.entry;
    if (typeof entry !== 'string' || !entry) {
      return { ok: false, error: 'manifest.ui.entry must be a file path relative to the plugin dir' };
    }
    const p = path.resolve(dir, entry);
    if (p !== dir && !p.startsWith(dir + path.sep)) {
      return { ok: false, error: 'manifest.ui.entry escapes the plugin directory' };
    }
    if (!fs.existsSync(p)) {
      return { ok: false, error: `manifest.ui.entry not found: ${entry}` };
    }
  }
  if (manifest.permissions !== undefined) {
    if (!Array.isArray(manifest.permissions)) {
      return { ok: false, error: 'manifest.permissions must be an array of known permission names' };
    }
    for (const p of manifest.permissions) {
      if (typeof p !== 'string' || !KNOWN_PERMISSIONS.has(p)) {
        return { ok: false, error: `unknown permission "${p}" (known: ${[...KNOWN_PERMISSIONS].join(', ')})` };
      }
    }
  }
  if (manifest.settingsSchema !== undefined) {
    if (!Array.isArray(manifest.settingsSchema)) {
      return { ok: false, error: 'manifest.settingsSchema must be an array' };
    }
    const keys = new Set();
    for (const s of manifest.settingsSchema) {
      if (!s || typeof s !== 'object' || typeof s.key !== 'string' || !s.key) {
        return { ok: false, error: 'settingsSchema entries need a key' };
      }
      if (keys.has(s.key)) return { ok: false, error: `duplicate settingsSchema key "${s.key}"` };
      keys.add(s.key);
      if (typeof s.label !== 'string' || !s.label) {
        return { ok: false, error: `settingsSchema entry "${s.key}" needs a label` };
      }
      const type = s.type || 'text';
      if (!SETTING_TYPES.has(type)) {
        return { ok: false, error: `settingsSchema entry "${s.key}" has unknown type "${type}" (text|number|boolean|select)` };
      }
      if (type === 'select' && (!Array.isArray(s.options) || !s.options.length)) {
        return { ok: false, error: `settingsSchema entry "${s.key}" (select) needs options [{value,label}]` };
      }
    }
  }
  if (manifest.builtin !== undefined && typeof manifest.builtin !== 'boolean') {
    return { ok: false, error: 'manifest.builtin must be a boolean' };
  }
  return { ok: true, error: null };
}

/** Scan <pluginsDir>/<id>/plugin.json — returns the raw manifest or null. */
function readManifest(id) {
  const dir = path.join(config.pluginsDir, id);
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    raw._dir = dir;
    return raw;
  } catch {
    return null; // missing/broken JSON — handled by discover()
  }
}

/** Discover + validate every plugin directory. Never throws. */
function discover() {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(config.pluginsDir, { withFileTypes: true });
  } catch {
    return out; // dir missing → no plugins
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const id = ent.name;
    const manifest = readManifest(id);
    if (!manifest) {
      out.push({ id, dir: ent.name, loaded: false, builtin: false,
        status: 'error', error: 'no parseable plugin.json in directory', hasManifest: false });
      continue;
    }
    manifestCache.set(id, manifest);
    const v = validateManifest(id, manifest._dir, manifest);
    if (!v.ok) {
      out.push({ id, dir: ent.name, loaded: false, builtin: !!manifest.builtin,
        status: 'error', error: v.error, hasManifest: true });
      continue;
    }
    out.push({ id, dir: ent.name, loaded: !!runtimes.get(id), builtin: !!manifest.builtin,
      status: 'valid', error: null, hasManifest: true });
  }
  return out;
}

/** Schema entry for a settings key (or null). */
function schemaEntry(plugin, key) {
  const schema = plugin && Array.isArray(plugin.settingsSchema) ? plugin.settingsSchema : [];
  return schema.find((s) => s.key === key) || null;
}

/** Coerce a raw value to the schema type. Returns { ok, value, error }. */
function coerceSetting(entry, value) {
  const type = entry.type || 'text';
  if (type === 'boolean') {
    if (typeof value === 'boolean') return { ok: true, value };
    if (value === 'true' || value === 1 || value === '1') return { ok: true, value: true };
    if (value === 'false' || value === 0 || value === '0' || value === '') return { ok: true, value: false };
    return { ok: false, error: `"${entry.key}" must be a boolean` };
  }
  if (type === 'number') {
    const n = typeof value === 'number' ? value : Number(String(value).trim());
    if (typeof n !== 'number' || Number.isNaN(n)) return { ok: false, error: `"${entry.key}" must be a number` };
    return { ok: true, value: n };
  }
  if (type === 'select') {
    const okOpt = (entry.options || []).some((o) => String(o.value) === String(value));
    if (!okOpt) return { ok: false, error: `"${entry.key}" must be one of: ${(entry.options || []).map((o) => String(o.value)).join(', ')}` };
    return { ok: true, value: String(value) };
  }
  return { ok: true, value: String(value) }; // text
}

// --------------------------------------------------------------------
// settings
// --------------------------------------------------------------------
/** Merged settings (schema defaults overlaid by saved values). */
function getSettings(id) {
  const manifest = readManifest(id) || manifestCache.get(id) || null;
  if (!manifest) return { ok: false, error: 'plugin not found' };
  const st = readState();
  const saved = st.settings[id] || {};
  const merged = {};
  for (const s of Array.isArray(manifest.settingsSchema) ? manifest.settingsSchema : []) {
    const entry = schemaEntry(manifest, s.key);
    if (saved[s.key] !== undefined) {
      const c = coerceSetting(entry, saved[s.key]);
      merged[s.key] = c.ok ? c.value : s.default;
    } else if (s.default !== undefined) {
      merged[s.key] = s.default;
    }
  }
  return { ok: true, settings: merged };
}

/**
 * Apply a settings patch. Only schema-declared keys are accepted; every value
 * is coerced to the declared type; unknown keys are rejected with a 400-style
 * error. Persisted immediately.
 */
function setSettings(id, patch) {
  const manifest = readManifest(id) || manifestCache.get(id) || null;
  if (!manifest) return { ok: false, error: 'plugin not found' };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'settings body must be an object' };
  }
  const schema = Array.isArray(manifest.settingsSchema) ? manifest.settingsSchema : [];
  if (!schema.length) return { ok: false, error: 'plugin declares no settingsSchema' };
  const state = readState();
  const saved = { ...(state.settings[id] || {}) };
  const errors = [];
  for (const [key, value] of Object.entries(patch)) {
    const entry = schemaEntry(manifest, key);
    if (!entry) { errors.push(`unknown settings key "${key}"`); continue; }
    const c = coerceSetting(entry, value);
    if (!c.ok) { errors.push(c.error); continue; }
    saved[key] = c.value;
  }
  if (errors.length) return { ok: false, error: errors.join('; ') };
  state.settings[id] = saved;
  writeState(state);
  return getSettings(id);
}

// --------------------------------------------------------------------
// tools (agent callables) — appended to the shared registry
// --------------------------------------------------------------------
function registerTools(id, tools) {
  // Two-phase: validate the whole batch first so a collision can never leave
  // a partially-registered tool set behind.
  for (const t of tools || []) {
    if (!t || typeof t.name !== 'string' || !t.name || typeof t.execute !== 'function') {
      throw new Error(`plugin "${id}" declared an invalid tool (needs name + execute)`);
    }
    if (registry.some((x) => x.name === t.name)) {
      throw new Error(`plugin tool "${t.name}" collides with an existing tool name`);
    }
  }
  for (const t of tools || []) {
    registry.push({ ...t, _pluginId: id, description: String(t.description || '') });
  }
}

function unregisterTools(id) {
  for (let i = registry.length - 1; i >= 0; i--) {
    if (registry[i]._pluginId === id) registry.splice(i, 1);
  }
}

// --------------------------------------------------------------------
// entry loading (error-isolated)
// --------------------------------------------------------------------
function buildCtx(id, manifest, app) {
  let chatLoopback = null;
  try { chatLoopback = require('./chatLoopback'); } catch { /* agent bridge unavailable */ }
  return {
    id,
    plugin: publicManifest(manifest),
    manifest: publicManifest(manifest),
    app,
    config,
    log: (m) => console.log(`[plugin:${id}] ${m}`),
    agent: chatLoopback ? { runAgentSession: (opts) => chatLoopback.runAgentSession(opts) } : null,
    settings: () => getSettings(id).settings || {},
    setSetting: (key, value) => {
      const r = setSettings(id, { [key]: value });
      return r.ok;
    },
    createRouter: () => express.Router(),
  };
}

function isRouter(x) {
  return !!x && typeof x === 'function' && Array.isArray(x.stack);
}

/**
 * Load (or reload) a plugin's entry module and store its router in the
 * runtime map. Throws on ANY failure — callers (enable/reload/boot) catch
 * and mark the plugin status:'error'. The router swap is atomic: the
 * dispatcher never sees a half-constructed runtime.
 */
async function loadEntry(id, app) {
  const manifest = readManifest(id) || manifestCache.get(id);
  if (!manifest) throw new Error('plugin manifest not found');
  const result = validateManifest(id, manifest._dir, manifest);
  if (!result.ok) throw new Error(result.error);
  if (!manifest.entry) return; // UI-only plugin: nothing to load
  const modPath = path.resolve(manifest._dir, manifest.entry);
  try { delete require.cache[require.resolve(modPath)]; } catch { /* fresh require anyway */ }

  let mod;
  try {
    mod = require(modPath);
  } catch (e) {
    throw new Error(`entry module failed to load: ${msg(e)}`);
  }
  const api = typeof mod === 'function' ? { register: mod } : mod || {};
  if (typeof api.register !== 'function') {
    throw new Error('entry must export a function or an object with register(ctx)');
  }

  const ctx = buildCtx(id, manifest, app);
  let outcome;
  try {
    outcome = api.register(ctx);
  } catch (e) {
    throw new Error(`register() threw: ${msg(e)}`);
  }
  // Bound the async settle — a hanging plugin must not hang the manager.
  let settled;
  try {
    settled = await Promise.race([
      Promise.resolve(outcome),
      new Promise((_, rej) => {
        const t = setTimeout(() => rej(new Error(`register() did not settle within ${config.pluginRegisterTimeoutMs}ms`)), config.pluginRegisterTimeoutMs);
        if (t.unref) t.unref();
      }),
    ]);
  } catch (e) {
    throw new Error(msg(e));
  }

  let router = null;
  if (isRouter(settled)) router = settled;
  else if (settled && isRouter(settled.router)) router = settled.router;
  else if (settled !== undefined && settled !== null && !isRouter(settled)) {
    // A non-router return value: tolerate it (it may be a handle object),
    // but log — a forgotten `return router` is a common authoring slip.
    console.log(`[plugin:${id}] register() returned a non-router value; route mounting skipped (return an Express router to mount /api/plugins/${id}/…)`);
  }

  if (Array.isArray(api.tools) && api.tools.length) {
    // Wrap every tool execute with the plugin ctx so plugin authors get the
    // richer (args, ctx) contract; the pipeline still calls execute(args).
    registerTools(id, api.tools.map((t) => ({
      ...t,
      execute: typeof t.execute === 'function' ? (args) => Promise.resolve(t.execute(args, ctx)) : t.execute,
    })));
  }
  runtimes.set(id, { router, api });
  loadErrors.delete(id);
}

/** Best-effort disable hook call (isolated — never throws to the caller). */
function unload(id) {
  const rt = runtimes.get(id);
  if (rt && rt.api && typeof rt.api.onDisable === 'function') {
    try { rt.api.onDisable(buildCtx(id, readManifest(id) || manifestCache.get(id) || {}, null)); } catch (e) {
      console.log(`[plugin:${id}] onDisable() threw (ignored): ${msg(e)}`);
    }
  }
  if (runtimes.has(id)) runtimes.delete(id);
  unregisterTools(id);
  loadErrors.delete(id);
}

// --------------------------------------------------------------------
// lifecycle
// --------------------------------------------------------------------
function isEnabled(id, state) {
  return state.enabled[id] !== false; // never persisted → enabled
}

/** Current status of one plugin ('enabled' | 'disabled' | 'error'). */
function statusOf(id, valid, state) {
  if (!valid) return 'error';
  if (runtimes.has(id)) return 'enabled';
  return state.enabled[id] === false ? 'disabled' : 'enabled';
}

/**
 * Full plugin list for the manager UI: manifest fields + live status +
 * load error. Never throws; a broken plugin surfaces as status 'error'
 * with the validation/load message.
 */
function listPlugins() {
  const state = readState();
  const out = [];
  for (const p of discover()) {
    const manifest = readManifest(p.id) || manifestCache.get(p.id) || null;
    const loaded = runtimes.has(p.id);
    const loadError = p.status === 'error' ? p.error : loadErrors.get(p.id) || null;
    let status;
    if (loadError) status = 'error';
    else if (loaded) status = 'enabled';
    else status = state.enabled[p.id] === false ? 'disabled' : 'enabled';
    out.push({
      id: p.id,
      manifest: manifest ? publicManifest(manifest) : null,
      dir: p.dir,
      status,
      enabled: status === 'enabled',
      error: loadError,
      runtime: loaded ? { hasRouter: !!(runtimes.get(p.id) || {}).router } : null,
      settings: manifest ? getSettings(p.id).settings : {},
    });
  }
  // Deterministic order: built-in first, then alphabetically.
  out.sort((a, b) => (a.manifest && a.manifest.builtin ? -1 : 0) - (b.manifest && b.manifest.builtin ? -1 : 0) || (a.id < b.id ? -1 : 1));
  return out;
}

function getPlugin(id) {
  return listPlugins().find((p) => p.id === id) || null;
}

async function setEnabled(id, enabled, app) {
  const state = readState();
  const wasEnabled = state.enabled[id] !== false;
  const loaded = runtimes.has(id);
  // Unchanged only when the requested state ALREADY holds on the runtime
  // (a default-enabled plugin that was never loaded still needs loading —
  // that is the install/enable path).
  if (enabled && loaded && wasEnabled) {
    return { ok: true, id, enabled, unchanged: true };
  }
  if (!enabled && !wasEnabled && !loaded) {
    return { ok: true, id, enabled, unchanged: true };
  }
  if (enabled) {
    // Enable: load the entry (errors surface as plugin status, the state
    // still flips — the manager UI shows the error and offers reload).
    try {
      await loadEntry(id, app || appRef);
    } catch (e) {
      loadErrors.set(id, msg(e));
      state.enabled[id] = true;
      writeState(state);
      return { ok: true, id, enabled: true, error: msg(e) };
    }
  } else {
    unload(id);
  }
  state.enabled[id] = enabled;
  writeState(state);
  return { ok: true, id, enabled };
}

async function reload(id, app) {
  const state = readState();
  const target = isEnabled(id, state);
  unload(id);
  if (target) {
    try {
      await loadEntry(id, app || appRef);
    } catch (e) {
      runtimes.delete(id);
      loadErrors.set(id, msg(e));
      return { ok: true, id, reloaded: false, error: msg(e) };
    }
  }
  return { ok: true, id, reloaded: true };
}

// --------------------------------------------------------------------
// route mounting (swappable dispatchers)
// --------------------------------------------------------------------
/**
 * Mount the per-plugin dispatcher middleware once. Requests to
 * /api/plugins/<id>/… are forwarded to the CURRENT runtime router (or 404
 * if the plugin is disabled/error/unloaded). New plugins installed at
 * runtime get their dispatcher mounted on the live app via this call.
 */
function mountRuntime(app, id) {
  if (app) appRef = app;
  if (!appRef) {
    throw new Error('plugin manager has no Express app reference — call mountAllRuntimes(app) first');
  }
  if (mounted.has(id)) return;
  mounted.add(id);
  appRef.use(`/api/plugins/${id}`, (req, res) => {
    const rt = runtimes.get(id);
    if (!rt || !rt.router) {
      return res.status(404).json({ ok: false, error: 'plugin not loaded or no routes registered' });
    }
    return rt.router(req, res);
  });
}

/** Mount dispatchers for every currently-discovered plugin id. */
function mountAllRuntimes(app) {
  if (app) appRef = app;
  for (const p of discover()) mountRuntime(null, p.id);
}

/**
 * Shared live dispatcher for /api/plugins/<id>/... — mounted once (before the
 * SPA fallback) so plugins installed at RUNTIME also get their routes, even
 * though their per-plugin dispatchers get appended after the fallback by
 * Express (app.use() appends). Reads the CURRENT runtime per request, so a
 * dangling runtime never answers stale routes.
 */
function runtimeDispatcher() {
  return (req, res) => {
    const rt = runtimes.get(req.params.id);
    if (!rt || !rt.router) {
      return res.status(404).json({ ok: false, error: 'plugin not loaded or no routes registered' });
    }
    return rt.router(req, res);
  };
}

/**
 * /plugin-assets/<id>/<file> — static files from a plugin directory.
 * The path is sandboxed: '..' escapes, absolute paths and unknown
 * extensions are rejected. Works for disabled plugins too (their UI stays
 * browsable), 404s for unknown plugin ids.
 */
function assetsRouter() {
  const router = express.Router();
  router.get('/:id/*', (req, res) => {
    const { id } = req.params;
    const manifest = readManifest(id) || manifestCache.get(id);
    if (!manifest) return res.status(404).json({ ok: false, error: 'plugin not found' });
    const rel = (req.params[0] || '').split('/').filter(Boolean).join('/');
    if (!rel) return res.status(404).json({ ok: false, error: 'missing asset path' });
    const file = path.resolve(manifest._dir, rel);
    if (file !== manifest._dir && !file.startsWith(manifest._dir + path.sep)) {
      return res.status(403).json({ ok: false, error: 'path escapes the plugin directory' });
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return res.status(404).json({ ok: false, error: 'asset not found' });
    }
    const ext = path.extname(file).toLowerCase();
    if (!ASSET_EXTS.has(ext)) {
      return res.status(403).json({ ok: false, error: `asset type .${ext} not allowed` });
    }
    res.type(MIME[ext] || 'application/octet-stream');
    res.sendFile(file);
  });
  return router;
}

// --------------------------------------------------------------------
// install / scaffold / uninstall
// --------------------------------------------------------------------
const COPY_SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'dist']);

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (COPY_SKIP.has(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/** Extract a .zip/.tar.gz/.tgz archive into dest (system tools). */
function extractArchive(archivePath, dest) {
  const ext = path.extname(archivePath).toLowerCase();
  let r = null;
  if (ext === '.zip') {
    r = spawnSync('unzip', ['-q', archivePath, '-d', dest], { stdio: 'pipe' });
  } else if (ext === '.gz' || ext === '.tgz' || ext === '.tar') {
    // tar handles .tar, .tar.gz and .tgz transparently via -xzf.
    r = spawnSync('tar', ['-xzf', archivePath, '-C', dest], { stdio: 'pipe' });
  }
  if (!r) return { ok: false, error: 'unsupported archive type (zip / tar.gz / tgz supported)' };
  if (r.status !== 0) {
    return { ok: false, error: `archive extraction failed: ${String(r.stderr || r.stdout || '').slice(0, 300)}` };
  }
  return { ok: true };
}

/** After a copy/extract, locate the plugin root (may sit in a subfolder). */
function findPluginRoot(dir) {
  if (readManifestAt(dir)) return dir;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      const sub = path.join(dir, ent.name);
      if (readManifestAt(sub)) return sub;
    }
  }
  return null;
}

function readManifestAt(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    m._dir = dir;
    return m;
  } catch { return null; }
}

/**
 * Install a plugin from a local directory or an archive (zip/tar.gz/tgz).
 * The plugin.json is validated BEFORE the copy lands in the store, and the
 * directory name must match the manifest id. New plugins default to enabled.
 */
function installFrom(sourcePath) {
  if (!sourcePath || typeof sourcePath !== 'string' || !sourcePath.trim()) {
    return { ok: false, error: 'source path is required' };
  }
  const src = path.resolve(String(sourcePath).trim());
  if (!fs.existsSync(src)) return { ok: false, error: `source not found: ${src}` };
  const isArchive = /\.(zip|tar\.gz|tgz|tar)$/i.test(src);
  if (!isArchive && !fs.statSync(src).isDirectory()) {
    return { ok: false, error: 'source must be a plugin directory or an archive' };
  }
  let staging = null;
  try {
    staging = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pagent-plugin-'));
    if (isArchive) {
      const ex = extractArchive(src, staging);
      if (!ex.ok) return ex;
    } else {
      copyDir(src, staging);
    }
    const root = findPluginRoot(staging);
    if (!root) return { ok: false, error: 'no plugin.json found in source' };
    const manifest = readManifestAt(root);
    const v = validateManifest(manifest.id, root, manifest);
    if (!v.ok) return { ok: false, error: `invalid plugin: ${v.error}` };
    const id = manifest.id;
    if (RESERVED_IDS.has(String(id).toLowerCase())) {
      return { ok: false, error: `"${id}" is a reserved plugin id` };
    }
    const dest = path.join(config.pluginsDir, id);
    if (fs.existsSync(dest)) return { ok: false, error: `plugin "${id}" is already installed` };
    fs.mkdirSync(config.pluginsDir, { recursive: true });
    copyDir(root, dest);
    manifestCache.set(id, readManifestAt(dest));
    return { ok: true, id, plugin: publicManifest(readManifestAt(dest)), enabled: true };
  } finally {
    try { if (staging) fs.rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Scaffold a starter plugin directory (manifest + backend entry + ui). */
function scaffold({ id, name, withUi = true }) {
  const cleanId = String(id || '').trim();
  if (!cleanId || !ID_RE.test(cleanId)) return { ok: false, error: `id must match ${ID_RE}` };
  if (RESERVED_IDS.has(cleanId.toLowerCase())) return { ok: false, error: `"${cleanId}" is a reserved plugin id` };
  const display = String(name || '').trim() || cleanId;
  const dir = path.join(config.pluginsDir, cleanId);
  if (fs.existsSync(dir)) return { ok: false, error: `plugin "${cleanId}" already exists` };
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    id: cleanId,
    name: display,
    version: '1.0.0',
    description: `${display} — scaffolded plugin`,
    author: 'p-agent user',
    icon: '🧩',
    entry: 'index.js',
    ...(withUi ? {
      ui: { entry: 'index.html', navLabel: display, defaultRoute: '/' },
    } : {}),
    permissions: [],
    settingsSchema: [
      { key: 'welcome', label: 'Welcome message', type: 'text', default: `Welcome to ${display}!` },
      { key: 'pollInterval', label: 'Poll interval (ms)', type: 'number', default: 5000 },
    ],
  };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'),
    `'use strict';\n// ${display} — backend entry. See README.md -> Plugin Manager.\n// module.exports may be a function, or { register, onDisable, tools }.\n// register(ctx) may return an Express Router (sync or Promise).\nmodule.exports = {\n  register(ctx) {\n    const router = ctx.createRouter();\n    router.get('/hello', (_req, res) => {\n      res.json({ ok: true, plugin: ctx.id, greeting: ctx.settings().welcome || 'hello' });\n    });\n    // Mounted under /api/plugins/${cleanId}/…\n    return router;\n  },\n};\n`);
  if (withUi) {
    fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html>
<html><head><meta charset="utf-8" /><title>${display}</title>
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;background:#0b1220;color:#e5e7eb;padding:1.5rem}code{background:#1f2937;padding:.1rem .35rem;border-radius:.3rem}</style></head>
<body>
  <h1>${display}</h1>
  <p id="line">Loading…</p>
  <script src="/js/plugin-sdk.js"></script>
  <script>
    const sdk = window.PAgentPluginSDK;
    sdk.getSettings().then((s) => {
      document.getElementById('line').textContent = s.welcome || 'Installed and enabled. Your dashboard is live.';
      localStorage.setItem('pagent-plugin-' + sdk.pluginId + '-line', 'ready');
    });
  </script>
</body></html>`);
  }
  manifestCache.set(cleanId, readManifestAt(dir));
  return { ok: true, id: cleanId, plugin: publicManifest(readManifestAt(dir)), enabled: true };
}

/** Uninstall: unload + remove the directory + forget persisted state. */
function uninstall(id) {
  const manifest = readManifest(id) || manifestCache.get(id);
  if (manifest && manifest.builtin) return { ok: false, error: 'built-in plugins cannot be uninstalled' };
  const dir = path.join(config.pluginsDir, id);
  if (!fs.existsSync(dir)) return { ok: false, error: 'plugin not found' };
  unload(id);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {
    return { ok: false, error: `failed to remove plugin directory: ${msg(e)}` };
  }
  const state = readState();
  delete state.enabled[id];
  delete state.settings[id];
  writeState(state);
  manifestCache.delete(id);
  return { ok: true, id };
}

// --------------------------------------------------------------------
// boot
// --------------------------------------------------------------------
/**
 * Boot: mount dispatchers + load every enabled plugin with an entry.
 * Fire-and-forget per plugin (Promise.allSettled) — a broken plugin only
 * marks itself error and is reported in the manager UI. Never throws.
 */
async function init(app) {
  const state = readState();
  if (app) appRef = app;
  mountAllRuntimes(appRef);
  const jobs = [];
  for (const p of discover()) {
    if (p.status !== 'valid') continue;
    const manifest = readManifest(p.id) || manifestCache.get(p.id);
    if (!manifest || !manifest.entry) continue; // UI-only plugin: nothing to load
    if (state.enabled[p.id] === false) continue; // disabled at boot
    jobs.push(
      loadEntry(p.id, appRef).catch((e) => {
        loadErrors.set(p.id, msg(e));
        console.log(`[plugin:${p.id}] load failed at boot: ${msg(e)}`);
      })
    );
  }
  if (jobs.length) await Promise.allSettled(jobs);
  const all = listPlugins();
  console.log(`[plugins] boot: ${all.filter((x) => x.status === 'enabled').length} enabled, ${all.filter((x) => x.status === 'error').length} error (${all.length} total)`);
}

module.exports = {
  init,
  listPlugins,
  getPlugin,
  setEnabled,
  reload,
  mountRuntime,
  mountAllRuntimes,
  runtimeDispatcher,
  assetsRouter,
  installFrom,
  scaffold,
  uninstall,
  getSettings,
  setSettings,
  validateManifest,
  discover,
  // test helpers
  _runtimes: runtimes,
  _unload: unload,
  STATE_FILE: config.pluginsStateFile,
};