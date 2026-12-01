import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openBrowserSession } from '../server/browser-tester.mjs';

const inContainer = process.env.BUILDER_TEST_CANDIDATE_CONTAINER === '1';
const chromium = process.env.BUILDER_TEST_CHROMIUM;
const runner = fileURLToPath(new URL('../server/browser-runner.mjs', import.meta.url));

// Synthetic project shared by the local Chromium test and the installed production launcher smoke.
const files = {
  'index.html': `<h1>Loading</h1><script>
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
    } finally {
      await browser.close();
    }
  } else if (action === 'stopped') {
    await assert.rejects(fetch(new URL('/json/version', process.env.CDP), {signal: AbortSignal.timeout(1500)}));
  }
}
verify(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });`
};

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
