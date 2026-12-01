import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { createApp } from '../server/app.mjs';
import { browserTest } from '../server/browser-runner.mjs';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';
import { openBrowserSession } from '../server/browser-tester.mjs';
import { runWebAgent } from '../server/web-agent.mjs';
import { validateCommand } from '../server/web-command.mjs';

const origin = 'http://localhost:3000';
const chromium = process.env.BUILDER_TEST_CHROMIUM;
const backend = 'function handle() { return {status: 200, body: {ok:true}}; }';
const checks = { page: 'index.html', actions: [
  { action: 'click', selector: 'button' },
  { action: 'assert_text', selector: 'button', value: 'Saved', exact: true }
] };

const call = (name, input) => ({ message: { tool_calls: [
  { id: 'model-' + name, type: 'function', function: { name, arguments: JSON.stringify(input) } }
] } });
const answer = content => ({ message: { content } });
const lastTool = messages => JSON.parse(messages.findLast(message => message.role === 'tool').content);

test('browser acceptance normalizes unambiguous top-level launch options and rejects conflicting options', () => {
  const viewport = { width: 1280, height: 900 };
  const actions = [{ action: 'assert_value', selector: '#qaDate', value: '' }];
  const input = { verification: 'browser', page: 'calendar.html', viewport, checks: { actions } };
  assert.deepEqual(validateCommand(input).launch, { page: 'calendar.html', viewport });
  assert.deepEqual(validateCommand({ ...input, checks: { page: 'calendar.html', viewport, actions } }).launch,
    { page: 'calendar.html', viewport });
  assert.throws(() => validateCommand({ ...input, checks: { page: 'other.html', actions } }), /page.*不一致/);
  assert.throws(() => validateCommand({ ...input, checks: { viewport: { width: 375, height: 812 }, actions } }), /viewport.*不一致/);
});

