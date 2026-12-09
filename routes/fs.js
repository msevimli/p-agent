/**
 * Filesystem API for the dashboard's File Explorer view.
 *
 * Thin JSON wrappers around the sandboxed file tools in tools/fileTools.js so
 * the header can browse/list, read, edit and save files without going through
 * the agentic chat loop. Paths are workspace-relative and validated by
 * resolveWithin() (nothing can escape config.workRoot).
 *
 * Endpoints:
 *   GET   /api/fs/list               ->  { ok, path, count, entries, root }
 *   GET   /api/fs/read?path=<rel>    ->  { ok, path, bytes, content } (WHOLE file)
 *   GET   /api/fs/read?path=<rel>&full=1 -> same whole-file read (compat no-op)
 *   POST  /api/fs/write              ->  { path, content } -> { ok, path, bytes, saved }
 *   POST  /api/fs/patch              ->  { path, old_text, new_text, replace_all? }
 *
 * Workspace-scoped operations (File Explorer context menu) — every one runs
 * through resolveStrict() (lexical path.resolve containment PLUS a realpath
 * check against the workspace root), so `../` traversal, absolute paths
 * outside the root and symlinks escaping the workspace are all rejected:
 *   POST /api/fs/create   { path }                -> new EMPTY file (409 if exists)
 *   POST /api/fs/mkdir    { path }                -> new folder (409 if exists)
 *   POST /api/fs/rename   { path, new_name }      -> rename within the same folder
 *   POST /api/fs/move     { path, to }            -> move into folder `to` ('' = root)
 *   POST /api/fs/delete   { path, recursive? }    -> delete file, or folder with recursive:true
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { tools, ROOT, resolveWithin, resolveStrict } = require('../tools/fileTools');

const byName = (n) => tools.find((t) => t.name === n);
const listFilesTool = byName('list_files');
const writeFileTool = byName('write_file');
const editFileTool = byName('edit_file');

const router = express.Router();

// ---------------------------------------------------------------------------
// Workspace-scoped file & folder operations (Explorer right-click context
// menu). All paths run through resolveStrict(): lexical path.resolve against
// ROOT PLUS a realpath check, so `../` traversal, absolute paths outside the
// workspace and symlinks escaping it are refused before any fs touch.
// ---------------------------------------------------------------------------

// A bare name for rename targets: one segment, no separators/dots/control chars.
const NAME_RE = /^[^/\\]+$/;
function validName(n) {
  return (
    typeof n === 'string' &&
    n.length > 0 &&
    n.length <= 200 &&
    NAME_RE.test(n) &&
    n !== '.' &&
    n !== '..' &&
    !/[\u0000-\u001f\u007f]/.test(n)
  );
}

function relOf(abs) {
  const r = path.relative(ROOT, abs);
  return r || '.';
}

function exists(abs) {
  try {
    fs.lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

function statOrNull(abs) {
  try {
    return fs.lstatSync(abs);
  } catch {
    return null;
  }
}

const bad = (res, status, msg) => res.status(status).json({ ok: false, error: msg });

// POST /api/fs/create { path } -> new EMPTY file (parent dirs auto-created)
router.post('/create', (req, res) => {
  const relPath = req.body && req.body.path;
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return bad(res, 400, 'path is required');
  }
  const abs = resolveStrict(relPath);
  if (!abs) return bad(res, 400, 'path escapes the workspace root');
  if (abs === ROOT) return bad(res, 400, 'cannot create a file at the workspace root itself');
  const name = path.basename(abs);
  if (!validName(name)) return bad(res, 400, `invalid file name: ${JSON.stringify(name)}`);
  if (exists(abs)) return bad(res, 409, `${relOf(abs)} already exists`);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, '', 'utf8');
  } catch (e) {
    return bad(res, 400, e && e.message ? e.message : String(e));
  }
  res.json({ ok: true, path: relOf(abs), created: true, directory: false });
});

// POST /api/fs/mkdir { path } -> new folder (parent dirs auto-created)
router.post('/mkdir', (req, res) => {
  const relPath = req.body && req.body.path;
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return bad(res, 400, 'path is required');
  }
  const abs = resolveStrict(relPath);
  if (!abs) return bad(res, 400, 'path escapes the workspace root');
  if (abs === ROOT) return bad(res, 400, 'cannot create the workspace root itself');
  const name = path.basename(abs);
  if (!validName(name)) return bad(res, 400, `invalid folder name: ${JSON.stringify(name)}`);
  if (exists(abs)) return bad(res, 409, `${relOf(abs)} already exists`);
  try {
    fs.mkdirSync(abs, { recursive: true });
  } catch (e) {
    return bad(res, 400, e && e.message ? e.message : String(e));
  }
  res.json({ ok: true, path: relOf(abs), created: true, directory: true });
});

// POST /api/fs/rename { path, new_name } -> rename within the same folder
router.post('/rename', (req, res) => {
  const relPath = req.body && req.body.path;
  const newName = req.body && req.body.new_name;
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return bad(res, 400, 'path is required');
  }
  const abs = resolveStrict(relPath);
  if (!abs) return bad(res, 400, 'path escapes the workspace root');
  if (abs === ROOT) return bad(res, 400, 'cannot rename the workspace root');
  if (!validName(newName)) {
    return bad(res, 400, `invalid name: ${JSON.stringify(newName)} — use a single name without / or ..`);
  }
  const oldName = path.basename(abs);
  if (oldName === newName) return bad(res, 400, 'new name is the same as the current name');
  if (!exists(abs)) return bad(res, 400, `no such file or folder: ${relOf(abs)}`);
  const dest = path.join(path.dirname(abs), newName);
  if (exists(dest)) return bad(res, 409, `${relOf(dest)} already exists`);
  try {
    fs.renameSync(abs, dest);
  } catch (e) {
    return bad(res, 400, e && e.message ? e.message : String(e));
  }
  res.json({ ok: true, path: relOf(dest), renamed: true });
});

// POST /api/fs/move { path, to } -> move into folder `to` ('' / '.' = root)
router.post('/move', (req, res) => {
  const relPath = req.body && req.body.path;
  const toRaw = req.body && req.body.to;
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return bad(res, 400, 'path is required');
  }
  const abs = resolveStrict(relPath);
  if (!abs) return bad(res, 400, 'path escapes the workspace root');
  if (abs === ROOT) return bad(res, 400, 'cannot move the workspace root');
  if (!exists(abs)) return bad(res, 400, `no such file or folder: ${relOf(abs)}`);
  const toRel = typeof toRaw === 'string' && toRaw.trim() !== '' ? toRaw : '.';
  const toAbs = resolveStrict(toRel);
  if (!toAbs) return bad(res, 400, 'move target escapes the workspace root');
  const toStat = statOrNull(toAbs);
  if (!toStat) return bad(res, 400, `move target not found: ${toRel}`);
  if (!toStat.isDirectory()) return bad(res, 400, `move target is not a folder: ${toRel}`);
  const dest = path.join(toAbs, path.basename(abs));
  // A folder must never be moved into itself or one of its own subfolders
  // (realpath comparison so symlinked targets are judged by their true path).
  const srcReal = fs.realpathSync(abs);
  const toReal = fs.realpathSync(toAbs);
  if (toReal === srcReal || toReal.startsWith(srcReal + path.sep)) {
    return bad(res, 400, 'cannot move a folder into itself or one of its subfolders');
  }
  if (exists(dest)) return bad(res, 409, `${relOf(dest)} already exists`);
  try {
    fs.renameSync(abs, dest);
  } catch (e) {
    return bad(res, 400, e && e.message ? e.message : String(e));
  }
  res.json({ ok: true, path: relOf(dest), moved: true });
});

// POST /api/fs/delete { path, recursive? } -> delete a file, or a folder
// (folders require recursive: true — the UI confirms before sending it)
router.post('/delete', (req, res) => {
  const relPath = req.body && req.body.path;
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return bad(res, 400, 'path is required');
  }
  const abs = resolveStrict(relPath);
  if (!abs) return bad(res, 400, 'path escapes the workspace root');
  if (abs === ROOT) return bad(res, 400, 'cannot delete the workspace root');
  const st = statOrNull(abs);
  if (!st) return bad(res, 400, `no such file or folder: ${relOf(abs)}`);
  const isDir = st.isDirectory();
  try {
    if (isDir) {
      if (req.body && req.body.recursive !== true) {
        return bad(res, 400, `${relOf(abs)} is a folder — pass recursive: true to delete it and its contents`);
      }
      fs.rmSync(abs, { recursive: true, force: false });
    } else {
      fs.unlinkSync(abs); // symlink leaves unlink the link itself (already realpath-checked)
    }
  } catch (e) {
    return bad(res, 400, e && e.message ? e.message : String(e));
  }
  res.json({ ok: true, path: relOf(abs), deleted: true, directory: isDir });
});

// GET /api/fs/list?path=<rel-dir>  ->  { ok, path, count, entries, root }
router.get('/list', (req, res) => {
  const p = typeof req.query.path === 'string' && req.query.path !== '' ? req.query.path : undefined;
  const result = listFilesTool.execute({ path: p });
  if (!result.ok) return res.status(400).json(result);
  // Expose the sandbox root so the UI can render a breadcrumb/label for it.
  res.json({ ...result, root: ROOT });
});

// GET /api/fs/read?path=<rel-file>[&full=1]  ->  { ok, path, bytes, content }
// Since 2026-10-29 the plain view and the editor BOTH return the whole file
// (no preview truncation marker — the agentic read_file cap + offset/limit
// still protect the chat context, but the dashboard reads directly from
// disk). The only bound is config.fsReadFullMaxChars so absurdly large
// files refuse loudly (413) instead of choking the tab. `full=1` is kept as
// a compatibility no-op for the editor's existing fetch.
router.get('/read', (req, res) => {
  if (typeof req.query.path !== 'string' || req.query.path === '') {
    return res.status(400).json({ ok: false, error: 'path query param is required' });
  }
  const abs = resolveWithin(req.query.path);
  if (!abs) return res.status(400).json({ ok: false, error: 'path escapes the allowed workspace' });
  let raw;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch (e) {
    return res.status(400).json({ ok: false, error: e && e.message ? e.message : String(e) });
  }
  const bytes = Buffer.byteLength(raw);
  if (bytes > config.fsReadFullMaxChars) {
    return res.status(413).json({
      ok: false,
      error: `file is ${bytes} bytes — too large to open in the browser editor (limit ${config.fsReadFullMaxChars} bytes)`,
    });
  }
  return res.json({ ok: true, path: req.query.path, bytes, full: true, content: raw });
});

// POST /api/fs/write  { path, content }  ->  { ok, path, bytes, saved }
// Full-content save from the editor. Sandboxed + size-capped; creating a new
// file (parent dirs auto-created) and overwriting an existing one both work.
router.post('/write', (req, res) => {
  const relPath = req.body && req.body.path;
  const content = req.body && req.body.content;
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return res.status(400).json({ ok: false, error: 'path is required' });
  }
  if (typeof content !== 'string') {
    return res.status(400).json({ ok: false, error: 'content must be a string' });
  }
  const bytes = Buffer.byteLength(content);
  if (bytes > config.fsWriteMaxChars) {
    return res.status(413).json({
      ok: false,
      error: `file too large: ${bytes} bytes (limit ${config.fsWriteMaxChars} bytes)`,
    });
  }
  const result = writeFileTool.execute({ path: relPath, content });
  if (!result.ok) return res.status(400).json(result);
  res.json({ ...result, saved: true });
});

// POST /api/fs/patch  { path, old_text, new_text, replace_all? }  ->  { ok, path, bytes }
// Targeted in-place edit (companion to the editor's full save). Reuses the
// edit_file tool semantics: exact old_text match, first occurrence replaced
// unless replace_all is set, fails cleanly when old_text is not found.
router.post('/patch', (req, res) => {
  const relPath = req.body && req.body.path;
  const oldText = req.body && req.body.old_text;
  const newText = req.body && req.body.new_text;
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    return res.status(400).json({ ok: false, error: 'path is required' });
  }
  if (typeof oldText !== 'string' || oldText === '') {
    return res.status(400).json({ ok: false, error: 'old_text must be a non-empty string' });
  }
  if (typeof newText !== 'string') {
    return res.status(400).json({ ok: false, error: 'new_text must be a string' });
  }
  const grown = Buffer.byteLength(newText) - Buffer.byteLength(oldText);
  try {
    const abs = resolveWithin(relPath);
    if (!abs) return res.status(400).json({ ok: false, error: 'path escapes the allowed workspace' });
    const currentBytes = Buffer.byteLength(fs.readFileSync(abs, 'utf8'));
    if (currentBytes + Math.max(0, grown) > config.fsWriteMaxChars) {
      return res.status(413).json({
        ok: false,
        error: `resulting file would exceed the ${config.fsWriteMaxChars} byte limit`,
      });
    }
  } catch (e) {
    return res.status(400).json({ ok: false, error: e && e.message ? e.message : String(e) });
  }
  const result = editFileTool.execute({
    path: relPath,
    old_text: oldText,
    new_text: newText,
    replace_all: !!(req.body && req.body.replace_all),
  });
  if (!result.ok) return res.status(400).json(result);
  res.json({ ...result, patched: true });
});

module.exports = router;