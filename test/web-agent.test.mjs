import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { createCanvas } from '@napi-rs/canvas';
import { createApp } from '../server/app.mjs';
import { browserTest, createBrowserOperations } from '../server/browser-runner.mjs';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';
import { openBrowserSession } from '../server/browser-tester.mjs';
import { runWebAgent } from '../server/web-agent.mjs';
import { recordToolLoop } from '../server/web-agent-progress.mjs';
import { runCommandTool, validateCommand } from '../server/web-command.mjs';
import { decodeDeepSeekStrictCalls, deepSeekStrictTools } from '../server/deepseek-tools.mjs';
import { readCompletionStream } from '../server/models.mjs';
import { WorkspaceSizeError } from '../server/project-files.mjs';
import { applySourceEdits, inspectWorkspaceSource, parseSourceEditArguments, sourceSearchExample, validateSourceInspection, workspaceSourceDigest } from '../server/workspace-source.mjs';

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
const readFiles = input => call('workspace_files', { operation: 'read', ...input });
const writeFiles = input => call('workspace_files', { operation: 'write', ...input });
const answer = content => ({ message: { content } });
const lastTool = messages => JSON.parse(messages.findLast(message => message.role === 'tool').content);

test('a successful shell exit reports oversized workspace output on the same call', async t => {
  let turn = 0;
  let oversized = false;
  const files = { 'index.html': '<h1>Ready</h1>', 'server.js': backend };
  const result = await runWebAgent({
    taskId: 'workspace-size-feedback', baseRevision: null, prompt: '生成并检查输出', files,
    signal: t.signal, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => oversized
        ? { status: 'failed', errorCode: 'WORKSPACE_SIZE_LIMIT', error: new WorkspaceSizeError(13000000).message }
        : { status: 'passed', files },
      async runCommand(command) {
        oversized = command === 'generate-output';
        return { status: 'passed', exitCode: 0 };
      },
      async stop() {}, async remove() {}
    }),
    complete(messages) {
      if (turn++ === 0) return call('run_command', { command: 'generate-output' });
      const result = lastTool(messages);
      if (turn === 2) {
        assert.equal(result.status, 'failed');
        assert.equal(result.exitCode, 0);
        assert.equal(result.errorCode, 'WORKSPACE_SIZE_LIMIT');
        assert.match(result.error, /13000000 字节，超过 12582912 字节/);
        return call('run_command', { command: 'shrink-output' });
      }
      assert.equal(result.status, 'passed');
      return answer('已检查输出。');
    }
  });
  assert.equal(result.summary, '已检查输出。');
});

test('the timeline gets model commentary and tool events without synthetic tool count updates', async t => {
  const events = [];
  const previewCall = name => call(name, {}).message.tool_calls[0];
  const turns = [
    { message: { content: '<think>hidden</think>先打开预览。', reasoning_content: 'private', tool_calls: [previewCall('open_preview')] } },
    call('close_preview', {}),
    call('open_preview', {}),
    call('close_preview', {}),
    answer('检查完成。')
  ];
  const result = await runWebAgent({
    taskId: 'public-progress', baseRevision: null, prompt: '检查预览', signal: t.signal,
    complete: () => turns.shift(), saveCheckpoint() {},
    controlPreview: action => ({ status: action === 'close' ? 'failed' : 'passed' }),
    onCommentary: detail => events.push(detail),
    onToolEvent: ({ state, name }) => { if (state === 'running') events.push(name); }
  });
  assert.deepEqual(events, ['先打开预览。', 'open_preview', 'close_preview', 'open_preview', 'close_preview']);
  assert.equal(result.summary, '检查完成。');
});

test('plan updates repair one extra closing brace in direct and DeepSeek strict calls', async t => {
  for (const strict of [false, true]) {
    await t.test(strict ? 'DeepSeek strict' : 'direct', async t => {
      const steps = [{ id: 'extract', task: '提取原文', condition: '生成原文 JSON', reopenReason: null }];
      let turn = 0;
      const result = await runWebAgent({
        taskId: 'repair-plan-json', prompt: '检查计划工具', signal: t.signal, saveCheckpoint() {},
        complete(messages, _maxTokens, { tools }) {
          switch (turn++) {
            case 0:
            case 1: {
              const request = call('update_plan', { steps });
              const toolCall = request.message.tool_calls[0];
              toolCall.function.arguments += turn === 1 ? '}}' : '}';
              if (turn === 2) {
                assert.equal(lastTool(messages).statusCode, 422);
                assert.equal(lastTool(messages).argumentRepair, undefined);
              }
              if (strict) request.message.tool_calls = decodeDeepSeekStrictCalls([toolCall], tools);
              return request;
            }
            case 2:
              assert.equal(lastTool(messages).status, 'passed');
              assert.equal(lastTool(messages).argumentRepair, 'extra_closing_brace');
              assert.equal(lastTool(messages).plan[0].id, 'extract');
              assert.equal(lastTool(messages).plan[0].reopenReason, undefined);
              return answer('计划已记录。');
            default:
              assert.fail('Unexpected model turn');
          }
        }
      });
      assert.equal(result.paused, true);
    });
  }
});

test('plan completion batches contiguous steps atomically and reuses browser evidence for delivery', async t => {
  const files = { 'index.html': '<button>Save</button>', 'server.js': backend };
  const workspace = await createCandidateWorkspace({ files });
  t.after(() => workspace.close());
  let turn = 0;
  let evidence;
  const steps = ['edit', 'verify'].map(id => ({ id, task: id, condition: 'checked ' + id }));
  const completed = () => steps.map(({ id }) => ({ stepId: id, result: id + ' complete', evidenceCallIds: evidence }));
  const result = await runWebAgent({
    taskId: 'batch-plan', baseRevision: null, prompt: 'Update the save button', files,
    signal: t.signal, saveCheckpoint() {},
    openWorkspace: () => ({ ...workspace, async stop() {}, async remove() {} }),
    verifyBrowser: (_files, actions) => ({ status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })) }),
    publish: () => 'updated',
    complete(messages, _maxTokens, { tools }) {
      const plan = tools.find(tool => tool.function.name === 'complete_plan_step');
      const variants = deepSeekStrictTools([plan])[0].function.parameters.properties.request.anyOf;
      assert.deepEqual(Object.keys(variants.at(-1).properties), ['steps']);
      assert(variants.slice(0, -1).every(mode => !Object.hasOwn(mode.properties, 'steps')));
      const [decoded] = decodeDeepSeekStrictCalls(call('complete_plan_step', {
        request: { stepId: 'fixture', result: 'Checked', evidenceCallIds: ['id'], status: null }
      }).message.tool_calls, [plan]);
      assert.deepEqual(JSON.parse(decoded.function.arguments), { stepId: 'fixture', result: 'Checked', evidenceCallIds: ['id'] });

      switch (turn++) {
        case 0: return call('update_plan', { steps });
        case 1:
          assert.match(messages[0].content, /当前计划节点 edit.*checked edit/);
          return writeFiles({ edits: [{ path: 'index.html', before: 'Save', after: 'Saved' }] });
        case 2: return call('run_command', { checks });
        case 3: {
          evidence = lastTool(messages).evidenceCallIds;
          assert.equal(evidence.length, 1);
          assert.match(lastTool(messages).nextAction, /complete_plan_step/);
          const proposed = completed();
          proposed[1].evidenceCallIds = ['missing'];
          return call('complete_plan_step', { steps: proposed });
        }
        case 4:
          assert.match(lastTool(messages).error, /verify/);
          assert.match(messages[0].content, /当前计划节点 edit/);
          return call('complete_plan_step', { steps: completed() });
        case 5:
          assert.deepEqual(lastTool(messages).plan.map(({ status }) => status), ['completed', 'completed']);
          return answer('修改和验收已完成。');
        case 6:
          assert.match(messages.at(-1).content, /尚未交付的源码变更/);
          assert.ok(messages.at(-1).content.includes(evidence[0]));
          return call('deliver_changes', { summary: 'Updated', evidenceCallIds: evidence });
        default: assert.fail('Unexpected model turn');
      }
    }
  });
  assert.deepEqual(result, { revision: 'updated' });
});

test('source edit errors identify malformed values and text copied from the wrong file', () => {
  assert.throws(() => parseSourceEditArguments('{"edits":[{"path":"app.js","before":`text` - 1}],"changes":{}}}'), /减法表达式/);
  assert.throws(() => parseSourceEditArguments('{"edits":[{"path":"app.js","before":`text`","after":`new`"}]}'), /反引号结束后多了一个双引号/);
  const files = { 'app.js': 'const theme = "dark";', 'app.css': 'body::before {}' };
  assert.throws(() => applySourceEdits(files, { edits: [
    { path: 'app.js', before: 'dark', after: 'light' },
    { path: 'app.js', before: 'body::before', after: 'body::after' }
  ] }), /第 2 条.*出现在 app.css.*尚未写入/);
  assert.equal(files['app.js'], 'const theme = "dark";');
});

test('source edits give a copyable JSON value for a newline mismatch and preserve literal escapes', () => {
  const path = 'app.js';
  const before = 'const title = "Old";\r\nrender(title);';
  const files = { [path]: before };
  const wrong = before.replace('\r\n', '\\n');
  assert.throws(() => applySourceEdits(files, { edits: [{ path, before: wrong, after: 'ignored' }] }), error => {
    assert.match(error.message, /本批尚未写入.*标准 JSON/);
    assert.ok(error.message.includes(JSON.stringify({ before })));
    return true;
  });
  const after = 'const title = "New\\nLine";\r\nrender(title);';
  const input = parseSourceEditArguments(JSON.stringify({ edits: [{ path, before, after }] }));
  assert.equal(applySourceEdits(files, input)[path], after);
});