test('new website route continues a stopped workspace, reconciles writes, and publishes only current browser evidence', { timeout: 75000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), 'web-agent-app-'));
  const volumes = await mkdtemp(join(tmpdir(), 'web-agent-volumes-'));
  let app;
  let turn = 0;
  let originalEvidence;
  let verified;
  let removed;
  let artifact;
  const writeStarted = Promise.withResolvers();
  const page = '<button>Save</button><script>const button=document.querySelector("button");' +
    'button.addEventListener("click",()=>button.textContent="Saved");</script>';
  const prepare = 'node -e "const f=require(\'node:fs\'); f.writeFileSync(\'index.html\',Buffer.from(\'' +
    Buffer.from(page).toString('base64') + '\',\'base64\')); f.writeFileSync(\'server.js\',\'' + backend +
    '\'); const db=new (require(\'node:sqlite\').DatabaseSync)(process.env.DATABASE);' +
    ' db.exec(\'CREATE TABLE scratch(value INTEGER); INSERT INTO scratch VALUES (42);\')"';
  const inspect = 'node -e "const db=new (require(\'node:sqlite\').DatabaseSync)(process.env.DATABASE);' +
    ' console.log(db.prepare(\'SELECT value FROM scratch\').get().value)"';
  const update = 'node -e "require(\'node:fs\').appendFileSync(\'index.html\',\'<!-- latest -->\')"';
  const config = {
    data, origin, deepseekKey: 'fixture', dailyUser: 1, generationTimeoutMs: 0,
    async openWebWorkspace(taskId, files, database, signal, { reopen }) {
      const directory = join(volumes, taskId);
      await mkdir(directory, { recursive: true });
      const workspace = await createCandidateWorkspace({ files, database, reopen }, { persistentDirectory: directory });
      return {
        ready: workspace.ready,
        snapshot: workspace.snapshot,
        databaseSnapshot: workspace.databaseSnapshot,
        async runCommand(command, timeout) {
          const result = await workspace.runCommand(command, timeout);
          if (command === prepare) {
            writeStarted.resolve(result);
            await delay(60000, null, { signal });
          }
          return result;
        },
        artifacts: workspace.artifacts,
        stop: workspace.close,
        async remove() {
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
          removed = true;
        }
      };
    },
    async testBrowser(files, actions, _signal, context) {
      verified = files;
      if (chromium) return browserTest({ ...context, files, actions }, { executablePath: chromium });
      if (actions[0].selector === '#missing') {
        return { status: 'failed', steps: [{ action: 'click', ok: false, error: '当前预览页找不到 #missing。' }] };
      }
      return { status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })) };
    },
    async completion(_model, messages, _maxTokens, { tools }) {
      assert.ok(tools.some(tool => tool.function.name === 'deliver_changes'));
      const command = tools.find(tool => tool.function.name === 'run_command').function.parameters;
      const actionSchema = command.properties.checks.properties.actions.items;
      assert.ok(actionSchema.required.includes('action') && actionSchema.properties.value);
      assert.ok(!tools.some(tool => ['stage_changes', 'run_playwright'].includes(tool.function.name)));
      switch (turn++) {
        case 0: return call('update_plan', { steps: [{ id: 'build', task: '保存操作', condition: '点击后显示 Saved' }] });
        case 1: return call('run_command', { command: prepare });
        case 2:
          assert.match(messages[0].content, /recovery.*run_command/);
          assert.match(messages[0].content, /补充需求/);
          return call('run_command', { command: inspect });
        case 3:
          assert.equal(lastTool(messages).status, 'passed');
          assert.match(lastTool(messages).output, /42/);
          return call('confirm_recovery', { result: '测试库写入已生效', evidenceCallId: lastTool(messages).callId });
        case 4: return call('run_command', { command: 'node -e "require(\'node:fs\').writeFileSync(process.env.SHOTS+\'/notes.txt\',\'verification notes\')"' });
        case 5: return call('get_workspace_artifacts', { paths: ['shots/notes.txt'] });
        case 6:
          [artifact] = lastTool(messages).artifacts;
          assert.equal(artifact.path, 'shots/notes.txt');
          assert.equal(artifact.data, undefined);
          return call('run_command', { verification: 'browser', command: 'echo passed',
            checks: { actions: [{ type: 'assert_text', selector: '#count', text: '0' }] } });
        case 7:
          assert.match(lastTool(messages).error, /第 1 步.*"type".*action/);
          assert.equal(lastTool(messages).errorCode, 'INVALID_COMMAND_ARGUMENTS');
          return call('run_command', { verification: 'browser', checks: { ...checks, actions: [
            { action: 'click', selector: '#missing' }, checks.actions[1]
          ] } });
        case 8:
          assert.equal(lastTool(messages).errorCode, 'BROWSER_CHECK_FAILED');
          assert.match(lastTool(messages).error, /第 1 步 click.*#missing/);
          return call('run_command', { verification: 'browser', checks });
        case 9:
          assert.equal(lastTool(messages).status, 'passed', JSON.stringify(lastTool(messages)));
          originalEvidence = lastTool(messages).callId;
          return call('complete_plan_step', { stepId: 'build', result: '保存操作通过', evidenceCallIds: [originalEvidence] });
        case 10: return call('run_command', { command: update });
        case 11: return call('deliver_changes', { summary: '保存功能已完成', evidenceCallIds: [originalEvidence] });
        case 12:
          assert.match(lastTool(messages).error, /当前源码一致/);
          return call('run_command', { verification: 'browser', checks });
        case 13:
          assert.equal(lastTool(messages).status, 'passed', JSON.stringify(lastTool(messages)));
          return call('deliver_changes', { summary: '保存功能已完成', evidenceCallIds: [lastTool(messages).callId] });
        default: return answer('Unexpected turn');
      }
    }
  };
  t.after(async () => {
    await app?.close();
    await Promise.all([data, volumes].map(path => rm(path, { recursive: true, force: true, maxRetries: 3 })));
  });
  app = await createApp(config);
  let cookie;
  const request = (method, path, payload) => app.inject({ method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) } });
  const signup = await request('POST', 'register', { name: 'web-agent-owner', password: 'web-agent-owner-password' });
  cookie = signup.headers['set-cookie'].split(';')[0];
  const project = 'projects/' + (await request('POST', 'projects', { name: 'Web Agent' })).json().id;
  const start = await request('POST', project + '/generate', { prompt: '实现保存操作' });
  assert.equal(start.statusCode, 202, start.body);
  const { id } = start.json();
  async function waitFor(state) {
    for (let attempt = 0; attempt < 650; attempt++) {
      const response = await request('GET', project);
      const view = response.json();
      const record = view.messages.find(message => message.id === id);
      if (record?.state === state) return { record, view };
      if (record?.state === 'failed' && state !== 'failed') {
        const trace = (await request('GET', project + '/messages/' + id + '/trace')).json();
        assert.fail(trace.context?.failure?.stack ?? record.response);
      }
      await delay(50);
    }
    assert.fail('Did not reach ' + state);
  }
  const written = await Promise.race([writeStarted.promise, delay(10000, { status: 'timeout' }, { ref: false })]);
  assert.equal(written.status, 'passed', JSON.stringify(written));
  const stopped = await request('POST', project + '/messages/' + id + '/stop');
  assert.equal(stopped.statusCode, 202);
  assert.equal((await waitFor('stopped')).record.has_checkpoint, 1);
  await app.close();
  app = await createApp(config);
  const resume = await request('POST', project + '/generate', { resumeMessageId: id, prompt: '补充需求' });
  assert.equal(resume.statusCode, 202, resume.body);
  assert.equal(resume.json().id, id);
  const duplicate = await request('POST', project + '/generate', { resumeMessageId: id });
  assert.equal(duplicate.statusCode, 202, duplicate.body);
  assert.equal(duplicate.json().id, id);

  const { record, view } = await waitFor('complete');
  assert.equal(record.result_type, 'revision');
  assert.equal(record.response, '保存功能已完成');
  assert.ok(view.project.revision);
  const source = await request('GET', project + '/source');
  assert.equal(source.statusCode, 200);
  assert.deepEqual(source.json().files, { ...verified });
  assert.match(verified['index.html'], /latest/);
  const run = (await request('GET', project + '/messages/' + id + '/trace')).json();
  assert.ok(run.tools.some(tool => tool.name === 'run_command' && tool.state === 'stopped'));
  assert.ok(run.tools.some(tool => tool.name === 'confirm_recovery' && tool.state === 'complete'));
  const download = await request('GET', project + '/messages/' + id + '/artifacts/' + artifact.id);
  assert.equal(download.statusCode, 200);
  assert.equal(download.body, 'verification notes');
  const outsider = await request('POST', 'register', { name: 'web-agent-outsider', password: 'web-agent-outsider-password' });
  cookie = outsider.headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET', project + '/messages/' + id + '/artifacts/' + artifact.id)).statusCode, 404);
  await app.close();
  app = undefined;
  assert.ok(removed);
});

