import { spawn } from 'node:child_process';
import { maxPlaywrightScreenshotPayloadBytes, maxScreenshotBytes, maxScreenshotsPerCall, maxWorkspaceArtifactBytes, maxWorkspaceArtifactsPerCall } from './generation-browser.mjs';
import { maxWorkspaceSourceBytes } from './workspace-source.mjs';

const unavailable = { status: 'unavailable', error: 'The isolated browser was unavailable for this attempt.' };
const sessionUnavailable = { status: 'unavailable', error: '隔离任务容器已退出或连接已断开。' };
const sessionOutputLimit = Math.max(24000 + maxPlaywrightScreenshotPayloadBytes, 2 * 1024 * 1024 + 4096);

export function openBrowserSession(child, input, signal) {
  let closed = false;
  let unavailableResult = sessionUnavailable;
  let pending;
  let chunks = [];
  let size = 0;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    finish(unavailableResult);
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
  child.once('close', code => {
    if (!closed && code === 137) {
      unavailableResult = { status: 'unavailable', error: '隔离任务容器被系统终止（退出码 137）。' };
    }
    close();
  });
  child.stdin.on('error', close);
  child.stdout.on('data', (chunk) => {
    if (closed) return;
    const newline = chunk.indexOf(10);
    if (!pending || size + chunk.length > pending.outputLimit ||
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
  if (!closed) child.stdin.write(JSON.stringify({ ...input, mode: input.mode ?? 'session' }) + '\n');
  let chain = Promise.resolve();
  function request(message, timeoutMs, outputLimit = sessionOutputLimit) {
    const job = chain.then(() => new Promise((resolve) => {
      if (closed) return resolve(unavailableResult);
      const timer = setTimeout(() => {
        unavailableResult = { status: 'unavailable', error: '隔离任务容器未在时限内响应 ' + (message.op ?? 'shell') + '。' };
        close();
      }, timeoutMs);
      pending = { resolve, outputLimit, timer };
      child.stdin.write(JSON.stringify(message) + '\n');
    }));
    chain = job.then(() => {}, () => {});
    return job;
  }
  return {
    close,
    get closed() { return closed; },
    ready() { return request({ op: 'ready' }, 20000); },
    runCommand(command, timeoutMs = 20000) { return request({ command, timeoutMs }, timeoutMs + 10000); },
    snapshot() { return request({ op: 'snapshot' }, 20000, maxWorkspaceSourceBytes + 4096); },
    // Source replies add paths, hashes and ranges to a full workspace snapshot.
    inspectSource(input) { return request({ op: 'inspect_source', input }, 15000, maxWorkspaceSourceBytes + 1024 * 1024); },
    applySource(input) { return request({ op: 'apply_source', input }, 20000); },
    checkBackend(source) { return request({ op: 'check_backend', source }, 10000); },
    databaseSnapshot() { return request({ op: 'database_snapshot' }, 20000, 24 * 1024 * 1024); },
    artifacts(paths) {
      const outputLimit = maxWorkspaceArtifactsPerCall * Math.ceil(maxWorkspaceArtifactBytes / 3) * 4 + 4096;
      return request({ op: 'artifacts', paths }, 20000, outputLimit);
    },
    readFiles(paths) { return request({ op: 'read_files', paths }, 20000); },
    writeFiles(files) { return request({ op: 'write_files', files }, 20000); },
    check(payload) { return request({ op: 'check', ...payload }, 50000); },
    browse(payload) { return request({ op: 'browse', ...payload }, 120000); }
  };
}

export function makeBrowserSession(launcher) {
  if (!launcher) return undefined;
  return (files, context, signal) => openBrowserSession(
    spawn('/usr/bin/sudo', ['-n', launcher], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] }),
    { files, ...context }, signal);
}

export function makeWebWorkspace(launcher) {
  if (!launcher) return undefined;
  const launch = (operation, taskId, stdio) =>
    spawn('/usr/bin/sudo', ['-n', launcher, operation, taskId], { env: {}, stdio });
  const control = (operation, taskId) => new Promise((resolve, reject) => {
    const child = launch(operation, taskId, 'ignore');
    const timeout = setTimeout(() => child.kill(), 10000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error('无法管理建站任务容器。'));
    });
  });
  const openWorkspace = async (taskId, files, database, signal, { reopen } = {}) => {
    await control('stop', taskId);
    signal.throwIfAborted();
    const child = launch('run', taskId, ['pipe', 'pipe', 'ignore']);
    const session = openBrowserSession(child, { files, database, reopen, mode: 'web-agent' }, signal);
    return Object.assign(session, {
      async stop() {
        session.close();
        await control('stop', taskId);
      },
      remove() { return control('remove', taskId); }
    });
  };
  openWorkspace.remove = taskId => control('remove', taskId);
  return openWorkspace;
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
