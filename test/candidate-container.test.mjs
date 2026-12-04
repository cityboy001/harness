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
import { openBrowserSession } from '../server/browser-tester.mjs';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';
import { openStore } from '../server/storage.mjs';

const inContainer = process.env.BUILDER_TEST_CANDIDATE_CONTAINER === '1';
const chromium = process.env.BUILDER_TEST_CHROMIUM;
const runner = fileURLToPath(new URL('../server/browser-runner.mjs', import.meta.url));

// Synthetic project shared by the local Chromium test and the installed production launcher smoke.
const picture = createCanvas(10, 11).toBuffer('image/png');
const files = {
  'assets/sample.png': picture,
  'index.html': `<h1>Loading</h1><img id="fixture" src="assets/sample.png"><script>
    fetch('/api/rows').then(res => res.json()).then(rows => document.querySelector('h1').textContent = rows[0].name);
  </script>`,
  'server.js': 'function handle() { return { status: 200, body: db.list("rows") }; }',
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
      const result = page.frameLocator('#preview').getByRole('heading', {name: 'sandbox edit', exact: true});
      await result.waitFor({timeout: 6000});
      const image = page.frameLocator('#preview').locator('#fixture');
      assert.deepEqual(await image.evaluate(async img => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      }), [10, 11]);
    } finally {
      await browser.close();
    }
  } else if (action === 'stopped') {
    await assert.rejects(fetch(new URL('/json/version', process.env.CDP), {signal: AbortSignal.timeout(1500)}));
  }
}
verify(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });`
};

test('legacy bitmap versions and workspaces reopen as native files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'builder-legacy-bitmap-'));
  const store = openStore(directory);
  t.after(async () => { store.db.close(); await rm(directory, { recursive: true, force: true, maxRetries: 3 }); });
  const path = 'assets/sample.png';
  const oldFiles = { 'index.html': files['index.html'], 'server.js': files['server.js'], [path]: picture.toString('base64') };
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

test('a workspace write downloads a binary and updates its reference as one batch', async t => {
  const original = '<h1>Before</h1>';
  const next = '<img src="images/download.png"><h1>After</h1>';
  const workspace = await createCandidateWorkspace({ files: { 'index.html': original, 'server.js': files['server.js'] } });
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

test('the workspace runner transfers project files as raw bytes in both directions', async t => {
  const bytes = Buffer.alloc(200_000, 0xff);
  bytes.set([0, 10, 13, 0xff], 95_000);
  const selected = { 'assets/raw.bin': bytes, 'assets/empty.bin': Buffer.alloc(0), 'index.html': files['index.html'] };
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
