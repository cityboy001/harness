import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';

async function fixture(t, browser = false) {
  const data = await mkdtemp(join(tmpdir(), 'chat-management-'));
  const config = { data, origin: 'http://localhost', deepseekKey: 'fixture', assets: fileURLToPath(new URL('../dist/', import.meta.url)) };
  const app = await createApp(config);
  if (browser) config.origin = await app.listen({ port: 0, host: '127.0.0.1' });
  const db = new DatabaseSync(join(data, 'platform.sqlite'));
  db.exec('PRAGMA foreign_keys=ON');
  t.after(async () => { db.close(); await app.close(); await rm(data, { recursive: true, force: true }); });
  let cookie;
  const request = (method, path, payload, override = cookie) => app.inject({ method, url: '/api' + path, payload, headers: { origin: config.origin, ...(override ? { cookie: override } : {}) } });
  const registered = await request('POST', '/register', { name: 'chat_manager', password: 'fixture-password' });
  cookie = registered.headers['set-cookie'].split(';')[0];
  function seedMessage(projectId, chatId, id, prompt, type = 'answer') {
    db.prepare(`INSERT INTO messages (id,project_id,chat_id,prompt,model_id,model_name,state,response,created,result_type,agent_elapsed_ms)
      VALUES (?,?,?,?, 'platform','Fixture','complete','历史回复',?,?,1)`).run(id, projectId, chatId, prompt, Date.now(), type);
    db.prepare('INSERT INTO message_reasoning VALUES (?,?)').run(id, '保存的思考');
    db.prepare('INSERT INTO agent_run_context VALUES (?,?)').run(id, '{}');
    db.prepare('INSERT INTO agent_tool_calls (id,message_id,tool_name,arguments,result,state,started_at,elapsed_ms) VALUES (?,?,?,?,?,?,?,?)')
      .run('tool-' + id, id, 'read_document', '{}', '{}', 'complete', Date.now(), 1);
    db.prepare('INSERT INTO chat_attachments (id,project_id,chat_id,message_id,name,size,created,state,text) VALUES (?,?,?,?,?,1,?,\'ready\',\'正文\')')
      .run('attachment-' + id, projectId, chatId, id, '附件.txt', Date.now());
  }
  return { app, db, config, request, cookie, seedMessage };
}

