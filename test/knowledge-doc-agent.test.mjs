import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { createKnowledgeDocumentTools } from '../server/knowledge-doc-agent.mjs';

const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const call = (name, args) => ({ message: { role: 'assistant', content: '', tool_calls: [
  { id: name + '-' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }
] } });

test('document Agent saves edits and indexes content, keeps untouched blocks, and rejects concurrent or foreign edits', async t => {
  const data = await mkdtemp(join(tmpdir(), 'knowledge-doc-agent-'));
  const origin = 'http://localhost:3000';
  let conflict;
  const app = await createApp({ autoRoute: false, data, origin, deepseekKey: 'fixture',
    async embedder(inputs) { return inputs.map(() => [1, 0]); },
    async completion(_model, messages, _tokens, options) {
      const names = options.tools.map(tool => tool.function.name);
      assert.ok(names.includes('read_document'));
      assert.ok(names.includes('edit_document'));
      const last = messages.at(-1);
      if (last.role === 'user' && last.content.includes('用户引用的选区')) assert.match(last.content, /保留的内容/);
      if (last.role !== 'tool') return call('read_document', {});
      const result = JSON.parse(last.content);
      if (last.name === 'read_document' || result.blocks) {
        assert.equal(result.total, 2);
        if (result.selection) {
          assert.equal(result.selection.text, '保留的内容');
          assert.equal(result.blocks[0].index, 1);
          return call('edit_document', { revision: result.revision, start: 1, delete_count: 1, blocks: [paragraph('引用段落已修改')] });
        }
        return call('edit_document', { revision: result.revision, start: 0, delete_count: 1,
          blocks: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '新的标题' }] }], title: 'Agent 修改的文档' });
      }
      assert.equal(result.ok, true);
      if (conflict) await conflict();
      return { message: { role: 'assistant', content: '已更新第一段，并保留其余内容。' } };
    }
  });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true }); });
  let cookie;
  const request = (method, path, payload) => app.inject({ method, url: '/api' + path, payload,
    headers: { origin, ...(cookie ? { cookie } : {}) } });
  const reg = await request('POST', '/register', { name: 'doc_agent_tester', password: 'fixture-password' });
  cookie = reg.headers['set-cookie'].split(';')[0];
  const project = (await request('POST', '/projects', { name: '文档助手测试', kind: 'knowledge' })).json();
  const base = '/projects/' + project.id;
  const node = (await request('POST', base + '/knowledge/docs', { name: '原始文档' })).json();
  const docPath = base + '/knowledge/items/' + node.id;
  const documentChat = base + '?chat=' + node.id;
  const untouched = { type: 'paragraph', content: [{ type: 'text', text: '保留的内容', marks: [{ type: 'bold' }] }] };
  async function reset() {
    const saved = await request('PUT', docPath + '/doc', { contentJson: { type: 'doc', content: [paragraph('原始内容'), untouched] }, contentMd: '原始内容\n\n保留的内容' });
    assert.equal(saved.statusCode, 200, saved.body);
  }
  async function ask(selection) {
    const generated = await request('POST', base + '/generate', { modelId: 'platform', prompt: '把第一段改成标题', documentId: node.id, ...(selection ? { selection } : {}) });
    assert.equal(generated.statusCode, 202, generated.body);
    for (let i = 0; i < 1000; i++) {
      const state = (await request('GET', documentChat)).json().messages.at(-1);
      if (state && state.state !== 'running') return state;
      await wait(30);
    }
    assert.fail('Agent did not finish');
  }
  await reset();
  const done = await ask();
  assert.equal(done.state, 'complete', done.response);
  const edited = (await request('GET', docPath)).json();
  assert.equal(edited.name, 'Agent 修改的文档');
  assert.equal(edited.state, 'ready');
  assert.match(edited.content_md, /## 新的标题/);
  assert.ok(edited.chunk_count > 0);
  assert.deepEqual(JSON.parse(edited.content_json).content[1], untouched);

  await reset();
  const selection = { text: '保留的内容', from: 7, to: 12, startBlock: 1, endBlock: 1 };
  assert.equal((await ask(selection)).state, 'complete');
  const selected = JSON.parse((await request('GET', docPath)).json().content_json);
  assert.deepEqual(selected.content[0], paragraph('原始内容'));
  assert.deepEqual(selected.content[1], paragraph('引用段落已修改'));
  const stale = await ask(selection);
  assert.equal(stale.state, 'failed');
  assert.match(stale.response, /引用内容与当前文档不一致/);
  const invalid = await request('POST', base + '/generate', { modelId: 'platform', prompt: '修改选区', documentId: node.id,
    selection: { ...selection, to: -1 } });
  assert.equal(invalid.statusCode, 400);

  await reset();
  conflict = async () => {
    await request('PUT', docPath + '/doc', { name: '其他窗口修改', contentJson: { type: 'doc', content: [paragraph('其他窗口的新内容')] }, contentMd: '其他窗口的新内容' });
  };
  const failed = await ask();
  assert.equal(failed.state, 'failed');
  assert.match(failed.response, /文档已被修改/);
  assert.equal((await request('GET', docPath)).json().content_md, '其他窗口的新内容');
  for (let i = 0; i < 100; i++) {
    if ((await request('GET', docPath)).json().state !== 'indexing') break;
    await wait(30);
  }

  const otherProject = (await request('POST', '/projects', { name: '另一个知识库', kind: 'knowledge' })).json();
  const foreign = await request('POST', '/projects/' + otherProject.id + '/generate', { modelId: 'platform', prompt: '修改文档', documentId: node.id });
  assert.equal(foreign.statusCode, 404);
  const otherDoc = (await request('POST', base + '/knowledge/docs', { name: '另一个文档' })).json();
  assert.deepEqual((await request('GET', base + '?chat=' + otherDoc.id)).json().messages, []);
  assert.deepEqual((await request('GET', base)).json().messages, []);

  assert.equal((await request('DELETE', docPath)).statusCode, 200);
  assert.equal((await request('GET', documentChat)).statusCode, 404);
  assert.equal((await request('GET', base + '/messages/' + done.id + '/trace')).statusCode, 404);
  assert.equal((await request('GET', base + '/knowledge/items/' + otherDoc.id)).statusCode, 200);
});

