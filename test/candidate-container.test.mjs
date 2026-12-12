import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { createBrowserOperations } from '../server/browser-runner.mjs';
import { openBrowserSession } from '../server/browser-tester.mjs';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';
import { openStore } from '../server/storage.mjs';
import { restoreProjectFilesToSqlite } from '../server/project-files-rollback.mjs';

const inContainer = process.env.BUILDER_TEST_CANDIDATE_CONTAINER === '1';
const chromium = process.env.BUILDER_TEST_CHROMIUM;
const runner = fileURLToPath(new URL('../server/browser-runner.mjs', import.meta.url));

// Synthetic project shared by the local Chromium test and the installed production launcher smoke.
const picture = createCanvas(10, 11).toBuffer('image/png');
const legacyBackend = 'function handle() { return { status: 200, body: db.list("rows") }; }';
const files = {
  'assets/sample.png': picture,
  'index.html': `<h1>Loading</h1><img id="fixture" src="assets/sample.png">
    <a href="detail.html?id=a%2Bb#summary">Details</a><script>
    fetch('/api/rows').then(res => res.json()).then(rows => document.querySelector('h1').textContent = rows[0]?.name ?? 'No rows');
  </script>`,
  'detail.html': '<link rel="stylesheet" href="assets/theme.css"><h1 id="summary"></h1><script type="module" src="assets/detail.js"></script>',
  'assets/theme.css': '#summary { color: rgb(1, 2, 3); }',
  'assets/detail.js': 'document.querySelector("h1").textContent = new URLSearchParams(location.search).get("id")',
  'server.js': 'export { handle } from "./backend/rows.js";',
  'backend/rows.js': 'export function handle() { return { status: 200, body: db.list("rows") }; }',
  'verify.js': `const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

async function verify(action) {
  if (action === 'write') {
    const db = new DatabaseSync(process.env.DATABASE);
    try {
      const row = db.prepare('SELECT value FROM records WHERE id = ?').get('fixture');
      assert.equal(JSON.parse(row.value).name, 'snapshot');
      db.prepare('UPDATE records SET value = ? WHERE id = ?').run(JSON.stringify({name: 'sandbox edit'}), 'fixture');
    } finally {
      db.close();
    }
    fs.writeFileSync('shell-result.txt', 'persistent');
  } else if (action === 'start' || action === 'stop') {
    execFileSync(process.execPath, [process.env.BROWSER_CTL, action], {stdio: 'inherit'});
  } else if (action === 'page') {
    assert.equal(fs.readFileSync('shell-result.txt', 'utf8'), 'persistent');
    const res = await fetch(process.env.PROJECT_URL);
    assert.equal(res.status, 200);
    const { chromium } = require('playwright-core');
    const browser = await chromium.connectOverCDP(process.env.CDP, {timeout: 6000});
    try {
      const page = browser.contexts().flatMap(context => context.pages())
        .find(page => page.url().startsWith(process.env.PROJECT_URL));
      assert.ok(page, 'Chromium opened the candidate URL');
      const result = page.getByRole('heading', {name: 'sandbox edit', exact: true});
      await result.waitFor({timeout: 6000});
      const image = page.locator('#fixture');
      assert.deepEqual(await image.evaluate(async img => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      }), [10, 11]);
      await page.getByRole('link', {name: 'Details'}).click();
      assert.equal(page.url(), new URL('detail.html?id=a%2Bb#summary', process.env.PROJECT_URL).href);
      const detail = page.getByRole('heading', {name: 'a+b', exact: true});
      await detail.waitFor({timeout: 6000});
      assert.equal(await detail.evaluate(heading => getComputedStyle(heading).color), 'rgb(1, 2, 3)');
    } finally {
      await browser.close();
    }
  } else if (action === 'stopped') {
    await assert.rejects(fetch(new URL('/json/version', process.env.CDP), {signal: AbortSignal.timeout(1500)}));
  }
}
verify(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });`
};

test('Agent browser operations follow native links and report the destination document', {
  skip: !chromium, timeout: 15000
}, async t => {
  const workspace = await createCandidateWorkspace({ files });
  const operations = createBrowserOperations(workspace, { executablePath: chromium });
  t.after(async () => {
    await operations.close();
    await workspace.close();
  });
  const opened = await operations.browse({ operation: 'open' });
  assert.equal(opened.status, 'passed', JSON.stringify(opened));
  const { tabId, id: documentId } = opened.browserPage.current;
  const navigated = await operations.browse({ operation: 'act', tabId, documentId, actions: [
    { action: 'click', selector: 'a' },
    { action: 'inspect', selector: '#summary' }
  ] });
  assert.equal(navigated.status, 'passed', JSON.stringify(navigated));
  assert.match(navigated.steps[1].dom, /a\+b/);
  assert.equal(navigated.browserPage.current.page, 'detail.html');
  assert.equal(navigated.browserPage.current.search, '?id=a%2Bb');
  assert.notEqual(navigated.browserPage.current.id, documentId);
});

