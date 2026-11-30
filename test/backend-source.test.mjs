import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Guest } from '../server/preview.mjs';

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
  await assert.rejects(guest.send({ type: 'load', source: '汉'.repeat(80001), setup: true }), /240003.*240000/);
});
