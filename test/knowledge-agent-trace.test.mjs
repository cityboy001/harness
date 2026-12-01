import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';

const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const tool = (name, args) => ({ message: { role: 'assistant', content: '', tool_calls: [
  { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }
] } });

test('editor Agent can chat, browse files, search RAG/web and persist complete reasoning/tool traces across restart', async t => {
  const data = await mkdtemp(join(tmpdir(), 'knowledge-agent-trace-'));
  const origin = 'http://localhost:3000';
  const reasoning = '模型返回的思考内容。'.repeat(2200) + '思考记录结尾';
  let phase = 0;
  let editedId, referenceId;
  const config = { data, origin, deepseekKey: 'fixture', embeddingBaseUrl: 'https://fixture.example/v1', embeddingApiKey: 'fixture',
    rerankModel: 'Qwen/Qwen3-VL-Reranker-8B',
    async embedder(inputs) { return inputs.map(() => [1, 0]); },
    async rerankFetch(_url, options) { const { documents } = JSON.parse(options.body); return Response.json({ results: documents.map((_, index) => ({ index, relevance_score: 0.9 })) }); },
    async searchWeb(query) { assert.equal(query, '核实公开数据'); return [{ title: '官方数据', url: 'https://example.org/data', description: '公开资料' }]; },
    async readResearchPage(url) { assert.equal(url, 'https://example.org/data'); return { url, text: '已核实的公开数据。' }; },
    async completion(_model, messages, _tokens, options) {
      assert.equal(options.thinking, true);
      const last = messages.at(-1);
      if (last.role === 'user' && last.content === '你好') {
        options.onReasoning(reasoning);
        return { message: { role: 'assistant', content: '你好！可以直接聊天，也可以让我编辑文档。' } };
      }
      options.onReasoning('阶段 ' + phase + '\n');
      if (phase++ === 0) return tool('read_knowledge_file', { file_id: 'not-in-project' });
      if (phase === 2) { assert.match(last.content, /找不到/); return tool('list_knowledge_files', { query: '参考资料' }); }
      if (phase === 3) { assert.equal(JSON.parse(last.content).files[0].id, referenceId); return tool('read_knowledge_file', { file_id: referenceId, offset: 0, length: 3 }); }
      if (phase === 4) { const result = JSON.parse(last.content); assert.equal(result.text, '跨目录'); assert.equal(result.nextOffset, 3); return tool('search_knowledge', { query: '跨目录参考' }); }
      if (phase === 5) { assert.ok(JSON.parse(last.content).matches.length); return tool('search_web', { query: '核实公开数据' }); }
      if (phase === 6) { assert.match(last.content, /example.org/); return tool('read_web_page', { url: 'https://example.org/data' }); }
      if (phase === 7) { assert.match(last.content, /已核实/); return tool('read_document', {}); }
      if (phase === 8) { const read = JSON.parse(last.content); return tool('edit_document', { revision: read.revision, start: 0, delete_count: 1, blocks: [paragraph('结合其他文件与联网资料更新的内容')] }); }
      return { message: { role: 'assistant', content: '已结合参考资料和网页修改文档。[1]\n网页来源：https://example.org/data' } };
    }
  };
  let app = await createApp({ ...config, autoRoute: false });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true }); });
  let cookie;
  const request = (method, path, payload) => app.inject({ method, url: '/api' + path, payload, headers: { origin, ...(cookie ? { cookie } : {}) } });
  const reg = await request('POST', '/register', { name: 'trace_tester', password: 'fixture-password' });
  cookie = reg.headers['set-cookie'].split(';')[0];
  const project = (await request('POST', '/projects', { name: '记录测试', kind: 'knowledge' })).json();
  const base = '/projects/' + project.id;
  const folder = (await request('POST', base + '/knowledge/folders', { name: '当前目录' })).json();
  editedId = (await request('POST', base + '/knowledge/docs', { name: '当前文档', parentId: folder.id })).json().id;
  referenceId = (await request('POST', base + '/knowledge/docs', { name: '参考资料' })).json().id;
  const save = (id, text) => request('PUT', base + '/knowledge/items/' + id + '/doc', { contentJson: { type: 'doc', content: [paragraph(text)] }, contentMd: text });
  await save(editedId, '原始内容'); await save(referenceId, '跨目录参考正文');
  for (let i = 0; i < 1000; i++) {
    const tree = (await request('GET', base + '/knowledge/tree')).json();
    if (!tree.nodes.some(node => node.state === 'indexing')) break;
    await wait(20);
  }
  async function ask(prompt) {
    const response = await request('POST', base + '/generate', { prompt, modelId: 'platform', documentId: editedId, folderId: folder.id });
    assert.equal(response.statusCode, 202, response.body);
    for (let i = 0; i < 1000; i++) {
      const message = (await request('GET', base + '?chat=' + editedId)).json().messages.at(-1);
      if (message.state !== 'running') {
        const trace = (await request('GET', base + '/messages/' + message.id + '/trace')).json();
        assert.equal(message.state, 'complete', message.response + '\n' + JSON.stringify(trace.context?.failure));
        return message;
      }
      await wait(20);
    }
    assert.fail('Agent timeout');
  }
  const greeting = await ask('你好');
  assert.match(greeting.response, /你好/);
  const greetingTrace = (await request('GET', base + '/messages/' + greeting.id + '/trace')).json();
  assert.equal(greetingTrace.reasoning, reasoning);
  assert.equal(greetingTrace.tools.length, 0);
  assert.equal((await request('GET', base + '/knowledge/items/' + editedId)).json().content_md, '原始内容');
  const edited = await ask('读取其他文件并联网核实，修改当前文档');
  assert.equal(edited.has_reasoning, 1);
  assert.ok(edited.agent_elapsed_ms >= 0);
  assert.ok(edited.agent_events.some(event => event.detail.includes('read_document')));
  const tracePath = base + '/messages/' + edited.id + '/trace';
  const trace = (await request('GET', tracePath)).json();
  assert.equal(trace.context.documentId, editedId);
  assert.deepEqual(trace.tools.map(call => call.name), ['read_knowledge_file', 'list_knowledge_files', 'read_knowledge_file', 'search_knowledge', 'search_web', 'read_web_page', 'read_document', 'edit_document']);
  assert.equal(trace.tools[0].state, 'failed');
  assert.match(trace.tools[0].error, /找不到/);
  assert.ok(trace.tools.every(call => call.elapsedMs >= 0 && call.startedAt > 0 && typeof call.arguments === 'string'));
  assert.match(trace.tools.at(-1).arguments, /结合其他文件/);
  assert.match(trace.tools.at(-1).result, /ok/);
  await app.close(); app = await createApp({ ...config, autoRoute: false });
  assert.deepEqual((await request('GET', tracePath)).json().tools, trace.tools);
  assert.equal((await request('GET', base + '/messages/' + greeting.id + '/trace')).json().reasoning, reasoning);
  const another = await request('POST', '/register', { name: 'another_trace_user', password: 'fixture-password' });
  const ownerCookie = cookie; cookie = another.headers['set-cookie'].split(';')[0];
  assert.equal((await request('GET', tracePath)).statusCode, 404);
  cookie = ownerCookie;
});