test('legacy bitmap versions and workspaces reopen as native files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'builder-legacy-bitmap-'));
  const store = openStore(directory);
  t.after(async () => { store.db.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3 }); });
  const path = 'assets/sample.png';
  const oldFiles = { 'index.html': files['index.html'], 'server.js': legacyBackend, [path]: picture.toString('base64') };
  assert.deepEqual(store.readRevisionFiles({ id: 'old', files: JSON.stringify(oldFiles) })[path], picture);
  assert.deepEqual(store.readProjectBinary(JSON.stringify(oldFiles), path, 'old'), picture);

  const volume = join(directory, 'task');
  const root = join(volume, 'project');
  await mkdir(join(root, 'assets'), { recursive: true });
  await writeFile(join(volume, '.initialized'), '');
  for (const [name, content] of Object.entries(oldFiles)) await writeFile(join(root, name), content);
  const reopened = await createCandidateWorkspace({ reopen: true }, { persistentDirectory: volume });
  try {
    assert.deepEqual((await reopened.snapshot()).files[path], picture);
    assert.deepEqual(await readFile(join(root, path)), picture);
  } finally {
    await reopened.close();
  }
});

test('existing SQLite revisions and drafts migrate to files and can be restored for rollback', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'builder-project-file-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const project = '1'.repeat(32), revision = '2'.repeat(32), message = '3'.repeat(32), draft = '4'.repeat(32);
  const imagePath = 'images/example.png';
  const source = '<h1>Published</h1>';
  const candidate = '<h1>Draft</h1>';
  const manifest = html => JSON.stringify({ 'index.html': html, 'server.js': legacyBackend, [imagePath]: { bytes: picture.length } });
  let store = openStore(directory);
  try {
    store.run('INSERT INTO users (id,name,password) VALUES (?,?,?)', 'owner', 'owner', 'fixture');
    store.run('INSERT INTO projects (id,user_id,name,updated,active_revision) VALUES (?,?,?,?,?)', project, 'owner', 'project', 0, revision);
    store.run('INSERT INTO revisions VALUES (?,?,?,?)', revision, project, 1, manifest(source));
    store.run(`INSERT INTO messages (id,project_id,prompt,model_id,model_name,state,created)
      VALUES (?,?,?,?,?,?,?)`, message, project, 'prompt', 'fixture', 'fixture', 'failed', 0);
    store.run('INSERT INTO generation_runs (message_id,base_revision,draft_id,draft_files) VALUES (?,?,?,?)',
      message, revision, draft, manifest(candidate));
    store.run('INSERT INTO revision_binary_files VALUES (?,?,?)', revision, imagePath, picture);
    store.run('INSERT INTO draft_binary_files VALUES (?,?,?,?)', message, draft, imagePath, picture);
  } finally {
    store.db.close();
  }

  const publishedRef = 'fs:' + project + '/revisions/' + revision;
  const draftRef = 'fs:' + project + '/drafts/' + message + '/' + draft;
  function checkReferences() {
    assert.equal(store.get('SELECT files FROM revisions WHERE id = ?', revision).files, publishedRef);
    assert.equal(store.get('SELECT draft_files FROM generation_runs WHERE message_id = ?', message).draft_files, draftRef);
    assert.equal(store.get('SELECT count(*) AS total FROM revision_binary_files').total, 0);
    assert.equal(store.get('SELECT count(*) AS total FROM draft_binary_files').total, 0);
  }
  store = openStore(directory);
  try {
    checkReferences();
    assert.deepEqual(store.readRevisionFiles({ id: revision, files: publishedRef })[imagePath], picture);
    assert.deepEqual(store.readDraftFiles(message, draft, draftRef)[imagePath], picture);
    assert.equal(await store.readPreviewFile({ id: revision, files: publishedRef }, 'index.html'), source);
    assert.equal(await readFile(join(directory, 'project-files', draftRef.slice(3), 'index.html'), 'utf8'), candidate);
    assert.equal(await store.readPreviewFile({ id: revision, files: publishedRef }, '../credential.key'), null);
  } finally {
    store.db.close();
  }

  const { captureBackup } = await import('../deploy/backup.mjs');
  const previewDir = join(directory, 'previews', revision);
  await mkdir(previewDir, { recursive: true });
  const previewDb = new DatabaseSync(join(previewDir, 'data.sqlite'));
  previewDb.exec('CREATE TABLE fixture (value INTEGER)');
  previewDb.close();
  const backupDir = join(directory, 'backup');
  await mkdir(backupDir);
  await captureBackup(directory, backupDir);
  const restored = openStore(backupDir);
  try {
    assert.deepEqual(restored.readRevisionFiles({ id: revision, files: publishedRef })[imagePath], picture);
    assert.deepEqual(restored.readDraftFiles(message, draft, draftRef)[imagePath], picture);
  } finally {
    restored.db.close();
  }

  restoreProjectFilesToSqlite(directory);
  const oldDatabase = new DatabaseSync(join(directory, 'platform.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(JSON.parse(oldDatabase.prepare('SELECT files FROM revisions WHERE id = ?').get(revision).files), JSON.parse(manifest(source)));
    assert.deepEqual(JSON.parse(oldDatabase.prepare('SELECT draft_files FROM generation_runs WHERE message_id = ?').get(message).draft_files), JSON.parse(manifest(candidate)));
    assert.deepEqual(Buffer.from(oldDatabase.prepare('SELECT data FROM revision_binary_files').get().data), picture);
    assert.deepEqual(Buffer.from(oldDatabase.prepare('SELECT data FROM draft_binary_files').get().data), picture);
  } finally {
    oldDatabase.close();
  }
  store = openStore(directory);
  try {
    checkReferences();
  } finally {
    store.db.close();
  }
});