test('invalid commands explain the correction without opening the workspace or running a command', async () => {
  const cases = [
    [{ command: '' }, /非空 shell 字符串/],
    [{ command: 'pwd', timeoutMs: 20 }, /毫秒.*20000/],
    [{ command: 'pwd', verification: 'shell' }, /普通 shell 命令省略/],
    [{ command: 'pwd', checks }, /checks 只用于/],
    [{ verification: 'browser', checks, timeoutMs: 3000 }, /省略 timeoutMs/],
    [{ verification: 'browser', command: 'touch side-effect', checks: { ...checks, page: '/' } }, /HTML 文件名.*index\.html/],
    [{ verification: 'browser', command: 'touch side-effect', checks: { ...checks, viewport: { width: 100, height: 800 } } }, /视口宽度/],
    [{ verification: 'browser', checks: { actions: [{ action: 'assert_text', text: 'Saved' }] } }, /"text".*value/],
    [{ verification: 'browser', checks: { actions: [{ action: 'assert_count', selector: 'button', count: 1 }] } }, /"count".*minCount\/maxCount/],
    [{ verification: 'browser', checks: { actions: [{ action: 'wait_for', selector: 'button' }] } }, /用 checks\.page.*assert_text/],
    [{ verification: 'browser', checks: { actions: [{ action: 'click', selector: 'button' }] } }, /至少需要一个 assert_text/]
  ];
  let turn = 0;
  let checkpoint;
  const result = await runWebAgent({
    taskId: 'bad-arguments', baseRevision: null, prompt: '检查命令参数',
    signal: new AbortController().signal, saveCheckpoint: value => { checkpoint = structuredClone(value); },
    openWorkspace: () => assert.fail('Invalid arguments opened a workspace'),
    verifyBrowser: () => assert.fail('Invalid arguments started a browser'),
    complete(messages) {
      if (turn) {
        const result = lastTool(messages);
        assert.equal(result.errorCode, 'INVALID_COMMAND_ARGUMENTS');
        assert.match(result.error, cases[turn - 1]?.[1] ?? /有效 JSON/);
        assert.ok(!messages[0].content.includes(result.callId), 'The last tool result should only appear once in the model input');
      }
      if (turn < cases.length) return call('run_command', cases[turn++][0]);
      if (turn++ === cases.length) return { message: { tool_calls: [{
        id: 'bad-json', type: 'function', function: { name: 'run_command', arguments: '{"command":' }
      }] } };
      return answer('参数检查结束。');
    }
  });
  assert.equal(result.summary, '参数检查结束。');
  assert.equal(checkpoint.recovery, undefined);
});

