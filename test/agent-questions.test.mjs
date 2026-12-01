import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';
import { buildWebsite } from '../server/generation.mjs';

const ask = (mode) => ({ message: { tool_calls: [{
  id: 'preference', type: 'function', function: {
    name: 'ask_user', arguments: JSON.stringify({
      question: '想选哪一种格式？', mode, options: [{ label: '技术报告' }, { label: '简报' }]
    })
  }
}] } });

async function fixture(t, completion, { serve = false } = {}) {
  const data = await mkdtemp(join(tmpdir(), 'agent-questions-'));
  const config = { data, origin: 'http://localhost:3000', deepseekKey: 'fixture', searchWeb: false, completion, autoRoute: false,
    assets: fileURLToPath(new URL('../dist/', import.meta.url)) };
  const app = await createApp(config);
  if (serve) config.origin = await app.listen({ port: 0, host: '127.0.0.1' });
  const { origin } = config;
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const request = (method, url, payload, cookie) => app.inject({
    method, url: '/api/' + url, payload, headers: { origin, ...(cookie && { cookie }) }
  });
  async function register(name) {
    const reg = await request('POST', 'register', { name, password: 'fixture-password' });
    assert.equal(reg.statusCode, 201);
    return reg.headers['set-cookie'].split(';')[0];
  }
  const owner = await register('owner');
  const other = await register('other');
  const project = await request('POST', 'projects', { name: '确认测试', kind: 'knowledge' }, owner);
  const path = 'projects/' + project.json().id;
  async function start(prompt) {
    const response = await request('POST', path + '/generate', { prompt }, owner);
    assert.equal(response.statusCode, 202, response.body);
    return response.json().id;
  }
  async function until(id, predicate) {
    for (let i = 0; i < 100; i++) {
      const snapshot = (await request('GET', path, undefined, owner)).json();
      const row = snapshot.messages.find(message => message.id === id);
      if (row && predicate(row)) return row;
      await wait(20);
    }
    assert.fail('The requested state did not arrive');
  }
  const question = id => until(id, row => row.agent_question);
  const finish = id => until(id, row => row.state !== 'running');
  const endpoint = (id, pending) => path + '/messages/' + id + '/questions/' + pending.id;
  return { request, origin, path, owner, other, start, question, finish, endpoint };
}

test('Agent questions pause the model, accept single or multiple choices and custom text, and reject other users', async t => {
  let completions = 0;
  const app = await fixture(t, async (_model, messages, _tokens, options) => {
    completions++;
    assert.ok(options.tools.some(tool => tool.function.name === 'ask_user'));
    const last = messages.at(-1);
    if (last.role !== 'tool') return ask(last.content.includes('多选') ? 'multiple' : 'single');
    const result = JSON.parse(last.content);
    return JSON.stringify(result);
  });
  const first = await app.start('请问我一个多选题');
  const pending = (await app.question(first)).agent_question;
  assert.equal(completions, 1);
  assert.equal(pending.mode, 'multiple');
  const url = app.endpoint(first, pending);
  assert.equal((await app.request('POST', url, { selected: ['1'] }, app.other)).statusCode, 404);
  assert.equal((await app.request('POST', url, { selected: ['missing'] }, app.owner)).statusCode, 400);
  assert.equal((await app.request('POST', url, { selected: ['2', '1'], other: '加目录' }, app.owner)).statusCode, 200);
  assert.equal((await app.request('POST', url, { selected: ['1'] }, app.owner)).statusCode, 409);
  const done = await app.finish(first);
  assert.equal(done.agent_question, undefined);
  assert.deepEqual(JSON.parse(done.response), { status: 'answered', selected: ['技术报告', '简报'], other: '加目录' });

  const second = await app.start('请问我一个单选题');
  const single = (await app.question(second)).agent_question;
  assert.equal(single.mode, 'single');
  assert.equal((await app.request('POST', app.endpoint(second, single), { selected: ['1', '2'] }, app.owner)).statusCode, 400);
  assert.equal((await app.request('POST', app.endpoint(second, single), { selected: [], other: '自定义格式' }, app.owner)).statusCode, 200);
  assert.equal(JSON.parse((await app.finish(second)).response).other, '自定义格式');

  const third = await app.start('请再问我一次');
  const waiting = (await app.question(third)).agent_question;
  await app.request('POST', app.path + '/messages/' + third + '/stop', {}, app.owner);
  assert.equal((await app.finish(third)).state, 'stopped');
  assert.equal((await app.request('POST', app.endpoint(third, waiting), { selected: ['1'] }, app.owner)).statusCode, 409);
});