test('a workspace write downloads a binary and updates its reference as one batch', async t => {
  const original = '<h1>Before</h1>';
  const next = '<img src="images/download.png"><h1>After</h1>';
  const workspace = await createCandidateWorkspace({ files: { 'index.html': original, 'server.js': legacyBackend } });
  t.after(() => workspace.close());
  const host = createServer((request, reply) => {
    if (request.url === '/photo') return reply.end(picture);
    if (request.url === '/html') return reply.end('<html>Rate limited</html>');
    reply.statusCode = 403;
    reply.end();
  });
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => host.close(resolve)));
  const url = 'http://127.0.0.1:' + host.address().port;
  const path = 'images/download.png';
  const edits = [{ path: 'index.html', before: original, after: next }];
  await assert.rejects(workspace.applySource({ downloads: [
    { path, url: url + '/missing' }, { path: 'images/error.png', url: url + '/html' }
  ], edits }), error => {
    assert.match(error.message, /images\/download\.png 下载失败：HTTP 403/);
    assert.match(error.message, /images\/error\.png 下载失败：响应不是有效的图片/);
    assert.match(error.message, /本批未写入/);
    return true;
  });
  const unchanged = (await workspace.snapshot()).files;
  assert.equal(unchanged['index.html'], original);
  assert.ok(!Object.hasOwn(unchanged, path));
  await workspace.applySource({ downloads: [{ path, url: url + '/photo' }], edits });
  const written = (await workspace.snapshot()).files;
  assert.equal(written['index.html'], next);
  assert.deepEqual(written[path], picture);
  assert.deepEqual(await readFile(join(workspace.ready().cwd, 'images', 'download.png')), picture);
});