test('command failures report the actual failed step and reuse matching delivery evidence', async () => {
  const base = { 'index.html': '<button>Save</button>', 'server.js': backend };
  let files = base;
  let turn = 0;
  let checked = 0;
  let lastBrowserCall;
  let plainCall;
  const result = await runWebAgent({
    taskId: 'failure-feedback', baseRevision: null, prompt: '修改并验证按钮', files: base,
    signal: new AbortController().signal, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files }),
      async runCommand(command) {
        if (command === 'missing-tool') return { status: 'failed', exitCode: 127, output: 'missing-tool: not found' };
        files = { ...base, 'index.html': '<button>Saved</button>' };
        return { status: 'passed', exitCode: 0 };
      },
      async stop() {}, async remove() {}
    }),
    verifyBrowser: async (_files, actions) => ++checked === 1
      ? { status: 'failed', steps: [{ action: 'click', ok: false, error: '当前预览页找不到 #save。' }], dom: '- button "Saved"' }
      : { status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })) },
    publish: async () => 'test-revision',
    complete(messages) {
      switch (turn++) {
        case 0: return call('run_command', { command: 'missing-tool' });
        case 1:
          assert.equal(lastTool(messages).errorCode, 'COMMAND_NOT_FOUND');
          assert.match(lastTool(messages).retryHint, /node:sqlite.*\$DATABASE/);
          return call('run_command', { command: 'edit' });
        case 2:
          plainCall = lastTool(messages).callId;
          return call('run_command', { verification: 'browser', checks: { ...checks, page: 'missing.html' } });
        case 3:
          assert.match(lastTool(messages).error, /找不到 missing\.html.*index\.html/);
          assert.equal(checked, 0);
          return call('run_command', { verification: 'browser', checks });
        case 4:
          assert.match(lastTool(messages).error, /第 1 步 click.*找不到 #save/);
          assert.equal(lastTool(messages).dom, '- button "Saved"');
          return call('run_command', { verification: 'browser', checks });
        case 5:
          lastBrowserCall = lastTool(messages).callId;
          return call('deliver_changes', { summary: '已保存', evidenceCallIds: [lastBrowserCall, plainCall] });
        case 6: {
          const failure = lastTool(messages);
          assert.equal(failure.errorCode, 'INVALID_DELIVERY_EVIDENCE');
          assert.deepEqual(failure.evidenceCallIds, [lastBrowserCall]);
          return call('deliver_changes', { summary: '已保存', evidenceCallIds: failure.evidenceCallIds });
        }
        default: assert.fail('Unexpected extra model turn');
      }
    }
  });
  assert.deepEqual(result, { revision: 'test-revision' });
  assert.equal(checked, 2);
});

