import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { chatCompletion } from '../server/models.mjs';
import { runWebAgent } from '../server/web-agent.mjs';
import { decodeDeepSeekStrictCalls, deepSeekStrictTools } from '../server/deepseek-tools.mjs';
import { browserOperationTool, validateBrowserOperation } from '../server/browser-operation.mjs';
import { runCommandTool, validateCommand } from '../server/web-command.mjs';
import { createWebResearchTools } from '../server/web-research.mjs';
import { applySourceEdits, inspectWorkspaceSource, workspaceFileRequest, workspaceFilesTool } from '../server/workspace-source.mjs';

function mockModel(t, reply) {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.215.14', family: 4 }]);
  t.mock.method(https, 'request', (url, _options, respond) => {
    const request = new EventEmitter();
    request.end = payload => {
      const body = JSON.parse(payload);
      const message = reply(url, body);
      const finishReason = message.tool_calls ? 'tool_calls' : 'stop';
      const events = [
        { choices: [{ delta: message.tool_calls
          ? { ...message, tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) }
          : message }] },
        { choices: [{ finish_reason: finishReason }] },
      ];
      const response = body.stream
        ? Readable.from([...events.map(event => 'data: ' + JSON.stringify(event) + '\n\n'), 'data: [DONE]\n\n'])
        : Readable.from([Buffer.from(JSON.stringify({ choices: [{ message, finish_reason: finishReason }] }))]);
      response.statusCode = 200;
      response.headers = { 'content-type': body.stream ? 'text/event-stream' : 'application/json' };
      respond(response);
    };
    return request;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

const official = { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', key: 'fixture' };
const toolCall = (name, args) => ({ tool_calls: [{
  id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) },
}] });

test('run_command strict schema makes Shell, backend regression and browser checks mutually exclusive', () => {
  const schema = deepSeekStrictTools([runCommandTool])[0].function.parameters;
  const modes = schema.properties.request.anyOf;
  assert.deepEqual(modes.map(mode => [mode.properties.verification.enum[0], Object.keys(mode.properties)]), [
    ['shell', ['verification', 'command', 'timeoutMs']],
    ['backend', ['verification', 'regression']],
    ['browser', ['verification', 'checks', 'deliverSummary']],
  ]);
  assert.ok(modes.every(mode => mode.additionalProperties === false));
  for (const [request, args] of [
    [{ verification: 'shell', command: 'pwd', timeoutMs: null }, { command: 'pwd' }],
    [{ verification: 'backend', regression: { script: null } }, { verification: 'backend', regression: {} }],
    [{ verification: 'browser', checks: { actions: [{ action: 'assert_text', value: 'Ready' }] }, deliverSummary: null },
      { verification: 'browser', checks: { actions: [{ action: 'assert_text', value: 'Ready' }] } }],
  ]) {
    const [call] = decodeDeepSeekStrictCalls(toolCall('run_command', { request }).tool_calls, [runCommandTool]);
    assert.deepEqual(JSON.parse(call.function.arguments), args);
    assert.equal(validateCommand(args).verification, args.verification);
  }
});

test('browser tool branches constrain operation fields and strip only optional strict nulls', () => {
  const schema = deepSeekStrictTools([browserOperationTool])[0].function.parameters;
  const act = schema.properties.request.anyOf.find(branch => branch.properties.operation.enum[0] === 'act');
  assert.deepEqual(Object.keys(act.properties), ['operation', 'tabId', 'documentId', 'actions']);
  const click = act.properties.actions.items.anyOf.find(branch => branch.properties.action.enum[0] === 'click');
  assert.deepEqual(Object.keys(click.properties), ['action', 'selector']);
  const layout = act.properties.actions.items.anyOf.find(branch => branch.properties.action.enum[0] === 'assert_layout');
  assert.deepEqual(layout.properties.comparison.enum, ['min', 'max', 'equals']);
  assert.equal(layout.properties.acceptanceId, undefined);
  const calls = toolCall('browser_operate', { request: { operation: 'act', tabId: 'tab', documentId: null,
    actions: [{ action: 'click', selector: '#add' }, { action: 'screenshot', selector: null }] } }).tool_calls;
  const [decoded] = decodeDeepSeekStrictCalls(calls, [browserOperationTool]);
  const args = JSON.parse(decoded.function.arguments);
  assert.equal(args.documentId, undefined);
  assert.equal(args.actions[1].selector, undefined);
  assert.equal(validateBrowserOperation(args).actions[0].selector, '#add');
  assert.throws(() => validateBrowserOperation({ ...args, page: 'other.html' }));
});

test('browser acceptance uses action-specific strict arguments and repairs only one extra final brace', () => {
  const schema = deepSeekStrictTools([runCommandTool])[0].function.parameters;
  const browser = schema.properties.request.anyOf.find(branch => branch.properties.verification.enum[0] === 'browser');
  const actions = browser.properties.checks.properties.actions.items.anyOf;
  const click = actions.find(action => action.properties.action.enum[0] === 'click');
  assert.deepEqual(Object.keys(click.properties), ['action', 'selector']);
  const [base] = toolCall('run_command', { request: { verification: 'browser', checks: {
    actions: [{ action: 'click', selector: '#add' },
      { action: 'assert_count', selector: '#modal', minCount: 1, maxCount: null, acceptanceId: null, precondition: null }]
  }, deliverSummary: null } }).tool_calls;
  const raw = base.function.arguments;
  function decode(argumentsText, extra) {
    return decodeDeepSeekStrictCalls([{ ...base, ...extra, function: { ...base.function, arguments: argumentsText } }], [runCommandTool])[0];
  }
  const corrected = decode(raw + '}');
  assert.equal(corrected.argumentRepair, 'extra_closing_brace');
  assert.equal(corrected.originalArguments, raw + '}');
  const args = JSON.parse(corrected.function.arguments);
  assert.deepEqual(args.checks.actions[1], { action: 'assert_count', selector: '#modal', minCount: 1 });
  assert.equal(validateCommand(args).steps.length, 2);
  for (const malformed of [raw + '}}', raw.slice(0, -1), raw + '{}']) {
    assert.equal(decode(malformed).argumentRepair, undefined);
  }
  assert.equal(decode(raw + '}', { argumentOverflow: true }).argumentRepair, undefined);
});

test('building searches pass more than eight queries without adding domain restrictions', async () => {
  const queries = [];
  const { handlers } = createWebResearchTools({
    searchLimit: Infinity, signal: new AbortController().signal,
    search: async query => {
      queries.push(query);
      return [{ url: 'https://example.com/image' }, { url: 'https://news.qq.com/image' }];
    },
  });
  const search = handlers.get('search_web');
  for (let index = 0; index < 10; index++) {
    const results = JSON.parse(await search({ query: '素材 ' + index }));
    assert.equal(queries.at(-1), '素材 ' + index);
    assert.deepEqual(results.map(result => result.url), ['https://example.com/image', 'https://news.qq.com/image']);
  }
  assert.match(JSON.parse(await search({ query: '素材 0' })).error, /已经搜过/);
});

test('Web Agent downloads and views a candidate in one tool call, then removes a rejected image', async t => {
  const files = { 'index.html': '<h1>Ready</h1>', 'server.js': 'function handle() {}' };
  const candidate = 'images/candidate.png';
  const image = createCanvas(8, 8).toBuffer('image/png');
  const downloads = [{ url: 'https://example.com/image.png', path: candidate }];
  let current = files;
  const writes = [];
  let turn = 0;
  const result = await runWebAgent({
    taskId: 'visual-assets', prompt: '准备一张配图', files, signal: t.signal, vision: true, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files: current }),
      applySource: async input => {
        writes.push(input);
        current = input.downloads ? { ...files, [candidate]: image } : files;
        return { status: 'passed', files: [candidate] };
      },
      imageFiles: async () => ({ status: 'passed', files: { [candidate]: image } }),
      async stop() {}, async remove() {},
    }),
    complete(messages) {
      switch (turn++) {
        case 0:
          assert.match(messages[0].content, /连续两轮没有合适素材时，停止重复搜索/);
          return { message: toolCall('workspace_files', { operation: 'write', downloads, view: [candidate] }) };
        case 1: {
          const tool = JSON.parse(messages.findLast(message => message.role === 'tool').content);
          assert.equal(tool.status, 'passed');
          assert.equal(tool.viewedFiles[0].path, candidate);
          assert.match(messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, /^data:image\/jpeg;base64,/);
          return { message: toolCall('workspace_files', { operation: 'write', changes: { [candidate]: null } }) };
        }
        default: return { message: { content: '未找到合适素材。' } };
      }
    },
  });
  assert.deepEqual(writes, [{ downloads }, { changes: { [candidate]: null } }]);
  assert.equal(result.summary, '未找到合适素材。');
});

