import { spawn } from 'node:child_process';
import { maxPlaywrightScreenshotPayloadBytes, maxScreenshotBytes, maxScreenshotsPerCall } from './generation-browser.mjs';

const unavailable = { status: 'unavailable', error: 'The isolated browser was unavailable for this attempt.' };
const sessionUnavailable = { status: 'unavailable', error: '隔离 Chromium 会话已结束或超时。可重开会话，页面状态会重置。' };
const sessionOutputLimit = 24000 + maxPlaywrightScreenshotPayloadBytes;

export function openBrowserSession(child, input, signal) {
  let closed = false;
  let pending;
  let chunks = [];
  let size = 0;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    finish(sessionUnavailable);
    child.stdin.end();
    // Give the runner time to close Chromium and remove its temporary files.
    const stop = setTimeout(() => child.kill(), 1500);
    stop.unref();
    child.once('close', () => clearTimeout(stop));
  }
  function finish(result) {
    if (!pending) return;
    clearTimeout(pending.timer);
    const { resolve } = pending;
    pending = undefined;
    chunks = [];
    size = 0;
    resolve(result);
  }
  child.on('error', close);
  child.once('close', close);
  child.stdin.on('error', close);
  child.stdout.on('data', (chunk) => {
    if (closed) return;
    const newline = chunk.indexOf(10);
    if (!pending || size + chunk.length > sessionOutputLimit ||
        (newline !== -1 && newline !== chunk.length - 1)) return close();
    chunks.push(chunk);
    size += chunk.length;
    if (newline === -1) return;
    try {
      const result = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
      if (!['passed', 'failed', 'unavailable'].includes(result?.status)) return close();
      finish(result);
    } catch {
      close();
    }
  });
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) close();
  if (!closed) child.stdin.write(JSON.stringify({ ...input, mode: 'playwright' }) + '\n');
  let first = true;
  return {
    close,
    get closed() { return closed; },
    run(source) {
      if (closed) return Promise.resolve(sessionUnavailable);
      if (pending) throw new Error('浏览器会话正在执行另一段脚本。');
      return new Promise((resolve) => {
        pending = { resolve, timer: setTimeout(close, first ? 23000 : 11000) };
        first = false;
        child.stdin.write(JSON.stringify({ source }) + '\n');
      });
    }
  };
}

export function makeBrowserSession(launcher) {
  if (!launcher) return undefined;
  return (files, context, signal) => openBrowserSession(
    spawn('/usr/bin/sudo', ['-n', launcher], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] }),
    { files, ...context }, signal);
}

export function makeBrowserTester(launcher) {
  if (!launcher) return undefined;
  let queue = Promise.resolve();

  function run(files, actions, signal, context) {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(unavailable);
      const child = spawn('/usr/bin/sudo', ['-n', launcher], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
      const chunks = [];
      let bytes = 0;
      const imageCount = Math.min(maxScreenshotsPerCall, actions.filter(({ action }) => action === 'screenshot').length);
      const outputLimit = 48000 + imageCount * Math.ceil(maxScreenshotBytes / 3) * 4;
      const abort = () => {
        child.kill();
        resolve(unavailable);
      };
      signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, 34000);
      const finish = (value) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(value);
      };
      child.on('error', () => finish(unavailable));
      child.stdin.on('error', () => finish(unavailable));
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > outputLimit) abort();
        else chunks.push(chunk);
      });
      child.on('close', (code) => {
        if (code !== 0) return finish(unavailable);
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(['passed', 'failed', 'unavailable'].includes(result?.status) ? result : unavailable);
        } catch {
          finish(unavailable);
        }
      });
      child.stdin.end(JSON.stringify({ files, actions, ...context }));
    });
  }

  return (files, actions, signal, context) => {
    const job = queue.then(() => run(files, actions, signal, context));
    queue = job.catch(() => {});
    if (signal.aborted) return Promise.resolve(unavailable);
    return new Promise((resolve, reject) => {
      const cancel = () => resolve(unavailable);
      signal.addEventListener('abort', cancel, { once: true });
      job.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  };
}