test('stopped editor runs keep tool failure, partial reasoning and timing records', async t => {
  const data = await mkdtemp(join(tmpdir(), 'knowledge-agent-stop-'));
  const origin = 'http://localhost:3000';
  let reached;
  const started = new Promise(resolve => { reached = resolve; });
  const app = await createApp({ autoRoute: false, data, origin, deepseekKey: 'fixture',
    async searchWeb(_query, signal) { reached(); await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); },
    async completion(_model, _messages, _tokens, options) { options.onReasoning('停止前模型返回的内容'); return tool('search_web', { query: '等待中的搜索' }); }
  });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true }); });
  const reg = await app.inject({ method: 'POST', url: '/api/register', headers: { origin }, payload: { name: 'trace_stop', password: 'fixture-password' } });
  const cookie = reg.headers['set-cookie'].split(';')[0];
  const request = (method, path, payload) => app.inject({ method, url: '/api' + path, payload, headers: { origin, cookie } });
  const project = (await request('POST', '/projects', { name: '停止记录', kind: 'knowledge' })).json();
  const base = '/projects/' + project.id;
  const generation = await request('POST', base + '/generate', { prompt: '搜索信息', modelId: 'platform' });
  await started;
  const id = generation.json().id;
  await request('POST', base + '/messages/' + id + '/stop', {});
  for (let i = 0; i < 100; i++) {
    if ((await request('GET', base)).json().messages.at(-1).state === 'stopped') break;
    await wait(20);
  }
  const trace = (await request('GET', base + '/messages/' + id + '/trace')).json();
  assert.equal(trace.message.state, 'stopped');
  assert.equal(trace.reasoning, '停止前模型返回的内容');
  assert.equal(trace.tools[0].state, 'stopped');
  assert.ok(trace.tools[0].elapsedMs >= 0);
  assert.ok(trace.context.failure);
});