test('all project kinds can rename/delete chats and clear default history with cascade cleanup and preserved project files', async t => {
  const { db, request, seedMessage } = await fixture(t);
  const other = await request('POST', '/register', { name: 'chat_other', password: 'fixture-password' }, null);
  const otherCookie = other.headers['set-cookie'].split(';')[0];
  for (const kind of ['website', 'research', 'ppt', 'word', 'knowledge']) {
    const project = (await request('POST', '/projects', { name: kind, kind })).json();
    const base = '/projects/' + project.id;
    const chat = (await request('POST', base + '/chats', {})).json();
    assert.equal(typeof project.id, 'string', JSON.stringify(project));
    assert.equal(typeof chat.id, 'string', JSON.stringify(chat));
    const namedId = 'named-' + project.id, defaultId = 'default-' + project.id;
    seedMessage(project.id, chat.id, namedId, '命名对话', kind === 'research' ? 'report' : ['ppt', 'word'].includes(kind) ? kind : 'answer');
    seedMessage(project.id, null, defaultId, '默认对话');
    db.prepare('INSERT INTO project_memory VALUES (?,1,?,?)').run(project.id, '{}', Date.now());
    if (kind === 'research') db.prepare('INSERT INTO reports (message_id,html) VALUES (?,?)').run(namedId, '<h1>报告</h1>');
    if (kind === 'ppt') db.prepare('INSERT INTO ppt_decks (message_id,deck) VALUES (?,?)').run(namedId, '{}');
    if (kind === 'word') db.prepare('INSERT INTO word_docs (message_id,doc) VALUES (?,?)').run(namedId, '{}');
    let file;
    if (kind === 'knowledge') file = (await request('POST', base + '/knowledge/docs', { name: '保留的知识库文档' })).json();
    if (kind === 'website') {
      db.prepare('INSERT INTO revisions VALUES (?,?,1,?)').run('revision-' + project.id, project.id, JSON.stringify({ 'index.html': '<h1>保留版本</h1>' }));
      db.prepare('UPDATE projects SET active_revision=? WHERE id=?').run('revision-' + project.id, project.id);
    }
    assert.equal((await request('DELETE', base + '/chats/' + chat.id, undefined, null)).statusCode, 401);
    assert.equal((await request('DELETE', base + '/chats/' + chat.id, undefined, otherCookie)).statusCode, 404);
    assert.equal((await request('PATCH', base + '/chats/' + chat.id, { title: '   ' })).statusCode, 400);
    assert.equal((await request('PATCH', base + '/chats/' + chat.id, { title: '重命名后的对话' })).statusCode, 200);
    assert.equal((await request('GET', base + '?chat=' + chat.id)).json().chats[0].title, '重命名后的对话');
    assert.equal((await request('DELETE', base + '/chats/' + chat.id)).statusCode, 200);
    assert.equal((await request('GET', base + '?chat=' + chat.id)).statusCode, 404);
    assert.equal((await request('GET', base + '/messages/' + namedId + '/trace')).statusCode, 404);
    const preserved = (await request('GET', base)).json();
    assert.deepEqual(preserved.messages.map(message => message.id), [defaultId]);
    for (const table of ['message_reasoning', 'agent_run_context', 'agent_tool_calls', 'reports', 'ppt_decks', 'word_docs', 'chat_attachments']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE message_id=?`).get(namedId).n, 0, table);
    }
    assert.equal((await request('DELETE', base + '/chats/default')).statusCode, 200);
    assert.deepEqual((await request('GET', base)).json().messages, []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM project_memory WHERE project_id=?').get(project.id).n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_attachments WHERE project_id=?').get(project.id).n, 0);
    assert.equal((await request('GET', base + '/messages/' + defaultId + '/trace')).statusCode, 404);
    if (file) assert.equal((await request('GET', base + '/knowledge/items/' + file.id)).statusCode, 200);
    if (kind === 'website') assert.match((await request('GET', base + '/source')).body, /保留版本/);
    assert.equal((await request('POST', base + '/chats', {})).statusCode, 201);
  }
});

test('deletion rejects an active chat or pending attachment while allowing deletion of another idle chat', async t => {
  const { db, request, seedMessage } = await fixture(t);
  const project = (await request('POST', '/projects', { name: '进行中的对话', kind: 'knowledge' })).json();
  const base = '/projects/' + project.id;
  const active = (await request('POST', base + '/chats', {})).json();
  const idle = (await request('POST', base + '/chats', {})).json();
  seedMessage(project.id, active.id, 'active-message', '正在生成');
  db.prepare("UPDATE messages SET state='running' WHERE id='active-message'").run();
  assert.equal((await request('DELETE', base + '/chats/' + active.id)).statusCode, 409);
  assert.equal((await request('DELETE', base + '/chats/' + idle.id)).statusCode, 200);
  db.prepare("INSERT INTO chat_attachments (id,project_id,name,size,created,state) VALUES ('pending',?,'附件',1,?,'parsing')").run(project.id, Date.now());
  assert.equal((await request('DELETE', base + '/chats/default')).statusCode, 409);
  db.prepare("UPDATE chat_attachments SET state='ready' WHERE id='pending'").run();
  assert.equal((await request('DELETE', base + '/chats/default')).statusCode, 200);
  db.prepare("UPDATE messages SET state='stopped' WHERE id='active-message'").run();
  assert.equal((await request('DELETE', base + '/chats/' + active.id)).statusCode, 200);
});

test('shared chat menu supports rename, cancel/delete and default clear in every Agent interface', {
  skip: !process.env.BUILDER_TEST_CHROMIUM && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 60000
}, async t => {
  const { request, cookie, config, seedMessage } = await fixture(t, true);
  const browser = await chromium.launch({ executablePath: process.env.BUILDER_TEST_CHROMIUM, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: config.origin }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  for (const kind of ['website', 'research', 'ppt', 'word', 'knowledge']) {
    const project = (await request('POST', '/projects', { name: kind, kind })).json();
    const base = '/projects/' + project.id;
    const chat = (await request('POST', base + '/chats', {})).json();
    seedMessage(project.id, chat.id, 'browser-named-' + kind, '本会话的历史消息');
    seedMessage(project.id, null, 'browser-default-' + kind, '默认会话的历史消息');
    if (kind === 'knowledge') await request('POST', base + '/knowledge/docs', { name: '保留文档' });
    const url = config.origin + '/?project=' + project.id + '&chat=' + chat.id;
    await page.goto(url);
    if (kind === 'knowledge') await page.locator('.kb-tree-name').filter({ hasText: '保留文档' }).click();
    const switcher = page.locator('.chat-switcher');
    await page.getByText('本会话的历史消息', { exact: true }).waitFor();
    const peer = kind === 'website' ? await context.newPage() : null;
    if (peer) { await peer.goto(url); await peer.getByText('本会话的历史消息', { exact: true }).waitFor(); }
    await switcher.getByLabel('对话操作', { exact: true }).click();
    await switcher.getByRole('menuitem', { name: '重命名对话', exact: true }).click();
    const rename = page.getByRole('dialog', { name: '重命名对话', exact: true });
    await rename.getByLabel('对话名称').fill('我的对话');
    await rename.getByRole('button', { name: '保存名称' }).click();
    await rename.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.chat-switcher select').selectedOptions[0]?.text === '我的对话');
    await page.locator('.composer textarea').fill('命名对话草稿');
    async function openDelete() {
      await switcher.getByLabel('对话操作', { exact: true }).click();
      await switcher.getByRole('menuitem', { name: '删除对话', exact: true }).click();
      return page.getByRole('dialog', { name: '删除对话', exact: true });
    }
    const firstDialog = await openDelete();
    assert.match(await firstDialog.innerText(), /运行记录将永久清除/);
    await firstDialog.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await switcher.locator('select').inputValue(), chat.id);
    assert.equal(await page.locator('.composer textarea').inputValue(), '命名对话草稿');
    const deleteDialog = await openDelete();
    await deleteDialog.getByRole('button', { name: '删除对话', exact: true }).click();
    await deleteDialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.chat-switcher select').value === '');
    await page.getByText('默认会话的历史消息', { exact: true }).waitFor();
    assert.equal(await page.locator('.composer textarea').inputValue(), '');
    await page.locator('.composer textarea').fill('准备丢弃的输入');
    if (peer) await peer.waitForFunction(() => document.querySelector('.chat-switcher select').value === '');
    await switcher.getByLabel('对话操作', { exact: true }).click();
    await switcher.getByRole('menuitem', { name: '清空对话', exact: true }).click();
    const clear = page.getByRole('dialog', { name: '清空对话', exact: true });
    await clear.getByRole('button', { name: '清空对话', exact: true }).click();
    await clear.waitFor({ state: 'hidden' });
    await page.getByText('默认会话的历史消息', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await switcher.locator('select').inputValue(), '');
    assert.equal(await page.locator('.composer textarea').inputValue(), '');
    if (peer) { await peer.getByText('默认会话的历史消息', { exact: true }).waitFor({ state: 'hidden' }); await peer.close(); }
    if (kind === 'knowledge') assert.equal(await page.locator('.ProseMirror').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  assert.deepEqual(errors, []);
});