test('backend verification reports the source edit and the browser identifies QuickJS startup failure', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'web-agent-backend-'));
  const source = backend + '\nfunction setup() { db.insert("checks", { value: 1 }); }';
  const files = { 'index.html': '<h1>Ready</h1>', 'server.js': source };
  const workspace = await createCandidateWorkspace({ files }, { persistentDirectory: directory });
  t.after(async () => {
    await workspace.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const invalidSource = source + '\nmodule.exports = { handle };';
  const script = `require('node:fs').writeFileSync('server.js',Buffer.from('${Buffer.from(invalidSource).toString('base64')}','base64')); require('node:assert/strict').equal(require('./server.js').handle().status,200);`;
  const changeAndTest = 'node -e "' + script + '"';
  const restore = 'node -e "require(\'node:fs\').writeFileSync(\'server.js\',Buffer.from(\'' + Buffer.from(source).toString('base64') + '\',\'base64\'))"';
  const apiScript = `const assert = require('node:assert/strict');
    const db = new (require('node:sqlite').DatabaseSync)(process.env.DATABASE, { readOnly: true });
    assert.equal(db.prepare('SELECT count(*) AS total FROM records').get().total, 0);
    fetch(new URL('/api/health', process.env.PROJECT_URL)).then(async response => {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).ok, true);
      assert.equal(db.prepare('SELECT count(*) AS total FROM records').get().total, 1);
      db.close();
    });`;
  const apiCheck = `node -e "eval(Buffer.from('${Buffer.from(apiScript).toString('base64')}','base64').toString())"`;
  let turn = 0;
  let shellCalls = 0;
  let checkpoint;
  const result = await runWebAgent({
    taskId: 'backend-runtime', baseRevision: null, prompt: '检查后端', files,
    signal: new AbortController().signal, saveCheckpoint: value => { checkpoint = structuredClone(value); },
    openWorkspace: () => ({ ...workspace, async stop() {}, async remove() {}, async runCommand(...args) {
      shellCalls++;
      return workspace.runCommand(...args);
    } }),
    verifyBrowser: (files, actions, _signal, launch) => browserTest({ files, actions, ...launch }),
    complete(messages) {
      switch (turn++) {
        case 0: return call('run_command', { command: changeAndTest, verification: 'backend' });
        case 1:
          assert.equal(lastTool(messages).exitCode, 0);
          assert.equal(lastTool(messages).errorCode, 'SOURCE_CHANGED');
          assert.deepEqual(lastTool(messages).changedPaths, ['server.js']);
          return call('run_command', { command: changeAndTest, verification: 'backend' });
        case 2:
          assert.equal(shellCalls, 1);
          assert.equal(lastTool(messages).errorCode, 'BACKEND_START_FAILED');
          assert.match(lastTool(messages).error, /server\.js 第 3 行.*module.*not defined/);
          return call('run_command', { verification: 'browser', checks: { actions: [{ action: 'assert_text', value: 'Ready' }] } });
        case 3:
          assert.equal(lastTool(messages).errorCode, 'BACKEND_START_FAILED');
          assert.deepEqual(lastTool(messages).steps, []);
          assert.match(lastTool(messages).retryHint, /尚未执行/);
          return call('run_command', { command: restore });
        case 4: return call('run_command', { verification: 'backend', command: apiCheck });
        default:
          assert.equal(lastTool(messages).status, 'passed');
          assert.equal(Object.values(checkpoint.evidence).filter(item => item.kind === 'backend').length, 1);
          return answer('已验证实际 API。');
      }
    }
  });
  assert.equal(result.summary, '已验证实际 API。');
});

test('a shell timeout blocks blind repeats while an interrupted browser-only check needs no shell recovery', async () => {
  let turn = 0;
  let executions = 0;
  const timedCommand = 'write-once';
  const result = await runWebAgent({
    taskId: 'shell-timeout', baseRevision: null, prompt: '写入后验证',
    signal: new AbortController().signal, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files: {} }),
      async runCommand(command) {
        if (command === timedCommand) {
          executions++;
          return { status: 'failed', timedOut: true, exitCode: null, output: '' };
        }
        assert.equal(command, 'inspect-state');
        return { status: 'passed', exitCode: 0, output: 'write already applied' };
      },
      async stop() {}, async remove() {}
    }),
    complete(messages) {
      switch (turn++) {
        case 0: return call('run_command', { command: timedCommand, timeoutMs: 100 });
        case 1:
          assert.equal(lastTool(messages).errorCode, 'COMMAND_OUTCOME_UNKNOWN');
          return call('run_command', { command: timedCommand, timeoutMs: 100 });
        case 2:
          assert.match(lastTool(messages).error, /先用检查命令核对/);
          return call('run_command', { command: 'inspect-state' });
        case 3: return call('confirm_recovery', { result: '写入已生效', evidenceCallId: lastTool(messages).callId });
        default: return answer('已经确认写入。');
      }
    }
  });
  assert.equal(result.summary, '已经确认写入。');
  assert.equal(executions, 1);

  const resumed = await runWebAgent({
    taskId: 'browser-only', baseRevision: null, prompt: '检查页面',
    checkpoint: { version: 1, taskId: 'browser-only', baseRevision: null, mode: 'direct', plan: [], recent: [], calls: {}, evidence: {},
      pending: { callId: 'old-browser-check', name: 'run_command', arguments: JSON.stringify({ verification: 'browser', checks }) } },
    signal: new AbortController().signal, saveCheckpoint() {},
    openWorkspace: () => assert.fail('Browser-only interruption was mistakenly treated as a shell write'),
    complete(messages) {
      const state = JSON.parse(messages[0].content.split('仅作为执行状态及资料：\n')[1]);
      assert.equal(state.recovery, undefined);
      return answer('可直接复测页面。');
    }
  });
  assert.equal(resumed.summary, '可直接复测页面。');
});

