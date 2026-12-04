import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import {
  createPreviewDocument,
  previewRoute,
  previewSandbox,
  previewStorageUpdate,
  loadPreviewAssets,
} from "../src/preview-document.js";
import { stopChromium } from "./candidate-chromium.mjs";
import { Guest } from "./preview.mjs";
import { previewInput } from "./preview-requests.mjs";
import {
  applySourceEdits,
  inspectWorkspaceSource,
  maxFullSourceBytes,
  maxWorkspaceSourceBytes,
  validateSourceEditShape,
  webSourcePath as projectPath,
} from "./workspace-source.mjs";
import { describeProjectFiles, isBinaryFile, legacyBitmapBytes, legacyBitmapPath, maxWorkspaceFiles,
  maxWorkspaceImagesPerCall, projectFileMime, projectFileSize, textProjectFile, workspaceSnapshotFits } from "./project-files.mjs";

const maxBody = 80000;
const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// This runs in the local preview's parent page. The project uses the same opaque iframe as the workbench.
function mountCandidate(files, binaryFiles, srcdoc, sandbox, validateRoute, updateStorage, loadImages) {
  const page = decodeURIComponent(location.pathname.slice(1)) || "index.html";
  const storage = Object.assign(
    Object.create(null),
    JSON.parse(sessionStorage.getItem("preview") || "{}"),
  );
  const frame = document.querySelector("#preview");
  frame.dataset.page = page;
  frame.dataset.search = location.search;
  frame.setAttribute("sandbox", sandbox);
  window.builderPending = 0;
  window.builderNavigating = false;
  frame.onload = async () => {
    const images = await loadImages(binaryFiles, path => fetch('/__project_file?' + new URLSearchParams({ path })));
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = async ({ data }) => {
      if (!data || typeof data !== "object") return;
      if (data.type === "storage") {
        updateStorage(storage, data);
        sessionStorage.setItem("preview", JSON.stringify(storage));
      } else if (data.type === "navigate") {
        const next = validateRoute(data, files);
        if (next && (next.page !== page || next.search !== location.search)) {
          window.builderNavigating = true;
          location.assign("/" + next.page + next.search);
        }
      } else if (data.type === "request" && Number.isSafeInteger(data.id)) {
        if (window.builderPending >= 8) {
          port1.postMessage({
            id: data.id,
            status: 429,
            body: { error: "Too many preview calls" },
          });
          return;
        }
        window.builderPending++;
        try {
          const response = await fetch("/__request", {
            method: "POST",
            body: JSON.stringify(data),
          });
          port1.postMessage({ id: data.id, ...(await response.json()) });
        } catch {
          port1.postMessage({
            id: data.id,
            status: 503,
            body: { error: "Preview request failed" },
          });
        } finally {
          window.builderPending--;
        }
      }
    };
    frame.contentWindow.postMessage(
      {
        type: "builder-preview",
        page,
        search: location.search,
        storage,
        files,
        images,
      },
      "*",
      [port2],
    );
  };
  frame.srcdoc = srcdoc;
}

function renderDocument(files, allowExternalImages) {
  const json = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
  const visible = describeProjectFiles(files);
  return (
    '<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style><body><iframe id="preview"></iframe>' +
    "<script>(" +
    mountCandidate +
    ")(" +
    [
      json(visible.files),
      json(visible.binaryFiles),
      json(createPreviewDocument({ allowExternalImages })),
      json(previewSandbox),
      previewRoute.toString(),
      previewStorageUpdate.toString(),
      loadPreviewAssets.toString(),
    ].join(",") +
    ")</script></body></html>"
  );
}

async function readBoundedFile(path, limit) {
  // O_NONBLOCK also keeps a file swapped for a FIFO from hanging the runner.
  const handle = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW || 0) |
      (constants.O_NONBLOCK || 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("文件不是普通文件。");
    if (stat.size > limit) throw new Error("文件超过大小限制。");
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        used,
        buffer.length - used,
      );
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > stat.size) throw new Error("读取时文件发生变化，请重试。");
    return buffer.subarray(0, used);
  } finally {
    await handle.close();
  }
}