test('browser acceptance identifies what intercepts a visible button click', { skip: !chromium, timeout: 15000 }, async () => {
  const result = await browserTest({
    files: { 'index.html': '<button id="save">Save</button><div id="scrim" style="position:fixed;inset:0"></div>', 'server.js': backend },
    actions: [{ action: 'click', selector: '#save' }]
  }, { executablePath: chromium });
  assert.equal(result.status, 'failed');
  assert.match(result.steps[0].error, /#save 点击超时.*scrim.*intercepts pointer events/);
});

test('the agent reuses source searches and runs the same backend regression before and after a fix', async () => {
  const files = { 'index.html': '<h1>Notes</h1>', 'server.js': backend, 'data.txt': 'x'.repeat(128 * 1024) };
  const workspace = await createCandidateWorkspace({ files });
  const fixed = backend.replace('true', 'false');
  const script = 'require("node:assert/strict").equal(process.env.FIXTURE, "fixed");';
  const regression = { verification: 'backend', regression: {} };
  let turn = 0;
  let probes = 0;
  let inspections = 0;
  let checkpoint;
  try {
    const result = await runWebAgent({
      taskId: 'backend-regression', baseRevision: null, prompt: '修复备忘录置顶', files,
      signal: new AbortController().signal,
      saveCheckpoint(value) { checkpoint = structuredClone(value); },
      openWorkspace: () => ({ ...workspace, async stop() {}, async remove() {},
        inspectSource(input) { inspections++; return workspace.inspectSource(input); },
        async runCommand(command) {
          if (command === 'write fix') {
            await writeFile(join(workspace.ready().cwd, 'server.js'), fixed);
            return { status: 'passed', exitCode: 0 };
          }
          const lines = command.split('\n');
          assert.equal(lines[1], script);
          assert.equal(lines[0], "node <<'" + lines[2] + "'");
          return ++probes === 1 ? { status: 'failed', exitCode: 1, output: 'reproduced', error: 'reproduced' }
            : { status: 'passed', exitCode: 0, output: 'passed after fix' };
        }
      }),
      verifyBrowser: (_files, steps) => ({ status: 'passed', steps: steps.map(step => ({ action: step.action, ok: true })) }),
      publish(next) { assert.equal(next['server.js'], fixed); return 'fixed-revision'; },
      complete(messages) {
        switch (turn++) {
          case 0: return readFiles({ paths: ['server.js'] });
          case 1: return readFiles({ search: { terms: ['handle'], paths: ['server.js'], contextLines: 1 } });
          case 2:
            assert.equal(lastTool(messages).redundantSourceRead, true);
            assert.deepEqual(lastTool(messages).matches[0].locations, [{ path: 'server.js', line: 1 }]);
            return call('run_command', { ...regression, regression: { script } });
          case 3:
            assert.match(lastTool(messages).error, /reproduced/);
            assert.equal(checkpoint.regressionScript, script);
            assert.ok(!JSON.stringify(messages).includes('process.env.FIXTURE'));
            return call('run_command', regression);
          case 4:
            assert.equal(lastTool(messages).redundantBackendCheck, true);
            assert.equal(lastTool(messages).previousStatus, 'failed');
            assert.equal(probes, 1);
            return call('run_command', { command: 'write fix' });
          case 5:
            assert.deepEqual(lastTool(messages).updatedSources, ['server.js']);
            return call('run_command', regression);
          case 6:
            assert.equal(lastTool(messages).status, 'passed');
            assert.match(lastTool(messages).nextAction, /已通过/);
            return call('run_command', { checks, deliverSummary: '已修复' });
          default: assert.fail('Unexpected model turn');
        }
      }
    });
    assert.deepEqual(result, { revision: 'fixed-revision' });
    assert.equal(inspections, 1);
    assert.equal(probes, 2);
  } finally {
    await workspace.close();
  }
});

test('browser acceptance normalizes unambiguous top-level launch options and rejects conflicting options', () => {
  const viewport = { width: 1280, height: 900 };
  const actions = [{ action: 'assert_value', selector: '#qaDate', value: '' }];
  const input = { verification: 'browser', page: 'calendar.html', viewport, checks: { actions } };
  assert.ok(runCommandTool.function.parameters.properties.page);
  assert.ok(runCommandTool.function.parameters.properties.viewport);
  assert.deepEqual(validateCommand(input).launch, { page: 'calendar.html', viewport });
  assert.deepEqual(validateCommand({ page: input.page, viewport, checks: input.checks }).launch,
    { page: 'calendar.html', viewport });
  assert.deepEqual(validateCommand({ ...input, checks: { page: 'calendar.html', viewport, actions } }).launch,
    { page: 'calendar.html', viewport });
  assert.throws(() => validateCommand({ ...input, checks: { page: 'other.html', actions } }), /page.*不一致/);
  assert.throws(() => validateCommand({ ...input, checks: { viewport: { width: 375, height: 812 }, actions } }), /viewport.*不一致/);
  const delivered = validateCommand({ checks: { actions, deliverSummary: '已调整' } });
  assert.equal(delivered.deliverSummary, '已调整');
  assert.equal(delivered.steps[0].action, 'assert_value');
  const visible = validateCommand({ checks: { actions: [
    { action: 'assert_visible', selector: '.nav' },
    { action: 'assert_visible', selector: '.title', value: '备忘录' }
  ] } });
  assert.equal(visible.steps[0].action, 'assert_count');
  assert.equal(visible.steps[0].minCount, 1);
  assert.equal(visible.steps[1].action, 'assert_text');
  assert.equal(visible.steps[1].value, '备忘录');
  const opened = validateCommand({ checks: { page: 'index.html', actions: [
    { action: 'open', page: 'index.html' },
    { action: 'assert_text', selector: 'h1', value: '备忘录' }
  ] } });
  assert.deepEqual(opened.steps.map(step => step.action), ['assert_text']);
});

test('browser layout errors explain missing selectors and exact zero counts pass validation', () => {
  const command = { checks: { actions: [
    { action: 'assert_count', selector: '.card', minCount: 0, maxCount: 0 },
    { action: 'assert_layout', scope: '#workspace', metric: 'rightInset', comparison: 'max', limit: 1 }
  ] } };
  assert.throws(() => validateCommand(command), /缺少 selector.*"#editor".*"#workspace"/);
  command.checks.actions[1].selector = '#editor';
  assert.doesNotThrow(() => validateCommand(command));
});

test('an unambiguous Inset container alias from the model is normalized', () => {
  const inset = { action: 'assert_layout', selector: '.search', reference: '.sidebar',
    metric: 'bottomInset', comparison: 'min', limit: 0 };
  const spacing = { ...inset, metric: 'verticalSpacing' };
  const submitted = { checks: { actions: [inset, spacing] } };
  const { steps } = validateCommand(submitted);
  assert.equal(steps[0].scope, '.sidebar');
  assert.equal(steps[0].reference, undefined);
  assert.equal(steps[1].reference, '.sidebar');
  assert.equal(steps[1].scope, undefined);
  assert.equal(submitted.checks.actions[0].scope, undefined);
  assert.throws(() => validateCommand({ checks: { actions: [{ ...inset, scope: '.other' }] } }), /省略 reference/);
});

test('alignment defaults to equality without guessing a comparison for distances', () => {
  const alignment = { action: 'assert_layout', selector: '.trash-link', reference: '.nav',
    metric: 'topAlignment', tolerance: 2 };
  const { steps } = validateCommand({ checks: { actions: [alignment] } });
  assert.equal(steps[0].comparison, 'equals');
  assert.equal(steps[0].limit, 0);
  assert.equal(steps[0].tolerance, 2);
  assert.throws(() => validateCommand({ checks: { actions: [{ ...alignment, metric: 'horizontalSpacing' }] } }),
    /horizontalSpacing.*comparison/);
  assert.throws(() => validateCommand({ checks: { actions: [{ action: 'screenshot' }] }, deliverSummary: '准备交付' }),
    /交付需要通过/);
});

test('browser explains why an Inset cannot measure an element outside its scope', {
  skip: !chromium, timeout: 15000
}, async () => {
  const { steps } = validateCommand({ checks: { actions: [{ action: 'assert_layout', selector: '.search',
    reference: '.sidebar', metric: 'bottomInset', comparison: 'min', limit: 0 }] } });
  const result = await browserTest({
    files: { 'index.html': '<aside class="sidebar">分类</aside><main class="search">搜索</main>', 'server.js': backend },
    actions: steps
  }, { executablePath: chromium });
  assert.equal(result.status, 'failed');
  assert.match(result.steps[0].error, /不在 \.sidebar 内.*verticalSpacing/);
});

test('large shell scripts survive fragmented model output and execution', { timeout: 20000 }, async t => {
  const windows = process.platform === 'win32';
  const comment = (windows ? 'rem ' : '# ') + 'x'.repeat(160) + '\n';
  const command = (windows ? '@echo off\n' : '') + comment.repeat(1100) + 'echo long-script-ok\n';
  const wireCall = call('run_command', { command }).message.tool_calls[0];
  const fragments = wireCall.function.arguments.match(/.{1,12000}/gs);
  const lines = fragments.map((argumentsPart, index) => {
    const fn = { arguments: argumentsPart, ...(index === 0 && { name: 'run_' }), ...(index === 1 && { name: 'command' }) };
    return 'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: index === 0 ? wireCall.id : undefined, function: fn }] } }] }) + '\n\n';
  });
  lines.push('data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n', 'data: [DONE]\n\n');
  const completion = await readCompletionStream(Readable.from(lines));
  const workspace = await createCandidateWorkspace({ files: {} });
  t.after(() => workspace.close());
  const result = await runWebAgent({
    taskId: 'long-command', baseRevision: null, prompt: '执行脚本', signal: new AbortController().signal,
    openWorkspace: () => ({ ...workspace, async stop() {}, async remove() {} }), saveCheckpoint() {},
    onToolEvent(event) {
      if (event.name === 'run_command') assert.equal(JSON.parse(event.arguments).command, command);
    },
    complete(messages) {
      if (!messages.some(message => message.role === 'tool')) return completion;
      assert.equal(lastTool(messages).status, 'passed', JSON.stringify(lastTool(messages)));
      assert.equal(lastTool(messages).output.trim(), 'long-script-ok');
      return answer('脚本执行成功。');
    }
  });
  assert.equal(result.summary, '脚本执行成功。');
});

test('source inspection accepts misplaced context lines only with a valid search', () => {
  const search = { terms: ['.grid{'], paths: ['app.css'] };
  const paths = ['app.css'];
  const canonical = validateSourceInspection({ paths, search: { ...search, contextLines: 1 } });
  assert.deepEqual(validateSourceInspection({ paths, search, contextLines: 1 }), canonical);
  assert.deepEqual(validateSourceInspection({ paths, search: { ...search, contextLines: 1 }, contextLines: 1 }), canonical);
  assert.equal(validateSourceInspection({ search, contextLines: 0 }).search.contextLines, 0);
  assert.throws(() => validateSourceInspection({ paths, contextLines: 1 }), /search\.terms/);
  assert.throws(() => validateSourceInspection({ search, contextLines: 9 }), /search\.contextLines.*0 至 8/);
  assert.throws(() => validateSourceInspection({ search: { ...search, contextLines: 2 }, contextLines: 1 }), /不一致.*search\.contextLines/);
});

test('source inspection searches 20 keywords in one call and rejects 21', async () => {
  const terms = Array.from({ length: 20 }, (_, index) => '关键词-' + String(index + 1).padStart(2, '0'));
  const path = 'agent-materials/catalog.txt';
  const files = { [path]: terms.join('\n') };
  const access = { readFile: async name => files[name], allFiles: async () => files };
  const search = { terms, paths: [path], contextLines: 0 };
  const result = await inspectWorkspaceSource({ search }, access);
  assert.deepEqual(result.matches.map(({ term, locations }) => [term, locations[0].line]),
    terms.map((term, index) => [term, index + 1]));
  assert.throws(() => validateSourceInspection({ search: { ...search, terms: [...terms, '关键词-21'] } }),
    /search\.terms 需要 1 至 20 个/);
});

test('source listing and search stay scoped and long batch reads return a resumable cursor', async () => {
  const long = '汉😀'.repeat(9000);
  const files = { 'app.js': 'first\nsecond\nneedle\nfourth\nfifth', 'big.txt': long, 'other.txt': 'z'.repeat(38000) };
  const access = { readFile: async path => files[path] ?? null, allFiles: async () => files };
  const listing = await inspectWorkspaceSource({}, access);
  assert.deepEqual(listing.files.map(({ path, size, totalLines, snippets }) => ({ path, size, totalLines, snippets })), [
    { path: 'app.js', size: 32, totalLines: 5, snippets: [] },
    { path: 'big.txt', size: Buffer.byteLength(long), totalLines: 1, snippets: [] },
    { path: 'other.txt', size: 38000, totalLines: 1, snippets: [] },
  ]);
  const search = await inspectWorkspaceSource({ search: { terms: ['needle'], contextLines: 1 },
    reads: [{ path: 'app.js', startLine: 5, endLine: 5 }] }, access);
  assert.deepEqual(search.files[0].snippets, [{ startLine: 2, endLine: 5, content: 'second\nneedle\nfourth\nfifth' }]);
  assert.equal(search.files[0].complete, undefined);
  const batch = await inspectWorkspaceSource({ paths: ['app.js', 'big.txt', 'other.txt'] }, access);
  assert.equal(batch.files[0].complete, true);
  const first = batch.files[1].snippets[0];
  assert.equal(first.partialLine, true);
  assert.ok(batch.nextReads.some(read => read.path === 'other.txt'));
  const second = await inspectWorkspaceSource({ reads: [batch.nextReads.find(read => read.path === 'big.txt')] }, access);
  assert.equal(first.content + second.files[0].snippets[0].content, long);
  assert.equal(second.nextReads, undefined);
});

test('small projects provide all source before the first call and reuse it without opening the workspace', async () => {
  const files = { 'index.html': '<h1>Notes</h1>', 'server.js': backend,
    'js/app.js': 'const NotesService = {};', 'images/hero.png': Buffer.alloc(80 * 1024) };
  let turn = 0;
  const result = await runWebAgent({
    taskId: 'small-source', baseRevision: null, prompt: '定位 NotesService', files,
    signal: new AbortController().signal, saveCheckpoint() {},
    openWorkspace: () => assert.fail('Startup and cached source lookup should use the supplied files'),
    complete(messages) {
      const system = messages[0].content;
      assert.match(system, /已提供项目全部文本源码/);
      assert.match(system, /<source path="index.html">\n<h1>Notes<\/h1>/);
      assert.match(system, /<source path="server.js">/);
      assert.match(system, /<source path="js\/app.js">\nconst NotesService/);
      assert.match(system, /<file path="images\/hero.png" mime="image\/png" bytes="81920"/);
      if (turn++ === 0) {
        const first = readFiles({ search: { terms: ['NotesService'] } });
        return { ...first, message: { ...first.message, reasoning_content: '保留工具调用对应的上下文。' } };
      }
      assert.equal(messages.findLast(message => message.role === 'assistant').reasoning_content, '保留工具调用对应的上下文。');
      const lookup = lastTool(messages);
      assert.equal(lookup.reusedSource, true);
      assert.deepEqual(lookup.matches[0].locations, [{ path: 'js/app.js', line: 1 }]);
      assert.equal(lookup.files[0].snippets[0].content, undefined);
      return answer('NotesService 位于 js/app.js。');
    },
  });
  assert.deepEqual(result, { summary: 'NotesService 位于 js/app.js。' });
});

test('web agent batches source lookups and does not append already visible lines', async (t) => {
  const title = 'CURRENT_SOURCE_' + 'x'.repeat(2300);
  const command = 'node -e "/*' + 'x'.repeat(2200) + 'COMMAND_BODY_MARKER*/"';
  const files = { 'index.html': '<h1 class="brand">Notes</h1>', 'server.js': backend, 'long.js': '汉'.repeat(45000),
    'css/app.css': ['.brand {', '  color: red;', '  /* ' + title + ' */', '}', '@media (max-width: 400px) {',
      '  .brand { color: blue; }', '}'].join('\n') };
  const workspace = await createCandidateWorkspace({ files });
  t.after(() => workspace.close());
  const trace = [];
  const totals = {};
  let previousMessages;
  let turn = 0;
  const run = await runWebAgent({
    taskId: 'source-review', baseRevision: null, prompt: '检查移动端标题颜色', files,
    signal: new AbortController().signal, saveCheckpoint() {}, fullHistory: [],
    openWorkspace: () => ({ ...workspace, async stop() {}, async remove() {} }),
    onToolEvent: event => trace.push(event),
    onUsage: delta => {
      for (const [key, value] of Object.entries(delta)) totals[key] = (totals[key] ?? 0) + value;
    },
    complete(messages, _tokens, { tools }) {
      const text = JSON.stringify(messages);
      if (previousMessages) assert.deepEqual(messages.slice(0, previousMessages.length), previousMessages);
      previousMessages = structuredClone(messages);
      let response;
      switch (turn++) {
        case 0:
          assert.doesNotMatch(messages[0].content, /\n已提供项目全部文本源码。/);
          assert.match(messages[0].content, /workspace_files/);
          assert.ok(tools.find(tool => tool.function.name === 'workspace_files').function.description.includes(sourceSearchExample));
          response = readFiles({
            search: { terms: ['brand', '@media'] },
            contextLines: 0,
            reads: [{ path: 'css/app.css', startLine: 1, endLine: 4 }, { path: 'css/app.css', startLine: 3, endLine: 5 }]
          });
          break;
        case 1: {
          const result = lastTool(messages);
          assert.deepEqual(result.matches[1].locations, [{ path: 'css/app.css', line: 5 }]);
          const css = result.files.find(file => file.path === 'css/app.css');
          assert.equal(css.complete, undefined);
          assert.equal(css.snippets.length, 1);
          assert.equal(css.snippets[0].startLine, 1);
          assert.equal(css.snippets[0].endLine, 5);
          assert.doesNotMatch(messages[0].content, /CURRENT_SOURCE_/);
          response = readFiles({ reads: [{ path: 'css/app.css', startLine: 5, endLine: 6 }] });
          break;
        }
        case 2:
          assert.deepEqual(lastTool(messages).files[0].snippets, [{ startLine: 6, endLine: 6, content: '  .brand { color: blue; }' }]);
          assert.equal(lastTool(messages).reusedSourceLines, 1);
          assert.equal(text.match(/CURRENT_SOURCE_/g).length, 1);
          assert.match(text, /color: blue/);
          response = readFiles({ reads: [{ path: 'css/app.css', startLine: 5, endLine: 6 }] });
          break;
        case 3:
          assert.equal(lastTool(messages).reusedSource, true);
          response = call('run_command', { command });
          break;
        case 4:
          assert.equal(lastTool(messages).status, 'passed');
          assert.equal(lastTool(messages).completedCommand, true);
          assert.equal(JSON.parse(messages.findLast(message => message.role === 'assistant').tool_calls[0].function.arguments).command, command);
          assert.equal(text.match(/CURRENT_SOURCE_/g).length, 1);
          response = answer('移动端标题使用蓝色。');
          break;
        default: assert.fail('Unexpected model turn');
      }
      return turn === 2 ? response : { ...response, usage: { prompt_tokens: 100, completion_tokens: 20 } };
    }
  });
  assert.deepEqual(run, { summary: '移动端标题使用蓝色。' });
  assert.equal(totals.modelTurns, 5);
  assert.equal(totals.modelTurnsWithUsage, 4);
  assert.equal(totals.inputTokens, 400);
  assert.equal(totals.outputTokens, 80);
  assert.equal(totals.toolCalls, 4);
  assert.equal(totals.sourceLines, 6);
  assert.equal(totals.repeatedSourceLines, 0);
  assert.equal(totals.avoidedSourceLines, 3);
  assert.equal(totals.historyBytesOmitted, 0);
  assert.ok(totals.toolOutputBytes > 2300);
  assert.match(trace.find(event => event.name === 'workspace_files' && event.state === 'complete').result, /CURRENT_SOURCE_/);
  assert.match(trace.find(event => event.name === 'run_command').arguments, /COMMAND_BODY_MARKER/);
  const longFile = await workspace.inspectSource({ reads: [{ path: 'long.js' }] });
  assert.equal(longFile.files[0].snippets[0].partialLine, true);
  assert.ok(longFile.nextReads[0].startColumn > 1);
  const original = await workspace.inspectSource({ reads: [{ path: 'index.html' }] });
  const batch = await workspace.inspectSource({ paths: ['index.html', 'css/app.css'], readings: [{ path: 'server.js' }] });
  assert.deepEqual(batch.files.map(file => file.path), ['index.html', 'css/app.css', 'server.js']);
  await assert.rejects(workspace.inspectSource({ flowers: ['index.html'] }), /不支持字段 "flowers"/);
  const edited = await workspace.runCommand(`node -e "require('node:fs').writeFileSync('index.html','Latest source')"`);
  assert.equal(edited.status, 'passed', edited.error);
  const latest = await workspace.inspectSource({ search: { terms: ['Latest source'], paths: ['index.html'] } });
  assert.deepEqual(latest.matches[0].locations, [{ path: 'index.html', line: 1 }]);
  assert.notEqual(latest.files[0].revision, original.files[0].revision);
  await assert.rejects(workspace.inspectSource({ reads: [{ path: '../server.js' }] }), /项目内路径/);
});

test('source versions remain available after browser operations and can be reread after a write', async t => {
  const files = { 'index.html': '<h1>Notes</h1>\r\n', 'app.css': '/* ' + '甲'.repeat(12000) + ' */\n',
    'app.js': '/* ' + '乙'.repeat(12000) + ' */\n', 'server.js': backend, 'data.txt': 'x'.repeat(128 * 1024) };
  const workspace = await createCandidateWorkspace({ files });
  t.after(() => workspace.close());
  let turn = 0;
  let pinnedRead;
  const result = await runWebAgent({
    taskId: 'full-source', baseRevision: null, prompt: '修改手机标题', files,
    signal: new AbortController().signal, saveCheckpoint() {}, fullHistory: [],
    openWorkspace: () => ({ ...workspace, browse: () => ({ status: 'passed' }), async stop() {}, async remove() {} }),
    verifyBrowser: (_files, steps) => ({ status: 'passed', steps: steps.map(step => ({ action: step.action, ok: true })) }),
    publish: async next => { assert.equal(next['app.css'], 'h1{color:red}'); return 'test-revision'; },
    onToolEvent(event) { if (event.name === 'workspace_files' && event.state === 'complete') pinnedRead = JSON.parse(event.result); },
    complete(messages) {
      const text = JSON.stringify(messages);
      switch (turn++) {
        case 0: return readFiles({ paths: ['index.html', 'app.css', 'server.js'] });
        case 1:
          assert.deepEqual(Object.fromEntries(pinnedRead.files.map(file => [file.path, file.snippets[0].content])),
            { 'index.html': files['index.html'], 'app.css': files['app.css'], 'server.js': backend });
          assert.equal(text.match(/甲{12000}/g).length, 1);
          return call('browser_operate', { operation: 'open', actions: [{ action: 'inspect', selector: 'h1' }] });
        case 2:
          assert.equal(text.match(/甲{12000}/g).length, 1);
          assert.doesNotMatch(text, /乙{12000}/);
          return call('run_command', { command: `node -e "require('node:fs').writeFileSync('app.css','h1{color:red}')"` });
        case 3:
          assert.deepEqual(lastTool(messages).updatedSources, ['app.css']);
          assert.notEqual(lastTool(messages).updatedSourceVersions['app.css'], pinnedRead.files[1].revision);
          assert.ok(!messages.filter(message => message.role === 'user').some(message => message.content.includes('h1{color:red}')));
          return readFiles({ reads: [{ path: 'app.css', endLine: 1 }] });
        case 4:
          assert.equal(lastTool(messages).files[0].snippets[0].content, 'h1{color:red}');
          return readFiles({ paths: ['app.css'] });
        case 5:
          assert.equal(lastTool(messages).reusedSource, true);
          assert.equal(lastTool(messages).reusedSourceLines, 1);
          return call('run_command', { checks: { actions: [{ action: 'assert_text', value: 'Notes' }] },
            deliverSummary: '手机标题已修改' });
        default: assert.fail('Unexpected model turn');
      }
    }
  });
  assert.deepEqual(result, { revision: 'test-revision' });
});

test('resuming restores read coverage from the saved request history', async t => {
  const body = Array.from({ length: 13_284 }, (_, line) => `原文第 ${line + 1} 行 ${'医案'.repeat(22)}`).join('\n');
  const files = { 'materials/book.txt': body };
  let checkpoint;
  const options = {
    taskId: 'resume-read', baseRevision: null, prompt: '核对原文', files, signal: t.signal,
    saveCheckpoint(value) { checkpoint = structuredClone(value); },
    openWorkspace: () => ({ ready: () => ({ status: 'passed' }), snapshot: () => ({ status: 'passed', files }),
      inspectSource: input => inspectWorkspaceSource(input, { readFile: async path => files[path] ?? null }),
      async stop() {}, async remove() {} }),
  };
  const history = [];
  const path = 'materials/book.txt';
  let turn = 0;
  await runWebAgent({ ...options, fullHistory: history, complete(messages) {
    if (turn++ === 0) return readFiles({ paths: [path] });
    const result = lastTool(messages);
    assert.equal(result.files[0].totalLines, 13_284);
    assert.equal(result.nextReads[0].startLine, result.files[0].snippets[0].endLine + 1);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 52 * 1024);
    return answer('已查看第一页。');
  } });
  const saved = structuredClone(history);
  turn = 0;
  await runWebAgent({ ...options, checkpoint, fullHistory: structuredClone(saved), complete(messages) {
    assert.deepEqual(messages.slice(0, saved.length), saved);
    if (turn++ === 0) {
      assert.ok(messages.slice(saved.length).some(message => /继续任务已重置任务浏览器.*browser_navigate/u.test(message.content)));
      return readFiles({ reads: [{ path, startLine: 5, endLine: 6 }] });
    }
    assert.equal(lastTool(messages).reusedSourceLines, 2);
    assert.deepEqual(lastTool(messages).files[0].snippets, []);
    assert.equal(JSON.stringify(messages).match(/原文第 5 行/g).length, 1);
    return answer('已复用上次的读取结果。');
  } });
});

