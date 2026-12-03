import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import { chatCompletion } from '../server/models.mjs';
import { runWebAgent } from '../server/web-agent.mjs';
import { applySourceEdits, inspectWorkspaceSource, sourceEditTool, sourceTool } from '../server/workspace-source.mjs';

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

test('Web Agent sends strict tools to DeepSeek beta and preserves inspect_source defaults', async t => {
  const files = { 'index.html': '<h1>Ready</h1>', 'app.css': '.grid{display:grid}', 'server.js': 'function handle() {}' };
  let turns = 0;
  let received;
  mockModel(t, (url, body) => {
    assert.equal(url.href, 'https://api.deepseek.com/beta/chat/completions');
    assert.ok(body.tools.every(tool => tool.function.strict === true));
    assert.match(body.messages[0].content, /可选参数.*null/);
    const schema = body.tools.find(tool => tool.function.name === 'inspect_source').function.parameters;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
    assert.equal(Object.hasOwn(schema.properties, 'contextLines'), false);
    const search = schema.properties.search.anyOf[0];
    assert.equal(search.additionalProperties, false);
    assert.deepEqual(search.required, ['terms', 'paths', 'contextLines']);
    assert.equal(search.properties.contextLines.anyOf[0].maximum, 8);
    assert.deepEqual(search.properties.contextLines.anyOf[1], { type: 'null' });
    assert.equal(search.properties.terms.maxItems, undefined);
    if (turns++ === 0) return toolCall('inspect_source', {
      paths: null, refresh: null, reads: null,
      search: { terms: ['.grid{'], paths: ['app.css'], contextLines: null },
    });
    const result = JSON.parse(body.messages.at(-1).content);
    assert.deepEqual(result.matches[0].locations, [{ path: 'app.css', line: 1 }]);
    return { content: '已找到样式。' };
  });
  const result = await runWebAgent({
    taskId: 'strict-inspection', baseRevision: null, prompt: '查找 .grid', files,
    signal: t.signal, saveCheckpoint() {},
    complete: (messages, maxTokens, options) => chatCompletion(official, messages, maxTokens, options),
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

test('DeepSeek strict edits preserve file deletion and direct compatible endpoints keep their schema', async t => {
  const messages = [{ role: 'user', content: '编辑样式' }];
  const originalChanges = sourceEditTool.function.parameters.properties.changes;
  const requests = [];
  mockModel(t, (url, body) => {
    requests.push(url.href);
    if (url.pathname.startsWith('/beta/')) {
      const changes = body.tools[0].function.parameters.properties.changes.anyOf[0];
      assert.equal(changes.type, 'array');
      assert.deepEqual(changes.items.required, ['path', 'content']);
      assert.equal(changes.items.additionalProperties, false);
      return toolCall('edit_source', { edits: null, changes: [
        { path: 'app.css', content: '.grid {}' }, { path: 'old.css', content: null },
      ] });
    }
    if (url.hostname === 'api.deepseek.com') assert.equal(body.tools, undefined);
    else assert.deepEqual(body.tools, [sourceTool]);
    return { content: '完成' };
  });
  const edited = await chatCompletion(official, messages, 1000, { strictTools: true, tools: [sourceEditTool] });
  const args = JSON.parse(edited.message.tool_calls[0].function.arguments);
  assert.deepEqual(args, { changes: { 'app.css': '.grid {}', 'old.css': null } });
  assert.deepEqual({ ...applySourceEdits({ 'app.css': '.old {}', 'old.css': 'body {}' }, args) }, args.changes);
  assert.equal(originalChanges.type, 'object');
  await chatCompletion(official, messages, 1000, { strictTools: true });
  await chatCompletion({ ...official, baseUrl: 'https://example.com/v1' }, messages, 1000, { strictTools: true, tools: [sourceTool] });
  assert.deepEqual(requests, [
    'https://api.deepseek.com/beta/chat/completions',
    'https://api.deepseek.com/v1/chat/completions',
    'https://example.com/v1/chat/completions',
  ]);
});
