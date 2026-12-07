import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/storage.mjs';
import { browserTest, createBrowserOperations } from '../server/browser-runner.mjs';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';

const chrome = process.env.BUILDER_TEST_CHROMIUM;
const png = createCanvas(12, 10).toBuffer('image/png');
const files = {
  'index.html': '<!doctype html><link rel="stylesheet" href="css/theme.css"><h1>预览首屏</h1><output></output><a href="detail.html?value=a%2Bb#result">打开详情</a>' +
    '<script>fetch("/api/rows", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:"preview writes"})})' +
    '.then(() => fetch("/api/rows")).then(r => r.json()).then(rows => document.querySelector("output").textContent = rows[0].name)</script>',
  'detail.html': '<link rel="stylesheet" href="css/detail.css"><h1 id="result"></h1><script type="module" src="js/detail.js"></script>',
  'css/detail.css': '#result { color: rgb(1, 2, 3); }',
  'js/detail.js': 'document.querySelector("h1").textContent = new URLSearchParams(location.search).get("value")',
  'css/theme.css': '@font-face { font-family: Candidate; src: url(../fonts/unused.woff2); }' +
    'body { background-color: #eee; background-image: url(../images/used.png); }',
  'images/used.png': png,
  'images/unused.png': png,
  'fonts/unused.woff2': Buffer.from('unused font'),
  'server.js': 'function handle(request) { if (request.method === "POST") db.insert("rows", request.body); return {status: 200, body: db.list("rows")}; }',
};

async function localPort() {
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

const assets = fileURLToPath(new URL('../dist', import.meta.url));

async function startPreviewFixture(app, root, origin, projectFiles) {
  const registration = await app.inject({
    method: 'POST', url: '/api/register', headers: { origin }, payload: { name: 'native-preview', password: 'preview-fixture' },
  });
  assert.equal(registration.statusCode, 201, registration.body);
  const owner = registration.json().user.id;
  const cookie = registration.headers['set-cookie'].split(';')[0];
  const revision = '11111111111111111111111111111111';
  const project = '22222222222222222222222222222222';
  const seed = openStore(root);
  try {
    seed.run('INSERT INTO projects VALUES (?, ?, ?, ?, NULL)', project, owner, 'Preview latency fixture', Date.now());
    seed.transaction(() => {
      seed.insertRevision(revision, project, 1, projectFiles);
      seed.run('UPDATE projects SET active_revision = ? WHERE id = ?', revision, project);
    });
  } finally { seed.db.close(); }
  const state = join(root, 'previews', revision);
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'data.sqlite'), '');
  const url = '/api/projects/' + project + '/preview';
  const start = await app.inject({ method: 'POST', url: url + '/start', headers: { origin, cookie }, payload: {} });
  assert.equal(start.statusCode, 200, start.body);
  return { cookie, project, url };
}

