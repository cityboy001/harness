import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';
import { readArtifactSelection } from '../server/artifact-selection.mjs';

function tool(name, args) {
  return { message: { tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } };
}

test('knowledge HTML previews safely, edits the selected block in its own chat, and keeps its download', async t => {
  const data = await mkdtemp(join(tmpdir(), 'harness-html-agent-'));
  const config = {
    data, origin: 'http://localhost:3000', deepseekKey: 'fixture', searchWeb: false,
    assets: fileURLToPath(new URL('../dist/', import.meta.url)),
    async embedder(inputs) { return inputs.map(() => [1, 0]); },
    async completion(_model, messages) {
      const last = messages.at(-1);
      if (last.role !== 'tool') return tool('read_document', {});
      const result = JSON.parse(last.content);
      if (result.format === 'html') {
        assert.equal(result.selection.text, '要修改的报告内容');
        assert.equal(result.blocks[0].index, 1);
        return tool('edit_document', { revision: 0, start: 1, delete_count: 1, blocks: ['<p>已调整内容</p>'] });
      }
      assert.ok(result.ok);
      return '已修改。';
    }
  };
  const app = await createApp({ ...config, autoRoute: false });
  const executablePath = process.env.BUILDER_TEST_CHROMIUM;
  if (executablePath) config.origin = await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  let cookie;
  const request = (method, url, payload, type) => app.inject({ method, url: '/api/' + url, payload,
    headers: { origin: config.origin, ...(cookie && { cookie }), ...(type && { 'content-type': type }) } });
  const registered = await request('POST', 'register', { name: 'html-editor', password: 'fixture-password' });
  cookie = registered.headers['set-cookie'].split(';')[0];
  const project = (await request('POST', 'projects', { name: '资料', kind: 'knowledge' })).json();
  const base = 'projects/' + project.id;
  async function upload(name, body) {
    const response = await request('POST', base + '/knowledge/files?name=' + encodeURIComponent(name), Buffer.from(body), 'application/octet-stream');
    assert.equal(response.statusCode, 201, response.body);
    return response.json().id;
  }
  const id = await upload('业务报告.html', '<!doctype html><html><head><script>bad()</script></head><body>' +
    '<main><article class="report-content"><h1>报告标题</h1><p>要修改的报告内容</p><p>保留本段</p><script>bad()</script></article></main></body></html>');
  const file = base + '/knowledge/items/' + id;
  const preview = (await request('GET', file + '/html-preview')).json();
  assert.match(preview.html, /<h1>报告标题<\/h1>/);
  assert.doesNotMatch(preview.html, /script|bad\(/);
  const text = await upload('settings.conf', 'name=测试\nrole=reader');
  assert.equal((await request('GET', base + '/knowledge/items/' + text)).json().content_md, 'name=测试\nrole=reader');
  const zip = await upload('files.zip', Buffer.from([0x50, 0x4b, 3, 4]));
  assert.equal((await request('GET', base + '/knowledge/items/' + zip)).json().content_md, null);

  let page;
  if (executablePath) {
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.context().addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: config.origin }]);
    await page.goto(config.origin + '/?project=' + project.id);
    await page.locator('.kb-tree-name').filter({ hasText: '业务报告.html' }).click();
    const paragraph = page.getByText('要修改的报告内容', { exact: true });
    await paragraph.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.getByRole('button', { name: '引用到对话' }).click();
    const panel = page.getByRole('complementary', { name: '文档 Agent', exact: true });
    assert.match(await panel.locator('.kb-selection-chip').innerText(), /要修改的报告内容/);
    await panel.getByRole('textbox').fill('简化选区');
    await panel.getByRole('button', { name: '发送', exact: true }).click();
  } else {
    const started = await request('POST', base + '/generate', { documentId: id, prompt: '简化选区',
      selection: { text: '要修改的报告内容', startBlock: 1, endBlock: 1, from: 0, to: 8 } });
    assert.equal(started.statusCode, 202, started.body);
  }
  let row;
  for (let i = 0; i < 150; i++) {
    row = (await request('GET', base + '?chat=' + id)).json().messages.at(-1);
    if (row && row.state !== 'running') break;
    await wait(20);
  }
  assert.equal(row?.state, 'complete', row?.response);
  assert.deepEqual((await request('GET', base)).json().messages, []);
  const updated = (await request('GET', file + '/html-preview')).json();
  assert.match(updated.html, /<p>已调整内容<\/p>[\s\S]*<p>保留本段<\/p>/);
  const raw = await request('GET', file + '/raw');
  assert.match(raw.headers['content-disposition'], /attachment/);
  assert.match(raw.body, /已调整内容/);
  if (page) await page.getByText('已调整内容', { exact: true }).waitFor();
});

test('generated references resolve selected report blocks, PPT slides and Word chapters on the supplied version', () => {
  const cases = [
    { kind: 'research', type: 'report', start: 1, text: '旧报告正文', content: '<h1>旧报告</h1><p>旧报告正文</p>' },
    { kind: 'ppt', type: 'ppt', start: 3, text: '第三页正文', content: JSON.stringify({ slides: [{ index: 3, html: '<p>第三页正文</p>' }] }) },
    { kind: 'word', type: 'word', start: 2, text: '第二章正文', content: JSON.stringify({ sections: [{ index: 2, title: '第二章', html: '<p>第二章正文</p>' }] }) }
  ];
  for (const { kind, type, start, text, content } of cases) {
    const store = { get(_sql, messageId, projectId, chatId) {
      assert.deepEqual([messageId, projectId, chatId], ['older-result', 'owned-project', 'current-chat']);
      return { content, version: 5 };
    } };
    const reference = { artifactId: 'older-result', kind: type, version: 5, start, end: start, text };
    const project = { id: 'owned-project', kind };
    const result = readArtifactSelection(store, project, 'current-chat', reference);
    assert.match(result.reference.label, new RegExp(String(type === 'report' ? start + 1 : start)));
    assert.equal(result.reference.text, text);
    assert.throws(() => readArtifactSelection(store, project, 'current-chat', { ...reference, version: 4 }), /已有变化/);
    assert.throws(() => readArtifactSelection(store, project, 'current-chat', { ...reference, text: '不同的选区' }), /不一致/);
  }
});
