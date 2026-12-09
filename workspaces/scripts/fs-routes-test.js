/**
 * File explorer fs routes — wiring test for routes/fs.js:
 *   GET  /api/fs/list, GET /api/fs/read (?full=1), POST /api/fs/write, POST /api/fs/patch
 *   POST /api/fs/create|mkdir|rename|move|delete (workspace-scoped ops)
 *
 * PLIFE_WORK_ROOT is redirected to a throwaway temp dir (created + removed by
 * this test) and the size caps are shrunk via env so the boundary cases are
 * cheap. The real fileTools are exercised (the routes ARE thin wrappers), so
 * sandbox escapes must result in 400s and must never touch the real filesystem
 * outside the temp workRoot.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-routes-'));
const OUTSIDE = path.join(path.dirname(WORK), path.basename(WORK) + '-outside');
process.env.PLIFE_WORK_ROOT = WORK;
process.env.FS_WRITE_MAX_CHARS = '1024';
process.env.FS_READ_FULL_MAX_CHARS = '512';
process.env.READ_FILE_MAX_CHARS = '50'; // agentic tool cap — the fs route must NOT use it anymore

const ROOT = path.resolve(__dirname, '..', '..');
const express = require(path.join(ROOT, 'node_modules', 'express'));
const routes = require(path.join(ROOT, 'routes', 'fs.js'));

const results = [];
const t = (name, pass, info) => {
  results.push(`${pass ? 'PASS' : 'FAIL'} ${name}${info ? ' | ' + String(info) : ''}`);
};

(async () => {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use('/api/fs', routes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/fs`;

  const jpost = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  try {
    // ---- seed fixtures ----
    fs.mkdirSync(path.join(WORK, 'sub', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(WORK, 'hello.txt'), 'hello world\nfoo world\n');
    fs.writeFileSync(path.join(WORK, 'big.txt'), 'x'.repeat(300)); // > preview cap 50, < full cap 512
    fs.writeFileSync(path.join(WORK, 'huge.txt'), 'y'.repeat(700)); // > full cap 512

    // ---- list ----
    let res = await fetch(`${base}/list`);
    let data = await res.json();
    t('list: root lists entries with sandbox root', res.status === 200 && data.ok === true && Array.isArray(data.entries) && data.root === WORK, JSON.stringify(data).slice(0, 160));
    res = await fetch(`${base}/list?path=${encodeURIComponent('sub//deep')}`);
    data = await res.json();
    t('list: subdir path resolves', res.status === 200 && data.ok === true && data.path === 'sub/deep', `${res.status} ${JSON.stringify(data).slice(0, 120)}`);
    res = await fetch(`${base}/list?path=${encodeURIComponent('../')}`);
    data = await res.json();
    t('list: ..-escape refused', res.status === 400 && data.ok === false, `${res.status} ${JSON.stringify(data)}`);

    // ---- read (plain preview, capped) ----
    res = await fetch(`${base}/read?path=${encodeURIComponent('hello.txt')}`);
    data = await res.json();
    t('read: file content served', res.status === 200 && data.ok === true && data.content === 'hello world\nfoo world\n', `${res.status} ${JSON.stringify(data).slice(0, 120)}`);
    res = await fetch(`${base}/read?path=${encodeURIComponent('nope.txt')}`);
    data = await res.json();
    t('read: missing file -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await fetch(`${base}/read`);
    data = await res.json();
    t('read: missing path param -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await fetch(`${base}/read?path=${encodeURIComponent('big.txt')}`);
    data = await res.json();
    t('read: preview returns the WHOLE file (no preview truncation)', res.status === 200 && data.ok === true && data.content === 'x'.repeat(300), `len=${data.content && data.content.length}`);

    // ---- read ?full=1 (editor) ----
    res = await fetch(`${base}/read?path=${encodeURIComponent('big.txt')}&full=1`);
    data = await res.json();
    t('read full: whole file returned past preview cap', res.status === 200 && data.ok === true && data.full === true && data.content.length === 300 && data.content.includes('…[truncated') === false, `len=${data.content && data.content.length}`);
    res = await fetch(`${base}/read?path=${encodeURIComponent('huge.txt')}&full=1`);
    data = await res.json();
    t('read full: over full-read cap -> 413', res.status === 413 && data.ok === false && /too large/.test(data.error || ''), `${res.status} ${JSON.stringify(data).slice(0, 120)}`);
    res = await fetch(`${base}/read?path=${encodeURIComponent('hello.txt')}&full=1`);
    data = await res.json();
    t('read full: small file identical to plain read', res.status === 200 && data.ok === true && data.content === 'hello world\nfoo world\n', `${res.status}`);
    res = await fetch(`${base}/read?path=${encodeURIComponent('nope.txt')}&full=1`);
    data = await res.json();
    t('read full: missing file -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await fetch(`${base}/read?path=${encodeURIComponent('../x')}&full=1`);
    data = await res.json();
    t('read full: escape refused', res.status === 400 && data.ok === false, `${res.status} ${JSON.stringify(data)}`);

    // ---- write ----
    res = await jpost('/write', { path: 'sub/deep/new.txt', content: 'line1\nline2' });
    data = await res.json();
    t('write: creates file with parent dirs', res.status === 200 && data.ok === true && data.saved === true && data.bytes === 11 && fs.readFileSync(path.join(WORK, 'sub', 'deep', 'new.txt'), 'utf8') === 'line1\nline2', `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/write', { path: 'hello.txt', content: 'overwritten' });
    data = await res.json();
    t('write: overwrites existing file', res.status === 200 && data.ok === true && fs.readFileSync(path.join(WORK, 'hello.txt'), 'utf8') === 'overwritten', `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/write', { path: '../escape.txt', content: 'evil' });
    data = await res.json();
    t('write: ..-escape refused, nothing written outside', res.status === 400 && data.ok === false && !fs.existsSync(OUTSIDE + '.txt') && !fs.existsSync(path.join(path.dirname(WORK), 'escape.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/write', { path: '/etc/pwned', content: 'evil' });
    data = await res.json();
    t('write: absolute path refused', res.status === 400 && data.ok === false, `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/write', { path: 'sub', content: 'x' });
    data = await res.json();
    t('write: existing directory path -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await jpost('/write', { content: 'x' });
    data = await res.json();
    t('write: missing path -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await jpost('/write', { path: 'x.txt' });
    data = await res.json();
    t('write: missing content -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await jpost('/write', { path: 'x.txt', content: 42 });
    data = await res.json();
    t('write: non-string content -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await jpost('/write', { path: 'x.txt', content: 'z'.repeat(1100) });
    data = await res.json();
    t('write: over size cap -> 413', res.status === 413 && data.ok === false && /too large/.test(data.error || ''), `${res.status}`);

    // ---- patch ----
    fs.writeFileSync(path.join(WORK, 'patchme.txt'), 'hello world\nfoo world\n');
    res = await jpost('/patch', { path: 'patchme.txt', old_text: 'world', new_text: 'there' });
    data = await res.json();
    t('patch: first occurrence replaced', res.status === 200 && data.ok === true && data.patched === true && fs.readFileSync(path.join(WORK, 'patchme.txt'), 'utf8') === 'hello there\nfoo world\n', `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/patch', { path: 'patchme.txt', old_text: 'there', new_text: 'world', replace_all: true });
    data = await res.json();
    t('patch: replace_all replaces every occurrence', res.status === 200 && data.ok === true && fs.readFileSync(path.join(WORK, 'patchme.txt'), 'utf8') === 'hello world\nfoo world\n', `${res.status}`);
    res = await jpost('/patch', { path: 'patchme.txt', old_text: 'NOPE', new_text: 'x' });
    data = await res.json();
    t('patch: old_text not found -> 400 with the tool error', res.status === 400 && data.ok === false && /not found/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/patch', { path: 'patchme.txt', old_text: '', new_text: 'x' });
    data = await res.json();
    t('patch: empty old_text -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await jpost('/patch', { path: '../escape.txt', old_text: 'a', new_text: 'b' });
    t('patch: escape refused, nothing written outside', res.status === 400 && data.ok === false && !fs.existsSync(path.join(path.dirname(WORK), 'escape.txt')), `${res.status}`);
    fs.writeFileSync(path.join(WORK, 'grow.txt'), 'a'.repeat(900));
    res = await jpost('/patch', { path: 'grow.txt', old_text: 'a'.repeat(10), new_text: 'b'.repeat(500) });
    data = await res.json();
    t('patch: growth beyond cap -> 413, file untouched', res.status === 413 && data.ok === false && fs.readFileSync(path.join(WORK, 'grow.txt'), 'utf8').length === 900, `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/patch', { path: 'patchme.txt', new_text: 'x' });
    data = await res.json();
    t('patch: missing old_text param -> 400', res.status === 400 && data.ok === false, `${res.status}`);

    // ---- workspace-scoped ops: create --------------------------------------
    res = await jpost('/create', { path: 'made.txt' });
    data = await res.json();
    t('create: new empty file created', res.status === 200 && data.ok === true && data.created === true && fs.readFileSync(path.join(WORK, 'made.txt'), 'utf8') === '', `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/create', { path: 'made.txt' });
    data = await res.json();
    t('create: duplicate name -> 409', res.status === 409 && data.ok === false && /already exists/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/create', { path: 'hello.txt' });
    data = await res.json();
    t('create: existing file -> 409', res.status === 409 && data.ok === false && /already exists/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/create', { path: 'sub' });
    data = await res.json();
    t('create: existing folder -> 409', res.status === 409 && data.ok === false && /already exists/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/create', { path: 'sub/deep/nested.txt' });
    data = await res.json();
    t('create: parent dirs auto-created', res.status === 200 && data.ok === true && fs.existsSync(path.join(WORK, 'sub', 'deep', 'nested.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/create', { path: '../eviled.txt' });
    data = await res.json();
    t('create: ..-escape refused, nothing outside', res.status === 400 && data.ok === false && !fs.existsSync(path.join(path.dirname(WORK), 'eviled.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/create', { path: '/tmp/abs_evil.txt' });
    data = await res.json();
    t('create: absolute path refused', res.status === 400 && data.ok === false && !fs.existsSync('/tmp/abs_evil.txt'), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/create', { path: 'a/../../x.txt' });
    data = await res.json();
    t('create: normalized traversal refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(path.dirname(WORK), 'x.txt')), `${res.status} ${JSON.stringify(data)}`);

    // ---- workspace-scoped ops: mkdir ---------------------------------------
    res = await jpost('/mkdir', { path: 'newdir' });
    data = await res.json();
    t('mkdir: creates a folder', res.status === 200 && data.ok === true && data.directory === true && fs.statSync(path.join(WORK, 'newdir')).isDirectory(), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/mkdir', { path: 'newdir' });
    data = await res.json();
    t('mkdir: duplicate folder -> 409', res.status === 409 && data.ok === false && /already exists/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/mkdir', { path: 'newdir/inner' });
    data = await res.json();
    t('mkdir: nested folder created', res.status === 200 && data.ok === true && fs.statSync(path.join(WORK, 'newdir', 'inner')).isDirectory(), `${res.status}`);
    res = await jpost('/mkdir', { path: '../oops' });
    data = await res.json();
    t('mkdir: ..-escape refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(path.dirname(WORK), 'oops')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/mkdir', { path: 'sub/deep/again' });
    data = await res.json();
    t('mkdir: nested under an existing deep path', res.status === 200 && data.ok === true && fs.statSync(path.join(WORK, 'sub', 'deep', 'again')).isDirectory(), `${res.status}`);

    // ---- workspace-scoped ops: rename --------------------------------------
    res = await jpost('/rename', { path: 'made.txt', new_name: 'renamed.txt' });
    data = await res.json();
    t('rename: file renamed in place', res.status === 200 && data.ok === true && data.renamed === true && data.path === 'renamed.txt' && !fs.existsSync(path.join(WORK, 'made.txt')) && fs.existsSync(path.join(WORK, 'renamed.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'renamed.txt', new_name: 'hello.txt' });
    data = await res.json();
    t('rename: collision with existing name -> 409', res.status === 409 && data.ok === false && /already exists/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'renamed.txt', new_name: '../away.txt' });
    data = await res.json();
    t('rename: escaping name refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(path.dirname(WORK), 'away.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'renamed.txt', new_name: 'renamed.txt' });
    data = await res.json();
    t('rename: identical name refused', res.status === 400 && data.ok === false, `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'ghost.txt', new_name: 'x.txt' });
    data = await res.json();
    t('rename: missing source -> 400', res.status === 400 && data.ok === false, `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'sub/deep/nested.txt', new_name: 'moved-up.txt' });
    data = await res.json();
    t('rename: folder-scoped rename keeps the parent', res.status === 200 && data.ok === true && data.path === 'sub/deep/moved-up.txt' && fs.existsSync(path.join(WORK, 'sub', 'deep', 'moved-up.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'newdir', new_name: 'renamed-dir' });
    data = await res.json();
    t('rename: folder renamed', res.status === 200 && data.ok === true && data.path === 'renamed-dir' && !fs.existsSync(path.join(WORK, 'newdir')) && fs.statSync(path.join(WORK, 'renamed-dir')).isDirectory(), `${res.status} ${JSON.stringify(data)}`);

    // ---- workspace-scoped ops: move ----------------------------------------
    res = await jpost('/move', { path: 'renamed.txt', to: 'sub' });
    data = await res.json();
    t('move: file moved into folder', res.status === 200 && data.ok === true && data.moved === true && data.path === 'sub/renamed.txt' && !fs.existsSync(path.join(WORK, 'renamed.txt')) && fs.existsSync(path.join(WORK, 'sub', 'renamed.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'sub/renamed.txt', to: '' });
    data = await res.json();
    t('move: blank target = workspace root', res.status === 200 && data.ok === true && data.path === 'renamed.txt' && fs.existsSync(path.join(WORK, 'renamed.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'renamed.txt', to: 'renamed-dir' });
    data = await res.json();
    t('move: file into a folder', res.status === 200 && data.ok === true && data.path === 'renamed-dir/renamed.txt' && fs.existsSync(path.join(WORK, 'renamed-dir', 'renamed.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'renamed-dir/renamed.txt', to: 'nope-missing' });
    data = await res.json();
    t('move: missing target folder -> 400', res.status === 400 && data.ok === false && /target not found/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'renamed-dir/renamed.txt', to: 'hello.txt' });
    data = await res.json();
    t('move: target is a file -> 400', res.status === 400 && data.ok === false && /not a folder/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'ghost.txt', to: 'sub' });
    data = await res.json();
    t('move: missing source -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await jpost('/move', { path: 'renamed-dir', to: 'renamed-dir' });
    data = await res.json();
    t('move: folder into itself -> 400', res.status === 400 && data.ok === false && /itself/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'renamed-dir', to: 'renamed-dir/inner' });
    data = await res.json();
    t('move: folder into its own subfolder -> 400', res.status === 400 && data.ok === false && /itself/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'renamed-dir/renamed.txt', to: '../outside' });
    data = await res.json();
    t('move: target escaping the workspace -> 400', res.status === 400 && data.ok === false && !fs.existsSync(path.join(path.dirname(WORK), 'outside', 'renamed.txt')), `${res.status} ${JSON.stringify(data)}`);

    // ---- workspace-scoped ops: delete --------------------------------------
    res = await jpost('/delete', { path: 'renamed-dir/renamed.txt' });
    data = await res.json();
    t('delete: file deleted', res.status === 200 && data.ok === true && data.deleted === true && !fs.existsSync(path.join(WORK, 'renamed-dir', 'renamed.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/delete', { path: 'renamed-dir/renamed.txt' });
    data = await res.json();
    t('delete: missing file -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    fs.writeFileSync(path.join(WORK, 'renamed-dir', 'inner', 'leaf.txt'), 'x');
    res = await jpost('/delete', { path: 'renamed-dir' });
    data = await res.json();
    t('delete: folder without recursive -> 400, folder intact', res.status === 400 && data.ok === false && /recursive/.test(data.error || '') && fs.existsSync(path.join(WORK, 'renamed-dir', 'inner', 'leaf.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/delete', { path: 'renamed-dir', recursive: true });
    data = await res.json();
    t('delete: folder recursively deleted', res.status === 200 && data.ok === true && data.directory === true && !fs.existsSync(path.join(WORK, 'renamed-dir')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/delete', { path: 'sub/deep/again', recursive: true });
    data = await res.json();
    t('delete: empty folder with recursive flag', res.status === 200 && data.ok === true && data.directory === true && !fs.existsSync(path.join(WORK, 'sub', 'deep', 'again')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/delete', { path: '' });
    data = await res.json();
    t('delete: missing path -> 400', res.status === 400 && data.ok === false, `${res.status}`);
    res = await jpost('/delete', { path: '../x' });
    data = await res.json();
    t('delete: escape refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(path.dirname(WORK), 'x')), `${res.status}`);
    res = await jpost('/delete', { path: '/etc/hostname' });
    data = await res.json();
    t('delete: absolute path refused', res.status === 400 && data.ok === false, `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/delete', { path: '.' });
    data = await res.json();
    t('delete: workspace root itself refused', res.status === 400 && data.ok === false && /root/.test(data.error || ''), `${res.status} ${JSON.stringify(data)}`);

    // ---- symlink escapes (realpath containment) ----------------------------
    // A symlink inside the workspace that points OUTSIDE it must be refused
    // by every operation, even though the lexical path looks contained.
    fs.mkdirSync(path.join(OUTSIDE, 'victim'), { recursive: true });
    fs.writeFileSync(path.join(OUTSIDE, 'victim', 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(OUTSIDE, 'victim'), path.join(WORK, 'link-out'));
    fs.symlinkSync(path.join(OUTSIDE, 'victim', 'secret.txt'), path.join(WORK, 'link-file'));
    res = await jpost('/create', { path: 'link-out/evil.txt' });
    data = await res.json();
    t('symlink: create through an escaping link refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(OUTSIDE, 'victim', 'evil.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/mkdir', { path: 'link-out/evil-dir' });
    data = await res.json();
    t('symlink: mkdir through an escaping link refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(OUTSIDE, 'victim', 'evil-dir')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'link-file', new_name: 'stolen.txt' });
    data = await res.json();
    t('symlink: rename of an escaping link refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(WORK, 'stolen.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/rename', { path: 'link-out', new_name: 'exfil' });
    data = await res.json();
    t('symlink: rename of an escaping directory refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(WORK, 'exfil')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'hello.txt', to: 'link-out' });
    data = await res.json();
    t('symlink: move INTO an escaping folder refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(OUTSIDE, 'victim', 'hello.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/move', { path: 'link-file', to: 'sub' });
    data = await res.json();
    t('symlink: move of an escaping link refused', res.status === 400 && data.ok === false && !fs.existsSync(path.join(WORK, 'sub', 'secret.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/delete', { path: 'link-file' });
    data = await res.json();
    t('symlink: delete of an escaping link refused', res.status === 400 && data.ok === false && fs.existsSync(path.join(OUTSIDE, 'victim', 'secret.txt')), `${res.status} ${JSON.stringify(data)}`);
    res = await jpost('/delete', { path: 'link-out/secret.txt' });
    data = await res.json();
    t('symlink: delete THROUGH an escaping link refused', res.status === 400 && data.ok === false && fs.existsSync(path.join(OUTSIDE, 'victim', 'secret.txt')), `${res.status} ${JSON.stringify(data)}`);
    // an inside-pointing symlink stays legal (only escapes are forbidden)
    fs.symlinkSync(path.join(WORK, 'sub'), path.join(WORK, 'link-in'));
    res = await jpost('/create', { path: 'link-in/inside.txt' });
    data = await res.json();
    t('symlink: inside-pointing link still allowed', res.status === 200 && data.ok === true && fs.existsSync(path.join(WORK, 'sub', 'inside.txt')), `${res.status} ${JSON.stringify(data)}`);
  } finally {
    server.close();
    fs.rmSync(WORK, { recursive: true, force: true });
    fs.rmSync(OUTSIDE, { recursive: true, force: true });
  }

  const fails = results.filter((r) => r.startsWith('FAIL'));
  console.log(results.join('\n'));
  console.log(`\n${fails.length === 0 ? 'ALL' : fails.length + ' FAILED of'} ${results.length} PASSED`);
  process.exitCode = fails.length ? 1 : 0;
})();