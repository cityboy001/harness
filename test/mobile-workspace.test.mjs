import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/storage.mjs';

const executablePath = process.env.BUILDER_TEST_CHROMIUM;
const assets = fileURLToPath(new URL('../dist/', import.meta.url));

test('embedded preview loads directly, survives tab switches and refreshes on a new revision', {
  skip: !executablePath || !existsSync(join(assets, 'index.html')), timeout: 40000,
}, async t => {
  async function freePort() {
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    return port;
  }
  const [port, previewPort] = await Promise.all([freePort(), freePort()]);
  const origin = 'http://127.0.0.1:' + port;
  const data = await mkdtemp(join(tmpdir(), 'builder-mobile-workspace-'));
  const app = await createApp({
    data, origin, assets, deepseekKey: 'fixture', demo: true, autoRoute: false,
    previewOrigin: 'http://preview.localhost:' + previewPort,
  });
  const browser = await chromium.launch({
    executablePath, args: ['--no-proxy-server', '--host-resolver-rules=MAP *.preview.localhost 127.0.0.1'],
  });
  t.after(async () => {
    await browser.close();
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const signup = await app.inject({
    method: 'POST', url: '/api/register', headers: { origin },
    payload: { name: 'mobile-preview-owner', password: 'mobile-preview-test' },
  });
  assert.equal(signup.statusCode, 201, signup.body);
  const project = '22222222222222222222222222222222';
  const revision = '11111111111111111111111111111111';
  const files = {
    'index.html': '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<h1>移动预览测试</h1><label>网页草稿<input></label><a href="detail.html">详情</a><main style="height:1100px"></main><footer>页面底部</footer>',
    'detail.html': '<h1>项目详情</h1><a href="index.html">返回首页</a><script>fetch("/api/check")</script>',
    'server.js': 'function handle() { return {status:200,body:[]}; }\n' + '// Source scroll fixture\n'.repeat(75),
  };
  const store = openStore(data);
  try {
    store.transaction(() => {
      store.run('INSERT INTO projects VALUES (?, ?, ?, ?, NULL)', project, signup.json().user.id, '移动预览', Date.now());
      store.insertRevision(revision, project, 1, files);
      store.run('UPDATE projects SET active_revision = ? WHERE id = ?', revision, project);
      store.run(`INSERT INTO messages (id,project_id,prompt,model_id,model_name,state,response,created,result_type,context_usage)
        VALUES (?,?,?,'platform','DeepSeek','complete',?,?,'answer',?)`, '44444444444444444444444444444444',
        project, '先前的问题', '先前的回复\n'.repeat(90), Date.now(),
        JSON.stringify({ model: 'deepseek-flash', inputTokens: 32600, cacheHitTokens: 24450, cacheMissTokens: 8150 }));
    });
  } finally { store.db.close(); }
  const previewDatabase = join(data, 'previews', revision);
  await mkdir(previewDatabase, { recursive: true });
  const database = new DatabaseSync(join(previewDatabase, 'data.sqlite'));
  try {
    database.exec('CREATE TABLE records (collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(collection,id))');
    const insert = database.prepare('INSERT INTO records VALUES (?, ?, ?)');
    insert.run('first', 'first', '{"name":"第一张表"}');
    for (let index = 1; index <= 21; index++) {
      insert.run('second', 'record-' + index, JSON.stringify({ name: '记录 ' + index }));
    }
  } finally {
    database.close();
  }
  const cookie = signup.headers['set-cookie'].split(';')[0];
  const headers = { origin, cookie };
  const projectApi = '/api/projects/' + project;
  const started = await app.inject({ method: 'POST', url: projectApi + '/preview/start', headers, payload: {} });
  assert.equal(started.statusCode, 200, started.body);
  const share = await app.inject({ method: 'POST', url: projectApi + '/share', headers, payload: {} });
  assert.equal(share.statusCode, 201, share.body);
  await app.listen({ host: '127.0.0.1', port });

  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const requests = [];
  let proxiedRequests = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === projectApi + '/source' || path === projectApi + '/data') requests.push(path);
    if (path === projectApi + '/preview/request') proxiedRequests++;
  });
  await page.context().addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: origin }]);
  const url = origin + '/?project=' + project;
  const nav = page.getByRole('navigation', { name: '建站工作区视图' });
  const chat = page.locator('#conversation-pane');
  await app.nativePreview.listen({ host: '127.0.0.1', port: previewPort });
  await page.goto(url);
  const frame = page.locator('iframe[title="项目私有预览"]');
  const embedded = frame.contentFrame();
  await embedded.getByRole('heading', { name: '移动预览测试' }).waitFor();
  const firstPreview = new URL(await frame.getAttribute('src'));
  assert.ok(firstPreview.hostname.endsWith('.preview.localhost'));
  const apiResponse = page.waitForResponse(response => response.url() === new URL('/api/check', firstPreview).href);
  await embedded.getByRole('link', { name: '详情' }).click();
  assert.equal((await apiResponse).status(), 200);
  assert.equal(proxiedRequests, 0);
  await embedded.getByRole('heading', { name: '项目详情' }).waitFor();
  await embedded.getByRole('link', { name: '返回首页' }).click();
  await embedded.getByRole('textbox', { name: '网页草稿' }).fill('保留内嵌输入');
  await frame.evaluate(node => { node.dataset.retained = 'preview'; });
  const open = page.getByRole('link', { name: '独立预览' });
  assert.deepEqual(requests, []);
  assert.equal(await chat.isVisible(), false);
  const [preview] = await Promise.all([page.waitForEvent('popup'), open.click()]);
  await preview.getByRole('heading', { name: '移动预览测试' }).waitFor();
  assert.equal(await preview.evaluate(() => innerWidth), 390);
  assert.equal(await preview.locator('iframe').count(), 0);
  assert.equal(await frame.getAttribute('data-retained'), 'preview');
  assert.equal(await embedded.getByRole('textbox', { name: '网页草稿' }).inputValue(), '保留内嵌输入');
  await preview.getByRole('textbox', { name: '网页草稿' }).fill('保留网页输入');
  const footer = preview.getByText('页面底部');
  await footer.scrollIntoViewIfNeeded();
  assert.ok((await footer.boundingBox()).y < 844);

  await nav.getByRole('button', { name: '对话' }).click();
  const composer = page.getByRole('textbox', { name: '建站需求' });
  await composer.fill('保留对话草稿');
  await nav.getByRole('button', { name: '源码' }).click();
  const source = page.getByRole('region', { name: '源码查看器' });
  await source.waitFor();
  await page.getByRole('treeitem', { name: 'server.js' }).click();
  const sourceScroll = source.getByLabel('只读源码');
  const scrollTop = await sourceScroll.evaluate(node => {
    node.dataset.retained = 'source';
    node.scrollTop = 350;
    return node.scrollTop;
  });
  assert.ok(scrollTop > 0);
  await nav.getByRole('button', { name: '数据表' }).click();
  const table = page.getByRole('table', { name: 'second' });
  await page.getByLabel('选择表').selectOption('second');
  await page.getByRole('button', { name: '下一页' }).click();
  await table.getByText('记录 21', { exact: true }).waitFor();
  await table.evaluate(node => { node.dataset.retained = 'data'; });
  const loadedRequests = requests.slice();
  await nav.getByRole('button', { name: '预览' }).click();
  assert.equal(await frame.getAttribute('data-retained'), 'preview');
  assert.equal(await embedded.getByRole('textbox', { name: '网页草稿' }).inputValue(), '保留内嵌输入');
  assert.equal(await page.getByRole('table').count(), 0);
  await nav.getByRole('button', { name: '源码' }).click();
  assert.equal(await sourceScroll.getAttribute('data-retained'), 'source');
  assert.equal(await sourceScroll.evaluate(node => node.scrollTop), scrollTop);
  assert.equal(await page.getByRole('treeitem', { name: 'server.js' }).getAttribute('aria-pressed'), 'true');
  await nav.getByRole('button', { name: '数据表' }).click();
  assert.equal(await table.getAttribute('data-retained'), 'data');
  await table.getByText('记录 21', { exact: true }).waitFor();
  assert.deepEqual(requests, loadedRequests);
  await nav.getByRole('button', { name: '对话' }).click();
  assert.equal(await composer.inputValue(), '保留对话草稿');
  assert.equal(await preview.getByRole('textbox', { name: '网页草稿' }).inputValue(), '保留网页输入');

  const guest = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await guest.goto(share.json().share.url);
  await guest.getByRole('heading', { name: '移动预览测试' }).waitFor();
  assert.equal(await guest.evaluate(() => innerWidth), 390);
  assert.equal(await guest.locator('iframe').count(), 0);

  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await desktop.context().addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: origin }]);
  await desktop.goto(url);
  await desktop.locator('#conversation-pane').waitFor();
  await desktop.getByRole('link', { name: '独立预览' }).waitFor();
  await desktop.locator('iframe[title="项目私有预览"]').waitFor();
  assert.equal(await desktop.getByRole('navigation', { name: '建站工作区视图' }).isVisible(), false);
  await desktop.locator('.thread').evaluate(element => { element.scrollTop = 0; });
  await desktop.reload();
  await desktop.waitForFunction(() => {
    const element = document.querySelector('.thread');
    return element && element.scrollTop > 0 && element.scrollHeight - element.scrollTop - element.clientHeight < 2;
  });
  await desktop.locator('.thread-content').evaluate(element => {
    const deferredContent = document.createElement('div');
    deferredContent.style.height = '100px';
    element.append(deferredContent);
  });
  await desktop.waitForFunction(() => {
    const element = document.querySelector('.thread');
    return element && element.scrollHeight - element.scrollTop - element.clientHeight < 2;
  });

  const slider = desktop.getByRole('slider', { name: '思考强度' });
  const contextUsage = desktop.locator('.composer-context');
  assert.match(await contextUsage.innerText(), /32\.6K \/ 1M token/);
  assert.match(await contextUsage.innerText(), /剩余 96\.7%/);
  assert.match(await contextUsage.innerText(), /DeepSeek 缓存命中率\s+75%/);
  assert.equal(await desktop.getByText('思考模式', { exact: true }).count(), 0);
  const sent = [];
  await desktop.route('**' + projectApi + '/generate', async route => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 202, json: {} });
  });
  const draft = desktop.getByRole('textbox', { name: '建站需求' });
  const submit = desktop.getByRole('button', { name: '发送', exact: true });
  async function submitWithEffort(label, effort) {
    assert.equal(await slider.getAttribute('aria-valuetext'), label);
    await draft.fill('检查滑动器的请求参数');
    const response = desktop.waitForResponse(res => new URL(res.url()).pathname === projectApi + '/generate');
    await submit.click();
    await response;
    const request = sent.at(-1);
    assert.equal(request.thinking, true);
    assert.equal(request.reasoningEffort, effort);
    await desktop.waitForFunction(() => document.querySelector('textarea[aria-label="建站需求"]')?.value === '');
  }
  await submitWithEffort('低', 'low');
  await slider.press('ArrowRight');
  await submitWithEffort('高', 'high');
  const { width, height } = await slider.boundingBox();
  await slider.click({ position: { x: width - 2, y: height / 2 } });
  await submitWithEffort('最高', 'max');

  await nav.getByRole('button', { name: '预览' }).click();
  const generation = await app.inject({
    method: 'POST', url: projectApi + '/generate', headers, payload: { prompt: '生成待办网站', modelId: 'demo' },
  });
  assert.equal(generation.statusCode, 202, generation.body);
  const id = generation.json().id;
  const generationStore = new DatabaseSync(join(data, 'platform.sqlite'), { readOnly: true });
  try {
    const generationState = generationStore.prepare('SELECT state, response, result_type FROM messages WHERE id = ?');
    let result;
    for (let attempt = 0; attempt < 60; attempt++) {
      result = generationState.get(id);
      if (result?.state !== 'running') break;
      await delay(100);
    }
    assert.equal(result?.state, 'complete', result?.response);
    assert.equal(result.result_type, 'revision', result?.response);
  } finally { generationStore.close(); }
  await embedded.getByRole('heading', { name: '每日待办' }).waitFor({ timeout: 12000 });
  assert.notEqual(await frame.getAttribute('src'), firstPreview.href);
  assert.equal(await frame.getAttribute('data-retained'), 'preview');
  await desktop.reload();
  await desktop.getByRole('button', { name: '分享预览' }).click();
  const shareDialog = desktop.getByRole('dialog', { name: '分享预览' });
  const shareInput = shareDialog.getByRole('textbox', { name: /分享链接/ });
  assert.equal(await shareInput.inputValue(), share.json().share.url);
  await shareDialog.getByRole('button', { name: '更新到最新版本' }).click();
  await shareDialog.getByRole('status').getByText('原链接已更新为最新版本，访客刷新即可查看。').waitFor();
  assert.equal(await shareInput.inputValue(), share.json().share.url);
  await guest.reload();
  await guest.getByRole('heading', { name: '每日待办' }).waitFor();
});