test('certificate approval applies to one request only and cancellation performs no unverified read', async t => {
  const target = 'https://93.184.215.14/article?chapter=120416';
  const redirected = 'https://93.184.215.14/正文';
  const requests = [];
  t.mock.method(https, 'request', (url, options, respond) => {
    requests.push([url.href, options.rejectUnauthorized]);
    const client = new EventEmitter();
    client.end = () => queueMicrotask(() => {
      if (url.href === target && options.rejectUnauthorized) {
        client.emit('error', Object.assign(new Error('fixture expired certificate'), { code: 'CERT_HAS_EXPIRED' }));
        return;
      }
      const redirect = url.href === target;
      const response = Readable.from(redirect ? [] : [Buffer.from('<p>测试正文</p>')]);
      response.statusCode = redirect ? 302 : 200;
      response.headers = redirect ? { location: redirected } : { 'content-type': 'text/html' };
      respond(response);
    });
    return client;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let completions = 0;
  const app = await fixture(t, async (_model, messages) => {
    completions++;
    return messages.at(-1).content.includes('测试正文') ? '已读取。' : '未读取。';
  });

  const first = await app.start('请阅读 ' + target);
  const pending = (await app.question(first)).agent_question;
  assert.equal(completions, 0);
  assert.deepEqual(requests, [[target, true]]);
  assert.equal(pending.kind, 'certificate');
  assert.equal(pending.url, target);
  assert.match(pending.detail, /证书已过期/);
  assert.equal((await app.request('POST', app.endpoint(first, pending), { selected: [], other: '继续' }, app.owner)).statusCode, 400);
  assert.equal((await app.request('POST', app.endpoint(first, pending), { selected: ['continue'] }, app.owner)).statusCode, 200);
  assert.equal((await app.finish(first)).response, '已读取。');
  assert.deepEqual(requests, [[target, true], [target, false], [new URL(redirected).href, true]]);

  const second = await app.start('再读一次 ' + target);
  const pendingAgain = (await app.question(second)).agent_question;
  assert.equal((await app.request('POST', app.endpoint(second, pendingAgain), { selected: ['cancel'] }, app.owner)).statusCode, 200);
  assert.match((await app.finish(second)).response, /你已取消访问/);
  assert.deepEqual(requests.slice(3), [[target, true]]);
});

test('website time limit pauses while the user is answering', async () => {
  const result = await buildWebsite({ source: 'custom', model: 'fixture' }, '先问我', undefined,
    async (_model, messages) => messages.at(-1).role === 'tool' ? '{"answer":"已收到"}' : ask('single'), {
      timeoutMs: 200, maxTokens: 8000,
      async askUser() { await wait(300); return { status: 'answered', selected: ['1'] }; }
    });
  assert.equal(result.summary, '已收到');
});

test('a pending Agent question appears in the browser after reload and can be answered there', {
  skip: !process.env.BUILDER_TEST_CHROMIUM && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 30000
}, async t => {
  const app = await fixture(t, async (_model, messages) => {
    if (messages.at(-1).role !== 'tool') return ask('multiple');
    return '收到：' + JSON.parse(messages.at(-1).content).other;
  }, { serve: true });
  const browser = await chromium.launch({ executablePath: process.env.BUILDER_TEST_CHROMIUM, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.context().addCookies([{
    name: 'builder_session', value: app.owner.slice(app.owner.indexOf('=') + 1), url: app.origin
  }]);
  const id = await app.start('请问我想用哪种格式');
  await app.question(id);
  await page.goto(app.origin + '/?project=' + app.path.split('/').at(-1));
  await page.reload();
  await page.getByRole('button', { name: 'AI 问答', exact: true }).click();
  const card = page.locator('.agent-question-card');
  await card.getByRole('checkbox', { name: '技术报告' }).check();
  await card.getByRole('checkbox', { name: '简报' }).check();
  await card.getByRole('checkbox', { name: '其他' }).check();
  await card.getByRole('textbox', { name: '其他答案' }).fill('再加目录');
  await card.getByRole('button', { name: '提交答案' }).click();
  await page.getByText('收到：再加目录', { exact: true }).waitFor();
  await card.waitFor({ state: 'hidden' });
  assert.equal((await app.finish(id)).state, 'complete');
});