test('document tool stages changes until commit, enforces read/revision and cancellation', async () => {
  const original = { name: '文档', content_json: JSON.stringify({ type: 'doc', content: [paragraph('原文')] }), index_version: 1 };
  const controller = new AbortController();
  const tools = createKnowledgeDocumentTools({ store: { get: () => original, run: () => assert.fail('No writes before commit') },
    projectId: 'project', documentId: 'doc', signal: controller.signal });
  const read = tools.handlers.get('read_document');
  const edit = tools.handlers.get('edit_document');
  const args = { revision: 0, start: 0, delete_count: 1, blocks: [paragraph('改后内容')] };
  await assert.rejects(edit(args), /先读取/);
  await read({});
  await tools.commit(); // 只读问答不应保存或重新索引。
  await assert.rejects(edit({ ...args, blocks: [{ type: 'paragraph', content: [{ type: 'table' }] }] }), /节点|子节点/);
  await edit(args);
  await assert.rejects(edit(args), /最新/);
  assert.match(original.content_json, /原文/);
  controller.abort();
  await assert.rejects(tools.commit(), { name: 'AbortError' });
});

test('document sidebar flushes manual edits and synchronizes Agent edits into the editor', {
  skip: !process.env.BUILDER_TEST_CHROMIUM && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 45000
}, async t => {
  const data = await mkdtemp(join(tmpdir(), 'knowledge-doc-agent-browser-'));
  const config = { data, origin: 'http://localhost', deepseekKey: 'fixture',
    assets: fileURLToPath(new URL('../dist/', import.meta.url)),
    async embedder(inputs) { return inputs.map(() => [1, 0]); },
    async completion(_model, messages, _tokens, options) {
      options.onReasoning?.('模型返回的编辑分析');
      const last = messages.at(-1);
      if (last.role !== 'tool') return call('read_document', {});
      const result = JSON.parse(last.content);
      if (result.blocks) {
        if (result.selection) {
          assert.equal(result.selection.text, 'Agent 更新的正文');
          assert.equal(result.blocks[0].index, 1);
          return call('edit_document', { revision: result.revision, start: 1, delete_count: 1, blocks: [paragraph('仅修改引用段落')] });
        }
        assert.equal(result.blocks[0].block.content[0].text, '发送前的手动编辑');
        return call('edit_document', { revision: result.revision, start: 0, delete_count: 1,
          blocks: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Agent 更新的标题' }] }, paragraph('Agent 更新的正文')] });
      }
      return { message: { role: 'assistant', content: '已将正文改为标题和段落。' } };
    }
  };
  const app = await createApp({ ...config, autoRoute: false });
  config.origin = await app.listen({ port: 0, host: '127.0.0.1' });
  const browser = await chromium.launch({ executablePath: process.env.BUILDER_TEST_CHROMIUM, headless: true });
  t.after(async () => { await browser.close(); await app.close(); await rm(data, { recursive: true, force: true }); });
  const reg = await app.inject({ method: 'POST', url: '/api/register', headers: { origin: config.origin }, payload: { name: 'doc_agent_browser', password: 'fixture-password' } });
  const cookie = reg.headers['set-cookie'].split(';')[0];
  const request = (method, url, payload) => app.inject({ method, url: '/api' + url, payload, headers: { origin: config.origin, cookie } });
  const project = (await request('POST', '/projects', { name: '编辑测试', kind: 'knowledge' })).json();
  const node = (await request('POST', '/projects/' + project.id + '/knowledge/docs', { name: '测试文档' })).json();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.context().addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: config.origin }]);
  await page.goto(config.origin + '/?project=' + project.id);
  await page.locator('.kb-tree-name').filter({ hasText: '测试文档' }).click();
  await page.locator('.ProseMirror').fill('发送前的手动编辑');
  const panel = page.getByRole('complementary', { name: '文档 Agent', exact: true });
  await panel.getByRole('textbox').fill('改成标题并补充正文');
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await page.locator('.ProseMirror h2').filter({ hasText: 'Agent 更新的标题' }).waitFor({ timeout: 15000 }).catch(async error => {
    throw new Error(error.message + '\nAgent: ' + await panel.innerText() + '\nErrors: ' + JSON.stringify(errors)
      + '\nBanner: ' + await page.locator('.kb-banner-error').allTextContents()
      + '\nEditor: ' + await page.locator('.ProseMirror').innerHTML());
  });
  assert.match(await page.locator('.ProseMirror').innerText(), /Agent 更新的正文/);
  const saved = (await request('GET', '/projects/' + project.id + '/knowledge/items/' + node.id)).json();
  assert.match(saved.content_json, /Agent 更新的正文/);
  const editorBounds = await page.locator('.kb-doc-editor').boundingBox();
  const agentBounds = await panel.boundingBox();
  assert.ok(agentBounds.x >= editorBounds.x + editorBounds.width - 1);
  const editorToolbar = await page.locator('.kb-doc-toolbar').boundingBox();
  const agentToolbar = await panel.locator('.kb-sq-header').boundingBox();
  assert.equal(agentToolbar.y, editorToolbar.y);
  assert.equal(agentToolbar.height, editorToolbar.height);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const progress = panel.locator('.agent-progress').first();
  await progress.locator(':scope > summary').click();
  await progress.locator('.agent-tool-record summary').filter({ hasText: 'read_document' }).waitFor();
  assert.match(await progress.locator(':scope > summary').innerText(), /总用时/);
  await progress.locator('.agent-reasoning > summary').click();
  assert.match(await progress.locator('.agent-reasoning pre').innerText(), /模型返回的编辑分析/);
  const downloadReady = page.waitForEvent('download');
  await progress.getByRole('button', { name: '导出记录', exact: true }).click();
  const download = await downloadReady;
  const exported = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(exported.context.documentId, node.id);
  assert.equal(exported.tools.length, 2);
  assert.match(exported.reasoning, /模型返回的编辑分析/);
  await progress.locator(':scope > summary').click();

  // 选中文字后点击引用，打开面板、预览与移除引用。
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await panel.waitFor({ state: 'hidden' });
  async function selectParagraph() {
    await page.locator('.ProseMirror p').evaluate(element => {
      element.closest('.ProseMirror').focus();
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await page.getByRole('button', { name: '引用', exact: true }).waitFor();
  }
  async function quoteParagraph() {
    await selectParagraph();
    const quote = page.getByRole('button', { name: '引用', exact: true });
    assert.ok(await quote.evaluate(button => button === button.closest('.tiptap-toolbar')?.querySelector('button')));
    await quote.click();
    await panel.waitFor();
  }
  await quoteParagraph();
  assert.equal(await panel.getByRole('textbox').evaluate(element => element === document.activeElement), true);
  assert.match(await panel.locator('.kb-selection-reference').innerText(), /Agent 更新的正文/);
  await panel.locator('.kb-selection-chip').hover();
  assert.match(await page.getByRole('tooltip').innerText(), /Agent 更新的正文/);
  await panel.getByRole('button', { name: '移除选区引用' }).click();
  assert.equal(await panel.locator('.kb-selection-reference').count(), 0);
  await quoteParagraph();
  await selectParagraph();
  await page.keyboard.insertText('手动替换后选区已失效');
  await panel.getByRole('textbox').fill('只改选中的这段');
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await page.locator('.kb-banner-error').filter({ hasText: '引用的文字位置已变化' }).waitFor();
  assert.equal(await panel.getByRole('textbox').inputValue(), '只改选中的这段');
  await selectParagraph();
  await page.keyboard.insertText('Agent 更新的正文');
  await quoteParagraph();
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  await page.locator('.ProseMirror p').filter({ hasText: '仅修改引用段落' }).waitFor({ timeout: 15000 }).catch(async error => {
    throw new Error(error.message + '\nAgent: ' + await panel.innerText()
      + '\nBanner: ' + await page.locator('.kb-banner-error').allTextContents());
  });
  assert.equal(await page.locator('.ProseMirror h2').innerText(), 'Agent 更新的标题');

  const workspace = '/projects/' + project.id;
  const chatPath = workspace + '?chat=' + node.id;
  const history = (await request('GET', chatPath)).json().messages;
  assert.equal(history.length, 2);
  assert.equal(history[1].document_selection.text, 'Agent 更新的正文');
  await panel.locator('.composer .kb-selection-chip').waitFor({ state: 'detached' });
  await page.reload();
  await page.locator('.kb-tree-name').filter({ hasText: '测试文档' }).click();
  await panel.locator('.user-message .kb-selection-chip').hover();
  assert.equal(await page.getByRole('tooltip').locator('p').textContent(), 'Agent 更新的正文');
  const clear = panel.getByRole('button', { name: '清空对话', exact: true });
  await clear.click();
  const confirm = page.getByRole('dialog', { name: '清空对话', exact: true });
  assert.match(await confirm.innerText(), /文档正文会保留/);
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal((await request('GET', chatPath)).json().messages.length, 2);
  await clear.click();
  await confirm.getByRole('button', { name: '清空对话', exact: true }).click();
  await panel.getByRole('heading', { name: '一起完善这篇文档' }).waitFor();
  assert.deepEqual((await request('GET', chatPath)).json().messages, []);
  assert.equal((await request('GET', workspace + '/messages/' + history[0].id + '/trace')).statusCode, 404);
  assert.equal(await page.locator('.ProseMirror p').innerText(), '仅修改引用段落');
  assert.equal(new URL(page.url()).searchParams.has('chat'), false);

  await page.setViewportSize({ width: 800, height: 900 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
});