test('a prolonged workspace_files reread loop prompts a change of tool at the eleventh identical result', async () => {
  const files = { 'index.html': '<h1>Notes</h1>', 'app.css': '.sidebar{}', 'server.js': backend, 'data.txt': 'x'.repeat(128 * 1024) };
  let turn = 0;
  let checkpoint;
  let skips = 0;
  const run = runWebAgent({
    taskId: 'repeated-css', baseRevision: null, prompt: '调整布局', files,
    signal: new AbortController().signal,
    saveCheckpoint(value) { checkpoint = structuredClone(value); },
    onUsage(delta) { skips += delta.redundantReadsSkipped ?? 0; },
    openWorkspace: () => ({
      ready: () => ({ status: 'passed' }),
      snapshot: () => ({ status: 'passed', files }),
      inspectSource: async () => ({ status: 'passed', files: [{ path: 'app.css', complete: true,
        snippets: [{ startLine: 1, endLine: 1, content: files['app.css'] }] }] }),
      async stop() {}, async remove() {}
    }),
    complete(messages) {
      if (++turn <= 12) {
        assert.doesNotMatch(messages[0].content, /连续 11 次相同/);
        return readFiles({ paths: ['app.css'] });
      }
      assert.equal(turn, 13);
      assert.match(messages[0].content, /连续 11 次相同.*更换参数或工具/);
      return answer('已定位样式。');
    }
  });
  assert.equal((await run).summary, '已定位样式。');
  assert.equal(skips, 11);
  assert.deepEqual(checkpoint.sourcePaths, ['app.css']);
});

