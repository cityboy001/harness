import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from '../server/app.mjs';
import { browserTest } from '../server/browser-runner.mjs';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';
import { demoCompletion } from '../server/demo.mjs';
import { isPublicAddress, parseEndpoint } from '../server/models.mjs';
import { inspectPreviewData } from '../server/preview-data.mjs';

const origin = 'http://localhost:3000';
const passed = (actions) => ({ status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })) });
const backend = 'function handle() { return {status: 200, body: {ok: true}}; }';
const toolResult = messages => messages.findLast(({ role }) => role === 'tool');
const modelAnswer = content => ({ message: { content } });
function modelCall(name, args = {}) {
  return { message: { tool_calls: [{ id: 'call-' + name, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] } };
}
const writeSource = files => modelCall('run_command', { command: 'fixture: ' + JSON.stringify(files) });
const verifySource = value => modelCall('run_command', { verification: 'browser', checks: {
  actions: [{ action: 'assert_text', value }]
} });
function deliverSource(result, summary = '已验证并发布') {
  return modelCall('deliver_changes', { summary, evidenceCallIds: [JSON.parse(result.content).callId] });
}
function workspaceFixture(onCommand) {
  const volumes = new Map();
  return (taskId, files, database) => {
    if (!volumes.has(taskId)) volumes.set(taskId, { ...files });
    const source = volumes.get(taskId);
    return {
      ready: () => ({ status: 'passed' }),
      snapshot: () => ({ status: 'passed', files: { ...source } }),
      async runCommand(command) {
        if (!command.startsWith('fixture: ')) return onCommand(command, database);
        Object.assign(source, JSON.parse(command.slice(9)));
        return { status: 'passed', exitCode: 0 };
      },
      async stop() {},
      async remove() { volumes.delete(taskId); }
    };
  };
}

test('project materials survive a failed task and stay out of the next published site', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-materials-'));
  const path = 'agent-materials/原始资料/工程手册（全文）.wiki';
  const original = '供下一轮读取的原文';
  const download = createServer((_request, response) => response.end(original));
  await new Promise(resolve => download.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => download.close(resolve)));
  const url = 'http://127.0.0.1:' + download.address().port + '/original.txt';
  const app = await createApp({
    data, origin, deepseekKey: 'fixture',
    async openWebWorkspace(_id, files, database) {
      const workspace = await createCandidateWorkspace({ files, database });
      return { ...workspace, stop: workspace.close, async remove() {} };
    },
    async completion(_model, messages) {
      const request = messages.find(({ role }) => role === 'user').content;
      const previous = toolResult(messages);
      if (request.startsWith('先下载资料')) {
        if (!previous) return modelCall('workspace_files', { operation: 'write', downloads: [{ url, path }] });
        assert.deepEqual(JSON.parse(previous.content).savedMaterials, [path]);
        return modelAnswer('');
      }
      if (!previous) {
        assert.ok(request.includes('可跨轮复用的资料：' + path));
        return modelCall('workspace_files', { operation: 'read', paths: [path] });
      }
      const result = JSON.parse(previous.content);
      if (result.evidenceCallIds) return deliverSource(previous);
      if (result.files?.some(file => file.path === path)) {
        assert.ok(JSON.stringify(messages).includes(original));
        return modelCall('workspace_files', { operation: 'write', changes: { 'index.html': '<h1>课本</h1>', 'server.js': backend } });
      }
      return verifySource('课本');
    },
    testBrowser(files, actions) {
      assert.equal(Object.hasOwn(files, path), false);
      return passed(actions);
    }
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let cookie;
  const request = (method, path, payload) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) }
  });
  const signup = await request('POST', 'register', { name: 'material-owner', password: 'material-test' });
  cookie = signup.headers['set-cookie'].split(';')[0];
  const project = 'projects/' + (await request('POST', 'projects', { name: '资料工作区' })).json().id;
  async function run(prompt) {
    const started = await request('POST', project + '/generate', { prompt });
    assert.equal(started.statusCode, 202, started.body);
    const { id } = started.json();
    for (let attempt = 0; attempt < 120; attempt++) {
      const result = (await request('GET', project)).json().messages.find(message => message.id === id);
      if (result?.state !== 'running') return result;
      await delay(25);
    }
    assert.fail('Expected task to finish');
  }
  assert.equal((await run('先下载资料')).state, 'failed');
  const beforePublish = await request('GET', project + '/source');
  assert.equal(beforePublish.statusCode, 200);
  assert.equal(beforePublish.json().revision, null);
  assert.deepEqual(beforePublish.json().materials.map(({ path, bytes, text }) => ({ path, bytes, text })),
    [{ path, bytes: Buffer.byteLength(original), text: 1 }]);
  const material = project + '/source/material?' + new URLSearchParams({ path });
  assert.deepEqual((await request('GET', material + '&view=1')).json(), { text: original });
  const downloadResponse = await request('GET', material);
  assert.equal(downloadResponse.body, original);
  assert.match(downloadResponse.headers['content-disposition'], /attachment; filename\*=UTF-8''/);
  assert.equal((await app.inject({ url: '/api/' + material })).statusCode, 401);
  const complete = await run('复用资料并建站');
  assert.equal(complete.state, 'complete', complete.response);
  const source = (await request('GET', project + '/source')).json();
  assert.deepEqual(Object.keys(source.files).sort(), ['index.html', 'server.js']);
});