test('the workspace runner transfers raw bytes and keeps uploads outside the project until copied', async t => {
  const bytes = Buffer.alloc(200_000, 0xff);
  bytes.set([0, 10, 13, 0xff], 95_000);
  const chapters = Object.fromEntries(Array.from({ length: 529 }, (_, index) => [`content/book/p${index}.json`, '{}']));
  const selected = { ...chapters, 'assets/raw.bin': bytes, 'assets/empty.bin': Buffer.alloc(0), 'index.html': files['index.html'] };
  const child = spawn(process.execPath, [runner], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const exited = once(child, 'close');
  const session = openBrowserSession(child, { files: { ...files, ...selected } }, t.signal);
  t.after(async () => { session.close(); await exited; });
  const ready = await session.ready();
  assert.equal(ready.status, 'passed', JSON.stringify(ready));
  const command = await session.runCommand('"' + process.execPath + '" -e "if (process.env.SHOTS) process.exit(1)"');
  assert.equal(command.status, 'passed', JSON.stringify(command));
  const result = await session.readFiles([...Object.keys(selected), 'assets/missing.bin']);
  assert.deepEqual(result, { status: 'passed', files: { ...selected, 'assets/missing.bin': null } });

  const name = 'a'.repeat(32) + '.png';
  const upload = await session.openUploadedFile(name, picture);
  assert.deepEqual(upload, { status: 'passed', shellPath: '$ATTACHMENTS_DIR/' + name });
  assert.deepEqual((await session.readFiles([name])).files, { [name]: null });
  const copy = await session.runCommand('"' + process.execPath + '" -e "' +
    `require('node:fs').copyFileSync(require('node:path').join(process.env.ATTACHMENTS_DIR, '${name}'), 'assets/uploaded.png')` + '"');
  assert.equal(copy.status, 'passed', JSON.stringify(copy));
  assert.deepEqual((await session.readFiles(['assets/uploaded.png'])).files['assets/uploaded.png'], picture);
  const destination = '上传文件/参考资料/示例.png';
  assert.deepEqual(await session.openUploadedFile(name, picture, destination), { status: 'passed', path: destination });
  assert.deepEqual((await session.readFiles([destination])).files[destination], picture);
  assert.equal((await session.openUploadedFile(name, bytes, destination)).status, 'failed');
  assert.equal((await session.openUploadedFile(name, picture, 'assets/incorrect.png')).status, 'failed');
  assert.equal((await fetch(new URL(destination, ready.url))).status, 404);
});

test('workspace snapshots and writes accept 529 chapter files and retain the byte limit', async t => {
  const workspace = await createCandidateWorkspace({ files });
  t.after(() => workspace.close());
  const chapters = Object.fromEntries(Array.from({ length: 529 }, (_, index) => [`content/book/p${index}.json`, '{}']));
  assert.equal((await workspace.applySource({ changes: chapters })).files.length, 529);
  assert.equal((await workspace.snapshot()).files['content/book/p528.json'], '{}');

  const cwd = workspace.ready().cwd;
  const bulk = Buffer.alloc(3 * 1024 * 1024, 1);
  await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(join(cwd, `large-${index}.bin`), bulk)));
  await assert.rejects(workspace.snapshot(), { code: 'WORKSPACE_SIZE_LIMIT', message: /\d+ 字节，超过 12582912 字节上限/ });
});
test('workspace writes can safely repeat identical content and deletions', async t => {
  const workspace = await createCandidateWorkspace({ files });
  t.after(() => workspace.close());
  const path = 'repeat.txt';
  for (const content of ['sample', null]) {
    const input = { changes: { [path]: content } };
    assert.deepEqual(await workspace.applySource(input), { status: 'passed', files: [path] });
    assert.deepEqual(await workspace.applySource(input), { status: 'passed', files: [] });
  }
});

test('candidate shell, HTTP preview and restarted Chromium share one disposable SQLite workspace', {
  skip: !inContainer && !chromium && 'Set BUILDER_TEST_CHROMIUM for the local Chromium smoke',
  timeout: 100000
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'builder-snapshot-smoke-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const original = join(dir, 'source.sqlite');
  const db = new DatabaseSync(original);
  try {
    db.exec('CREATE TABLE records (collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(collection,id))');
    db.prepare('INSERT INTO records VALUES (?, ?, ?)').run('rows', 'fixture', JSON.stringify({ name: 'snapshot' }));
  } finally {
    db.close();
  }
  const snapshot = await readFile(original);
  const child = inContainer
    ? spawn('/usr/bin/sudo', ['-n', '-u', 'ai-site-builder', 'sudo', '-n', '/usr/local/sbin/ai-site-builder-browser-test'])
    : spawn(process.execPath, [runner], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  if (inContainer) child.stderr.pipe(process.stderr);
  const exited = once(child, 'close');
  const session = openBrowserSession(child, { files, database: snapshot.toString('base64') }, t.signal);
  t.after(async () => { session.close(); await exited; });
  const ready = await session.ready();
  assert.equal(ready.status, 'passed', JSON.stringify(ready));
  assert.equal(new URL(ready.url).hostname, '127.0.0.1');
  for (const action of ['write', 'start', 'page', 'stop', 'stopped', 'start', 'page']) {
    const result = await session.runCommand('node verify.js ' + action);
    assert.equal(result.status, 'passed', action + ' — ' + JSON.stringify(result));
  }
  assert.deepEqual(await readFile(original), snapshot);
});