test('tool loop detection compares complete contiguous groups and ignores per-call metadata', () => {
  for (let size = 2; size <= 10; size++) {
    const calls = [];
    for (let index = 0; index < size * 7; index++) {
      const args = index % 2 ? { a: 1, b: 2 } : { b: 2, a: 1 };
      const result = { status: 'passed', text: index % size, callId: String(index), elapsedMs: index };
      const notice = recordToolLoop(calls, { name: index % size ? 'inspect' : 'open', args, result });
      if (index === size * 6 - 1) assert.match(notice, new RegExp(`${size} 个工具调用.*重复了 6 组`));
      else assert.equal(notice, undefined);
    }
  }
  const calls = [];
  for (let i = 0; i < 72; i++) {
    const notice = recordToolLoop(calls, { name: 'inspect', args: {}, result: { response: { elapsedMs: i } } });
    assert.equal(notice, undefined);
  }
});

test('full tool history preserves original arguments, results and the request prefix beyond three rounds', async t => {
  const history = [];
  const saved = [];
  const output = 'result-'.repeat(600) + 'full-result-end';
  const providerArguments = '{ "provider_field": null }';
  let turn = 0;
  let previous;
  await runWebAgent({
    taskId: 'full-history', baseRevision: null, prompt: '检查项目预览', signal: t.signal,
    fullHistory: history, appendHistory: messages => saved.push(...structuredClone(messages)),
    saveCheckpoint() {}, controlPreview: () => ({ status: 'passed', output }),
    complete(messages) {
      assert.match(messages[0].content, /建站任务 Shell 可访问受限的公网/);
      assert.match(messages[0].content, /connect-src 'self'/);
      assert.match(messages[0].content, /QuickJS 中运行.*无法使用 fetch、Node.js 或外网/);
      assert.match(messages[0].content, /wait_for \| 默认 `"match":"any"`/);
      if (previous) assert.deepEqual(messages.slice(0, previous.length), previous);
      previous = structuredClone(messages);
      assert.equal(messages.filter(message => message.role === 'tool').length, turn);
      for (const entry of messages.filter(message => message.role === 'tool')) {
        assert.equal(JSON.parse(entry.content).output, output);
      }
      if (++turn === 6) return answer('核对完成。');
      const result = call('close_preview', {});
      result.message.tool_calls[0].id += '-' + turn;
      result.message.tool_calls[0].providerArguments = providerArguments;
      return result;
    },
  });
  assert.deepEqual(history, saved);
  const assistants = history.filter(message => message.role === 'assistant');
  assert.equal(assistants.length, 5);
  assert.ok(assistants.every(message => message.tool_calls[0].function.arguments === providerArguments));
});

test('resuming an older task appends updated instructions only once', async t => {
  const original = [{ role: 'system', content: '文件查看类 Shell 命令会被拒绝。\n| wait_for | 默认等待唯一目标可见且边界稳定。 |' },
    { role: 'user', content: '查看 server.js' }];
  const history = structuredClone(original);
  for (let attempt = 0; attempt < 2; attempt++) {
    await runWebAgent({ taskId: 'file-tool-preference', prompt: '查看 server.js', signal: t.signal, fullHistory: history,
      saveCheckpoint() {}, complete(messages) {
        assert.deepEqual(messages.slice(0, original.length), original);
        const updates = messages.filter(message => message.role === 'user' && message.content.includes('批量操作更省调用'));
        assert.equal(updates.length, 1);
        assert.match(updates[0].content, /也可以直接用 run_command 执行 Shell 文件操作/);
        const networkUpdates = messages.filter(message => message.role === 'user' && message.content.includes("connect-src 'self'"));
        assert.equal(networkUpdates.length, 1);
        assert.match(networkUpdates[0].content, /建站任务 Shell 可访问受限的公网/);
        assert.match(networkUpdates[0].content, /QuickJS 中运行.*无法使用 fetch、Node.js 或外网/);
        const waitUpdates = messages.filter(message => message.role === 'user' && message.content.includes('浏览器等待规则已更新'));
        assert.equal(waitUpdates.length, 1);
        assert.match(waitUpdates[0].content, /省略 match 时，任意一个匹配元素可见就继续/);
        return answer('已查看。');
      } });
  }
});

test('a website task runs past 300 turns and can still be stopped and resumed manually', { timeout: 30000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), 'builder-progress-review-'));
  let turns = 0;
  let resumes = false;
  let reopened = false;
  let files = {};
  const reviews = [];
  const after301Turns = Promise.withResolvers();
  const app = await createApp({
    data, origin, deepseekKey: 'fixture', dailyUser: 1, generationTimeoutMs: 0,
    openWebWorkspace(_taskId, _files, _database, _signal, { reopen }) {
      reopened ||= reopen;
      return {
        ready: () => ({ status: 'passed' }),
        async applySource({ changes }) {
          files = { ...files, ...changes };
          return { status: 'passed', files: Object.keys(changes) };
        },
        snapshot: () => ({ status: 'passed', files }),
        async stop() {},
        remove: () => assert.fail('Resumable work must keep the workspace'),
      };
    },
    async completion(_model, messages, _maxTokens, { tools, signal }) {
      if (!tools) {
        const { turns } = JSON.parse(messages[1].content);
        reviews.push(turns);
        return answer(JSON.stringify(turns === 250
          ? { reason: '还有明确的验收目标。', nextGoal: '确认搜索结果。' }
          : { decision: 'stop', reason: '验收条件仍不明确。' }));
      }
      if (resumes) {
        assert.ok(messages.some(message => message.tool_calls?.some(tool => tool.function.arguments.includes('<h1>已保存的候选页</h1>'))));
        assert.ok(!messages.some(message => typeof message.content === 'string' && message.content.includes('<h1>已保存的候选页</h1>')));
        assert.equal(messages.filter(message => message.role === 'tool').length, 301);
        return answer('已经核对原任务。');
      }
      if (turns === 0) {
        turns++;
        return writeFiles({ changes: { 'index.html': '<h1>已保存的候选页</h1>' } });
      }
      if (++turns === 251) assert.ok(messages.some(message => typeof message.content === 'string' && message.content.includes('确认搜索结果。')));
      if (turns === 302) {
        assert.ok(messages.some(message => typeof message.content === 'string' && message.content.includes('验收条件仍不明确。')));
        after301Turns.resolve();
        await delay(60000, undefined, { signal, ref: false });
        assert.fail('Expected the active request to be stopped by the user.');
      }
      return call('close_preview', {});
    },
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 3 });
  });
  let cookie;
  const request = (method, path, payload) => app.inject({
    method, url: '/api/' + path, payload, headers: { origin, ...(cookie && { cookie }) },
  });
  const registration = await request('POST', 'register', { name: 'progress-review-owner', password: 'fixture-password' });
  cookie = registration.headers['set-cookie'].split(';')[0];
  const project = 'projects/' + (await request('POST', 'projects', { name: 'Progress review' })).json().id;
  const started = await request('POST', project + '/generate', { prompt: '验收搜索结果' });
  assert.equal(started.statusCode, 202, started.body);
  const { id } = started.json();
  async function waitFor(state) {
    for (let i = 0; i < 200; i++) {
      const item = (await request('GET', project)).json().messages.find(item => item.id === id);
      assert.notEqual(item?.state, 'failed', item?.response);
      if (item?.state === state) return item;
      await delay(30, undefined, { signal: t.signal });
    }
    assert.fail('Did not reach ' + state);
  }
  await Promise.race([after301Turns.promise, delay(20000, undefined, { ref: false, signal: t.signal }).then(() => assert.fail('Task did not pass 301 turns.'))]);
  const stop = await request('POST', project + '/messages/' + id + '/stop');
  assert.equal(stop.statusCode, 202, stop.body);
  const stopped = await waitFor('stopped');
  assert.equal(stopped.has_checkpoint, 1);
  assert.equal(stopped.response, '已停止生成。');
  assert.deepEqual(reviews, [250, 300]);
  const trace = (await request('GET', project + '/messages/' + id + '/trace')).json();
  assert.equal(trace.context.webAgentUsage.modelTurns, 302);
  assert.equal(trace.context.webAgentUsage.progressReviews, 2);
  assert.equal(trace.context.webAgentUsage.toolLoopWarnings, 1);
  resumes = true;
  const resumed = await request('POST', project + '/generate', { resumeMessageId: id });
  assert.equal(resumed.statusCode, 202, resumed.body);
  assert.equal(resumed.json().id, id);
  const pausedAgain = await waitFor('stopped');
  assert.match(pausedAgain.response, /已经核对原任务。\s+任务已暂停，源码改动已保留/);
  assert.equal(pausedAgain.has_checkpoint, 1);
  assert.equal(reopened, true);
});

test('browser operations export screenshots in one call and exclude them from delivery evidence', async () => {
  const files = { 'index.html': '<h1>Notes</h1>', 'server.js': backend };
  const actions = [{ action: 'inspect', selector: 'h1' }, { action: 'screenshot' }];
  let turn = 0;
  const output = await runWebAgent({
    taskId: 'diagnostic-shot', baseRevision: null, prompt: '查看手机布局', files,
    signal: new AbortController().signal, saveCheckpoint() {},
    openWorkspace: () => ({ ready: () => ({ status: 'passed' }), snapshot: () => ({ status: 'passed', files }),
      browse: ({ actions: steps }) => ({ status: 'passed', steps: steps.map(step => ({ action: step.action, ok: true })),
        screenshots: [{ step: 2, data: 'image' }] }),
      async stop() {}, async remove() {} }),
    verifyBrowser: () => assert.fail('Browser operation must not call the acceptance runner'),
    saveArtifacts([artifact]) {
      assert.match(artifact.path, /^screenshots\/browser-.+-2\.jpg$/);
      return [{ ...artifact, id: 'shot', mime: 'image/jpeg' }];
    },
    reviewScreenshot(messages) {
      assert.equal(messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, 'data:image/jpeg;base64,image');
      return answer(JSON.stringify({ status: 'passed', reason: '截图中显示 Notes 标题。' }));
    },
    complete(messages, _maxTokens, { tools }) {
      if (!turn++) {
        assert.ok(tools.some(tool => tool.function.name === 'browser_operate'));
        assert.match(messages[0].content, /已有证据.*仅补未覆盖的断言/);
        assert.match(messages[0].content, /直接使用 navigate 返回的快照/);
        return call('browser_operate', { operation: 'open', actions });
      }
      const result = lastTool(messages);
      assert.equal(result.visualReview.reason, '截图中显示 Notes 标题。');
      assert.equal(result.artifacts[0].id, 'shot');
      assert.equal(result.artifacts[0].data, undefined);
      assert.equal(result.evidence, undefined);
      return answer('截图已完成');
    }
  });
  assert.equal(output.summary, '截图已完成');
});