test('generation timeouts report the interrupted stage and preserve any saved candidate', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-timeout-'));
  const app = await createApp({
    data, origin, deepseekKey: 'fixture', generationTimeoutMs: 1000, openWebWorkspace: workspaceFixture(),
    async completion(_model, messages, _maxTokens, { signal }) {
      if (messages[1].content.startsWith('等待模型')) await delay(10000, null, { signal });
      const previous = toolResult(messages);
      if (!previous) return writeSource({ 'index.html': '<h1>可继续的候选</h1>', 'server.js': backend });
      if (messages.filter(({ role }) => role === 'tool').length === 1) return modelCall('open_preview');
      return verifySource('可继续的候选');
    },
    async testBrowser(_files, _actions, signal) {
      await delay(10000, null, { signal });
    }
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let cookie;
  const request = (method, path, payload) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) }
  });
  const signup = await request('POST', 'register', { name: 'timeout-owner', password: 'timeout-test' });
  cookie = signup.headers['set-cookie'].split(';')[0];
  const project = 'projects/' + (await request('POST', 'projects', { name: '超时测试' })).json().id;
  async function waitForFailure(prompt) {
    const started = await request('POST', project + '/generate', { prompt });
    assert.equal(started.statusCode, 202, started.body);
    for (let attempt = 0; attempt < 150; attempt++) {
      const snapshot = (await request('GET', project)).json();
      const message = snapshot.messages.find(({ id }) => id === started.json().id);
      if (message?.state === 'failed') {
        assert.match(message.response, /达到 1 秒总时限/);
        assert.equal(snapshot.project.revision, null);
        return message;
      }
      await delay(20);
    }
    assert.fail('Expected a generation timeout');
  }

  const waiting = await waitForFailure('等待模型');
  assert.match(waiting.response, /可继续原任务/);
  assert.equal(waiting.has_checkpoint, 1);

  const checking = await waitForFailure('先保存候选再检查');
  assert.match(checking.response, /可继续原任务/);
  assert.equal(checking.has_checkpoint, 1);
  const preview = await request('POST', project + '/preview/start', { draft: true });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.match((await request('GET', project + '/preview')).json().files['index.html'], /可继续的候选/);
  const draftFrame = (await request('GET', project + '/preview?frame=1')).json();
  assert.equal(draftFrame.revision, preview.json().draftRevision);
  assert.match((await app.inject(draftFrame.root + 'index.html')).body, /可继续的候选/);
});

test('a browser check failure pauses the candidate and resumes the same run after reopening SQLite', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-resume-'));
  let app;
  let writes = 0;
  let checks = 0;
  let resuming = false;
  const config = {
    data, origin, deepseekKey: 'fixture', dailyUser: 1, openWebWorkspace: workspaceFixture(),
    async completion(_model, messages) {
      const previous = toolResult(messages);
      if (previous?.tool_call_id === 'call-run_command' && checks > 0) {
        return JSON.parse(previous.content).status === 'passed'
          ? deliverSource(previous, '继续使用已保存页面')
          : resuming ? verifySource('测试候选') : modelAnswer('等待复测。');
      }
      if (previous?.tool_call_id === 'call-open_preview' || checks > 0) return verifySource('测试候选');
      if (previous) return modelCall('open_preview');
      writes++;
      return writeSource({ 'index.html': '<button id="save">测试候选</button>', 'server.js': backend });
    },
    testBrowser(files, steps) {
      assert.match(files['index.html'], /测试候选/);
      if (++checks === 1) return { status: 'unavailable' };
      const executablePath = process.env.BUILDER_TEST_CHROMIUM;
      return executablePath ? browserTest({ files, actions: steps }, { executablePath }) : passed(steps);
    }
  };
  t.after(async () => {
    await app?.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  app = await createApp({ ...config, autoRoute: false });
  let cookie;
  const request = (method, path, payload) => app.inject({ method, url: '/api/' + path, payload,
    headers: { origin, ...(cookie && { cookie }) } });
  const signup = await request('POST', 'register', { name: 'resume-owner', password: 'resume-password' });
  cookie = signup.headers['set-cookie'].split(';')[0];
  const project = 'projects/' + (await request('POST', 'projects', { name: '检查点' })).json().id;
  const started = await request('POST', project + '/generate', { prompt: '生成测试网站' });
  assert.equal(started.statusCode, 202);
  const { id } = started.json();
  async function waitFor(state) {
    for (let attempt = 0; attempt < 140; attempt++) {
      const snapshot = (await request('GET', project)).json();
      if (snapshot.messages.find((message) => message.id === id)?.state === state) return snapshot;
      await delay(20);
    }
    assert.fail('Missing generation state ' + state);
  }
  const paused = await waitFor('stopped');
  assert.equal(paused.messages[0].has_checkpoint, 1);
  assert.ok(Number.isInteger(paused.messages[0].agent_elapsed_ms));
  assert.equal(paused.project.revision, null);
  assert.equal(paused.project.hasSavedDraft, true);
  await app.close();
  app = await createApp({ ...config, autoRoute: false });

  const draft = await request('POST', project + '/preview/start', { draft: true });
  assert.equal(draft.statusCode, 200, draft.body);
  assert.ok(draft.json().draftRevision);
  assert.match((await request('GET', project + '/preview')).json().files['index.html'], /测试候选/);
  resuming = true;
  const resumed = await request('POST', project + '/generate', { resumeMessageId: id });
  assert.equal(resumed.statusCode, 202, resumed.body);
  assert.equal(resumed.json().id, id);
  const completed = await waitFor('complete');
  const trace = (await request('GET', project + '/messages/' + id + '/trace')).json();
  assert.ok(trace.tools.some(tool => tool.name === 'run_command' && JSON.parse(tool.result ?? '{}').evidence?.kind === 'browser'));
  assert.ok(completed.project.revision);
  assert.equal(completed.project.hasSavedDraft, false);
  assert.equal(completed.messages[0].has_checkpoint, 0);
  assert.equal(completed.messages.length, 1);
  assert.equal(writes, 1);
  assert.equal(checks, 2);
});

test('project chats isolate messages and planner context while sharing the current revision', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-chats-'));
  const observed = [];
  const app = await createApp({
    autoRoute: false,    data, origin, demo: true, deepseekKey: 'test',
    async completion(_model, messages) {
      const memory = messages[1].content.split('\n').find(line => line.startsWith('项目历史资料：'));
      observed.push(memory ? JSON.parse(memory.slice('项目历史资料：'.length)) : { recent: [] });
      return modelAnswer('收到。');
    }
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let cookie;
  const request = (method, path, payload) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) }
  });
  const signup = await request('POST', 'register', { name: 'chat-owner', password: 'chat-password' });
  cookie = signup.headers['set-cookie'].split(';')[0];
  const project = 'projects/' + (await request('POST', 'projects', { name: '会话' })).json().id;
  const otherProject = 'projects/' + (await request('POST', 'projects', { name: '另一个项目' })).json().id;
  async function generate(prompt, chatId = null, modelId = 'platform') {
    const response = await request('POST', project + '/generate', { prompt, chatId, modelId });
    assert.equal(response.statusCode, 202, response.body);
    const messageId = response.json().id;
    for (let i = 0; i < 100; i++) {
      const snapshot = (await request('GET', project + (chatId ? '?chat=' + chatId : ''))).json();
      const turn = snapshot.messages.find(({ id }) => id === messageId);
      if (turn && turn.state !== 'running') {
        assert.equal(turn.state, 'complete', turn.response);
        return snapshot;
      }
      await delay(20);
    }
    assert.fail('Expected generation to finish');
  }

  const old = await generate('生成待办网站', null, 'demo');
  assert.ok(old.project.revision);
  const chat = (await request('POST', project + '/chats', {})).json();
  const empty = (await request('GET', project + '?chat=' + chat.id)).json();
  assert.equal(empty.project.revision, old.project.revision);
  assert.deepEqual(empty.messages, []);
  assert.deepEqual(empty.chats, [chat]);
  assert.equal((await request('GET', otherProject + '?chat=' + chat.id)).statusCode, 404);
  assert.equal((await request('POST', otherProject + '/generate', { prompt: '越权', chatId: chat.id })).statusCode, 404);

  const first = await generate('第一条独立消息', chat.id);
  assert.deepEqual(first.chats, [{ id: chat.id, title: '第一条独立消息' }]);
  assert.deepEqual(observed[0].recent, []);
  const second = await generate('第二条独立消息', chat.id);
  assert.deepEqual(second.messages.map(({ prompt }) => prompt), ['第一条独立消息', '第二条独立消息']);
  assert.deepEqual(observed[1].recent.map(({ request }) => request), ['第一条独立消息']);
  const original = (await request('GET', project)).json();
  assert.deepEqual(original.messages.map(({ prompt }) => prompt), ['生成待办网站']);
  assert.equal(original.project.revision, second.project.revision);
});

