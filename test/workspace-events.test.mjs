import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';

test('workspace events send changed messages, isolate chats and recover from missed updates', { timeout: 12000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'workbench-events-'));
  let finish;
  const firstCompletion = Promise.withResolvers();
  const config = {
    autoRoute: false,
    data, origin: 'http://localhost', deepseekKey: 'fixture', dailyUser: 0,
    completion(_model, _messages, _tokens, { signal }) {
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        finish = resolve;
        firstCompletion.resolve();
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
  };
  const app = await createApp(config);
  const streams = [];
  t.after(async () => {
    for (const reader of streams) await reader.cancel().catch(() => {});
    await app.close();
    await rm(data, { recursive: true, force: true, maxRetries: 5 });
  });
  config.origin = await app.listen({ port: 0, host: '127.0.0.1' });
  async function request(method, path, payload, cookie) {
    return app.inject({ method, url: '/api/' + path, payload, headers: { origin: config.origin, ...(cookie && { cookie }) } });
  }
  async function register(name) {
    const response = await request('POST', 'register', { name, password: 'test-password' });
    assert.equal(response.statusCode, 201);
    return response.headers['set-cookie'].split(';')[0];
  }
  const owner = await register('stream-owner');
  const other = await register('stream-other');
  const project = 'projects/' + (await request('POST', 'projects', { name: 'Workspace', kind: 'research' }, owner)).json().id;
  const chat = (await request('POST', project + '/chats', {}, owner)).json().id;
  const events = project + '/events';
  assert.equal((await request('GET', events)).statusCode, 401);
  assert.equal((await request('GET', events, undefined, other)).statusCode, 404);
  assert.equal((await request('GET', events + '?chat=missing', undefined, owner)).statusCode, 404);

  async function connect(suffix = '', path = events) {
    const response = await fetch(config.origin + '/api/' + path + suffix, {
      headers: { cookie: owner }, signal: AbortSignal.timeout(8500)
    });
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const reader = response.body.getReader();
    streams.push(reader);
    const decoder = new TextDecoder();
    let buffer = '';
    async function next() {
      for (;;) {
        const separator = buffer.indexOf('\n\n');
        if (separator >= 0) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const match = /^event: (\w+)\ndata: (.+)$/.exec(frame);
          if (match) return { type: match[1], data: JSON.parse(match[2]) };
          continue;
        }
        const { value, done } = await reader.read();
        assert.equal(done, false, 'stream closed before the expected event');
        buffer += decoder.decode(value, { stream: true });
      }
    }
    return { next, close: () => reader.cancel(), readToEnd: () => reader.read() };
  }
  const selected = await connect('?chat=' + chat);
  const main = await connect();
  assert.equal((await selected.next()).type, 'snapshot');
  assert.deepEqual((await main.next()).data.messages, []);

  const start = await request('POST', project + '/generate', { chatId: chat, prompt: '请说明样本数据的主要趋势' }, owner);
  assert.equal(start.statusCode, 202, start.body);
  const id = start.json().id;
  const traceEvents = project + '/messages/' + id + '/trace/events';
  assert.equal((await request('GET', traceEvents)).statusCode, 401);
  assert.equal((await request('GET', traceEvents, undefined, other)).statusCode, 404);
  assert.equal((await request('GET', project + '/messages/missing/trace/events', undefined, owner)).statusCode, 404);
  const trace = await connect('', traceEvents);
  const liveTrace = await trace.next();
  assert.equal(liveTrace.type, 'snapshot');
  assert.equal(liveTrace.data.message.state, 'running');
  const running = await selected.next();
  assert.equal(running.type, 'update');
  assert.equal(running.data.activeGeneration.id, id);
  assert.equal(running.data.messages[0].state, 'running');
  const otherChat = await main.next();
  assert.equal(otherChat.data.activeGeneration.chat_id, chat);
  assert.deepEqual(otherChat.data.messages, []);

  await selected.close();
  await firstCompletion.promise;
  finish('样本数据逐渐增加。');
  const finalTrace = await trace.next();
  assert.equal(finalTrace.type, 'update');
  assert.equal(finalTrace.data.message.state, 'complete');
  assert.equal(finalTrace.data.message.response, '样本数据逐渐增加。');
  assert.equal((await trace.readToEnd()).done, true);
  const restoredTrace = await connect('', traceEvents);
  assert.deepEqual((await restoredTrace.next()).data, finalTrace.data);
  const completed = await main.next();
  assert.equal(completed.data.activeGeneration, null);
  assert.deepEqual(completed.data.messages, []);
  const reconnected = await connect('?chat=' + chat);
  const snapshot = await reconnected.next();
  assert.equal(snapshot.type, 'snapshot');
  assert.equal(snapshot.data.messages[0].id, id);
  assert.equal(snapshot.data.messages[0].state, 'complete');

  const second = await request('POST', project + '/generate', { chatId: chat, prompt: '请比较各组样本的差异' }, owner);
  assert.equal(second.statusCode, 202, second.body);
  const nextId = second.json().id;
  assert.deepEqual((await reconnected.next()).data.messages.map(message => message.id), [nextId]);
  assert.equal((await request('POST', project + '/messages/' + nextId + '/stop', {}, owner)).statusCode, 202);
  let stopped;
  do {
    stopped = (await reconnected.next()).data.messages[0];
  } while (stopped?.state === 'running');
  assert.equal(stopped.state, 'stopped');
  assert.equal((await request('PATCH', project + '/chats/' + chat, { title: '重命名对话' }, owner)).statusCode, 200);
  let renamed;
  do { renamed = await reconnected.next(); } while (renamed.type !== 'snapshot');
  assert.equal(renamed.data.chats.find(item => item.id === chat).title, '重命名对话');
  let deleted;
  for (let i = 0; i < 50; i++) {
    deleted = await request('DELETE', project + '/chats/' + chat, undefined, owner);
    if (deleted.statusCode !== 409) break;
    await wait(10);
  }
  assert.equal(deleted.statusCode, 200, deleted.body);
  let removed;
  do { removed = await reconnected.next(); } while (removed.type !== 'snapshot' || removed.data.clearedChat !== chat);
  assert.deepEqual(removed.data.messages, []);
  assert.equal(removed.data.chats.some(item => item.id === chat), false);
  assert.equal((await request('DELETE', project + '/chats/default', undefined, owner)).statusCode, 200);
  let cleared;
  do { cleared = await main.next(); } while (cleared.type !== 'snapshot' || cleared.data.clearedChat !== '');
  assert.deepEqual(cleared.data.messages, []);
});