async function readProjectFile(root, name) {
  if (typeof name !== "string" || !projectPath.test(name))
    throw new Error("项目文件路径不合法。");
  try {
    let folder = root;
    for (const part of ["", ...name.split("/").slice(0, -1)]) {
      folder = join(folder, part);
      if (!(await lstat(folder)).isDirectory())
        throw new Error("项目路径必须是普通目录。");
    }
    const path = join(root, name);
    if (!(await lstat(path)).isFile()) throw new Error("仅支持读取普通文件。");
    if (!textProjectFile.test(name)) return await readBoundedFile(path, maxWorkspaceSourceBytes);
    return utf8.decode(await readBoundedFile(path, maxFullSourceBytes));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.message === "文件超过大小限制。")
      throw new Error("项目文件超过单文件大小限制。");
    throw error;
  }
}

async function publicFiles(root, { bounded = false } = {}) {
  const files = Object.create(null);
  let size = 0;
  let count = 0;
  async function walk(prefix, depth) {
    for (const entry of await readdir(join(root, prefix), {
      withFileTypes: true,
    })) {
      const name = prefix + entry.name;
      if (bounded && entry.isSymbolicLink() && projectPath.test(name))
        throw new Error("源码路径不能是符号链接。");
      if (
        entry.isDirectory() &&
        depth < 3 &&
        /^[a-z0-9_-]{1,32}$/i.test(entry.name)
      )
        await walk(name + "/", depth + 1);
      else if (
        entry.isFile() &&
        name !== "server.js" &&
        projectPath.test(name)
      ) {
        const source = await readProjectFile(root, name);
        if (source !== null) {
          if (
            bounded &&
            (++count > maxWorkspaceFiles ||
              (size += projectFileSize(source)) > maxWorkspaceSourceBytes)
          ) {
            throw new Error("项目源码快照超出 256 个文件或 12 MB 的限制。");
          }
          files[name] = source;
        }
      }
    }
  }
  await walk("", 0);
  return files;
}

async function writeProjectFile(root, name, content) {
  if (!projectPath.test(name)) throw new Error("项目文件路径不合法。");
  if (!(await lstat(root)).isDirectory()) throw new Error("项目根目录必须是普通目录。");
  let folder = root;
  const parts = name.split('/');
  for (const part of parts.slice(0, -1)) {
    folder = join(folder, part);
    await mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(folder)).isDirectory()) throw new Error("项目路径必须是普通目录。");
  }
  const path = join(folder, parts.at(-1));
  const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (existing && !existing.isFile()) throw new Error("仅支持修改普通文件。");
  if (content === null) await rm(path);
  else {
    const temporary = join(folder, '.write-' + randomUUID());
    try {
      await writeFile(temporary, content, { flag: 'wx', mode: existing && (existing.mode & 0o777) });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

function downloadedImageFormat(bytes) {
  const header = bytes.toString('latin1', 0, 32);
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (header.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(header)) return 'gif';
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'webp';
  if (header.startsWith('BM')) return 'bmp';
  if (header.startsWith('\x00\x00\x01\x00')) return 'ico';
  if (header.slice(4, 8) === 'ftyp' && /^avi[fs]$/.test(header.slice(8, 12))) return 'avif';
  return null;
}

async function downloadProjectFile({ url, path }) {
  const text = textProjectFile.test(path);
  const limit = text ? maxFullSourceBytes : maxWorkspaceSourceBytes;
  const chunks = [];
  let size = 0;
  const signal = AbortSignal.timeout(20000);
  const failure = reason => new Error(path + ' 下载失败：' + reason);
  try {
    const response = await fetch(url, { signal });
    if (!response.ok || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel().catch(() => {});
      throw failure(response.ok ? '超过单文件大小限制。' : 'HTTP ' + response.status + '。');
    }
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > limit) throw failure('超过单文件大小限制。');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error.message.startsWith(path + ' 下载失败：')) throw error;
    throw failure(signal.aborted ? '连接或读取超时。' : '连接失败或响应中断，请检查素材链接。');
  }
  if (!size) throw failure('服务器返回空文件。');
  const bytes = Buffer.concat(chunks, size);
  const extension = path.split('.').at(-1).toLowerCase();
  const mime = projectFileMime(path);
  if (mime.startsWith('image/')) {
    const format = downloadedImageFormat(bytes);
    const expected = extension === 'jpeg' ? 'jpg' : extension;
    if (format !== expected) throw failure(format
      ? '图像格式是 ' + format + '，与目标扩展名 .' + extension + ' 不匹配。'
      : '响应不是有效的图片，链接可能指向网页。');
  }
  if (!text) return [path, bytes];
  let content;
  try { content = utf8.decode(bytes); } catch { throw failure('响应不是有效的 UTF-8 文本。'); }
  if (extension === 'svg' && !/^\s*(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE svg[^>]*>\s*)*<svg[\s>]/i.test(content)) {
    throw failure('响应不是 SVG 文件，链接可能指向网页。');
  }
  return [path, content];
}

