import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import JSZip from 'jszip';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';
import { createCandidateWorkspace } from '../server/candidate-workspace.mjs';
import { UnsupportedImageInputError } from '../server/models.mjs';

test('website Agent opens current-chat uploads and saves exact bytes to a chosen workspace path', async t => {
  const data = await mkdtemp(join(tmpdir(), 'builder-original-uploads-'));
  const image = createCanvas(8, 8).toBuffer('image/png');
  const document = Buffer.from('\ufeffcolumn\r\n' + 'value\r\n'.repeat(110000));
  const origin = 'http://localhost:3000';
  const staged = new Map();
  const archivePath = '上传文件/原始资料/改名后的文件.csv';
  let archiveReopened = false;
  let imageId, documentId, otherChatImageId, completionError;
  const app = await createApp({ data, demo: true, origin,
    assets: fileURLToPath(new URL('../dist/', import.meta.url)),
    autoRoute: false,
    async openWebWorkspace(_taskId, files) {
      const workspace = await createCandidateWorkspace({ files: files ?? {} });
      if (files?.[archivePath]) {
        assert.deepEqual(await readFile(join(workspace.ready().cwd, archivePath)), document);
        archiveReopened = true;
      }
      const openUploadedFile = workspace.openUploadedFile;
      workspace.stop = workspace.close;
      workspace.remove = async () => {};
      workspace.openUploadedFile = async (name, bytes, destination) => {
        const result = await openUploadedFile(name, bytes, destination);
        if (destination) assert.deepEqual(await readFile(join(workspace.ready().cwd, destination)), bytes);
        else staged.set(name, bytes);
        return result;
      };
      return workspace;
    },
    async completion(_model, messages, _maxTokens, { tools } = {}) {
      try { return respond(messages, tools); }
      catch (error) { completionError = error; throw error; }
    },
  });
  function respond(messages, tools) {
    if (!tools?.some(tool => tool.function.name === 'deliver_changes')) return '{"answer":"已读取"}';
    const users = messages.filter(message => message.role === 'user');
    const context = users.map(message => message.content).join('\n');
    if (context.includes('打开归档原件')) {
      assert.ok(context.includes(archivePath));
      const result = messages.findLast(message => message.role === 'tool');
      if (!result) return { message: { tool_calls: [{ id: 'reopen-upload', type: 'function', function: {
        name: 'workspace_files', arguments: JSON.stringify({ operation: 'read', paths: [archivePath] }),
      } }] } };
      assert.equal(JSON.parse(result.content).status, 'passed');
      return { message: { content: '已打开归档' } };
    }
    if (!users.some(message => String(message.content).includes('核对上传原文件'))) return { message: { content: '已收到' } };
    assert.match(context, new RegExp(imageId));
    assert.match(context, new RegExp(documentId));
    assert.doesNotMatch(context, new RegExp(otherChatImageId));
    assert.ok(tools.some(tool => tool.function.name === 'open_uploaded_file'));
    assert.ok(tools.some(tool => tool.function.name === 'archive_uploaded_file'));
    assert.ok(context.length < 10000, 'large upload must stay out of the initial context');
    const finished = messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
    const ids = [otherChatImageId, imageId, documentId, otherChatImageId, documentId];
    if (finished.length < ids.length) return { message: { tool_calls: [{
      id: 'upload-' + finished.length, type: 'function', function: {
        name: finished.length < 3 ? 'open_uploaded_file' : 'archive_uploaded_file',
        arguments: JSON.stringify({ attachmentId: ids[finished.length], ...(finished.length >= 3 && { path: archivePath }) }),
      },
    }] } };
    assert.deepEqual(finished.map(result => result.status), ['failed', 'passed', 'passed', 'failed', 'passed']);
    assert.equal(finished[1].shellPath, '$ATTACHMENTS_DIR/' + imageId + '.png');
    assert.equal(finished[2].shellPath, '$ATTACHMENTS_DIR/' + documentId + '.csv');
    assert.equal(finished[4].path, archivePath);
    return { message: { content: '已读取' } };
  }
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  let cookie;
  const request = (method, path, payload, type) => app.inject({ method, url: '/api/' + path, payload,
    headers: { origin, ...(cookie && { cookie }), ...(type && { 'content-type': type }) },
  });
  const registered = await request('POST', 'register', { name: 'upload-fixture', password: 'fixture-password' });
  cookie = registered.headers['set-cookie'].split(';')[0];
  const model = await request('POST', 'models', { name: 'Text only', baseUrl: 'https://example.com/v1', model: 'GLM-5.3', key: 'fixture' });
  const modelId = model.json().id;
  const project = await request('POST', 'projects', { name: 'Uploads', kind: 'website' });
  const path = 'projects/' + project.json().id;
  const otherChat = (await request('POST', path + '/chats')).json().id;
  async function upload(name, bytes, chat = '') {
    const response = await request('POST', path + '/attachments?name=' + name + (chat ? '&chat=' + chat : ''), bytes, 'application/octet-stream');
    assert.equal(response.statusCode, 201, response.body);
    return response.json().id;
  }
  async function send(prompt, chatId) {
    const start = await request('POST', path + '/generate', { prompt, modelId, chatId });
    assert.equal(start.statusCode, 202, start.body);
    for (let i = 0; i < 150; i++) {
      const workspace = (await request('GET', path + (chatId ? '?chat=' + chatId : ''))).json();
      const row = workspace.messages.find(message => message.id === start.json().id);
      if (row && row.state !== 'running') {
        if (completionError) throw completionError;
        assert.equal(row.state, 'complete', row.response);
        return;
      }
      await wait(25);
    }
    assert.fail('Agent did not finish');
  }
  otherChatImageId = await upload('other.png', image, otherChat);
  await send('另一段对话', otherChat);
  imageId = await upload('logo.png', image);
  await send('先保存图片');
  documentId = await upload('source.csv', document);
  await send('核对上传原文件');
  assert.deepEqual(staged, new Map([[imageId + '.png', image], [documentId + '.csv', document]]));
  const source = (await request('GET', path + '/source')).json();
  assert.deepEqual(source.materials.filter(file => file.upload).map(file => file.path), [archivePath]);
  const url = path + '/source/material?path=' + encodeURIComponent(archivePath);
  assert.deepEqual((await request('GET', url)).rawPayload, document);
  const page = (await request('GET', url + '&view=1&page=2')).json();
  assert.equal(page.text.length, 24000);
  assert.equal(page.hasNext, true);
  staged.clear();
  await send('打开归档原件', otherChat);
  assert.equal(archiveReopened, true);
  assert.equal(staged.size, 0);
});