test('an unpublished first candidate can be privately previewed while browser acceptance runs', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-draft-'));
  const release = Promise.withResolvers();
  const app = await createApp({
    data, origin, deepseekKey: 'test', openWebWorkspace: workspaceFixture(),
    async completion(_model, messages) {
      const previous = toolResult(messages);
      if (!previous) return writeSource({ 'index.html': '<button>Draft</button>',
        'server.js': 'function handle(){return {status:200,body:{working:true}}}' });
      if (JSON.parse(previous.content).evidence) return deliverSource(previous);
      if (previous.tool_call_id === 'call-open_preview') return verifySource('Draft');
      return modelCall('open_preview');
    },
    async testBrowser(_files, actions) { await release.promise; return passed(actions); }
  });
  t.after(async () => {
    release.resolve();
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const request = (method, url, payload, cookie = '') => app.inject({
    method, url: '/api/' + url, payload, headers: { origin, cookie }
  });
  async function register(name) {
    const result = await request('POST', 'register', { name, password: 'draft-test' });
    return result.headers['set-cookie'].split(';')[0];
  }
  const owner = await register('draft-owner');
  const outsider = await register('draft-outsider');
  const path = 'projects/' + (await request('POST', 'projects', { name: 'Candidate' }, owner)).json().id;
  const getProject = async () => (await request('GET', path, undefined, owner)).json().project;
  const waitFor = async (field) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const project = await getProject();
      if (project[field]) return project;
      await delay(20);
    }
    assert.fail('Expected project field ' + field);
  };
  assert.equal((await request('POST', path + '/generate', { prompt: 'Create a site.' }, owner)).statusCode, 202);
  const draft = await waitFor('draftRevision');
  assert.equal(draft.revision, null);
  assert.equal((await request('GET', path + '/preview', undefined, outsider)).statusCode, 404);
  assert.equal((await request('POST', path + '/share', {}, owner)).statusCode, 409);
  const candidate = (await request('GET', path + '/preview', undefined, owner)).json();
  assert.equal(candidate.revision, draft.draftRevision);
  assert.deepEqual(Object.keys(candidate.files), ['index.html']);
  const apiRequest = { revision: candidate.revision, method: 'GET', path: '/api/check' };
  const verification = await request('POST', path + '/preview/request', apiRequest, owner);
  assert.deepEqual(verification.json(), { status: 200, body: { working: true } });
  release.resolve();
  const published = await waitFor('revision');
  assert.equal(published.draftRevision, null);
  assert.notEqual(published.revision, candidate.revision);
  assert.equal((await request('POST', path + '/preview/request', apiRequest, owner)).statusCode, 409);
});