test('workspace text edits batch the page reference and can replace an asset before browser verification', async t => {
  const image = 'images/new-bg.svg';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>';
  const oldTag = '<svg class="bg-art"></svg>';
  const tag = '<img class="bg-art" src="' + image + '">';
  const files = { 'index.html': oldTag, 'server.js': backend };
  const workspace = await createCandidateWorkspace({ files });
  const operations = chromium && createBrowserOperations(workspace, { executablePath: chromium });
  t.after(async () => { await operations?.close?.(); await workspace.close(); });
  let turn = 0;
  let edits = 0;
  let revision;
  const output = await runWebAgent({
    taskId: 'asset-workflow', baseRevision: null, prompt: '更换页面背景', files, signal: t.signal,
    saveCheckpoint() {},
    openWorkspace: () => ({ ...workspace,
      async applySource(input) { edits++; return workspace.applySource(input); },
      browse: operations ? operations.browse : ({ actions }) => ({ status: 'passed', steps: actions.map(step => ({ action: step.action, ok: true })) }),
      async stop() {}, async remove() {}
    }),
    verifyBrowser: (_files, actions) => ({ status: 'passed', steps: actions.map(step => ({ action: step.action, ok: true })) }),
    publish: async next => { assert.equal(next[image], svg.replace('red', 'blue')); return 'asset-revision'; },
    complete(messages, _maxTokens, { tools }) {
      const modelState = messages[0].content;
      switch (turn++) {
        case 0:
          assert.match(modelState, /优先用 workspace_files 操作文件/);
          assert.match(tools.find(tool => tool.function.name === 'workspace_files').function.description, /删除用 changes 中的 null/);
          return writeFiles({ changes: [image] });
        case 1:
          assert.match(lastTool(messages).error, /changes 是 JSON 对象.*"images\/old-bg.svg":null/);
          assert.equal(edits, 0);
          return writeFiles({ changes: { [image]: svg }, edits: [{ path: 'index.html', before: oldTag, after: tag }] });
        case 2:
          assert.match(lastTool(messages).nextAction, /文件已写入当前工作区/);
          assert.ok(modelState.includes(tag));
          assert.equal(edits, 1);
          assert.ok(!messages.flatMap(message => message.tool_calls ?? [])
            .some(tool => tool.function.name === 'workspace_files' && tool.function.arguments.includes('"changes":["index.html"')));
          assert.doesNotMatch(modelState, /"input":"\{\\"(?:edits|changes)\\"/);
          return writeFiles({ changes: { [image]: svg.replace('red', 'blue') } });
        case 3:
          assert.equal(edits, 2);
          assert.match(modelState, /fill="blue"/);
          return call('browser_operate', { operation: 'open', actions: [{ action: 'inspect', selector: 'img.bg-art' }, { action: 'screenshot' }] });
        case 4:
          if (chromium) assert.deepEqual(lastTool(messages).steps[0].geometry[0].image,
            { source: image, complete: true, loaded: true, naturalWidth: 40, naturalHeight: 30 });
          assert.ok(lastTool(messages).steps[1].ok);
          assert.equal(edits, 2);
          revision = JSON.parse(modelState.split('当前任务记录，仅作为执行状态及资料：\n').at(-1));
          assert.ok(messages.flatMap(message => message.tool_calls ?? []).some(tool =>
            tool.function.name === 'workspace_files' && tool.function.arguments.includes('completedPaths') &&
            !tool.function.arguments.includes('<svg')));
          return call('run_command', { checks: { actions: [{ action: 'assert_count', selector: 'img.bg-art', minCount: 1 }] },
            deliverSummary: '背景已替换' });
        default: assert.fail('Unexpected model turn');
      }
    }
  });
  assert.equal(output.revision, 'asset-revision');
});

test('browser operations keep multiple tabs and their state across isolated acceptance, navigation and source changes', {
  skip: !chromium, timeout: 35000
}, async t => {
  const viewport = { width: 390, height: 844 };
  const files = {
    'index.html': '<button id="open">Open</button><input id="title" hidden><output id="saved">None</output>' +
      '<a href="details.html?tab=notes">Details</a><script>' +
      'document.querySelector("#open").onclick=()=>document.querySelector("#title").hidden=false;' +
      'document.querySelector("#title").onkeydown=e=>{if(e.key==="Enter")document.querySelector("#saved").textContent=e.target.value;};</script>',
    'details.html': '<h1>Details</h1><input id="detail"><output id="stored"></output><script>' +
      'document.querySelector("#stored").textContent=localStorage.getItem("detail")||"Empty";' +
      'document.querySelector("#detail").oninput=e=>localStorage.setItem("detail",e.target.value);</script>',
    'server.js': backend
  };
  const workspace = await createCandidateWorkspace({ files });
  const operations = createBrowserOperations(workspace, { executablePath: chromium });
  t.after(async () => {
    await operations.close();
    await workspace.close();
  });
  const inspect = selector => ({ action: 'inspect', selector });
  const click = selector => ({ action: 'click', selector });
  const fill = (selector, value) => ({ action: 'fill', selector, value });
  const commands = [
    { operation: 'open', page: 'index.html', viewport, actions: [click('#open'), inspect('#title')] },
    { operation: 'act', actions: [fill('#title', 'Draft')] },
    { checks: { actions: [{ action: 'assert_count', selector: '#title', maxCount: 0 }] } },
    { operation: 'act', actions: [{ action: 'press', value: 'Enter' }, inspect('#saved')] },
    { operation: 'act', actions: [click('a'), inspect('h1'), fill('#detail', 'Keep')] },
    { operation: 'act', actions: [fill('#detail', 'Unexpected')] },
    { operation: 'act', actions: [click('#missing')] },
    { operation: 'act', actions: [inspect('#detail'), inspect('#missing')] },
    { operation: 'act', actions: [inspect('h1')] },
    { operation: 'act', actions: [inspect('h1'), inspect('#stored')] },
    { operation: 'open', page: 'details.html', viewport: { width: 500, height: 700 } },
    { operation: 'list' },
    { operation: 'navigate', page: 'index.html', actions: [inspect('#title')] },
    { operation: 'close' },
    { operation: 'act', actions: [inspect('h1')] },
    { operation: 'list' },
    { checks: { page: 'details.html', actions: [{ action: 'assert_text', selector: '#stored', value: 'Empty' }] } }
  ];
  let turn = 0;
  let first, details, reloaded, fresh;
  let verified = 0;
  const result = await runWebAgent({
    taskId: 'browser-journey', baseRevision: null, prompt: '逐步检查编辑流程', files,
    signal: t.signal, saveCheckpoint() {},
    openWorkspace: () => ({ ...workspace, browse: operations.browse, async stop() {}, async remove() {} }),
    verifyBrowser(files, actions, _signal, context) {
      verified++;
      return browserTest({ files, actions, ...context }, { executablePath: chromium });
    },
    async complete(messages, _maxTokens, { tools }) {
      const index = turn++;
      assert.ok(tools.some(tool => tool.function.name === 'browser_operate'));
      assert.match(messages[0].content, /browserPage.current.tabId/);
      if (index) {
        const result = lastTool(messages);
        const { browserPage: page, steps } = result;
        assert.equal(result.status, [6, 7, 9, 15].includes(index) ? 'failed' : 'passed', JSON.stringify(result));
        if (![3, 17].includes(index)) assert.equal(result.evidence, undefined);
        switch (index) {
          case 1:
            assert.equal(page.reason, 'open_requested');
            first = page.current;
            assert.deepEqual(first.viewport, viewport);
            assert.equal(steps[1].controls[0].id, 'title');
            assert.match(steps[1].html, /<input id="title"/);
            commands[index].documentId = first.id;
            break;
          case 2:
            assert.equal(page.state, 'reused');
            assert.deepEqual(page.current, first);
            assert.deepEqual(result.viewport, viewport);
            break;
          case 3:
            assert.equal(page.reason, 'acceptance');
            assert.equal(result.evidence.kind, 'browser');
            break;
          case 4:
            assert.deepEqual(page.start, first);
            assert.match(steps[1].dom, /Draft/);
            break;
          case 5:
            assert.deepEqual(page.start, first);
            details = page.current;
            assert.equal(details.page, 'details.html');
            assert.equal(details.search, '?tab=notes');
            assert.equal(details.tabId, first.tabId);
            assert.notEqual(details.id, first.id);
            assert.match(steps[1].dom, /Details/);
            commands[index].documentId = first.id;
            break;
          case 6:
            assert.equal(result.errorCode, 'BROWSER_PAGE_MISMATCH');
            assert.deepEqual(steps, []);
            assert.deepEqual(page.current, details);
            break;
          case 7:
            assert.match(result.error, /找不到 #missing/);
            assert.deepEqual(page.current, details);
            commands[index].documentId = details.id;
            break;
          case 8:
            assert.equal(steps[0].controls[0].value, 'Keep');
            assert.equal(steps[1].matchCount, 0);
            await workspace.writeFiles({ ...files, 'details.html': files['details.html'].replace('Details', 'Updated') });
            commands[index].documentId = details.id;
            break;
          case 9:
            assert.equal(result.errorCode, 'BROWSER_PAGE_MISMATCH');
            assert.deepEqual(page.current, details);
            break;
          case 10:
            assert.equal(page.reason, 'source_changed');
            reloaded = page.current;
            assert.notEqual(reloaded.id, details.id);
            assert.equal(reloaded.search, details.search);
            assert.match(steps[0].dom, /Updated/);
            assert.match(steps[1].dom, /Keep/);
            break;
          case 11:
            assert.equal(page.state, 'opened');
            fresh = page.current;
            assert.notEqual(fresh.tabId, reloaded.tabId);
            assert.equal(fresh.search, '');
            assert.deepEqual(result.viewport, commands[index - 1].viewport);
            assert.match(result.dom, /Empty/);
            break;
          case 12:
            assert.deepEqual(result.pages, [reloaded, fresh]);
            break;
          case 13:
            assert.equal(page.reason, 'navigate_requested');
            assert.deepEqual(page.previous, fresh);
            assert.equal(page.current.page, 'index.html');
            assert.notEqual(page.current.id, fresh.id);
            assert.equal(page.current.tabId, fresh.tabId);
            await workspace.writeFiles(files);
            break;
          case 14:
            assert.equal(page.state, 'closed');
            break;
          case 15:
            assert.equal(result.errorCode, 'BROWSER_TAB_NOT_FOUND');
            break;
          case 16:
            assert.deepEqual(result.pages, [reloaded]);
            break;
          case 17:
            assert.equal(page.reason, 'acceptance');
            assert.equal(result.evidence.kind, 'browser');
            break;
        }
      }
      const command = commands[index];
      if (!command) return answer('逐步调试完成。');
      if (command.checks) return call('run_command', command);
      if (['act', 'navigate', 'close'].includes(command.operation)) command.tabId = (index >= 12 ? fresh : first).tabId;
      return call('browser_operate', command);
    }
  });
  assert.equal(result.summary, '逐步调试完成。');
  assert.equal(verified, 2);
});

test('Shell and workspace_files share native files and delivery checks missing image references', async t => {
  const files = { 'index.html': '<link rel="stylesheet" href="app.css"><h1>Notes</h1>', 'app.css': 'body{}', 'server.js': backend };
  const broken = 'body{background-image:url("images/missing.jpg")}';
  const css = 'body{background-image:url("images/background.jpg")}';
  const image = createCanvas(8, 8).toBuffer('image/jpeg');
  const workspace = await createCandidateWorkspace({ files });
  t.after(() => workspace.close());
  const command = "node -e \"const fs=require('node:fs');fs.mkdirSync('images',{recursive:true});" +
    "fs.writeFileSync('images/candidate.jpg',Buffer.from([" + [...image].join(',') + "]));" +
    "fs.writeFileSync('images/discard.bin',Buffer.from([0,10,255]));\"";
  let turn = 0;
  let publications = 0;
  let editResult;
  const acceptance = { checks: { actions: [{ action: 'assert_text', value: 'Notes' }] }, deliverSummary: '已更换背景' };
  const result = await runWebAgent({
    taskId: 'download-delivery', prompt: '更换背景', files, signal: t.signal, vision: true,
    saveCheckpoint() {}, openWorkspace: () => ({ ...workspace, stop: workspace.close, remove: workspace.close }),
    onToolEvent(event) {
      if (event.name === 'workspace_files' && event.result) {
        editResult = JSON.parse(event.result);
        assert.ok(!event.result.includes('data:image/'));
      }
    },
    verifyBrowser(_files, actions) { return { status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })) }; },
    publish(next) {
      publications++;
      assert.deepEqual(next['images/background.jpg'], image);
      assert.equal(next['app.css'], css);
      assert.ok(!Object.hasOwn(next, 'images/candidate.jpg'));
      assert.ok(!Object.hasOwn(next, 'images/discard.bin'));
      return 'published';
    },
    complete(messages, _maxTokens, { tools }) {
      assert.equal(publications, 0);
      switch (turn++) {
        case 0:
          assert.ok(tools.find(tool => tool.function.name === 'workspace_files').function.parameters.properties.transfers);
          return writeFiles({ changes: { 'app.css': broken } });
        case 1: return call('run_command', acceptance);
        case 2:
          assert.match(lastTool(messages).nextAction, /未写入项目的图片 images\/missing\.jpg/);
          return call('run_command', { command });
        case 3:
          assert.equal(lastTool(messages).status, 'passed');
          return readFiles({ paths: ['images/candidate.jpg', 'images/discard.bin'] });
        case 4:
          assert.deepEqual(lastTool(messages).files.map(({ path, kind, size }) => ({ path, kind, size })), [
            { path: 'images/candidate.jpg', kind: 'image', size: image.length }, { path: 'images/discard.bin', kind: 'binary', size: 3 },
          ]);
          return call('workspace_files', { operation: 'view', paths: ['images/candidate.jpg'] });
        case 5:
          assert.match(messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, /^data:image\/jpeg;base64,/);
          return writeFiles({ transfers: [{ from: 'images/candidate.jpg', to: 'images/background.jpg', move: true }],
            changes: { 'images/discard.bin': null, 'notes.txt': 'Background selected' },
            edits: [{ path: 'app.css', before: broken, after: css }, { path: 'index.html', before: '<h1>Notes</h1>', after: '<h1>Notes</h1><p>Ready</p>' }],
            read: { paths: ['app.css', 'notes.txt'] }, view: ['images/background.jpg'] });
        case 6:
          assert.deepEqual(editResult.files.sort(), ['app.css', 'images/background.jpg', 'images/candidate.jpg', 'images/discard.bin', 'index.html', 'notes.txt']);
          assert.deepEqual(editResult.inspection.files.map(file => file.path), ['app.css', 'notes.txt']);
          assert.deepEqual(editResult.viewedFiles.map(file => file.path), ['images/background.jpg']);
          assert.match(messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, /^data:image\/jpeg;base64,/);
          assert.match(messages[0].content, /<file path="images\/background\.jpg" mime="image\/jpeg" bytes="\d+" \/>/);
          assert.ok(!messages[0].content.includes(image.toString('base64')));
          return call('run_command', acceptance);
        default: assert.fail('Unexpected Agent turn');
      }
    }
  });
  assert.equal(publications, 1);
  assert.deepEqual(result, { revision: 'published' });
});