test('Web Agent sends the unified strict workspace tool to DeepSeek beta and preserves read defaults', async t => {
  const files = { 'index.html': '<h1>Ready</h1>', 'app.css': '.grid{display:grid}',
    'server.js': 'function handle() {}', 'data.txt': 'x'.repeat(128 * 1024) };
  let turns = 0;
  let received;
  mockModel(t, (url, body) => {
    assert.equal(url.href, 'https://api.deepseek.com/beta/chat/completions');
    assert.deepEqual(body.thinking, { type: 'enabled' });
    assert.equal(body.reasoning_effort, 'high');
    assert.ok(body.tools.every(tool => tool.function.strict === true));
    assert.match(body.messages[0].content, /可选参数.*null/);
    const schema = body.tools.find(tool => tool.function.name === 'workspace_files').function.parameters;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
    const modes = schema.properties.request.anyOf;
    assert.deepEqual(modes.map(mode => mode.properties.operation.enum[0]), ['read', 'write', 'view']);
    assert.ok(!body.tools.some(tool => ['inspect_source', 'edit_source', 'get_workspace_artifacts'].includes(tool.function.name)));
    assert.equal(Object.hasOwn(modes[0].properties, 'contextLines'), false);
    const search = modes[0].properties.search.anyOf[0];
    assert.equal(search.additionalProperties, false);
    assert.deepEqual(search.required, ['terms', 'paths', 'contextLines']);
    assert.equal(search.properties.contextLines.anyOf[0].maximum, 8);
    assert.deepEqual(search.properties.contextLines.anyOf[1], { type: 'null' });
    assert.equal(search.properties.terms.maxItems, undefined);
    if (turns++ === 0) return { ...toolCall('workspace_files', { request: {
      operation: 'read', paths: null, refresh: null, reads: null,
      search: { terms: ['.grid{'], paths: ['app.css'], contextLines: null },
    } }), reasoning_content: '先定位样式。' };
    assert.equal(body.messages.findLast(message => message.role === 'assistant').reasoning_content, '先定位样式。');
    const result = JSON.parse(body.messages.at(-1).content);
    assert.deepEqual(result.matches[0].locations, [{ path: 'app.css', line: 1 }]);
    return { content: '已找到样式。' };
  });
  const result = await runWebAgent({
    taskId: 'strict-inspection', baseRevision: null, prompt: '查找 .grid', files,
    signal: t.signal, saveCheckpoint() {},
    complete: (messages, maxTokens, options) => chatCompletion(official, messages, maxTokens,
      { ...options, thinking: true, reasoningEffort: 'high' }),
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files }),
      inspectSource(args) {
        received = args;
        return inspectWorkspaceSource(args, { readFile: async path => files[path] });
      },
      async stop() {}, async remove() {},
    }),
  });
  assert.deepEqual(received, { search: { terms: ['.grid{'], paths: ['app.css'] } });
  assert.deepEqual(result, { summary: '已找到样式。' });
});

