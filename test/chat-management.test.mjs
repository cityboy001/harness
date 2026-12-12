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
  const app = await createApp({ ...config, autoRoute: false });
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

test('paged chat history starts with three turns and opens older pages and jump targets within the same chat', async t => {
  const { db, request, seedMessage } = await fixture(t);
  const project = (await request('POST', '/projects', { name: '分页历史', kind: 'website' })).json();
  const base = '/projects/' + project.id;
  const other = (await request('POST', base + '/chats', {})).json();
  for (let index = 1; index <= 8; index++) seedMessage(project.id, null, 'turn-' + index, '历史请求 ' + index + '长'.repeat(200));
  seedMessage(project.id, other.id, 'other-turn', '其他对话');
  db.prepare('UPDATE messages SET created = 100 WHERE project_id = ?').run(project.id);
  const ids = ({ messages }) => messages.map(item => item.id);
  const snapshot = (await request('GET', base + '?history=paged')).json();
  assert.deepEqual(ids(snapshot), ['turn-6', 'turn-7', 'turn-8']);
  assert.equal(snapshot.turnIndex.length, 8);
  assert.equal(snapshot.turnIndex[0].prompt.length, 120);
  assert.deepEqual(snapshot.messages[0].attachments.map(file => file.name), ['附件.txt']);
  const page = (await request('GET', base + '/history?before=turn-6')).json();
  assert.deepEqual(ids(page), ['turn-3', 'turn-4', 'turn-5']);
  assert.deepEqual(ids((await request('GET', base + '/history?before=turn-3')).json()), ['turn-1', 'turn-2']);
  assert.deepEqual(ids((await request('GET', base + '/history?through=turn-2')).json()), ['turn-1', 'turn-2']);
  assert.deepEqual(ids((await request('GET', base + '/history?before=turn-1')).json()), []);
  assert.equal((await request('GET', base + '/history?through=other-turn')).statusCode, 404);
  assert.equal((await request('GET', base + '/history?before=turn-6', undefined, null)).statusCode, 401);
});

test('the error inbox keeps failed calls after a successful retry and only lists finished runs owned by the account', async t => {
  const { db, request, seedMessage } = await fixture(t);
  const mine = (await request('POST', '/projects', { name: '建站错误' })).json();
  const second = (await request('POST', '/projects', { name: '调研错误', kind: 'research' })).json();
  const other = await request('POST', '/register', { name: 'error_outsider', password: 'fixture-password' }, null);
  const otherCookie = other.headers['set-cookie'].split(';')[0];
  const foreign = (await request('POST', '/projects', { name: '其他人的项目' }, otherCookie)).json();
  const add = (id, project = mine, result = '{"status":"failed"}') => {
    seedMessage(project.id, null, id, '请求 ' + id);
    db.prepare("UPDATE agent_tool_calls SET tool_name = 'test_preview', result = ?, agent = '样式检查' WHERE message_id = ?").run(result, id);
  };
  add('recovered');
  db.prepare(`INSERT INTO agent_tool_calls (id,message_id,tool_name,arguments,result,state,started_at,elapsed_ms)
    VALUES ('retry','recovered','test_preview','{"actions":[]}','{"status":"passed"}','complete',?,12)`).run(Date.now() + 1);
  add('another', second, 'not JSON');
  db.prepare("UPDATE agent_tool_calls SET state = 'interrupted' WHERE message_id = 'another'").run();
  add('plain-text', mine, 'not JSON');
  add('pending');
  db.prepare("UPDATE messages SET state = 'running' WHERE id = 'pending'").run();
  add('still-recording');
  db.prepare("UPDATE agent_tool_calls SET state = 'running' WHERE message_id = 'still-recording'").run();
  add('outside', foreign);
  assert.equal((await request('GET', '/agent-errors', undefined, null)).statusCode, 401);
  const inbox = (await request('GET', '/agent-errors')).json();
  assert.deepEqual(inbox.runs.map(({ id, state, failureCount }) => [id, state, failureCount]),
    [['another', 'complete', 1], ['recovered', 'complete', 1]]);
  assert.deepEqual((await request('GET', '/agent-errors', undefined, otherCookie)).json().runs.map(run => run.id), ['outside']);
  const tracePath = '/projects/' + mine.id + '/messages/recovered/trace';
  assert.equal((await request('GET', tracePath, undefined, otherCookie)).statusCode, 404);
  db.prepare('UPDATE agent_run_context SET context = ? WHERE message_id = ?')
    .run(JSON.stringify({ failure: { at: Date.now(), message: '旧错误' }, webAgentUsage: { modelTurns: 80 } }), 'recovered');
  const trace = (await request('GET', tracePath)).json();
  assert.equal(trace.message.response, '历史回复');
  assert.deepEqual(trace.context, { webAgentUsage: { modelTurns: 80 } });
  assert.equal(trace.tools[0].agent, '样式检查');
  assert.deepEqual(trace.tools.map(({ failed, result }) => [failed, result]),
    [[true, '{"status":"failed"}'], [false, '{"status":"passed"}']]);
  for (let index = 0; index < 30; index++) add('older-' + index);
  const first = (await request('GET', '/agent-errors')).json();
  assert.equal(first.runs.length, 30);
  const rest = (await request('GET', '/agent-errors?before=' + first.next)).json();
  assert.deepEqual(rest.runs.map(run => run.id), ['another', 'recovered']);
  assert.equal(rest.next, null);
  assert.equal((await request('DELETE', '/agent-errors/recovered', undefined, otherCookie)).statusCode, 404);
  assert.equal((await request('DELETE', '/agent-errors/pending')).statusCode, 404);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await request('DELETE', '/agent-errors/recovered')).statusCode, 200);
  }
  assert.deepEqual((await request('GET', '/agent-errors?before=' + first.next)).json().runs.map(run => run.id), ['another']);
  assert.equal((await request('GET', tracePath)).json().tools.length, 2);
});