async function startListening(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return "http://127.0.0.1:" + server.address().port;
}

async function inputBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBody)
      throw Object.assign(new Error("请求过大。"), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!bytes) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw Object.assign(new Error("请求体必须为 JSON。"), { statusCode: 400 });
  }
}

async function executeShell(command, cwd, env, timeoutMs = 20000) {
  const windows = process.platform === "win32";
  const options = {
    cwd,
    env,
    detached: !windows,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  };
  if (Buffer.byteLength(command) <= (windows ? 7000 : 64 * 1024)) {
    return shellResult(
      spawn(command, { ...options, shell: true }),
      windows,
      timeoutMs,
    );
  }
  // Large scripts must not be passed as a single process argument.
  const directory = await mkdtemp(
    join(env.TMPDIR ?? env.TEMP ?? tmpdir(), "builder-command-"),
  );
  try {
    const script = join(directory, windows ? "command.cmd" : "command.sh");
    await writeFile(script, command, { mode: 0o600 });
    const child = windows
      ? spawn('"' + script + '"', { ...options, shell: true })
      : spawn("/bin/sh", [script], options);
    return await shellResult(child, windows, timeoutMs);
  } finally {
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
}

function shellResult(child, windows, timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let truncated = false;
    function take(chunk) {
      const part = chunk.subarray(0, Math.max(0, 16000 - size));
      if (part.length) chunks.push(part);
      size += part.length;
      if (part.length < chunk.length) truncated = true;
    }
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timeout = setTimeout(() => {
      if (windows)
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        }).on("error", () => child.kill());
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      finish(null, "命令执行超时。", true);
    }, timeoutMs);
    let settled = false;
    let drain;
    function finish(exitCode, error, timedOut = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(drain);
      child.stdout.destroy();
      child.stderr.destroy();
      const output = Buffer.concat(chunks).toString();
      resolve({
        status: exitCode === 0 ? "passed" : "failed",
        exitCode,
        output,
        timedOut,
        ...(truncated && { truncated }),
        ...(exitCode !== 0 && {
          error: error || output.slice(0, 1200) || "命令退出码 " + exitCode,
        }),
      });
    }
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (code) => finish(code));
    // A background process may still own the pipes after its launching shell has exited.
    child.once("exit", (code) => {
      clearTimeout(timeout);
      drain = setTimeout(() => finish(code), 150);
    });
  });
}