test('Web Agent accepts a strict workspace request containing raw multiline source', async t => {
  const files = { 'index.html': '<h1>Ready</h1>' };
  const source = 'const label = "白话";\nconsole.log(label);';
  const raw = '{"request":{"operation":"write","changes":[{"path":"app-haptic.js","content":' +
    '`' + source + '`' + '}],"edits":null,"transfers":null,"downloads":null,"read":null,"view":null}}';
  let applied;
  let turn = 0;
  await runWebAgent({
    taskId: 'workspace-backtick-request', prompt: '写入脚本', files, signal: t.signal, saveCheckpoint() {},
    openWorkspace: () => ({
      ready: () => ({ status: 'passed' }),
      snapshot: () => ({ status: 'passed', files }),
      applySource(input) {
        applied = applySourceEdits(files, input);
        return { status: 'passed', files: Object.keys(applied) };
      },
      async stop() {}, async remove() {},
    }),
    complete(messages) {
      if (turn++ === 0) {
        const message = toolCall('workspace_files', {});
        message.tool_calls[0].function.arguments = raw;
        return { message };
      }
      assert.equal(JSON.parse(messages.findLast(message => message.role === 'tool').content).status, 'passed');
      return { message: { content: '处理完成。' } };
    },
  });
  assert.deepEqual({ ...applied }, { 'app-haptic.js': source });
});