test('the error page opens from the account menu and exports the complete run', {
  skip: !process.env.BUILDER_TEST_CHROMIUM && 'Set BUILDER_TEST_CHROMIUM to the Chromium executable', timeout: 25000
}, async t => {
  const { db, config, request, cookie, seedMessage } = await fixture(t, true);
  const project = (await request('POST', '/projects', { name: '截图验收项目' })).json();
  const chat = (await request('POST', '/projects/' + project.id + '/chats', {})).json();
  seedMessage(project.id, chat.id, 'failed-preview', '修正卡片对齐');
  db.prepare(`UPDATE agent_tool_calls SET tool_name = 'test_preview', arguments = '{"selector":"#cards"}',
    result = '{"status":"failed","detail":"实测 16px"}' WHERE message_id = 'failed-preview'`).run();
  db.prepare(`INSERT INTO agent_tool_calls (id,message_id,tool_name,arguments,result,state,started_at,elapsed_ms)
    VALUES ('passed-preview','failed-preview','test_preview','{}','{"status":"passed"}','complete',?,12)`).run(Date.now() + 1);

  const browser = await chromium.launch({ executablePath: process.env.BUILDER_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.context().addCookies([{ name: 'builder_session', value: cookie.slice(cookie.indexOf('=') + 1), url: config.origin }]);
  await page.goto(config.origin);
  await page.getByLabel('账号菜单').click();
  await page.getByRole('button', { name: 'Agent 调用错误' }).click();
  await page.getByRole('heading', { name: 'Agent 调用错误' }).waitFor();
  await page.getByRole('button', { name: /修正卡片对齐/ }).click();
  await page.getByText('历史回复', { exact: true }).waitFor();
  const details = page.getByRole('region', { name: '对话与工具详情' });
  assert.match(await details.innerText(), /#cards[\s\S]*实测 16px/);
  assert.equal(await details.locator('.error-call').count(), 1);
  await details.getByLabel('仅显示失败').uncheck();
  assert.equal(await details.locator('.error-call').count(), 2);
  assert.equal(await details.getByRole('link', { name: '打开原对话' }).getAttribute('href'), '?project=' + project.id + '&chat=' + chat.id);
  const download = page.waitForEvent('download');
  await details.getByRole('button', { name: '导出完整 JSON' }).click();
  assert.equal((await download).suggestedFilename(), 'agent-errors-failed-preview.json');
  await details.getByRole('button', { name: '标为已处理' }).click();
  await page.getByText('暂无工具失败记录。').waitFor();
  await page.reload();
  await page.getByText('暂无工具失败记录。').waitFor();
});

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
    if (kind === 'knowledge') await page.getByRole('button', { name: 'AI 问答', exact: true }).click();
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
    if (kind === 'knowledge') {
      await page.locator('.kb-tree-name').filter({ hasText: '保留文档' }).click();
      await page.locator('.ProseMirror').waitFor();
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  assert.deepEqual(errors, []);
});