test('an unanswered material decision stops the tool batch and stays unresolved on resume', async () => {
  const question = { question: '重复邮箱时怎么处理？', options: [{ label: '覆盖原会员' }, { label: '拒绝保存' }] };
  const signal = new AbortController().signal;
  let checkpoint;
  const base = {
    taskId: 'decision-gate', baseRevision: null, prompt: '处理重复邮箱', signal,
    saveCheckpoint(value) { checkpoint = structuredClone(value); },
    openWorkspace: () => assert.fail('A pending question must not allow workspace changes')
  };
  await assert.rejects(() => runWebAgent({
    ...base,
    askUser: async () => ({ status: 'expired' }),
    complete() {
      const asked = call('ask_user', question).message.tool_calls[0];
      const write = call('run_command', { command: 'write-server' }).message.tool_calls[0];
      return { message: { tool_calls: [asked, write] } };
    }
  }), /等待用户确认已超时.*重复邮箱/);
  assert.deepEqual(checkpoint.pendingDecision, question);
  assert.equal(Object.values(checkpoint.calls).some(entry => entry.name === 'run_command'), false);

  const paused = checkpoint;
  await assert.rejects(() => runWebAgent({
    ...base, checkpoint: paused, supplement: '界面颜色用蓝色',
    askUser: async request => {
      assert.equal(request.question, question.question);
      return { status: 'expired' };
    },
    complete: () => assert.fail('An unrelated supplement must not bypass the outstanding question')
  }), /等待用户确认已超时/);

  const resumed = await runWebAgent({
    ...base, checkpoint: paused, supplement: '拒绝保存',
    askUser: async () => assert.fail('A user-selected option should not be asked again'),
    complete(messages) {
      const context = JSON.parse(messages[0].content.split('仅作为执行状态及资料：\n')[1]);
      assert.deepEqual(context.confirmedDecision, { question: question.question, selected: ['拒绝保存'] });
      return answer('已确认拒绝保存。');
    }
  });
  assert.equal(resumed.summary, '已确认拒绝保存。');
  assert.equal(checkpoint.pendingDecision, undefined);

  const fromReaskedQuestion = await runWebAgent({
    ...base, checkpoint: paused,
    askUser: async () => ({ status: 'answered', selected: ['1'] }),
    complete(messages) {
      assert.match(messages[0].content, /confirmedDecision.*覆盖原会员/);
      return answer('已确认覆盖。');
    }
  });
  assert.equal(fromReaskedQuestion.summary, '已确认覆盖。');
});

test('production launcher preserves the task volume when recreating an offline container', {
  skip: process.env.BUILDER_TEST_WEB_CONTAINER !== '1', timeout: 90000
}, async t => {
  const id = randomBytes(16).toString('hex');
  const launcher = ['-n', '-u', 'ai-site-builder', 'sudo', '-n', '/usr/local/sbin/ai-site-builder-browser-test'];
  const control = (operation) => promisify(execFile)('/usr/bin/sudo', [...launcher, operation, id], { timeout: 15000 });
  const files = { 'index.html': '<h1>Before restart</h1>', 'server.js': backend };
  let session;
  function open(reopen = false) {
    const child = spawn('/usr/bin/sudo', [...launcher, 'run', id], { stdio: ['pipe', 'pipe', 'inherit'] });
    return openBrowserSession(child, { mode: 'web-agent', files, reopen }, AbortSignal.timeout(70000));
  }
  t.after(async () => {
    session?.close();
    await control('stop');
    await control('remove');
  });
  session = open();
  const ready = await session.ready();
  assert.equal(ready.status, 'passed', JSON.stringify(ready));
  const written = await session.runCommand("printf '<h1>After restart</h1>' > index.html && git status --short");
  assert.equal(written.status, 'passed', JSON.stringify(written));
  assert.match(written.output, /M index\.html/);
  session.close();
  await control('stop');
  session = open(true);
  assert.equal((await session.ready()).status, 'passed');
  assert.deepEqual((await session.snapshot()).files, { ...files, 'index.html': '<h1>After restart</h1>' });
});