test('resuming a draft exposes bitmap metadata and sends screenshots only through image input', async t => {
  const files = { 'index.html': '<h1>Notes</h1>', 'server.js': backend };
  const path = 'images/background.jpg';
  const bytes = createCanvas(8, 8).toBuffer('image/jpeg');
  const bitmap = bytes.toString('base64');
  const workspace = {
    ready: async () => ({ status: 'passed' }),
    snapshot: async () => ({ status: 'passed', files: { ...files, [path]: bytes } }),
    inspectSource: input => inspectWorkspaceSource(input, { readFile: async name => name === path ? bytes : files[name] ?? null }),
    browse: async () => ({ status: 'passed', steps: [{ action: 'screenshot', ok: true }], screenshots: [{ step: 1, data: bitmap }] }),
    async stop() {}, async remove() {}
  };
  let turn = 0;
  const result = await runWebAgent({
    taskId: 'resume-bitmap', baseRevision: null, prompt: '继续验收背景', files, signal: t.signal,
    checkpoint: { version: 1, taskId: 'resume-bitmap', baseRevision: null, mode: 'direct', plan: [], calls: {}, evidence: {},
      workspaceOpened: true, sourcePaths: [path], recent: [{ name: 'inspect_source', result: bitmap }] },
    saveCheckpoint() {},
    openWorkspace(_signal, { reopen }) { assert.equal(reopen, true); return workspace; },
    reviewScreenshot(messages) {
      assert.equal(messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, 'data:image/jpeg;base64,' + bitmap);
      return answer(JSON.stringify({ status: 'passed', reason: '已查看背景。' }));
    },
    complete(messages) {
      assert.ok(!JSON.stringify(messages).includes(bitmap));
      assert.ok(messages[0].content.includes(`<file path="${path}" mime="image/jpeg" bytes="${bytes.length}" />`));
      switch (turn++) {
        case 0: return readFiles({ paths: [path], refresh: true });
        case 1:
          assert.deepEqual(lastTool(messages).files, [{ path, kind: 'image', mime: 'image/jpeg', size: bytes.length, snippets: [] }], JSON.stringify(lastTool(messages)));
          return call('browser_operate', { operation: 'open', actions: [{ action: 'screenshot' }] });
        case 2:
          assert.equal(lastTool(messages).visualReview.passed, true);
          return answer('已查看背景。');
        default: assert.fail('Unexpected Agent turn');
      }
    }
  });
  assert.match(result.summary, /^已查看背景。/);
  assert.equal(result.paused, true);
});

test('screenshots are read before the Agent decides to edit or deliver, without requiring screenshots for delivery', async t => {
  const files = { 'index.html': '<button>Old</button>', 'server.js': backend };
  const workspace = await createCandidateWorkspace({ files });
  let turn = 0;
  let reviews = 0;
  let publications = 0;
  const assertion = { action: 'assert_count', selector: 'button', minCount: 1 };
  const browserRequest = { checks: { actions: [assertion, { action: 'screenshot' }] }, deliverSummary: '背景已更换' };

  const result = await runWebAgent({
    taskId: 'visual-review', prompt: '把背景换成动漫插画，用外部图片', files, signal: t.signal,
    saveCheckpoint() {}, openWorkspace: () => ({ ...workspace, stop: workspace.close, remove: workspace.close }),
    async verifyBrowser(_files, actions) {
      const hasScreenshot = actions.at(-1).action === 'screenshot';
      return { status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })),
        ...(hasScreenshot && { screenshots: [{ step: actions.length, data: 'dGVzdA==' }] }) };
    },
    async reviewScreenshot(messages) {
      assert.match(messages[0].content, /没拍到目标场景或无法判断/);
      assert.match(messages[0].content, /图片来源.*都不在截图验收范围内/);
      assert.match(messages.at(-1).content[0].text, /动漫插画/);
      assert.equal(messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, 'data:image/jpeg;base64,dGVzdA==');
      reviews++;
      return answer(JSON.stringify(reviews === 1
        ? { status: 'failed', reason: '截图仍没有背景图。' }
        : { status: 'passed', reason: '页面已显示动漫少女背景，原有列表仍可见。' }));
    },
    async publish(next) { assert.equal(next['index.html'], '<button>Second attempt</button>'); publications++; return 'published'; },
    complete(messages) {
      assert.equal(publications, 0);
      switch (turn++) {
        case 0: return writeFiles({ changes: { 'index.html': '<button>First attempt</button>' } });
        case 1: {
          const batch = call('run_command', browserRequest);
          batch.message.tool_calls.push(...writeFiles({ changes: { 'index.html': '<button>Queued edit</button>' } }).message.tool_calls);
          return batch;
        }
        case 2:
          assert.equal(lastTool(messages).status, 'passed');
          assert.equal(lastTool(messages).visualReview.passed, false);
          assert.equal(lastTool(messages).visualEvidence.phase, 'candidate');
          assert.equal(messages.findLast(message => message.role === 'assistant').tool_calls.length, 1);
          return writeFiles({ changes: { 'index.html': '<button>Second attempt</button>' } });
        case 3: return call('run_command', { checks: { actions: [assertion] } });
        case 4:
          assert.equal(lastTool(messages).status, 'passed');
          assert.equal(lastTool(messages).visualReview, undefined);
          return call('run_command', browserRequest);
        case 5:
          assert.equal(lastTool(messages).visualReview.passed, true);
          assert.match(lastTool(messages).nextAction, /画面符合需求且项目文件和引用齐全/);
          return call('deliver_changes', { summary: '背景已更换', evidenceCallIds: lastTool(messages).evidenceCallIds });
        default: assert.fail('Unexpected Agent turn');
      }
    },
  });
  assert.equal(reviews, 2);
  assert.equal(publications, 1);
  assert.deepEqual(result, { revision: 'published' });
});

test('the Agent repairs an extra browser-check brace and rejects ambiguous JSON before running checks', async t => {
  const files = { 'index.html': '<h1>Ready</h1>', 'server.js': backend };
  const checks = { checks: { actions: [{ action: 'assert_text', selector: 'h1', value: 'Ready' }] } };
  let attempts = 0, runs = 0;
  const result = await runWebAgent({
    taskId: 'repair-browser-json', prompt: '核对页面标题', files, signal: t.signal, saveCheckpoint() {},
    openWorkspace: () => ({ ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files }), async stop() {}, async remove() {} }),
    async verifyBrowser(_files, actions) {
      runs++;
      return { status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })) };
    },
    complete(messages) {
      const attempt = attempts++;
      if (attempt === 1) {
        assert.equal(lastTool(messages).status, 'failed');
        assert.equal(lastTool(messages).errorCode, 'INVALID_COMMAND_ARGUMENTS');
      }
      if (attempt === 2) {
        assert.equal(lastTool(messages).status, 'passed');
        assert.equal(lastTool(messages).argumentRepair, 'extra_closing_brace');
        return answer('页面标题已确认。');
      }
      const command = call('run_command', checks);
      command.message.tool_calls[0].function.arguments += attempt === 0 ? '}}' : '}';
      return command;
    }
  });
  assert.equal(runs, 1);
  assert.equal(result.summary, '页面标题已确认。');
});