test('the owner can stop an active browser acceptance without publishing its draft', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-stop-'));
  const browserStarted = Promise.withResolvers();
  const browserCancelled = Promise.withResolvers();
  const app = await createApp({
    data, origin, demo: true, deepseekKey: 'test', openWebWorkspace: workspaceFixture(),
    async completion(_model, messages) {
      if (!toolResult(messages)) return writeSource({ 'notice.html': '<h1>Notice</h1>' });
      return modelCall('run_command', { verification: 'browser', checks: { page: 'notice.html',
        actions: [{ action: 'assert_text', value: 'Notice' }] } });
    },
    async testBrowser(_files, _actions, signal) {
      browserStarted.resolve();
      await delay(10000, null, { signal }).catch(() => browserCancelled.resolve());
      return { status: 'passed' };
    }
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const request = (method, path, payload, cookie) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, cookie }
  });
  const owner = (await request('POST', 'register', { name: 'stop-owner', password: 'stop-test' }, '')).headers['set-cookie'].split(';')[0];
  const outsider = (await request('POST', 'register', { name: 'stop-outsider', password: 'stop-test' }, '')).headers['set-cookie'].split(';')[0];
  const created = await request('POST', 'projects', { name: 'Stop test' }, owner);
  const path = 'projects/' + created.json().id;
  const get = async () => (await request('GET', path, undefined, owner)).json();
  const start = async (modelId) => (await request('POST', path + '/generate', { prompt: 'Create a task site.', modelId }, owner)).json().id;
  async function finished(id) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const message = (await get()).messages.find((entry) => entry.id === id);
      if (message?.state !== 'running') return message;
      await delay(20);
    }
    assert.fail('timed out waiting for generation');
  }
  assert.equal((await finished(await start('demo'))).state, 'complete');
  const baseline = (await get()).project.revision;
  const id = await start('platform');
  await browserStarted.promise;
  const stop = path + '/messages/' + id + '/stop';
  assert.equal((await request('POST', stop, {}, outsider)).statusCode, 404);
  const active = (await get()).messages.find((entry) => entry.id === id);
  assert.match(active.agent_progress, /验收网站快照/);
  assert.ok(Number.isInteger(active.agent_elapsed_ms));
  const earlierProgress = active.agent_events.filter((event) => event.kind === 'progress');
  assert.equal(earlierProgress.at(-1).detail, active.agent_progress);
  assert.ok(earlierProgress.every((event) => Number.isInteger(event.elapsedMs) && event.elapsedMs <= active.agent_elapsed_ms));
  assert.equal((await request('POST', stop, {}, owner)).statusCode, 202);
  await browserCancelled.promise;
  const stopped = await finished(id);
  assert.equal(stopped.state, 'stopped');
  assert.deepEqual(stopped.agent_events, active.agent_events);
  assert.ok(stopped.agent_elapsed_ms >= earlierProgress.at(-1).elapsedMs);
  assert.equal((await get()).messages.find((entry) => entry.id === id).agent_elapsed_ms, stopped.agent_elapsed_ms);
  assert.deepEqual((await request('POST', stop, {}, owner)).json(), { state: 'stopped' });
  assert.equal((await get()).project.revision, baseline);
  assert.equal((await get()).project.preview, 'running');
});