export async function createCandidateWorkspace(
  { files = {}, database, page, reopen },
  { executablePath, persistentDirectory } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "builder-candidate-"));
  const volume = persistentDirectory ?? directory;
  const root = join(volume, "project");
  const databaseFile = join(volume, "data.sqlite");
  const initialized = join(volume, ".initialized");
  const nativeFiles = join(volume, '.native-files');
  let setup = true;
  let setupBackend = true;
  let guest, server, env;
  const errors = [];
  const api = [];
  let loaded;
  let queue = Promise.resolve();
  async function snapshotFiles() {
    const files = await publicFiles(root, { bounded: true });
    const backend = await readProjectFile(root, "server.js");
    if (backend !== null) files["server.js"] = backend;
    if (!workspaceSnapshotFits(files)) {
      throw new Error("项目源码快照超出 256 个文件或 12 MB 的限制。");
    }
    return files;
  }
  async function close() {
    if (env) await stopChromium(env.CDP).catch(() => {});
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await queue.catch(() => {});
    await guest?.stop();
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150,
    });
  }
  async function loadBackend() {
    const source = await readProjectFile(root, "server.js");
    if (source === null) throw new Error("缺少 server.js。");
    if (loaded === source) return;
    try {
      await guest.send({ type: "load", source, setup: setupBackend }, 7000);
    } catch (error) {
      error.code = "BACKEND_START_FAILED";
      throw error;
    }
    if (persistentDirectory && setupBackend)
      await writeFile(join(volume, ".backend-ready"), "");
    loaded = source;
    setupBackend = false;
  }
  async function dispatch(value) {
    const input = previewInput(value);
    const job = queue.then(async () => {
      await loadBackend();
      return guest.send({ type: "request", input });
    });
    queue = job.catch(() => {});
    const result = await job.catch((error) => {
      if (errors.length < 5)
        errors.push("Backend request failed: " + error.message.slice(0, 260));
      return {
        status: error.statusCode || 500,
        body: { error: error.message },
      };
    });
    const { status, body } = result;
    const response = Array.isArray(body)
      ? { type: "array", length: body.length }
      : body && typeof body === "object"
        ? {
            type: "object",
            keys: Object.keys(body)
              .slice(0, 12)
              .map((key) => key.slice(0, 64)),
          }
        : { type: body === null ? "null" : typeof body };
    if (api.length >= 12) api.shift();
    api.push({
      method: input.method,
      path: input.path.slice(0, 240),
      status,
      response,
    });
    return result;
  }
  async function serve(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (url.pathname === "/__request" && req.method === "POST") {
      return res.end(JSON.stringify(await dispatch(await inputBody(req))));
    }
    if (url.pathname === '/__project_file' && req.method === 'GET') {
      const name = url.searchParams.get('path');
      if (name && projectPath.test(name) && !textProjectFile.test(name)) {
        const bytes = await readProjectFile(root, name);
        if (bytes) {
          res.setHeader('Content-Type', projectFileMime(name));
          res.setHeader('X-Content-Type-Options', 'nosniff');
          return res.end(bytes);
        }
      }
      res.statusCode = 404;
      return res.end();
    }
    if (url.pathname.startsWith("/api/")) {
      const { status, body } = await dispatch({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: await inputBody(req),
      });
      res.statusCode = status;
      return res.end(JSON.stringify(body));
    }
    const name = decodeURIComponent(url.pathname.slice(1)) || "index.html";
    if (
      req.method === "GET" &&
      name.endsWith(".html") &&
      projectPath.test(name)
    ) {
      const visible = await publicFiles(root, { bounded: true });
      if (Object.hasOwn(visible, name)) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(renderDocument(visible, Boolean(persistentDirectory)));
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "候选中没有此页面。" }));
  }
  try {
    if (persistentDirectory) {
      setup = !(await lstat(initialized).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      }));
    }
    if (reopen && setup) throw new Error("找不到该任务原有的持久工作区。");
    if (setup) {
      if (persistentDirectory) {
        await rm(root, { recursive: true, force: true });
        await rm(databaseFile, { force: true });
      }
      await mkdir(root);
    }
    for (const [name, content] of Object.entries(setup ? (files ?? {}) : {})) {
      if (!projectPath.test(name) || !(typeof content === "string" || isBinaryFile(content)))
        throw new Error("候选文件格式错误。");
      await writeProjectFile(root, name, legacyBitmapBytes(name, content) ?? content);
    }
    if (persistentDirectory && (setup || !(await lstat(nativeFiles).catch(error => { if (error.code !== 'ENOENT') throw error; })))) {
      if (!setup) {
        for (const [name, bytes] of Object.entries(await publicFiles(root, { bounded: true }))) {
          if (!legacyBitmapPath.test(name) || !isBinaryFile(bytes)) continue;
          const decoded = legacyBitmapBytes(name, bytes.toString('latin1'));
          if (decoded) await writeProjectFile(root, name, decoded);
        }
      }
      await writeFile(nativeFiles, '');
    }
    if (setup && database !== undefined && database !== null) {
      if (typeof database !== "string" || database.length > 24 * 1024 * 1024)
        throw new Error("数据库快照格式或大小错误。");
      const bytes = Buffer.from(database, "base64");
      if (bytes.toString("ascii", 0, 16) !== "SQLite format 3\0")
        throw new Error("无效的 SQLite 快照。");
      await writeFile(databaseFile, bytes);
    }
    if (persistentDirectory && setup) {
      const options = {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: directory,
          GIT_CONFIG_NOSYSTEM: "1",
        },
      };
      await exec("git", ["init", "-q"], options);
      await exec("git", ["add", "--all"], options);
      await exec(
        "git",
        [
          "-c",
          "user.name=Web Agent",
          "-c",
          "user.email=agent@localhost",
          "commit",
          "-qm",
          "Starting source",
          "--allow-empty",
        ],
        options,
      );
      await writeFile(initialized, "");
    }
    if (persistentDirectory) {
      setupBackend = !(await lstat(join(volume, ".backend-ready")).catch(
        (error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        },
      ));
    }
    guest = new Guest(volume);
    if (persistentDirectory) await guest.send({ type: "ready" }, 7000);
    else if (files?.["server.js"] !== undefined) await loadBackend();
    server = createServer((req, res) =>
      serve(req, res).catch((error) => {
        res.statusCode = error.statusCode || 500;
        res.end(
          JSON.stringify({
            status: res.statusCode,
            body: { error: error.message },
          }),
        );
      }),
    );
    const url = await startListening(server);
    const portProbe = createServer();
    const cdp = await startListening(portProbe);
    await new Promise((resolve) => portProbe.close(resolve));
    env = {
      PATH: process.env.PATH ?? "",
      HOME: directory,
      TMPDIR: directory,
      ...(process.platform === "win32" && {
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        PATHEXT: process.env.PATHEXT,
        USERPROFILE: directory,
        TEMP: directory,
        TMP: directory,
      }),
      NODE_PATH: fileURLToPath(new URL("../node_modules", import.meta.url)),
      PROJECT_URL: url + "/" + (page || "index.html"),
      DATABASE: databaseFile,
      CDP: cdp,
      CHROMIUM: executablePath || chromium.executablePath(),
      BROWSER_CTL: fileURLToPath(
        new URL("./candidate-chromium.mjs", import.meta.url),
      ),
    };
    return {
      url,
      api,
      errors,
      close,
      ready: () => ({
        status: "passed",
        url: env.PROJECT_URL,
        cwd: root,
        database: databaseFile,
        cdp,
        chromium: env.CHROMIUM,
        browserControl: env.BROWSER_CTL,
      }),
      async writeFiles(next) {
        if (!next || typeof next !== "object" || Array.isArray(next))
          throw new Error("候选文件格式错误。");
        const keep = new Set();
        for (const [name, content] of Object.entries(next)) {
          if (!projectPath.test(name) || !(typeof content === "string" || isBinaryFile(content)))
            throw new Error("候选文件格式错误。");
          keep.add(name);
          await writeProjectFile(root, name, legacyBitmapBytes(name, content) ?? content);
        }
        async function prune(prefix, depth) {
          for (const entry of await readdir(join(root, prefix), {
            withFileTypes: true,
          })) {
            const name = prefix + entry.name;
            if (entry.isSymbolicLink() && projectPath.test(name))
              throw new Error("源码路径不能是符号链接。");
            if (
              entry.isDirectory() &&
              depth < 3 &&
              /^[a-z0-9_-]{1,32}$/i.test(entry.name)
            )
              await prune(name + "/", depth + 1);
            else if (
              entry.isFile() &&
              projectPath.test(name) &&
              !keep.has(name)
            )
              await rm(join(root, name));
          }
        }
        await prune("", 0);
        if (next["server.js"] !== undefined) await loadBackend();
      },
      async applySource(input) {
        validateSourceEditShape(input);
        const previous = await snapshotFiles();
        const attempts = await Promise.allSettled((input.downloads ?? []).map(downloadProjectFile));
        const errors = attempts.filter(result => result.status === "rejected");
        if (errors.length) throw new Error(errors.map(result => result.reason.message).join("\n") + "\n本批未写入。");
        const downloads = new Map(attempts.map(result => result.value));
        const diff = applySourceEdits(previous, input, downloads);
        const written = [];
        try {
          const entries = Object.entries(diff);
          // Delete first so case-only moves work on both Windows and Linux.
          for (const [name, value] of [...entries.filter(([, value]) => value === null), ...entries.filter(([, value]) => value !== null)]) {
            await writeProjectFile(root, name, value);
            written.push(name);
          }
          if (Object.hasOwn(diff, "server.js")) await loadBackend();
        } catch (error) {
          for (const name of written.reverse()) await writeProjectFile(root, name, previous[name] ?? null);
          throw error;
        }
        return { status: "passed", files: written };
      },
      async readFiles(paths) {
        if (!Array.isArray(paths) || !paths.length || paths.length > 256)
          throw new Error("请指定 1 至 256 个项目文件。");
        const changes = Object.create(null);
        let size = 0;
        for (const name of new Set(paths)) {
          const source = await readProjectFile(root, name);
          size += projectFileSize(source ?? "");
          if (size > 1024 * 1024)
            throw new Error("读取超过 1 MB，请分批保存。");
          changes[name] = source;
        }
        return { status: "passed", files: changes };
      },
      async snapshot() {
        return { status: "passed", files: await snapshotFiles() };
      },
      inspectSource(input) {
        return inspectWorkspaceSource(input, {
          readFile: (path) => readProjectFile(root, path),
          allFiles: snapshotFiles,
        });
      },
      async checkBackend(source) {
        const job = queue.then(() =>
          guest.send({ type: "check", source }, 7000),
        );
        queue = job.catch(() => {});
        try {
          await job;
          return { status: "passed" };
        } catch (error) {
          return { status: "failed", error: error.message };
        }
      },
      async databaseSnapshot() {
        const stat = await lstat(databaseFile).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (!stat || !stat.size) return { status: "passed", database: null };
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
          throw new Error("测试数据库不是有效的工作区数据库。");
        const temporary = await mkdtemp(join(directory, "sqlite-"));
        const target = join(temporary, "data.sqlite");
        let copy;
        try {
          copy = new DatabaseSync(databaseFile, {
            readOnly: true,
            timeout: 1000,
          });
          copy.prepare("VACUUM main INTO ?").run(target);
          const bytes = await readBoundedFile(target, 16 * 1024 * 1024);
          return { status: "passed", database: bytes.toString("base64") };
        } finally {
          copy?.close();
          await rm(temporary, { recursive: true, force: true });
        }
      },
      async imageFiles(paths) {
        if (!Array.isArray(paths) || !paths.length || paths.length > maxWorkspaceImagesPerCall)
          throw new Error("每次可查看 1 至 3 张项目图片。");
        const files = Object.fromEntries(await Promise.all([...new Set(paths)].map(async path => {
          if (typeof path !== 'string' || !projectFileMime(path).startsWith('image/'))
            throw new Error('请指定项目内的图片路径。');
          const bytes = await readProjectFile(root, path);
          if (!bytes) throw new Error('找不到图片 ' + path + '。');
          return [path, bytes];
        })));
        if (Object.values(files).reduce((total, value) => total + value.length, 0) > maxWorkspaceSourceBytes)
          throw new Error('本批图片超过工作区大小限制。');
        return { status: "passed", files };
      },
      async runCommand(command, timeoutMs) {
        if (typeof command !== "string" || !command.trim())
          throw new Error("请提供非空 shell 字符串。");
        const limit = persistentDirectory && Number.isInteger(timeoutMs)
          ? Math.min(Math.max(timeoutMs, 100), 60000)
          : 20000;
        return executeShell(command, root, env, limit);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