test('ambiguous screenshots stay unverified and repeated failed captures reuse available evidence', async t => {
  const files = { 'index.html': '<button id="open">Open</button>', 'server.js': backend };
  const current = { id: 'doc-a', tabId: 'tab-a', page: 'index.html', viewport: { width: 1050, height: 730 } };
  const capture = { action: 'screenshot' };
  const repro = [{ action: 'click', selector: '#open' }, capture];
  const act = actions => call('browser_operate', { operation: 'act', tabId: current.tabId, documentId: current.id, actions });
  let turn = 0, reviewed = 0, screenshots = 0;
  const result = await runWebAgent({
    taskId: 'visual-reuse', prompt: '点击 Open 后弹窗应显示', files, signal: t.signal, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files }),
      async stop() {}, async remove() {},
      async browse({ operation, actions }) {
        if (operation === 'list') return { status: 'passed', pages: [current] };
        const steps = actions.map(({ action }) => ({ action, ok: true }));
        screenshots++;
        return { status: 'passed', sourceDigest: workspaceSourceDigest(files), browserPage: { current }, steps, screenshots: [
          { step: steps.length, data: operation === 'open' ? 'aG9tZQ==' : 'Ymxhbms=' }
        ] };
      }
    }),
    reviewScreenshot() {
      reviewed++;
      return answer(JSON.stringify(reviewed === 1
        ? { passed: true, reason: '只看到初始页面，无法确认点击结果。' }
        : { status: 'failed', reason: '点击后出现白屏。' }));
    },
    complete(messages) {
      switch (turn++) {
        case 0: return call('browser_operate', { operation: 'open', actions: [capture] });
        case 1:
          assert.equal(lastTool(messages).visualReview.status, 'insufficient');
          assert.equal(lastTool(messages).visualEvidence.phase, 'baseline');
          assert.equal(lastTool(messages).visualEvidence.captures[0].page, 'index.html');
          return act(repro);
        case 2:
          assert.equal(lastTool(messages).visualReview.status, 'failed');
          assert.match(lastTool(messages).nextAction, /opacity/);
          return act([capture]);
        case 3:
          assert.equal(lastTool(messages).redundantScreenshot, true);
          assert.equal(lastTool(messages).screenshotTaken, undefined);
          return act(repro);
        case 4:
          assert.equal(lastTool(messages).visualReview.reused, true);
          return answer('已定位白屏。');
        default: assert.fail('Unexpected Agent turn');
      }
    }
  });
  assert.equal(result.summary, '已定位白屏。');
  assert.equal(reviewed, 2);
  assert.equal(screenshots, 3);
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
  let visualReviews = 0;
  let previousRequest;
  let taskContextDate;
  const screenshot = createCanvas(8, 8).toBuffer('image/jpeg').toString('base64');
  const background = createCanvas(12, 13).toBuffer('image/png');
  const screenshotChecks = { ...checks, actions: [
    { action: 'assert_text', selector: '#wallpaper', value: 'Background loaded' }, ...checks.actions,
    { action: 'inspect', selector: '#background' }, { action: 'screenshot' }
  ] };
  const writeStarted = Promise.withResolvers();
  const page = '<link rel="stylesheet" href="styles/site.css"><button>Save</button><img id="background" width="12" height="13" src="images/bg.png"><output id="wallpaper"></output>' +
    '<script>const button=document.querySelector("button");button.addEventListener("click",()=>button.textContent="Saved");' +
    'const wallpaper=new Image();wallpaper.src=getComputedStyle(document.body).backgroundImage.slice(5,-2);' +
    'wallpaper.decode().then(()=>document.querySelector("#wallpaper").textContent="Background loaded");</script>';
  const prepare = 'node -e "const f=require(\'node:fs\'); f.writeFileSync(\'index.html\',Buffer.from(\'' +
    Buffer.from(page).toString('base64') + '\',\'base64\')); f.writeFileSync(\'server.js\',\'' + backend +
    '\'); f.mkdirSync(\'images\',{recursive:true}); f.writeFileSync(\'images/bg.png\', Buffer.from([' + [...background].join(',') + ']));' +
    'f.mkdirSync(\'styles\',{recursive:true}); f.writeFileSync(\'styles/site.css\',\'body{background-image:url(../images/bg.png)}\');' +
    'const db=new (require(\'node:sqlite\').DatabaseSync)(process.env.DATABASE);' +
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
        inspectSource: workspace.inspectSource,
        applySource: workspace.applySource,
        stop: workspace.close,
        async remove() {
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
          removed = true;
        }
      };
    },
    async testBrowser(files, actions, _signal, context) {
      verified = files;
      if (chromium) {
        const result = await browserTest({ ...context, files, actions }, { executablePath: chromium });
        if (result.status === 'passed' && actions.at(-1).action === 'screenshot') {
          const image = result.steps.find(step => step.action === 'inspect').geometry[0].image;
          assert.deepEqual(image, { source: 'images/bg.png', loaded: true, complete: true, naturalWidth: 12, naturalHeight: 13 });
        }
        return result;
      }
      if (actions[0].selector === '#missing') {
        return { status: 'failed', steps: [{ action: 'click', ok: false, error: '当前预览页找不到 #missing。' }] };
      }
      return { status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })),
        screenshots: [{ step: actions.length, data: screenshot }] };
    },
    async completion(_model, messages, _maxTokens, { tools, thinking, reasoningEffort, contextDate }) {
      if (!tools) {
        assert.match(messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, /^data:image\/jpeg;base64,/);
        visualReviews++;
        return answer(JSON.stringify({ status: 'passed', reason: '截图中按钮显示 Saved。' }));
      }
      if (previousRequest) assert.deepEqual(messages.slice(0, previousRequest.length), previousRequest);
      previousRequest = structuredClone(messages);
      taskContextDate ??= contextDate;
      assert.equal(contextDate, taskContextDate);
      assert.ok(Number.isSafeInteger(contextDate));
      assert.equal(thinking, true);
      assert.equal(reasoningEffort, turn < 2 ? 'low' : 'max');
      assert.ok(tools.some(tool => tool.function.name === 'deliver_changes'));
      const command = tools.find(tool => tool.function.name === 'run_command').function.parameters;
      const actionSchema = command.properties.checks.properties.actions.items;
      const assertText = actionSchema.anyOf.find(item => item.properties.action.enum[0] === 'assert_text');
      assert.ok(assertText.required.includes('action') && assertText.required.includes('value'));
      assert.ok(!tools.some(tool => ['stage_changes', 'run_playwright'].includes(tool.function.name)));
      const respond = (name, input, content) => ({ message: { ...call(name, input).message, content },
        usage: { prompt_tokens: 50, completion_tokens: 10, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 10 } });
      switch (turn++) {
        case 0: return respond('update_plan', { steps: [{ id: 'build', task: '保存操作', condition: '点击后显示 Saved' }] });
        case 1: return respond('run_command', { command: prepare });
        case 2: {
          const update = messages.findLast(message => message.role === 'user' &&
            typeof message.content === 'string' && message.content.startsWith('工作台状态更新：'));
          assert.match(update?.content, /recovery.*run_command/);
          assert.match(update?.content, /补充需求/);
          return respond('run_command', { command: inspect }, '我会先核对上次写入的结果。');
        }
        case 3:
          assert.equal(lastTool(messages).status, 'passed');
          assert.match(lastTool(messages).output, /42/);
          return respond('confirm_recovery', { result: '测试库写入已生效', evidenceCallId: lastTool(messages).callId });
        case 4: return respond('workspace_files', { operation: 'read', paths: ['images/bg.png'] });
        case 5:
          assert.equal(lastTool(messages).files[0].size, background.length);
          assert.doesNotMatch(messages[0].content, /iVBORw0KGgo/);
          return respond('workspace_files', { operation: 'write', changes: { 'notes.txt': 'verification notes' } });
        case 6:
          return respond('run_command', { verification: 'browser', command: 'echo passed',
            checks: { actions: [{ type: 'assert_text', selector: '#count', text: '0' }] } });
        case 7:
          assert.match(lastTool(messages).error, /第 1 步.*"type".*action/);
          assert.equal(lastTool(messages).errorCode, 'INVALID_COMMAND_ARGUMENTS');
          return respond('run_command', { verification: 'browser', checks: { ...checks, actions: [
            { action: 'click', selector: '#missing' }, checks.actions[1]
          ] } });
        case 8:
          assert.equal(lastTool(messages).errorCode, 'BROWSER_CHECK_FAILED');
          assert.match(lastTool(messages).error, /第 1 步 click.*#missing/);
          return respond('run_command', { verification: 'browser', checks: screenshotChecks });
        case 9:
          assert.equal(lastTool(messages).status, 'passed', JSON.stringify(lastTool(messages)));
          [artifact] = lastTool(messages).artifacts;
          assert.match(artifact.path, /^screenshots\/browser-.+\.jpg$/);
          assert.equal(artifact.data, undefined);
          originalEvidence = lastTool(messages).callId;
          return respond('complete_plan_step', { stepId: 'build', result: '保存操作通过', evidenceCallIds: [originalEvidence] });
        case 10: return respond('run_command', { command: update });
        case 11: return respond('deliver_changes', { summary: '保存功能已完成', evidenceCallIds: [originalEvidence] });
        case 12:
          assert.match(lastTool(messages).error, /当前源码一致/);
          assert.deepEqual(lastTool(messages).expiredBrowserEvidence.map(record => record.callId), [originalEvidence]);
          assert.deepEqual(lastTool(messages).currentBrowserEvidence, []);
          return respond('run_command', { verification: 'browser', checks: screenshotChecks });
        case 13:
          assert.equal(lastTool(messages).status, 'passed', JSON.stringify(lastTool(messages)));
          return respond('deliver_changes', { summary: '保存功能已完成', evidenceCallIds: [lastTool(messages).callId] });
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
  const invalidThinking = await request('POST', project + '/generate', { prompt: '实现保存操作', thinking: true, reasoningEffort: 'invalid' });
  assert.equal(invalidThinking.statusCode, 422, invalidThinking.body);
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
  const priorRun = new DatabaseSync(join(data, 'platform.sqlite'));
  try {
    priorRun.prepare("UPDATE messages SET state = 'failed' WHERE id = ?").run(id);
    priorRun.prepare("UPDATE agent_run_context SET context = json_set(context, '$.failure', json(?)) WHERE message_id = ?")
      .run(JSON.stringify({ at: Date.now(), message: '建站任务达到模型调用次数上限' }), id);
  } finally {
    priorRun.close();
  }
  app = await createApp(config);
  const tracePath = project + '/messages/' + id + '/trace';
  assert.match((await request('GET', tracePath)).json().context.failure.message, /模型调用次数上限/);
  const resume = await request('POST', project + '/generate', { resumeMessageId: id, prompt: '补充需求', thinking: true, reasoningEffort: 'max' });
  assert.equal(resume.statusCode, 202, resume.body);
  assert.equal(resume.json().id, id);
  const duplicate = await request('POST', project + '/generate', { resumeMessageId: id });
  assert.equal(duplicate.statusCode, 202, duplicate.body);
  assert.equal(duplicate.json().id, id);

  const { record, view } = await waitFor('complete');
  assert.equal(record.result_type, 'revision');
  assert.equal(record.response, '保存功能已完成');
  assert.deepEqual(record.context_usage, { model: 'deepseek-flash', inputTokens: 50, cacheHitTokens: 40, cacheMissTokens: 10 });
  assert.ok(view.project.revision);
  assert.equal((await request('GET', tracePath)).json().context.failure, undefined);
  const source = await request('GET', project + '/source');
  assert.equal(source.statusCode, 200);
  const { 'images/bg.png': verifiedImage, ...verifiedText } = verified;
  assert.deepEqual(verifiedImage, background);
  assert.deepEqual(source.json().files, verifiedText);
  assert.deepEqual(source.json().binaryFiles, { 'images/bg.png': { bytes: background.length, mime: 'image/png' } });
  const persisted = new DatabaseSync(join(data, 'platform.sqlite'), { readOnly: true });
  try {
    assert.equal(JSON.parse(persisted.prepare('SELECT context FROM agent_run_context WHERE message_id = ?').get(id).context).failure, undefined);
    const row = persisted.prepare('SELECT data FROM revision_binary_files WHERE revision_id = ? AND path = ?').get(view.project.revision, 'images/bg.png');
    assert.equal(row, undefined);
    const { files } = persisted.prepare('SELECT files FROM revisions WHERE id = ?').get(view.project.revision);
    assert.match(files, /^fs:/);
    assert.deepEqual(await readFile(join(data, 'project-files', files.slice(3), 'images/bg.png')), background);
  } finally {
    persisted.close();
  }
  const query = new URLSearchParams({ revision: view.project.revision, path: 'images/bg.png' });
  const binary = await request('GET', project + '/preview/file?' + query);
  assert.equal(binary.statusCode, 200);
  assert.deepEqual(binary.rawPayload, background);
  const share = (await request('POST', project + '/share')).json().share;
  const shareToken = new URL(share.url).searchParams.get('share');
  const shared = (await request('GET', 'shares/' + shareToken)).json();
  assert.deepEqual(shared.binaryFiles, source.json().binaryFiles);
  const sharedImage = await request('GET', 'shares/' + shareToken + '/file?' + new URLSearchParams({ revision: shared.revision, path: 'images/bg.png' }));
  assert.deepEqual(sharedImage.rawPayload, background);
  assert.match(verified['index.html'], /latest/);
  const run = (await request('GET', project + '/messages/' + id + '/trace')).json();
  const commentaryIndex = record.agent_events.findIndex(event => event.kind === 'commentary' && event.detail === '我会先核对上次写入的结果。');
  assert.ok(commentaryIndex >= 0);
  const followUp = record.agent_events[commentaryIndex + 1];
  assert.equal(run.tools.find(tool => tool.id === followUp.toolCallId).name, 'run_command');
  assert.deepEqual(run.events, record.agent_events);
  assert.equal(run.context.webAgentUsage.modelTurns, 14);
  assert.equal(run.context.webAgentUsage.modelTurnsWithUsage, 14);
  assert.equal(run.context.webAgentUsage.inputTokens, 700);
  assert.equal(run.context.webAgentUsage.outputTokens, 140);
  assert.equal(run.context.webAgentUsage.toolCalls, 14);
  assert.equal(run.context.webAgentUsage.browserChecks, 3);
  assert.equal(run.context.webAgentUsage.browserRetries, 1);
  assert.equal(visualReviews, 2);
  assert.ok(run.tools.some(tool => tool.name === 'run_command' && tool.state === 'stopped'));
  assert.ok(run.tools.some(tool => tool.name === 'confirm_recovery' && tool.state === 'complete'));
  const download = await request('GET', project + '/messages/' + id + '/artifacts/' + artifact.id);
  assert.equal(download.statusCode, 200);
  assert.match(download.headers['content-type'], /image\/jpeg/);
  const outsider = await request('POST', 'register', { name: 'web-agent-outsider', password: 'web-agent-outsider-password' });
  cookie = outsider.headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET', project + '/messages/' + id + '/artifacts/' + artifact.id)).statusCode, 404);
  assert.equal((await request('GET', project + '/preview/file?' + query)).statusCode, 404);
  await app.close();
  app = undefined;
  assert.ok(removed);
});

test('invalid commands explain the correction without opening the workspace or running a command', async () => {
  const cases = [
    [{ command: '' }, /非空 shell 字符串/],
    [{ command: 'pwd', timeoutMs: 20 }, /毫秒.*20000/],
    [{ command: 'sleep 48; echo waited', timeoutMs: 90000 }, /90000.*60000.*整个命令/],
    [{ command: 'pwd', verification: 'shell' }, /普通 shell 命令省略/],
    [{ command: 'pwd', checks }, /checks 只用于/],
    [{ verification: 'browser', checks, timeoutMs: 3000 }, /省略 timeoutMs/],
    [{ verification: 'browser', command: 'touch side-effect', checks: { ...checks, page: '/' } }, /HTML 文件名.*index\.html/],
    [{ verification: 'browser', command: 'touch side-effect', checks: { ...checks, viewport: { width: 100, height: 800 } } }, /视口宽度/],
    [{ verification: 'browser', checks: { actions: [{ action: 'assert_text', text: 'Saved' }] } }, /"text".*value/],
    [{ verification: 'browser', checks: { actions: [{ action: 'assert_count', selector: 'button', count: 1 }] } }, /"count".*minCount\/maxCount/],
    [{ verification: 'browser', checks: { actions: [{ action: 'wait_for', selector: 'button' }] } }, /用 checks\.page.*assert_text/],
    [{ checks: { page: 'index.html', viewport: { width: 390, height: 844 },
      actions: [{ action: 'click', selector: 'button' }, { action: 'inspect' }] } }, /至少需要.*browser_operate/]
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

test('shell instructions and syntax errors guide the web agent back to POSIX sh', async t => {
  const files = { 'index.html': '<h1>Ready</h1>', 'server.js': backend };
  const command = "diff <(printf '%s' ok) <(printf '%s' ok)";
  const diagnostic = '/bin/sh: 1: Syntax error: "(" unexpected\n';
  const result = await runWebAgent({
    taskId: 'shell-syntax', baseRevision: null, prompt: '检查两段输出', files,
    signal: t.signal, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files }),
      async runCommand(input) {
        assert.equal(input, command);
        return { status: 'failed', exitCode: 2, output: diagnostic };
      },
      async stop() {}, async remove() {}
    }),
    complete(messages, _maxTokens, { tools }) {
      assert.match(messages[0].content, /POSIX sh.*<\(\.\.\.\)/);
      const schema = tools.find(tool => tool.function.name === 'run_command').function.parameters;
      assert.match(schema.properties.command.description, /POSIX sh.*<\(\.\.\.\)/);
      if (!messages.some(message => message.role === 'tool')) return call('run_command', { command });
      const failure = lastTool(messages);
      assert.equal(failure.errorCode, 'SHELL_SYNTAX');
      assert.equal(failure.exitCode, 2);
      assert.equal(failure.output, diagnostic);
      assert.match(failure.retryHint, /POSIX sh.*临时文件.*heredoc/);
      return answer('已定位 Shell 语法错误。');
    }
  });
  assert.equal(result.summary, '已定位 Shell 语法错误。');
});