test('complete build workflow, account boundaries and rollback', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-test-'));
  const sandboxDatabases = [];
  let wasCustom = false;
  const reasoningStarted = Promise.withResolvers();
  const finishFirstGeneration = Promise.withResolvers();
  const app = await createApp({
    data, origin, deepseekKey: 'test-platform', demo: true, dailyUser: 1, openWebWorkspace: workspaceFixture(),
    async completion(config, messages, limit, options) {
      wasCustom = config.key === 'example-secret';
      if (limit === 16) return 'OK';
      const current = messages[1].content.split('\n')[0];
      if (current === 'question only') return modelAnswer('待办数据存在项目 SQLite 中。');
      const previous = toolResult(messages);
      if (previous) {
        const result = JSON.parse(previous.content);
        if (result.error) return modelAnswer(result.error);
        if (result.evidence) return deliverSource(previous);
        return verifySource('每日待办');
      }
      if (config.platform) {
        assert.equal(limit, 64000);
        options.onReasoning('正在规划页面。');
        reasoningStarted.resolve();
        await finishFirstGeneration.promise;
        options.onReasoning('已确定数据结构。');
      }
      if (current === 'broken backend') {
        return writeSource({ 'server.js': "function setup() { db.insert('tasks', {title:'should roll back'}); throw Error('broken'); } function handle() {}" });
      }
      const revised = current === '按完成状态筛选';
      const fixture = JSON.parse(demoCompletion(config, [{ content: revised ? '清单列出当前不可变版本的文件。' : '' }]));
      return writeSource(revised ? fixture.changes : fixture.files);
    },
    testBrowser(_files, actions, _signal, context) {
      sandboxDatabases.push(context?.database);
      return passed(actions);
    }
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const request = (method, path, payload, cookie, requestOrigin = origin) => app.inject({
    method, url: '/api/' + path, payload,
    headers: { origin: requestOrigin, ...(cookie ? { cookie } : {}) }
  });
  const register = async (name) => {
    const result = await request('POST', 'register', { name, password: '123456' });
    assert.equal(result.statusCode, 201, result.body);
    return result.headers['set-cookie'].split(';')[0];
  };
  assert.equal((await request('POST', 'register', { name: 'builder-one', password: '12345' })).statusCode, 400);
  const owner = await register('builder-one');
  const outsider = await register('builder-two');
  const projectResponse = await request('POST', 'projects', { name: '每日待办' }, owner);
  assert.equal(projectResponse.statusCode, 201);
  const project = 'projects/' + projectResponse.json().id;

  async function complete(prompt, modelId = 'platform') {
    const result = await request('POST', project + '/generate', { prompt, modelId }, owner);
    assert.equal(result.statusCode, 202, result.body);
    for (let attempt = 0; attempt < 100; attempt++) {
      const item = (await request('GET', project, undefined, owner)).json().messages.find((message) => message.id === result.json().id);
      if (item.state !== 'running') return item;
      await delay(40);
    }
    assert.fail('Generation failed to complete');
  }

  const initialGeneration = complete('做一个待办网站');
  await reasoningStarted.promise;
  let reasoningPath;
  try {
    const inProgress = (await request('GET', project, undefined, owner)).json().messages[0];
    assert.equal(inProgress.state, 'running');
    assert.equal(inProgress.has_reasoning, 1);
    assert.equal(Object.hasOwn(inProgress, 'reasoning'), false);
    reasoningPath = project + '/messages/' + inProgress.id + '/reasoning';
    assert.equal((await request('GET', reasoningPath, undefined, owner)).json().reasoning, '正在规划页面。');
    assert.equal((await request('GET', reasoningPath, undefined, outsider)).statusCode, 404);
  } finally {
    finishFirstGeneration.resolve();
  }
  assert.equal((await initialGeneration).state, 'complete');
  assert.deepEqual(sandboxDatabases, [undefined]);
  assert.equal((await request('GET', reasoningPath, undefined, owner)).json().reasoning, '正在规划页面。已确定数据结构。');
  const source = (await request('GET', project + '/source', undefined, owner)).json();
  assert.equal(source.version, 1);
  assert.match(source.files['server.js'], /function handle/);
  const previewPath = project + '/preview';
  const initialPreview = await request('GET', previewPath, undefined, owner);
  assert.equal(initialPreview.statusCode, 200, initialPreview.body);
  assert.equal(Object.hasOwn(initialPreview.json().files, 'server.js'), false);
  const frameResponse = await request('GET', previewPath + '?frame=1', undefined, owner);
  assert.equal(frameResponse.statusCode, 200, frameResponse.body);
  const frame = frameResponse.json();
  assert.deepEqual(Object.keys(frame).sort(), ['pages', 'revision', 'root']);
  assert.equal(frame.revision, source.revision);
  const home = await app.inject(frame.root + 'index.html');
  assert.equal(home.statusCode, 200, home.body);
  assert.match(home.headers['content-type'], /^text\/html/);
  assert.match(home.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.match(home.body, /builder-preview-site/);
  assert.equal((await app.inject(frame.root + 'server.js')).statusCode, 404);
  assert.equal((await app.inject(frame.root.replace(source.revision, '0'.repeat(32)) + 'index.html')).statusCode, 401);
  assert.equal((await request('GET', previewPath + '?frame=1', undefined, outsider)).statusCode, 404);
  const call = (method, path, body, revision = source.revision, cookie = owner) =>
    request('POST', previewPath + '/request', { method, path, body, revision }, cookie);
  const added = (await call('POST', '/api/tasks', { title: '持久化这条记录' })).json();
  assert.equal(added.status, 201);
  assert.equal((await call('PATCH', '/api/tasks/' + added.body.id, { done: true })).json().body.done, true);
  assert.equal((await request('GET', previewPath, undefined, outsider)).statusCode, 404);
  assert.equal((await request('GET', project + '/source', undefined, outsider)).statusCode, 404);
  assert.equal((await request('POST', project + '/preview/stop', {}, owner, 'null')).statusCode, 403);
  assert.equal((await request('POST', project + '/generate', { prompt: '超过额度' }, owner)).statusCode, 429);

  const shareAdmin = project + '/share';
  const day = 86400000;
  assert.equal((await request('POST', shareAdmin, { days: 8 }, owner)).statusCode, 400);
  const beforeShare = Date.now();
  const shareCreated = await request('POST', shareAdmin, { days: 2 }, owner);
  assert.equal(shareCreated.statusCode, 201, shareCreated.body);
  const firstLink = shareCreated.json().share;
  assert.ok(firstLink.expires >= beforeShare + 2 * day && firstLink.expires <= Date.now() + 2 * day);
  assert.equal(firstLink.version, 1);
  assert.equal((await request('GET', shareAdmin, undefined, owner)).json().share.url, firstLink.url);
  assert.equal((await request('GET', shareAdmin, undefined, outsider)).statusCode, 404);
  const sharePath = 'shares/' + new URL(firstLink.url).searchParams.get('share');
  const shared = (await request('GET', sharePath)).json();
  assert.equal(shared.name, '每日待办');
  assert.equal(Object.hasOwn(shared.files, 'server.js'), false);
  const sharedFrame = (await request('GET', sharePath + '?frame=1')).json();
  assert.deepEqual(Object.keys(sharedFrame).sort(), ['name', 'pages', 'revision', 'root']);
  assert.equal((await app.inject(sharedFrame.root + 'index.html')).statusCode, 200);
  assert.equal((await app.inject(sharedFrame.root + 'server.js')).statusCode, 404);
  const guestCall = (method, body) => request('POST', sharePath + '/request', {
    revision: shared.revision, path: '/api/tasks', method, body
  });
  const anonymousStart = await guestCall('GET');
  assert.equal(anonymousStart.statusCode, 200, anonymousStart.body);
  assert.deepEqual(anonymousStart.json().body, []);
  assert.equal((await guestCall('POST', { title: '访客待办' })).json().status, 201);
  assert.deepEqual((await call('GET', '/api/tasks')).json().body, [{ ...added.body, done: true }]);

  const modelSettings = { name: 'My model', key: 'example-secret', model: 'custom-model', baseUrl: 'https://api.example.com/v1' };
  const model = (await request('POST', 'models', modelSettings, owner)).json();
  assert.equal(model.key, undefined);
  assert.equal((await request('GET', 'models', undefined, outsider)).json().some((item) => item.id === model.id), false);
  assert.equal((await request('POST', 'models/test', { ...modelSettings, key: '', id: model.id }, owner)).statusCode, 200);
  assert.equal(wasCustom, true);
  const reply = await complete('question only', model.id);
  assert.equal(reply.state, 'complete');
  assert.equal(reply.result_type, 'answer');
  assert.equal(reply.response, '待办数据存在项目 SQLite 中。');
  assert.equal((await request('GET', project + '/source', undefined, owner)).json().revision, source.revision);
  assert.equal((await call('GET', '/api/tasks')).json().body.length, 1);
  assert.equal((await complete('broken backend', model.id)).state, 'failed');
  assert.equal((await call('GET', '/api/tasks')).json().body.length, 1);
  assert.equal((await complete('按完成状态筛选', model.id)).state, 'complete');
  const sandboxPath = join(data, 'verification-copy.sqlite');
  await writeFile(sandboxPath, Buffer.from(sandboxDatabases.at(-1), 'base64'));
  const sandbox = new DatabaseSync(sandboxPath);
  try {
    assert.deepEqual(sandbox.prepare('SELECT name FROM sqlite_schema WHERE type = ?').all('table').map(row => row.name), ['records']);
    const rows = sandbox.prepare('SELECT value FROM records WHERE collection = ?').all('tasks');
    assert.deepEqual(rows.map(row => JSON.parse(row.value).title), ['持久化这条记录']);
    sandbox.exec('DELETE FROM records');
  } finally {
    sandbox.close();
  }
  const latest = (await request('GET', project + '/source', undefined, owner)).json();
  assert.equal(latest.version, 2);
  assert.match(latest.files['index.html'], /已完成/);
  assert.equal((await call('GET', '/api/tasks')).statusCode, 409);
  assert.deepEqual((await call('GET', '/api/tasks', null, latest.revision)).json().body, [{ ...added.body, done: true }]);
  assert.equal((await request('GET', sharePath)).json().version, 1);
  assert.equal((await request('GET', shareAdmin, undefined, owner)).json().share.current, false);
  assert.equal((await guestCall('GET')).json().body[0].title, '访客待办');
  const replacement = await request('POST', shareAdmin, {}, owner);
  assert.equal(replacement.statusCode, 200);
  assert.equal(replacement.json().share.version, 2);
  assert.equal(replacement.json().share.current, true);
  assert.equal(replacement.json().share.url, firstLink.url);
  assert.equal(replacement.json().share.expires, firstLink.expires);
  assert.equal((await request('GET', sharePath)).json().version, 2);
  assert.match((await app.inject(sharedFrame.root + 'index.html')).body, /已完成/);
  assert.equal((await guestCall('GET')).json().body[0].title, '访客待办');
  assert.equal((await request('PATCH', shareAdmin, { days: 7 }, outsider)).statusCode, 404);
  assert.equal((await request('PATCH', shareAdmin, { days: 1 }, owner)).statusCode, 409);
  const beforeExtension = Date.now();
  const extended = await request('PATCH', shareAdmin, { days: 7 }, owner);
  assert.equal(extended.statusCode, 200, extended.body);
  const extendedLink = extended.json().share;
  assert.deepEqual(extendedLink, { ...replacement.json().share, expires: extendedLink.expires });
  assert.ok(extendedLink.expires >= beforeExtension + 7 * day && extendedLink.expires <= Date.now() + 7 * day);
  assert.equal((await guestCall('GET')).json().body[0].title, '访客待办');
  assert.equal((await request('DELETE', shareAdmin, undefined, owner)).statusCode, 200);
  assert.equal((await request('PATCH', shareAdmin, { days: 7 }, owner)).statusCode, 409);
  assert.equal((await request('GET', sharePath)).statusCode, 404);

  assert.equal((await request('POST', project + '/preview/stop', {}, owner)).statusCode, 200);
  assert.equal((await call('GET', '/api/tasks', null, latest.revision)).statusCode, 409);
  assert.equal((await request('POST', project + '/preview/start', {}, owner)).statusCode, 200);
  assert.equal((await call('GET', '/api/tasks', null, latest.revision)).json().body.length, 1);
  assert.equal((await request('POST', 'logout', {}, owner)).statusCode, 200);
  assert.equal((await app.inject(frame.root + 'index.html')).statusCode, 401);
  assert.equal((await request('GET', previewPath, undefined, owner)).statusCode, 401);
  const login = await request('POST', 'login', { name: 'builder-one', password: '123456' });
  assert.equal(login.statusCode, 200);
  const newSession = login.headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET', 'models', undefined, newSession)).json().some((item) => item.id === model.id), true);
  assert.equal((await request('DELETE', project, undefined, newSession)).statusCode, 200);
  assert.equal((await request('GET', project, undefined, newSession)).statusCode, 404);
});

test('starting a preview switches projects for its owner at capacity and preserves preview data', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'builder-preview-switch-'));
  const app = await createApp({ autoRoute: false, data, origin, demo: true, maxPreviews: 2 });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const request = (method, path, payload, cookie) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) }
  });
  async function register(name) {
    const response = await request('POST', 'register', { name, password: 'preview-test' });
    assert.equal(response.statusCode, 201, response.body);
    return response.headers['set-cookie'].split(';')[0];
  }
  const owner = await register('preview-owner');
  const other = await register('preview-other');
  async function build(name, cookie) {
    const created = await request('POST', 'projects', { name }, cookie);
    assert.equal(created.statusCode, 201, created.body);
    const path = 'projects/' + created.json().id;
    const result = await request('POST', path + '/generate', { prompt: '生成待办网站', modelId: 'demo' }, cookie);
    assert.equal(result.statusCode, 202, result.body);
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = (await request('GET', path, undefined, cookie)).json();
      if (snapshot.messages[0].state !== 'running') {
        assert.equal(snapshot.messages[0].state, 'complete', snapshot.messages[0].response);
        return { path, ...snapshot.project };
      }
      await delay(30);
    }
    assert.fail('Generation did not finish');
  }
  const first = await build('项目 A', owner);
  const second = await build('项目 B', owner);
  const third = await build('其他账号项目', other);
  assert.equal(first.preview, 'running');
  assert.equal(second.preview, 'stopped');
  assert.equal(third.preview, 'running');

  const task = await request('POST', first.path + '/preview/request', {
    method: 'POST', path: '/api/tasks', body: { title: '切换后保留' }, revision: first.revision
  }, owner);
  assert.equal(task.json().status, 201);
  const secondStarted = await request('POST', second.path + '/preview/start', {}, owner);
  assert.equal(secondStarted.statusCode, 200, secondStarted.body);
  assert.equal(secondStarted.json().preview, 'running');
  assert.equal((await request('GET', first.path, undefined, owner)).json().project.preview, 'stopped');
  assert.equal((await request('GET', third.path, undefined, other)).json().project.preview, 'running');

  const firstStarted = await request('POST', first.path + '/preview/start', {}, owner);
  assert.equal(firstStarted.statusCode, 200, firstStarted.body);
  assert.equal(firstStarted.json().preview, 'running');
  assert.equal((await request('GET', second.path, undefined, owner)).json().project.preview, 'stopped');
  const tasks = await request('POST', first.path + '/preview/request', {
    method: 'GET', path: '/api/tasks', revision: first.revision
  }, owner);
  assert.equal(tasks.json().body[0].title, '切换后保留');

  const projects = [first, second];
  const simultaneous = await Promise.all(projects.map(({ path }) => request('POST', path + '/preview/start', {}, owner)));
  for (const response of simultaneous) assert.equal(response.statusCode, 200, response.body);
  const statuses = await Promise.all(projects.map(async ({ path }) =>
    (await request('GET', path, undefined, owner)).json().project.preview));
  assert.deepEqual(statuses.sort(), ['running', 'stopped']);
  assert.equal((await request('GET', third.path, undefined, other)).json().project.preview, 'running');
});

