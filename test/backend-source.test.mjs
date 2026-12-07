import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Guest } from '../server/preview.mjs';
import { buildProjectBackend } from '../server/project-backend.mjs';
import { maxBackendBundleBytes } from '../server/project-files.mjs';

test('interactive preview loads a 29794-byte backend and executes its requests', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'builder-backend-source-'));
  const guest = new Guest(directory);
  t.after(async () => { await guest.stop(); await rm(directory, { recursive: true, force: true }); });
  const code = 'function handle(){return {status:200,body:{ok:true}};}';
  const source = code + ' '.repeat(29794 - Buffer.byteLength(code));
  assert.equal(Buffer.byteLength(source), 29794);
  await guest.send({ type: 'load', source, setup: true }, 10000);
  assert.deepEqual(await guest.send({ type: 'request', input: { method: 'GET', path: '/', query: {}, body: null } }),
    { status: 200, body: { ok: true } });
});

test('backend source validation identifies missing source and the actual byte size', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'builder-backend-validation-'));
  const guest = new Guest(directory);
  t.after(async () => { await guest.stop(); await rm(directory, { recursive: true, force: true }); });
  await assert.rejects(guest.send({ type: 'load', setup: true }, 10000), /server.js.*字符串/);
  assert.equal(maxBackendBundleBytes, 360000);
  const code = 'function handle(){return {status:200,body:{ok:true}};}\n//';
  const source = code.padEnd(maxBackendBundleBytes, ' ');
  await guest.send({ type: 'load', source, setup: true }, 10000);
  await assert.rejects(guest.send({ type: 'load', source: source + '汉', setup: true }), /后端打包产物.*360003.*360000/);
});

test('bundling large Chinese text preserves UTF-8 and stays within the guest limit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'builder-backend-utf8-'));
  const guest = new Guest(directory);
  t.after(async () => { await guest.stop(); await rm(directory, { recursive: true, force: true }); });
  const files = {
    'server.js': 'import book from "./backend/book.txt"; export function handle() { return {status:200,body:book.length}; }',
    'backend/book.txt': '汉'.repeat(100_000),
  };
  const { source } = await buildProjectBackend(path => files[path]);
  assert.ok(Buffer.byteLength(source) > 300_000);
  assert.ok(Buffer.byteLength(source) <= maxBackendBundleBytes);
  await guest.send({ type: 'load', source, setup: true }, 10000);
  assert.deepEqual(await guest.send({ type: 'request', input: { method: 'GET', path: '/', query: {}, body: null } }),
    { status: 200, body: 100_000 });
});
