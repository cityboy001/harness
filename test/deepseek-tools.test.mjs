import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { chatCompletion } from '../server/models.mjs';
import { runWebAgent } from '../server/web-agent.mjs';
import { decodeDeepSeekStrictCalls, deepSeekStrictTools } from '../server/deepseek-tools.mjs';
import { browserOperationTool, validateBrowserOperation } from '../server/browser-operation.mjs';
import { runCommandTool, validateCommand } from '../server/web-command.mjs';
import { createWebResearchTools } from '../server/web-research.mjs';
import { readWorkspaceFile, workspaceFileTools } from '../server/workspace-file-tools.mjs';

function mockModel(t, reply) {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.215.14', family: 4 }]);
  t.mock.method(https, 'request', (url, _options, respond) => {
    const request = new EventEmitter();
    request.end = payload => {
      const body = JSON.parse(payload);
      const message = reply(url, body);
      const finishReason = message.tool_calls ? 'tool_calls' : 'stop';
      const events = [
        { choices: [{ delta: message.tool_calls ? { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) } : message }] },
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

test('run_command strict schema makes Shell and backend regression mutually exclusive', () => {
  const schema = deepSeekStrictTools([runCommandTool])[0].function.parameters;
  const modes = schema.properties.request.anyOf;
  assert.deepEqual(modes.map(mode => [mode.properties.verification.enum[0], Object.keys(mode.properties)]), [
    ['shell', ['verification', 'command', 'timeoutMs']],
    ['backend', ['verification', 'regression']],
  ]);
  assert.ok(modes.every(mode => mode.additionalProperties === false));
  for (const [request, args] of [
    [{ verification: 'shell', command: 'pwd', timeoutMs: null }, { command: 'pwd' }],
    [{ verification: 'backend', regression: { script: null } }, { verification: 'backend', regression: {} }],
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
  const calls = toolCall('browser_operate', { request: { operation: 'act', tabId: 'tab', documentId: null,
    actions: [{ action: 'click', selector: '#add' }, { action: 'screenshot', selector: null }] } }).tool_calls;
  const [decoded] = decodeDeepSeekStrictCalls(calls, [browserOperationTool]);
  const args = JSON.parse(decoded.function.arguments);
  assert.equal(args.documentId, undefined);
  assert.equal(args.actions[1].selector, undefined);
  assert.equal(validateBrowserOperation(args).actions[0].selector, '#add');
  assert.throws(() => validateBrowserOperation({ ...args, page: 'other.html' }));
});

test('run_command repairs only one extra final brace', () => {
  const [base] = toolCall('run_command', { request: { verification: 'shell', command: 'pwd', timeoutMs: null } }).tool_calls;
  const raw = base.function.arguments;
  function decode(argumentsText, extra) {
    return decodeDeepSeekStrictCalls([{ ...base, ...extra, function: { ...base.function, arguments: argumentsText } }], [runCommandTool])[0];
  }
  const corrected = decode(raw + '}');
  assert.equal(corrected.argumentRepair, 'extra_closing_brace');
  assert.equal(corrected.originalArguments, raw + '}');
  const args = JSON.parse(corrected.function.arguments);
  assert.deepEqual(validateCommand(args), { command: 'pwd' });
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

test('Web Agent preserves read ranges and defaults through DeepSeek strict mode', async t => {
  const files = { 'index.html': '<h1>Ready</h1>', 'app.css': '.grid{display:grid}\n' + '/* large */\n'.repeat(5000), 'server.js': 'function handle() {}' };
  let turns = 0;
  const received = [];
  mockModel(t, (url, body) => {
    assert.equal(url.href, 'https://api.deepseek.com/beta/chat/completions');
    assert.ok(body.tools.every(tool => tool.function.strict === true));
    assert.match(body.messages[0].content, /可选参数.*null/);
    assert.deepEqual(body.tools.slice(0, 7).map(({ function: fn }) => fn.name),
      ['glob', 'get_project_files', 'grep', 'read', 'edit', 'write', 'apply_patch']);
    assert.ok(!body.tools.some(({ function: fn }) => fn.name === 'workspace_files'));
    const schema = body.tools.find(tool => tool.function.name === 'read').function.parameters;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, ['paths', 'file_path', 'offset', 'limit']);
    assert.deepEqual(schema.properties.limit.anyOf[1], { type: 'null' });
    if (turns++ === 0) return toolCall('read', { paths: ['app.css'], file_path: null, offset: null, limit: 2 });
    const result = JSON.parse(body.messages.at(-1).content);
    if (turns === 2) {
      assert.deepEqual(result.files[0].snippets[0], { startLine: 1, endLine: 2, content: '.grid{display:grid}\n/* large */' });
      assert.equal(result.files[0].nextOffset, 3);
      assert.deepEqual(result.files[0].nextRead, { file_path: 'app.css', offset: 3 });
      return toolCall('read', { file_path: 'app.css', paths: null, offset: 5, limit: 1 });
    }
    if (turns === 3) {
      assert.deepEqual(result.files[0].snippets[0], { startLine: 5, endLine: 5, content: '/* large */' });
      assert.equal(result.nextOffset, 6);
      return toolCall('read', { paths: null, file_path: 'app.css', offset: null, limit: null });
    }
    if (turns === 5) {
      assert.deepEqual(result.files.map(file => file.path), ['index.html', 'app.css']);
      assert.deepEqual(result.issues.map(issue => issue.path), ['missing.css']);
      assert.ok(result.files.every(file => file.complete));
      return toolCall('read', { paths: ['app.css'], file_path: null, offset: 3, limit: 1 });
    }
    if (turns === 6) {
      assert.deepEqual(result.files[0].snippets[0], { startLine: 3, endLine: 3, content: '/* large */' });
      assert.equal(result.files[0].nextOffset, 4);
      return toolCall('read', { paths: ['app.css'], file_path: null, offset: 3, limit: 1 });
    }
    if (turns === 7) {
      assert.equal(result.redundantSourceRead, true);
      assert.equal(result.files[0].snippets[0].content, '/* large */');
      return { content: '已找到样式。' };
    }
    assert.equal(result.files[0].path, 'app.css');
    assert.equal(result.files[0].snippets[0].startLine, 1);
    assert.ok(body.messages[0].content.includes(files['app.css']));
    return toolCall('read', { paths: ['index.html', 'missing.css', 'app.css'], file_path: null, offset: null, limit: null });
  });
  const result = await runWebAgent({
    taskId: 'strict-inspection', baseRevision: null, prompt: '查找 .grid', files,
    signal: t.signal, saveCheckpoint() {},
    complete: (messages, maxTokens, options) => chatCompletion(official, messages, maxTokens, options),
    openWorkspace: () => ({
      ready: async () => ({ status: 'passed' }),
      snapshot: async () => ({ status: 'passed', files }),
      fileTool(name, args) {
        assert.equal(name, 'read');
        received.push(args);
        return readWorkspaceFile(files[args.file_path], args);
      },
      async stop() {}, async remove() {},
    }),
  });
  assert.deepEqual(received, [
    { file_path: 'app.css', limit: 2 }, { file_path: 'app.css', offset: 5, limit: 1 },
    { file_path: 'app.css' }, { file_path: 'index.html' }, { file_path: 'missing.css' }
  ]);
  assert.deepEqual(result, { summary: '已找到样式。' });
});

test('DeepSeek strict patch preserves a multi-file payload and compatible endpoints keep the original tools', async t => {
  const messages = [{ role: 'user', content: '编辑样式' }];
  const input = ['*** Begin Patch', '*** Add File: app.css', '+.grid {}', '*** Delete File: old.css', '*** End Patch'].join('\n');
  const requests = [];
  mockModel(t, (url, body) => {
    requests.push(url.href);
    if (url.pathname.startsWith('/beta/')) {
      const schema = body.tools.find(({ function: fn }) => fn.name === 'apply_patch').function.parameters;
      assert.deepEqual(schema.required, ['input']);
      assert.deepEqual(Object.keys(schema.properties), ['input']);
      return toolCall('apply_patch', { input });
    }
    if (url.hostname === 'api.deepseek.com') assert.equal(body.tools, undefined);
    else assert.deepEqual(body.tools, workspaceFileTools);
    return { content: '完成' };
  });
  const edited = await chatCompletion(official, messages, 1000, { strictTools: true, tools: workspaceFileTools });
  assert.deepEqual(JSON.parse(edited.message.tool_calls[0].function.arguments), { input });
  await chatCompletion(official, messages, 1000, { strictTools: true });
  await chatCompletion({ ...official, baseUrl: 'https://example.com/v1' }, messages, 1000, { strictTools: true, tools: workspaceFileTools });
  assert.deepEqual(requests, [
    'https://api.deepseek.com/beta/chat/completions',
    'https://api.deepseek.com/v1/chat/completions',
    'https://example.com/v1/chat/completions',
  ]);
});