test('saved previews and Agent workspaces load the same private backend modules', async t => {
  const root = await mkdtemp(join(tmpdir(), 'builder-modular-backend-'));
  const origin = 'http://127.0.0.1:3111';
  const app = await createApp({ data: root, origin, previewOrigin: 'http://preview.localhost:3112' });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const entry = 'export { setup, handle } from "./backend/routes.js";';
  const source = 'export const table = "rows";';
  const projectFiles = {
    'index.html': '<h1>Modular backend</h1>',
    'server.js': entry,
    'backend/routes.js': 'import { table } from "./data/table.mjs";' +
      'import content from "./资料/原文.txt"; import metadata from "./资料/索引.json";' +
      'export function setup() { db.insert(table, { name: "initial" }); }' +
      'export function handle({ path }) { return { status: 200, body: path.endsWith("/book") ? { content, metadata } : db.list(table) }; }',
    'backend/data/table.mjs': source,
    'backend/资料/原文.txt': '工程手册原文',
    'backend/资料/索引.json': '{"chapters":3}',
  };
  const { cookie, url } = await startPreviewFixture(app, root, origin, projectFiles);
  const preview = await app.inject({ url: url + '?frame=1', headers: { cookie } });
  const host = new URL(preview.json().previewUrl).host;
  const pageRequest = path => app.nativePreview.inject({ url: path, headers: { host } });
  assert.equal((await pageRequest('/api/rows')).statusCode, 200);
  assert.deepEqual((await pageRequest('/api/rows')).json(), []);
  assert.deepEqual((await pageRequest('/api/book')).json(), { content: '工程手册原文', metadata: { chapters: 3 } });
  assert.equal((await pageRequest('/backend/routes.js')).statusCode, 404);
  assert.equal((await pageRequest(encodeURI('/backend/资料/原文.txt'))).statusCode, 404);

  const workspace = await createCandidateWorkspace({ files: projectFiles });
  t.after(() => workspace.close());
  const rows = async () => {
    const response = await fetch(workspace.url + '/api/rows');
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await rows())[0].name, 'initial');
  assert.equal((await workspace.checkBackend()).status, 'passed');
  assert.deepEqual(await (await fetch(workspace.url + '/api/book')).json(), { content: '工程手册原文', metadata: { chapters: 3 } });
  assert.equal((await fetch(workspace.url + '/backend/data/table.mjs')).status, 404);
  assert.equal((await workspace.snapshot()).files['backend/data/table.mjs'], source);

  await workspace.applySource({ changes: { 'backend/data/table.mjs': 'export const table = "newRows";' } });
  assert.deepEqual(await rows(), []);
  assert.equal((await workspace.snapshot()).files['server.js'], entry);
  await assert.rejects(workspace.applySource({ changes: { 'backend/data/table.mjs': null } }), /找不到后端模块/);
  await assert.rejects(workspace.applySource({
    changes: { 'backend/data/table.mjs': 'export { table } from "node:fs";' },
  }), /仅支持静态导入 backend\//);
  assert.deepEqual(await rows(), []);
});

test('native preview shows the first screen before a slow background and serves only requested assets and project APIs', {
  skip: !chrome, timeout: 30000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'builder-native-preview-'));
  const port = await localPort();
  let frameUrl;
  const parent = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end('<iframe sandbox="allow-scripts allow-forms allow-same-origin" src="' + frameUrl + '"></iframe>');
  });
  await new Promise(resolve => parent.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + parent.address().port;
  const app = await createApp({ data: root, origin, previewOrigin: 'http://preview.localhost:' + port });
  const browser = await chromium.launch({
    executablePath: chrome, args: ['--no-proxy-server', '--host-resolver-rules=MAP *.preview.localhost 127.0.0.1'],
  });
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => parent.close(resolve));
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  await app.nativePreview.listen({ host: '127.0.0.1', port });

  const { cookie, project, url } = await startPreviewFixture(app, root, origin, files);
  const view = await app.inject({ url: url + '?frame=1', headers: { cookie } });
  assert.equal(view.statusCode, 200, view.body);
  const { previewUrl } = view.json();
  frameUrl = previewUrl;
  assert.equal(new URL(previewUrl).pathname, '/index.html');
  assert.equal(view.json().files, undefined);
  assert.equal((await app.nativePreview.inject({
    url: '/server.js', headers: { host: new URL(previewUrl).host },
  })).statusCode, 404);
  const entry = await app.nativePreview.inject({ url: '/index.html', headers: { host: new URL(previewUrl).host } });
  assert.equal(entry.statusCode, 200, entry.body);

  const snapshot = await app.inject({ url, headers: { cookie } });
  assert.equal(snapshot.statusCode, 200, snapshot.body);
  assert.equal(snapshot.json().files['index.html'], files['index.html']);

  const createdShare = await app.inject({
    method: 'POST', url: '/api/projects/' + project + '/share', headers: { origin, cookie }, payload: {},
  });
  assert.equal(createdShare.statusCode, 201, createdShare.body);
  const shared = new URL(createdShare.json().share.url);
  assert.equal(shared.pathname, '/index.html');
  const sharedEntry = await app.nativePreview.inject({
    url: '/index.html', headers: { host: shared.host },
  });
  assert.equal(sharedEntry.statusCode, 200, sharedEntry.body);

  const page = await browser.newPage();
  const releaseBackground = Promise.withResolvers();
  t.after(() => releaseBackground.resolve());
  const requested = [];
  page.on('request', request => requested.push(request.url()));
  page.on('requestfailed', request => requested.push(request.failure()?.errorText));
  page.on('response', response => requested.push(String(response.status())));
  page.on('console', message => { if (message.type() === 'error') requested.push(message.text()); });
  await page.route('**/images/used.png', async route => {
    await releaseBackground.promise;
    await route.continue();
  });
  const started = performance.now();
  try {
    const background = page.waitForRequest('**/images/used.png', { timeout: 6000 });
    await Promise.all([page.goto(origin + '/', { waitUntil: 'domcontentloaded' }), background])
      .catch(error => { throw new Error(error.message + ' Requests: ' + requested.join(', ')); });
    const frame = page.frameLocator('iframe');
    await frame.getByRole('heading', { name: '预览首屏' }).waitFor({ timeout: 2500 });
    await frame.locator('output').getByText('preview writes').waitFor({ timeout: 2500 });
    t.diagnostic('First screen and API visible in ' + Math.round(performance.now() - started) + ' ms while background held');
    const response = page.waitForResponse('**/images/used.png');
    releaseBackground.resolve();
    assert.equal((await response).status(), 200);
    const iframe = await page.locator('iframe').elementHandle();
    const originalFrame = await iframe.contentFrame();
    await frame.getByRole('link', { name: '打开详情' }).click();
    const detail = frame.getByRole('heading', { name: 'a+b', exact: true });
    await detail.waitFor();
    assert.equal(await detail.evaluate(heading => getComputedStyle(heading).color), 'rgb(1, 2, 3)');
    assert.equal(await (await page.locator('iframe').elementHandle()).contentFrame(), originalFrame);
    assert.equal(originalFrame.url(), new URL('detail.html?value=a%2Bb#result', frameUrl).href);
    assert.ok(!requested.some(path => /\/(?:images\/unused\.png|fonts\/unused\.woff2)$/.test(path)));
  } finally { releaseBackground.resolve(); }
});