test('DeepSeek strict workspace writes preserve deletion and binary moves, and compatible endpoints keep their schema', async t => {
  const messages = [{ role: 'user', content: '编辑样式' }];
  const originalChanges = workspaceFilesTool.function.parameters.properties.changes;
  const transfer = { from: 'images/candidate.jpg', to: 'images/bg.jpg', move: true };
  const bitmap = Buffer.from([0, 10, 255]);
  const requests = [];
  mockModel(t, (url, body) => {
    requests.push(url.href);
    if (url.pathname.startsWith('/beta/')) {
      const write = body.tools[0].function.parameters.properties.request.anyOf[1];
      const changes = write.properties.changes.anyOf[0];
      assert.equal(changes.type, 'array');
      assert.deepEqual(changes.items.required, ['path', 'content']);
      assert.equal(changes.items.additionalProperties, false);
      assert.ok(write.required.includes('downloads'));
      assert.ok(write.required.includes('read') && write.required.includes('view'));
      return toolCall('workspace_files', { request: { operation: 'write', downloads: null, edits: null, transfers: [transfer], changes: [
        { path: 'app.css', content: '.grid {}' }, { path: 'old.css', content: null },
      ], read: { paths: ['app.css'], reads: null, search: null, refresh: null }, view: ['images/bg.jpg'] } });
    }
    if (url.hostname === 'api.deepseek.com') assert.equal(body.tools, undefined);
    else assert.deepEqual(body.tools, [workspaceFilesTool]);
    return { content: '完成' };
  });
  const edited = await chatCompletion(official, messages, 1000, { strictTools: true, tools: [workspaceFilesTool] });
  const args = JSON.parse(edited.message.tool_calls[0].function.arguments);
  assert.deepEqual(args, { operation: 'write', transfers: [transfer], changes: { 'app.css': '.grid {}', 'old.css': null },
    read: { paths: ['app.css'] }, view: ['images/bg.jpg'] });
  assert.deepEqual(workspaceFileRequest(args).read, { paths: ['app.css'] });
  const old = { 'app.css': '.old {}', 'old.css': 'body {}', 'images/candidate.jpg': bitmap };
  assert.deepEqual({ ...applySourceEdits(old, workspaceFileRequest(args).options) },
    { ...args.changes, 'images/bg.jpg': bitmap, 'images/candidate.jpg': null });
  assert.equal(originalChanges.type, 'object');
  await chatCompletion(official, messages, 1000, { strictTools: true });
  await chatCompletion({ ...official, baseUrl: 'https://example.com/v1' }, messages, 1000, { strictTools: true, tools: [workspaceFilesTool] });
  assert.deepEqual(requests, [
    'https://api.deepseek.com/beta/chat/completions',
    'https://api.deepseek.com/v1/chat/completions',
    'https://example.com/v1/chat/completions',
  ]);
});