test('command failures report the actual failed step and reuse matching delivery evidence', async () => {
  const base = { 'index.html': '<button>Save</button>', 'server.js': backend };
  let files = base;
  let turn = 0;
  let checked = 0;
  let lastBrowserCall;
  let plainCall;
  const edit = "cat > index.html <<'HTML'\n<button>Saved</button><!--" + '备'.repeat(11000) + '-->\nHTML';
  const result = await runWebAgent({
    taskId: 'failure-feedback', baseRevision: null, prompt: '修改并验证按钮', files: base,
    signal: new AbortController().signal, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files }),
      browse: async () => ({ status: 'passed', dom: '- button "Saved"', steps: [{ action: 'inspect', ok: true }] }),
      async runCommand(command) {
        if (command === 'missing-tool') return { status: 'failed', exitCode: 127, output: 'missing-tool: not found' };
        assert.equal(command, edit);
        files = { ...base, 'index.html': '<button>Saved</button>' };
        return { status: 'passed', exitCode: 0 };
      },
      async stop() {}, async remove() {}
    }),
    async verifyBrowser(_files, actions) {
      if (++checked === 1) {
        return { status: 'failed', steps: [{ action: 'click', ok: false, error: '当前预览页找不到 #save。' }], dom: '- button "Saved"' };
      }
      return { status: 'passed', steps: actions.map(({ action }) => ({ action, ok: true })), dom: '- button "Saved"' };
    },
    publish: async () => 'test-revision',
    complete(messages) {
      switch (turn++) {
        case 0: return call('run_command', { command: 'missing-tool' });
        case 1:
          assert.equal(lastTool(messages).errorCode, 'COMMAND_NOT_FOUND');
          assert.match(lastTool(messages).retryHint, /node:sqlite.*\$DATABASE/);
          return call('run_command', { command: edit });
        case 2:
          return call('run_command', { verification: 'browser', checks: { ...checks, page: 'missing.html' } });
        case 3:
          assert.match(lastTool(messages).error, /找不到 missing\.html.*index\.html/);
          assert.equal(checked, 0);
          return call('run_command', { verification: 'browser', checks });
        case 4:
          assert.match(lastTool(messages).error, /第 1 步 click.*找不到 #save/);
          assert.equal(lastTool(messages).dom, '- button "Saved"');
          return call('browser_operate', { operation: 'open', actions: [{ action: 'inspect', selector: 'button' }] });
        case 5:
          assert.equal(lastTool(messages).status, 'passed');
          assert.equal(lastTool(messages).dom, '- button "Saved"');
          assert.equal(lastTool(messages).evidence, undefined);
          plainCall = lastTool(messages).callId;
          return call('run_command', { verification: 'browser', checks });
        case 6:
          lastBrowserCall = lastTool(messages).callId;
          return call('deliver_changes', { summary: '已保存', evidenceCallIds: [lastBrowserCall, plainCall] });
        case 7: {
          const failure = lastTool(messages);
          assert.equal(failure.errorCode, 'INVALID_DELIVERY_EVIDENCE');
          assert.deepEqual(failure.evidenceCallIds, [lastBrowserCall]);
          assert.deepEqual(failure.invalidEvidenceCallIds, [plainCall]);
          assert.deepEqual(failure.currentBrowserEvidence.map(record => record.callId), [lastBrowserCall]);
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

test('production launcher uses the web egress bridge and preserves the task volume across restarts', {
  skip: process.env.BUILDER_TEST_WEB_CONTAINER !== '1', timeout: 90000
}, async t => {
  const id = randomBytes(16).toString('hex');
  const launcher = ['-n', '-u', 'ai-site-builder', 'sudo', '-n', '/usr/local/sbin/ai-site-builder-browser-test'];
  const control = (operation) => promisify(execFile)('/usr/bin/sudo', [...launcher, operation, id], { timeout: 15000 });
  const fixtureImage = createCanvas(8, 8).toBuffer('image/png');
  const files = { 'index.html': '<h1>Before restart</h1>', 'server.js': backend, 'images/pixel.png': fixtureImage };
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
  const network = await promisify(execFile)('/usr/bin/sudo', ['-n', '/usr/bin/docker', 'inspect',
    '--format', '{{.HostConfig.NetworkMode}}', 'ai-site-builder-web-' + id], { timeout: 10000 });
  assert.equal(network.stdout.trim(), 'ai-site-builder-web-egress');
  const actions = [{ action: 'inspect', selector: 'h1' }];
  const opened = await session.browse({ operation: 'open', actions });
  assert.equal(opened.status, 'passed', JSON.stringify(opened));
  const { tabId, id: documentId } = opened.browserPage.current;
  const reused = await session.browse({ operation: 'act', tabId, documentId, actions });
  assert.equal(reused.status, 'passed', JSON.stringify(reused));
  assert.equal(reused.browserPage.current.id, documentId);
  const updatedPage = '<h1>After restart</h1><!--' + '备'.repeat(10000) + '-->\n';
  const scriptPrefix = ('# ' + 'x'.repeat(160) + '\n').repeat(700);
  const written = await session.runCommand(scriptPrefix + "cat > index.html <<'HTML'\n" + updatedPage + 'HTML\ngit status --short');
  assert.equal(written.status, 'passed', JSON.stringify(written));
  assert.match(written.output, /M index\.html/);
  session.close();
  await control('stop');
  session = open(true);
  assert.equal((await session.ready()).status, 'passed');
  assert.deepEqual((await session.snapshot()).files['images/pixel.png'], fixtureImage);
  assert.deepEqual((await session.imageFiles(['images/pixel.png'])).files['images/pixel.png'], fixtureImage);
  const stale = await session.browse({ operation: 'act', tabId, actions });
  assert.equal(stale.errorCode, 'BROWSER_TAB_NOT_FOUND', JSON.stringify(stale));
  const reopened = await session.browse({ operation: 'open', actions });
  assert.equal(reopened.status, 'passed', JSON.stringify(reopened));
  assert.notEqual(reopened.browserPage.current.tabId, tabId);
  assert.match(reopened.steps[0].dom, /After restart/);
  assert.deepEqual((await session.snapshot()).files, { ...files, 'index.html': updatedPage });
  const source = await session.inspectSource({ search: { terms: ['After restart'] }, reads: [{ path: 'index.html', endLine: 1 }] });
  assert.equal(source.status, 'passed', JSON.stringify(source));
  assert.deepEqual(source.matches[0].locations, [{ path: 'index.html', line: 1 }]);
  assert.match(source.files[0].snippets[0].content, /^<h1>After restart<\/h1>/);

  const selected = 'images/selected.png';
  const move = { from: 'images/pixel.png', to: selected, move: true };
  const conflict = await session.applySource({ changes: { [selected]: null }, transfers: [move] });
  assert.equal(conflict.status, 'failed');
  assert.match(conflict.error, /文件路径冲突：images\/selected\.png/);
  const batch = await session.applySource({ transfers: [move], changes: { 'notes.txt': 'Selected' }, edits: [
    { path: 'index.html', before: '</h1>', after: '</h1><img id="selected" src="images/selected.png">' },
    { path: 'index.html', before: 'id="selected"', after: 'id="selected" alt="Selected image"' },
  ] });
  assert.equal(batch.status, 'passed', JSON.stringify(batch));
  assert.deepEqual(batch.files.sort(), [selected, 'images/pixel.png', 'index.html', 'notes.txt'].sort());
  assert.deepEqual((await session.imageFiles([selected])).files[selected], fixtureImage);
  const mobile = await session.browse({ operation: 'open', viewport: { width: 390, height: 844 },
    actions: [{ action: 'inspect', selector: '#selected' }, { action: 'screenshot' }] });
  assert.equal(mobile.status, 'passed', JSON.stringify(mobile));
  assert.deepEqual(mobile.steps[0].geometry[0].image,
    { source: selected, loaded: true, complete: true, naturalWidth: 8, naturalHeight: 8 });
});