test('compatible endpoints accept only public HTTPS destinations', () => {
  for (const address of ['127.0.0.1', '10.20.30.40', '169.254.169.254', '100.100.100.200', '198.18.0.1', '::1', '::ffff:127.0.0.1', '3fff::1', '2001:db8::1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  for (const url of ['http://api.example.com', 'https://127.0.0.1', 'https://localhost', 'https://user@api.example.com', 'https://api.example.com/#fragment']) {
    assert.throws(() => parseEndpoint(url));
  }
  assert.equal(parseEndpoint('https://api.example.com/v1/').href, 'https://api.example.com/v1');
});

test('zero daily limits allow generation after previous usage', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-no-quota-'));
  const app = await createApp({
    autoRoute: false,    data, origin, deepseekKey: 'test-platform', dailyUser: 0, dailyGlobal: 0, dailyCustom: 0,
    completion: demoCompletion
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const register = await app.inject({
    method: 'POST', url: '/api/register', headers: { origin }, payload: { name: 'past-limit', password: '123456' }
  });
  assert.equal(register.statusCode, 201);
  const headers = { origin, cookie: register.headers['set-cookie'].split(';')[0] };
  const user = register.json().user.id;
  const db = new DatabaseSync(join(data, 'platform.sqlite'));
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  for (const subject of [user + ':platform', 'platform:all', user + ':custom']) {
    db.prepare('INSERT INTO quota VALUES (?, ?, ?)').run(day, subject, 500);
  }
  db.close();
  const model = await app.inject({
    method: 'POST', url: '/api/models', headers,
    payload: { name: 'Test model', baseUrl: 'https://api.example.com/v1', model: 'test', key: 'test-secret' }
  });
  assert.equal(model.statusCode, 201);
  for (const [index, modelId] of ['platform', model.json().id].entries()) {
    const project = await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { name: 'Project ' + index } });
    assert.equal(project.statusCode, 201);
    const result = await app.inject({
      method: 'POST', url: '/api/projects/' + project.json().id + '/generate', headers, payload: { prompt: 'Generate a site.', modelId }
    });
    assert.equal(result.statusCode, 202, result.body);
  }
});