test('Agent sends pasted images with the selected model, falls back to OCR for GLM, and keeps website references', async t => {
  const data = await mkdtemp(join(tmpdir(), 'builder-chat-images-'));
  const image = createCanvas(8, 8).toBuffer('image/png');
  const zip = new JSZip();
  zip.file('full.md', 'MinerU fixture text');
  const resultZip = await zip.generateAsync({ type: 'nodebuffer' });
  const storage = 'https://fixture.oss-cn-shanghai.aliyuncs.com/';
  const seen = [];
  let submissions = 0;
  const config = {
    data, demo: true, origin: 'http://localhost:3000', mineruKey: 'fixture',
    assets: fileURLToPath(new URL('../dist/', import.meta.url)),
    async mineruFetch(input, options) {
      const url = new URL(input);
      if (options.method === 'POST') {
        submissions++;
        assert.equal(JSON.parse(options.body).model_version, 'vlm');
        return Response.json({ code: 0, data: { batch_id: 'fixture-ocr', file_urls: [storage + 'upload'] } });
      }
      if (options.method === 'PUT') {
        assert.deepEqual(options.body, image);
        return new Response(null, { status: 200 });
      }
      if (url.pathname.endsWith('/fixture-ocr')) {
        return Response.json({ code: 0, data: { extract_result: [{ state: 'done', full_zip_url: storage + 'ocr.zip' }] } });
      }
      assert.equal(url.href, storage + 'ocr.zip');
      return new Response(resultZip);
    },
    async completion(model, messages, _maxTokens, { tools } = {}) {
      seen.push({ model: model.model, users: messages.filter(message => message.role === 'user').map(message => message.content) });
      if (model.model === 'qwen3-vl-text-gateway' && messages.some(message => Array.isArray(message.content))) {
        throw new UnsupportedImageInputError();
      }
      return tools?.some(tool => tool.function.name === 'deliver_changes')
        ? { message: { content: '图片已读' } }
        : '{"answer":"图片已读"}';
    }
  };
  const app = await createApp({ ...config, autoRoute: false });
  t.after(async () => { await app.close(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const executablePath = process.env.BUILDER_TEST_CHROMIUM;
  if (executablePath) config.origin = await app.listen({ port: 0, host: '127.0.0.1' });
  let cookie;
  const request = (method, path, payload, type) => app.inject({
    method, url: '/api/' + path, payload,
    headers: { origin: config.origin, ...(cookie && { cookie }), ...(type && { 'content-type': type }) }
  });
  const registered = await request('POST', 'register', { name: 'image-fixture', password: 'fixture-password' });
  cookie = registered.headers['set-cookie'].split(';')[0];
  async function model(name) {
    const response = await request('POST', 'models', { name, baseUrl: 'https://example.com/v1', model: name, key: 'fixture' });
    assert.equal(response.statusCode, 201, response.body);
    return response.json();
  }
  const vision = await model('Qwen/Qwen3-VL-32B-Instruct');
  const text = await model('GLM-5.3');
  async function project(kind) {
    const response = await request('POST', 'projects', { name: kind, kind });
    assert.equal(response.statusCode, 201, response.body);
    return 'projects/' + response.json().id;
  }
  async function upload(path, doc = '') {
    const response = await request('POST', path + '/attachments?name=clipboard.png' + (doc ? '&chat=' + doc : ''), image, 'application/octet-stream');
    assert.equal(response.statusCode, 201, response.body);
    assert.equal(response.json().state, 'ready');
    return response.json().id;
  }
  async function complete(path, payload) {
    const started = await request('POST', path + '/generate', payload);
    assert.equal(started.statusCode, 202, started.body);
    return waitForTurn(path, started.json().id, payload.documentId);
  }
  async function waitForTurn(path, messageId, doc = '') {
    for (let i = 0; i < 150; i++) {
      const workspace = (await request('GET', path + (doc ? '?chat=' + doc : ''))).json();
      const row = workspace.messages.find(item => item.id === messageId);
      if (row && row.state !== 'running') {
        assert.equal(row.state, 'complete', row.response);
        return row;
      }
      await wait(25);
    }
    assert.fail('Agent did not finish');
  }
  function lastImage() {
    return seen.at(-1).users.filter(Array.isArray).flat().find(part => part.type === 'image_url');
  }
  const website = await project('website');
  let knowledgePath;
  let knowledgeDoc;
  for (const kind of ['website', 'ppt', 'word', 'research', 'knowledge']) {
    const path = kind === 'website' ? website : await project(kind);
    const documentId = kind === 'knowledge'
      ? (await request('POST', path + '/knowledge/docs', { name: '图片文档' })).json().id
      : undefined;
    if (documentId) {
      knowledgePath = path;
      knowledgeDoc = documentId;
    }
    const attachment = await upload(path, documentId);
    const row = await complete(path, { prompt: '看这张图片', modelId: vision.id, documentId });
    assert.equal(row.attachments[0].id, attachment);
    assert.equal(lastImage()?.image_url.url, 'data:image/png;base64,' + image.toString('base64'), kind);
    const original = await request('GET', path + '/attachments/' + attachment + '/image');
    assert.deepEqual(original.rawPayload, image);
  }
  assert.equal(submissions, 0);
  await complete(website, { prompt: '再读之前的图片', modelId: text.id });
  assert.equal(lastImage(), undefined);
  assert.match(seen.at(-1).users.join('\n'), /MinerU fixture text/);
  assert.equal(submissions, 1);
  await complete(website, { prompt: '继续使用附件文字', modelId: text.id });
  assert.equal(submissions, 1);
  const gateway = await model('qwen3-vl-text-gateway');
  await complete(website, { prompt: '再核对 OCR 文字', modelId: gateway.id });
  assert.equal(lastImage(), undefined);
  assert.match(seen.at(-1).users.join('\n'), /MinerU fixture text/);
  assert.equal(submissions, 1);

  const initial = await complete(website, { prompt: '生成待办网站', modelId: 'demo' });
  assert.equal(initial.result_type, 'revision');
  const revision = (await request('GET', website + '/preview')).json().revision;
  if (!executablePath) {
    const row = await complete(website, { prompt: '解释网页选区', modelId: vision.id,
      artifactSelection: { kind: 'website', artifactId: revision, page: 'index.html', text: '预览文字' } });
    assert.equal(row.artifact_selection.text, '预览文字');
    return;
  }
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.context().addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: config.origin }]);
  await page.goto(config.origin + '/?project=' + website.split('/').at(-1));
  const frame = page.frameLocator('iframe[title="项目私有预览"]');
  const heading = frame.getByRole('heading', { level: 1 });
  const selected = await heading.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    return window.getSelection().toString().trim();
  });
  await frame.locator('[data-builder-reference]').click();
  assert.match(await page.locator('.composer .kb-selection-chip').innerText(), /index\.html/);
  const composer = page.getByLabel('建站需求');
  await composer.fill('解释网页选区');
  const received = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/generate'));
  await page.getByLabel('调用模型').selectOption(vision.id);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const row = await waitForTurn(website, (await (await received).json()).id);
  assert.deepEqual(row.artifact_selection, { kind: 'website', artifactId: revision, page: 'index.html', text: selected, label: '网页 · index.html' });
  await page.locator('.user-message .kb-selection-chip').hover();
  assert.equal(await page.getByRole('tooltip').locator('p').textContent(), selected);

  await page.goto(config.origin + '/?project=' + knowledgePath.split('/').at(-1));
  await page.locator('.kb-tree-name').filter({ hasText: '图片文档' }).click();
  const panel = page.getByRole('complementary', { name: '文档 Agent', exact: true });
  await panel.getByLabel('选择检索与问答大模型').selectOption(vision.id);
  const input = panel.getByRole('textbox', { name: '知识库问答输入' });
  await input.evaluate((element, png) => {
    const clipboardData = new DataTransfer();
    const image = Uint8Array.from(atob(png), character => character.charCodeAt(0));
    clipboardData.items.add(new File([image], 'image.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, image.toString('base64'));
  await panel.locator('.composer .attachment-chip').waitFor();
  const documentRequest = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/generate'));
  await panel.getByRole('button', { name: '发送', exact: true }).click();
  const documentTurn = await waitForTurn(knowledgePath, (await (await documentRequest).json()).id, knowledgeDoc);
  assert.equal(documentTurn.attachments.length, 1);
  assert.match(documentTurn.attachments[0].name, /粘贴图片/);
  assert.equal(lastImage()?.image_url.url, 'data:image/png;base64,' + image.toString('base64'));
  assert.equal(submissions, 1);
});