test('standalone share links open directly and survive restart until revoked', {
  skip: !chrome || !existsSync(join(assets, 'index.html')), timeout: 55000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'builder-same-origin-preview-'));
  const origin = 'http://127.0.0.1:' + await localPort();
  const previewPort = await localPort();
  const config = { data: root, origin, assets, previewOrigin: 'http://preview.localhost:' + previewPort };
  let app = await createApp(config);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-proxy-server', '--host-resolver-rules=MAP *.preview.localhost 127.0.0.1'] });
  t.after(async () => {
    await browser.close();
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  await app.listen({ host: '127.0.0.1', port: Number(new URL(origin).port) });
  await app.nativePreview.listen({ host: '127.0.0.1', port: previewPort });
  const projectFiles = {
    'index.html': '<h1>Same-origin fixture</h1><a href="/detail.html?id=a%2Bb#result">Open detail</a>' +
      '<script>localStorage.setItem("label", "saved");</script>',
    'detail.html': '<link rel="stylesheet" href="/css/detail.css"><h1 id="result"></h1><output></output>' +
      '<button>Continue</button><script type="module" src="js/detail.js"></script>',
    'css/detail.css': '#result { color: rgb(1, 2, 3); }',
    'js/detail.js': `
      const standalone = window.top === window && !location.hostname.endsWith("127.0.0.1");
      document.querySelector('h1').textContent =
        [new URLSearchParams(location.search).get('id'), localStorage.getItem('label'), standalone].join('|');
      const response = await fetch('/api/rows', {method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'standalone works'})});
      document.querySelector('output').textContent = (await response.json())[0].name;
      document.querySelector('button').onclick = () => previewLocation.navigate('/last.html');
    `,
    'last.html': '<h1>Last document</h1><output></output><script>' +
      'fetch("/api/rows").then(r => r.json()).then(rows => document.querySelector("output").textContent = rows[0].name)' +
      '</script>',
    'server.js': files['server.js'],
  };
  const { cookie, project } = await startPreviewFixture(app, root, origin, projectFiles);
  const page = await browser.newPage();
  page.setDefaultTimeout(6500);
  await page.context().addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: origin }]);
  const ownerLink = '/preview/' + project;
  const stopped = await app.inject({ method: 'POST', url: '/api/projects/' + project + '/preview/stop',
    headers: { origin, cookie }, payload: {} });
  assert.equal(stopped.statusCode, 200, stopped.body);
  assert.equal((await app.inject({ url: ownerLink })).statusCode, 401);
  assert.equal((await app.inject({ url: ownerLink, headers: { cookie, 'sec-fetch-site': 'cross-site' } })).statusCode, 403);
  const response = await page.goto(origin + ownerLink);
  assert.equal(response.status(), 200);
  assert.match(page.url(), /\.preview\.localhost:/);
  assert.match(response.headers()['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(await page.locator('iframe').count(), 0);
  await page.getByRole('link', { name: 'Open detail' }).click();
  const detail = page.getByRole('heading', { name: 'a+b|saved|true', exact: true });
  await detail.waitFor();
  assert.equal(await detail.evaluate(heading => getComputedStyle(heading).color), 'rgb(1, 2, 3)');
  assert.match(page.url(), /detail\.html\?id=a%2Bb#result$/);
  await page.getByText('standalone works', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('heading', { name: 'Last document' }).waitFor();
  await page.getByText('standalone works', { exact: true }).waitFor();

  const created = await app.inject({ method: 'POST', url: '/api/projects/' + project + '/share',
    headers: { origin, cookie }, payload: {} });
  assert.equal(created.statusCode, 201, created.body);
  const share = new URL(created.json().share.url);
  const shareStatus = await app.inject({ url: '/api/projects/' + project + '/share', headers: { cookie } });
  assert.equal(shareStatus.json().share.url, share.href);
  const store = openStore(root);
  let legacy;
  try {
    const row = store.get('SELECT shares.*, projects.user_id FROM shares JOIN projects ON projects.id = shares.project_id WHERE project_id = ?', project);
    legacy = '/?share=' + encodeURIComponent(store.decrypt(row));
  } finally { store.db.close(); }
  const redirect = await app.inject({ url: legacy });
  assert.equal(redirect.statusCode, 302);
  assert.equal(redirect.headers.location, share.href);
  assert.equal(redirect.headers['cache-control'], 'no-store');
  const guest = await browser.newPage();
  guest.setDefaultTimeout(6500);
  const direct = await guest.goto(share.href);
  assert.equal(direct.status(), 200);
  assert.equal(direct.request().redirectedFrom(), null);
  await guest.getByRole('heading', { name: 'Same-origin fixture', exact: true }).waitFor();
  assert.equal(await guest.locator('iframe').count(), 0);
  assert.equal(new URL(guest.url()).hostname.endsWith('.preview.localhost'), true);
  await guest.getByRole('link', { name: 'Open detail' }).click();
  await guest.getByText('standalone works', { exact: true }).waitFor();
  await app.close();
  app = await createApp(config);
  await app.listen({ host: '127.0.0.1', port: Number(new URL(origin).port) });
  await app.nativePreview.listen({ host: '127.0.0.1', port: previewPort });
  assert.equal((await guest.goto(share.href)).status(), 200);
  await guest.getByRole('link', { name: 'Open detail' }).click();
  await guest.getByText('standalone works', { exact: true }).waitFor();
  await app.inject({ method: 'DELETE', url: '/api/projects/' + project + '/share', headers: { origin, cookie } });
  assert.equal((await guest.reload()).status(), 404);
  assert.equal((await app.inject({ url: legacy })).statusCode, 404);
});

test('Chromium acceptance rejects a target background it cannot decode before screenshot', {
  skip: !chrome, timeout: 15000,
}, async () => {
  const checks = { actions: [{ action: 'assert_text', value: '预览首屏' }, { action: 'screenshot', selector: 'body' }] };
  const result = await browserTest({
    ...checks, files: { ...files, 'images/used.png': Buffer.from('broken png') },
  }, { executablePath: chrome });
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.match(result.steps.at(-1).error, /无法解码背景图/);
  assert.equal(result.screenshots, undefined);
});

test('browser inspection reports transparent ancestors and covering elements', {
  skip: !chrome, timeout: 15000,
}, async () => {
  const result = await browserTest({
    files: {
      'index.html': '<div id="hidden" style="opacity:0;transition:opacity 1s"><button id="target">Open</button></div>' +
        '<div id="overlay" style="position:fixed;inset:0"></div>',
      'server.js': files['server.js']
    },
    actions: [{ action: 'inspect', selector: '#target' }],
  }, { executablePath: chrome });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  const [target] = result.steps[0].geometry;
  assert.equal(target.opacity, '1');
  assert.equal(target.hiddenAncestor.element, 'div#hidden');
  assert.equal(target.hiddenAncestor.opacity, '0');
  assert.match(target.hiddenAncestor.transition, /opacity/);
  assert.equal(target.coveredBy, 'div#overlay');
});

test('browser waits for an animated named button and supplies unique selectors for ambiguous matches', {
  skip: !chrome, timeout: 20000,
}, async () => {
  const files = {
    'index.html': '<main style="opacity:0;transform:translateX(25px);transition:all .4s">' +
      '<button class="day" data-date="2026-12-14">14</button><button class="day" data-date="2026-12-15">15</button>' +
      '<a href="detail.html">Details</a></main><script>setTimeout(()=>{' +
      'document.querySelector("main").style.cssText="opacity:1;transform:none;transition:all .4s";},400);' +
      'document.querySelectorAll(".day").forEach(button=>button.onclick=()=>button.classList.add("selected"));</script>',
    'detail.html': '<h1>Next page</h1>',
  };
  const named = { role: 'button', name: '15' };
  const result = await browserTest({ files, actions: [
    { action: 'wait_for', selector: named, match: 'unique', timeoutMs: 2400 },
    { action: 'click', selector: named },
    { action: 'assert_count', selector: 'button[data-date="2026-12-15"].selected', minCount: 1 },
    { action: 'click', selector: { role: 'link', name: 'Details' } },
    { action: 'assert_text', selector: 'h1', value: 'Next page' },
    { action: 'screenshot' },
  ] }, { executablePath: chrome });
  assert.equal(result.status, 'passed', JSON.stringify({ ...result, screenshots: undefined }));
  assert.equal(result.steps[2].page, 'index.html');
  assert.equal(result.steps[4].page, 'detail.html');
  assert.equal(result.screenshots[0].page, 'detail.html');

  const ambiguous = await browserTest({ files, actions: [{ action: 'click', selector: '.day' }] }, { executablePath: chrome });
  assert.equal(ambiguous.status, 'failed');
  assert.match(ambiguous.steps[0].error, /2/);
  assert(ambiguous.steps[0].controls.every(control => control.selector?.includes('data-date')));
  const layout = await browserTest({ files, actions: [
    { action: 'assert_layout', selector: 'a', reference: '.day', metric: 'widthDifference', comparison: 'equals', limit: 0 },
  ] }, { executablePath: chrome });
  assert.equal(layout.status, 'failed');
  assert.match(layout.steps[0].error, /\.day.*2/);
  assert(layout.steps[0].controls.every(control => control.selector?.includes('data-date')));
});

test('a Chromium renderer crash invalidates the old tab and leaves a new tab usable', {
  skip: !chrome, timeout: 20000,
}, async t => {
  const workspace = await createCandidateWorkspace({ files: { 'index.html': '<h1>Ready</h1>' } });
  let browser;
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, 'launch', async options => {
    browser = await launch(options);
    return browser;
  });
  const ops = createBrowserOperations(workspace, { executablePath: chrome });
  t.after(async () => { await ops.close(); await workspace.close(); });
  const opened = await ops.browse({ operation: 'open' });
  assert.equal(opened.status, 'passed', JSON.stringify(opened));
  const tabId = opened.browserPage.current.tabId;
  const context = browser.contexts()[0];
  const page = context.pages()[0];
  const devtools = await context.newCDPSession(page);
  const crashed = once(page, 'crash');
  const command = devtools.send('Page.crash').catch(() => {});
  await crashed;
  await command;
  assert.deepEqual((await ops.browse({ operation: 'list' })).pages, []);
  const stale = await ops.browse({ operation: 'act', tabId, actions: [{ action: 'inspect' }] });
  assert.equal(stale.errorCode, 'BROWSER_TAB_CRASHED');
  assert.equal(stale.browserPage.state, 'closed');
  assert.equal(stale.browserPage.current, undefined);
  const recovered = await ops.browse({ operation: 'open', actions: [{ action: 'inspect' }] });
  assert.equal(recovered.status, 'passed', JSON.stringify(recovered));
  assert.notEqual(recovered.browserPage.current.tabId, tabId);
});