test('the Agent can read a test SQLite copy and its writes never change published preview data', async t => {
  const data = await mkdtemp(join(tmpdir(), 'builder-preview-data-'));
  const observed = [];
  const app = await createApp({ data, origin, deepseekKey: 'fixture', demo: true,
    openWebWorkspace: workspaceFixture(async (command, database) => {
      assert.equal(command, 'query-test-sqlite');
      const testPath = join(data, 'agent-test.sqlite');
      await writeFile(testPath, Buffer.from(database, 'base64'));
      const copy = new DatabaseSync(testPath);
      try {
        const rows = copy.prepare("SELECT value FROM records WHERE collection='tasks' ORDER BY rowid").all();
        copy.exec('DELETE FROM records');
        return { status: 'passed', exitCode: 0, output: JSON.stringify(rows.map(({ value }) => JSON.parse(value).title)) };
      } finally {
        copy.close();
      }
    }),
    async completion(_model, messages, _tokens, { tools }) {
      assert.ok(tools.some(({ function: tool }) => tool.name === 'run_command'));
      assert.ok(!tools.some(({ function: tool }) => tool.name === 'inspect_preview_data'));
      const result = toolResult(messages);
      if (!result) return modelCall('run_command', { command: 'query-test-sqlite' });
      observed.push(JSON.parse(result.content));
      return modelAnswer('已查看测试库的数据。');
    }
  });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  let cookie;
  const request = (method, path, payload) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) }
  });
  cookie = (await request('POST', 'register', { name: 'preview-data-owner', password: 'preview-data-test' })).headers['set-cookie'].split(';')[0];
  const path = 'projects/' + (await request('POST', 'projects', { name: '预览数据库' })).json().id;
  assert.equal((await request('GET', path + '/data')).statusCode, 409);
  async function generate(prompt, modelId) {
    const started = await request('POST', path + '/generate', { prompt, modelId });
    assert.equal(started.statusCode, 202, started.body);
    for (let attempt = 0; attempt < 150; attempt++) {
      const snapshot = (await request('GET', path)).json();
      const message = snapshot.messages.find(item => item.id === started.json().id);
      if (message?.state !== 'running') {
        assert.equal(message?.state, 'complete', message?.response);
        return { project: snapshot.project, message };
      }
      await delay(25);
    }
    assert.fail('Generation did not finish');
  }
  const { project } = await generate('生成待办网站', 'demo');
  const dataPath = path + '/data?revision=' + project.revision;
  assert.deepEqual((await request('GET', dataPath)).json().collections, []);
  for (const title of ['仅模型可读的第一条', '仅模型可读的第二条']) {
    const result = await request('POST', path + '/preview/request', {
      revision: project.revision, method: 'POST', path: '/api/tasks', body: { title }
    });
    assert.equal(result.json().status, 201, result.body);
  }
  const { message } = await generate('查看当前预览中的待办数据', 'platform');
  const titles = ['仅模型可读的第一条', '仅模型可读的第二条'];
  assert.deepEqual(JSON.parse(observed[0].output), titles);
  const trace = (await request('GET', path + '/messages/' + message.id + '/trace')).json();
  assert.equal(trace.tools.length, 1);
  assert.equal(trace.tools[0].name, 'run_command');
  const directory = join(data, 'previews');
  assert.throws(() => inspectPreviewData(directory, project.revision, { sql: 'DELETE FROM records' }), /只支持/);
  assert.throws(() => inspectPreviewData(directory, '../platform', {}), /没有可查看/);
  assert.deepEqual(inspectPreviewData(directory, project.revision, { collection: 'tasks' }).records.map(row => row.title), titles);
  assert.equal((await request('POST', path + '/preview/stop')).statusCode, 200);
  const collections = await request('GET', dataPath);
  assert.equal(collections.headers['cache-control'], 'no-store');
  assert.deepEqual(collections.json().collections, [{ name: 'tasks', recordCount: 2 }]);
  const records = (await request('GET', dataPath + '&collection=tasks&offset=1')).json();
  assert.equal(records.totalRecords, 2);
  assert.equal(records.nextOffset, null);
  assert.deepEqual(records.fields.find(field => field.name === 'title').types, ['string']);
  assert.deepEqual(records.records.map(row => row.title), [titles[1]]);
  assert.equal((await request('GET', dataPath + '&offset=1')).statusCode, 400);
  assert.equal((await request('GET', path + '/data?revision=' + '0'.repeat(32))).statusCode, 409);
  assert.equal((await app.inject({ url: '/api/' + dataPath })).statusCode, 401);
  cookie = (await request('POST', 'register', { name: 'preview-data-other', password: 'preview-data-test' })).headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET', dataPath)).statusCode, 404);
});

test('the agent opens and closes the workspace preview without changing the published revision', async t => {
  const data = await mkdtemp(join(tmpdir(), 'site-builder-preview-tool-'));
  const observed = [];
  const app = await createApp({
    data, origin, deepseekKey: 'fixture', demo: true, openWebWorkspace: workspaceFixture(), testBrowser: (_files, actions) => passed(actions),
    async completion(_config, messages, _tokens, options) {
      const prompt = messages[1].content.split('\n')[0];
      const result = toolResult(messages);
      if (!result) {
        const name = prompt.startsWith('关闭预览') ? 'close_preview' : 'open_preview';
        assert.ok(options.tools.some(tool => tool.function.name === name));
        return modelCall(name);
      }
      const value = JSON.parse(result.content);
      if (result.tool_call_id !== 'call-run_command') observed.push(value);
      if (prompt !== '关闭预览并添加公告页') return modelAnswer('预览操作完成');
      if (result.tool_call_id === 'call-close_preview') return writeSource({ 'notice.html': '<h1>公告</h1>' });
      if (value.evidence) return deliverSource(result);
      return modelCall('run_command', { verification: 'browser', checks: { page: 'notice.html',
        actions: [{ action: 'assert_text', value: '公告' }] } });
    }
  });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  let cookie;
  const request = (method, path, payload) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) }
  });
  cookie = (await request('POST', 'register', { name: 'preview-tool-owner', password: 'preview-tool-test' })).headers['set-cookie'].split(';')[0];
  const path = 'projects/' + (await request('POST', 'projects', { name: '预览工具' })).json().id;
  async function generate(prompt, modelId) {
    const started = await request('POST', path + '/generate', { prompt, modelId });
    assert.equal(started.statusCode, 202, started.body);
    for (let i = 0; i < 150; i++) {
      const snapshot = (await request('GET', path)).json();
      const message = snapshot.messages.find(item => item.id === started.json().id);
      if (message.state !== 'running') {
        assert.equal(message.state, 'complete', message.response);
        return { project: snapshot.project, message };
      }
      await delay(25);
    }
    assert.fail('Generation did not finish');
  }

  const empty = await generate('打开预览', 'platform');
  assert.equal(empty.project.preview, 'stopped');
  assert.match(observed[0].error, /没有可查看的候选/);
  const initial = await generate('生成待办网站', 'demo');
  const closed = await generate('关闭预览', 'platform');
  assert.equal(closed.project.preview, 'stopped');
  assert.equal(closed.message.result_type, 'answer');
  assert.ok(Number.isInteger(closed.message.agent_elapsed_ms));
  assert.equal(closed.message.agent_events.at(-1).detail, '已关闭预览');
  const opened = await generate('打开预览', 'platform');
  assert.equal(opened.project.preview, 'running');
  assert.equal(opened.message.agent_events.at(-1).detail, '已打开预览');
  assert.equal(closed.project.revision, initial.project.revision);
  assert.equal(opened.project.revision, initial.project.revision);
  assert.deepEqual(observed.slice(1).map(({ preview, version }) => ({ preview, version })),
    [{ preview: 'stopped', version: 'published' }, { preview: 'running', version: 'published' }]);
  const updated = await generate('关闭预览并添加公告页', 'platform');
  assert.notEqual(updated.project.revision, initial.project.revision);
  assert.equal(updated.project.preview, 'stopped');
});

test('an undelivered answer is shown as stopped with a checkpoint, including legacy records', async t => {
  const data = await mkdtemp(join(tmpdir(), 'builder-unfinished-candidate-'));
  const app = await createApp({ data, origin, deepseekKey: 'fixture', openWebWorkspace: workspaceFixture(),
    async completion(_model, messages) {
      if (toolResult(messages)) return modelAnswer('浏览器测试尚未完成。');
      return writeSource({ 'index.html': '<h1>候选</h1>', 'server.js': backend });
    }
  });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  let cookie;
  const request = (method, path, payload) => app.inject({ method, url: '/api/' + path, payload,
    headers: { origin, ...(cookie && { cookie }) } });
  cookie = (await request('POST', 'register', { name: 'handoff-test', password: 'test-password' })).headers['set-cookie'].split(';')[0];
  const path = 'projects/' + (await request('POST', 'projects', { name: '候选测试' })).json().id;
  await request('POST', path + '/generate', { prompt: '生成网页' });
  for (let i = 0; i < 120; i++) {
    const snapshot = (await request('GET', path)).json();
    const message = snapshot.messages[0];
    if (message.state === 'running') { await delay(25); continue; }
    assert.equal(message.state, 'stopped');
    assert.equal(message.result_type, null);
    assert.match(message.response, /源码改动已保留，等待正式交付/);
    assert.equal(message.has_checkpoint, 1);
    assert.equal(snapshot.project.hasSavedDraft, false);
    assert.equal(snapshot.project.revision, null);
    const database = new DatabaseSync(join(data, 'platform.sqlite'));
    try {
      database.prepare("UPDATE messages SET state = 'complete', result_type = 'answer', response = ? WHERE id = ?")
        .run('验收已完成。', message.id);
      const legacy = (await request('GET', path)).json().messages[0];
      assert.equal(legacy.state, 'stopped');
      assert.equal(legacy.result_type, null);
      assert.equal(legacy.has_checkpoint, 1);
      assert.match(legacy.response, /尚未完成正式交付/);
    } finally {
      database.close();
    }
    return;
  }
  assert.fail('Generation did not finish');
});
