import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { Worker } from 'node:worker_threads';
import { PublicError } from './models.mjs';
import { isBinaryFile, maxWorkspaceFileBytes, projectFileMime, projectFilePath, projectFileSize, textProjectFile } from './project-files.mjs';
import { omitEncodedImages } from './workspace-source.mjs';
import { patchWorkspaceFiles, replaceWorkspaceText } from './workspace-patch.mjs';

const string = { type: 'string' };
const line = { type: 'integer', minimum: 1 };
const file = { ...string, description: '项目根目录下的相对文件路径。' };
const readByteLimit = 192 * 1024;
const maxReadPaths = 10;
const tool = (name, description, properties, required) => ({ type: 'function', function: {
  name, description, parameters: { type: 'object', properties, required, additionalProperties: false }
} });

export const workspaceFileTools = [
  tool('glob', '按 glob 查找项目文件，并返回每个文件的字节大小。无斜杠的模式匹配任意目录下的文件名。', { pattern: string, path: string }, ['pattern']),
  tool('get_project_files', '一次返回匹配文件的目录结构、字节大小，以及文本文件行数。pattern 和 path 与 glob 相同；都不传时返回全部项目文件。先用它掌握项目，再尽量用一次 apply_patch 完成修改。',
    { pattern: string, path: string }, []),
  tool('grep', '按正则搜索项目源码，返回文件、行号和命中行。path 可为文件或目录，include 可为文件 glob。',
    { pattern: string, path: string, include: string }, ['pattern']),
  tool('read', `默认读完整文件，单文件用 {"file_path":"app.css"}，相关文件可用 {"paths":["app.css","app.js"]} 一起读，每次最多 ${maxReadPaths} 个。每文件每次最多 192 KiB。需要后文时直接用返回的 nextRead。只有需要指定行范围时才传 offset 或 limit，批量时范围分别应用到每个文件。`, {
    paths: { type: 'array', items: file, minItems: 1, maxItems: maxReadPaths },
    file_path: file,
    offset: { ...line, description: '起始行号，从 1 开始。首次读取通常省略，续读用 nextRead 里的值。' },
    limit: { ...line, description: '只在需要限定行数时填写。默认省略，一次读到文件末尾或字节上限。' }
  }, []),
  tool('edit', '替换现有文本文件中的原文。默认要求 old_string 唯一；replace_all 为 true 时替换所有匹配。删除片段用空 new_string。',
    { file_path: file, old_string: { ...string, minLength: 1 }, new_string: string, replace_all: { type: 'boolean' } },
    ['file_path', 'old_string', 'new_string']),
  tool('write', '新建或完整覆盖一个 UTF-8 文本文件。覆盖直接生效，后续局部修改用 edit 或 apply_patch。', { file_path: file, content: string }, ['file_path', 'content']),
  tool('apply_patch', '原子应用 DSH 格式的多文件补丁。使用 *** Begin Patch 和 *** End Patch。Add File 用于创建，Update File 用于局部修改，Delete File 会删除文件。更新用 @@ 或 @@ 定位文本分隔段落，行首空格表示上下文，+ 新增，- 删除。可用 *** Move to: path 移动文本文件。',
    { input: string }, ['input'])
];

const schemas = new Map(workspaceFileTools.map(({ function: fn }) => [fn.name, fn.parameters]));
const directory = /^(?:[a-z0-9_-]{1,32}\/){0,2}[a-z0-9_-]{1,32}$/i;
const bad = message => { throw new PublicError(422, message); };

function normalizeRead(args) {
  const fields = schemas.get('read').properties;
  const unknown = Object.keys(args).find(key => key !== 'path' && !Object.hasOwn(fields, key));
  if (unknown) bad('read 的 ' + unknown + ' 字段无效。可用 file_path、paths、offset 和 limit。');

  const inputs = [args.paths, args.file_path, args.path].filter(value => value != null);
  const paths = [...new Set(inputs.flat().map(path => {
    if (typeof path !== 'string') bad('read 需要项目内相对文件路径。');
    const normalized = path.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '');
    if (!projectFilePath.test(normalized)) bad('read 需要项目内相对文件路径，例如 css/app.css。');
    return normalized;
  }))];
  if (!paths.length || paths.length > maxReadPaths) bad(`read 需要 1 至 ${maxReadPaths} 个项目内相对文件路径。`);

  const range = {};
  for (const key of ['offset', 'limit']) {
    const raw = args[key];
    if (raw == null) continue;
    const value = typeof raw === 'string' && /^\d+$/u.test(raw.trim()) ? Number(raw) : raw;
    if (!Number.isSafeInteger(value) || value < 1) bad(`read 的 ${key} 必须是正整数。`);
    range[key] = value;
  }
  return args.paths != null || paths.length > 1 ? { paths, ...range } : { file_path: paths[0], ...range };
}

export function validateWorkspaceFileCall(name, args) {
  const schema = schemas.get(name);
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) bad('文件工具参数必须是 JSON 对象。');
  if (name === 'read') return normalizeRead(args);
  for (const key of schema.required) if (!Object.hasOwn(args, key)) bad(`${name} 缺少 ${key}。`);
  for (const [key, value] of Object.entries(args)) {
    const type = Object.hasOwn(schema.properties, key) && schema.properties[key].type;
    const valid = type === 'integer' ? Number.isSafeInteger(value) && value >= 1
      : type === 'array' ? Array.isArray(value) : type === typeof value;
    if (!valid) bad(`${name} 的 ${key} 字段无效。`);
  }
  if (args.file_path !== undefined && !projectFilePath.test(args.file_path)) bad('file_path 必须是有效的项目内相对文件路径。');
  if (args.path !== undefined && !['.', './'].includes(args.path)) {
    const scoped = args.path.replace(/\/$/, '');
    if (!directory.test(scoped) && !projectFilePath.test(scoped)) bad('path 必须是项目内相对文件或目录。');
  }
  for (const key of ['pattern', 'include']) if (args[key] !== undefined && (!args[key].trim() || args[key].length > 512)) bad(`${key} 需要 1 至 512 个字符。`);
  if (args.old_string === '') bad('old_string 不能为空。');
}

function globMatches(relative, pattern) {
  return posix.matchesGlob(pattern.includes('/') ? relative : posix.basename(relative), pattern);
}

export function selectWorkspacePaths(paths, path, pattern) {
  const scope = path && !['.', './'].includes(path) ? path.replace(/\/$/, '') : '';
  if (scope && !paths.includes(scope) && !paths.some(name => name.startsWith(scope + '/'))) bad(`未找到项目路径 ${scope}。`);
  return paths.filter(name => !scope || name === scope || name.startsWith(scope + '/'))
    .filter(name => !pattern || globMatches(scope && name !== scope ? name.slice(scope.length + 1) : name, pattern));
}

const kb = 1024;
const mb = kb * 1024;
const gb = mb * 1024;

function formatSize(bytes) {
  const trim = value => {
    const text = value.toFixed(1);
    return text.endsWith('.0') ? text.slice(0, -2) : text;
  };
  if (bytes < kb) return bytes + ' B';
  if (bytes < mb) return trim(bytes / kb) + ' KB';
  if (bytes < gb) return trim(bytes / mb) + ' MB';
  return trim(bytes / gb) + ' GB';
}

export function textLineCount(source) {
  return source ? source.replace(/\r?\n$/, '').split('\n').length : 0;
}

function fileLabel(file) {
  const size = formatSize(file.bytes);
  return file.lines === undefined ? size : file.lines + ' 行, ' + size;
}

// 目录在前、文件在后，和源码面板的树一致。
function renderProjectTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push(file);
  }
  const lines = [];
  const walk = (node, depth) => {
    const indent = '  '.repeat(depth);
    for (const [name, child] of [...node.dirs.entries()].sort((left, right) => left[0].localeCompare(right[0], 'zh'))) {
      lines.push(indent + name + '/');
      walk(child, depth + 1);
    }
    for (const file of [...node.files].sort((left, right) => left.path.localeCompare(right.path, 'zh'))) {
      lines.push(indent + file.path.split('/').at(-1) + '  ' + fileLabel(file));
    }
  };
  walk(root, 0);
  return lines.join('\n');
}

export async function measureWorkspaceFiles(paths, args, readFile, { withLines = false, limit = Infinity } = {}) {
  const matches = selectWorkspacePaths(paths, args.path, args.pattern);
  const files = [];
  const sizes = new Map();
  for (const path of matches.slice(0, limit)) {
    const source = await readFile(path);
    if (source == null) continue;
    const bytes = projectFileSize(source);
    sizes.set(path, bytes);
    if (withLines) {
      files.push(typeof source === 'string' && textProjectFile.test(path)
        ? { path, bytes, lines: textLineCount(source) } : { path, bytes });
    }
  }
  return { matches, sizes, files };
}

export function globWorkspaceFiles(paths, args, sizes = new Map()) {
  const matches = selectWorkspacePaths(paths, args.path, args.pattern);
  const files = matches.slice(0, 100).flatMap(path => sizes.has(path) ? [{ path, bytes: sizes.get(path) }] : []);
  return { status: 'passed', files, total: matches.length, ...(matches.length > 100 && { truncated: true }) };
}

export function describeProjectFiles(files) {
  return { status: 'passed', total: files.length, tree: renderProjectTree(files) };
}

export async function grepWorkspaceFiles(paths, readFile, args) {
  const candidates = selectWorkspacePaths(paths, args.path, args.include).filter(name => textProjectFile.test(name));
  const sources = [];
  let bytes = 0;
  for (const path of candidates) {
    const source = await readFile(path);
    if (typeof source !== 'string') continue;
    bytes += Buffer.byteLength(source);
    if (bytes > maxWorkspaceFileBytes) bad('grep 搜索范围超过工作区大小限制，请缩小目录。');
    sources.push([path, source]);
  }
  const worker = new Worker(new URL('./workspace-grep.mjs', import.meta.url), {
    workerData: { sources, pattern: args.pattern }, execArgv: []
  });
  let timer;
  try {
    const result = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('grep 搜索未完成。')));
      timer = setTimeout(() => reject(new Error('grep 搜索超时，请缩小目录或简化正则。')), 2000);
    });
    if (result.error) bad(result.error);
    return { status: 'passed', ...result, matches: result.matches.map(match => ({ ...match, text: omitEncodedImages(match.text) })) };
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

export function readWorkspaceFile(source, { file_path: path, offset = 1, limit = Infinity }) {
  if (source == null) bad(`未找到文件 ${path}。`);
  if (isBinaryFile(source)) {
    const mime = projectFileMime(path);
    return { status: 'passed', files: [{ path, kind: mime.startsWith('image/') ? 'image' : 'binary', mime, size: source.length, snippets: [] }] };
  }
  const lines = source ? source.replace(/\r?\n$/, '').split('\n') : [];
  if (offset > Math.max(1, lines.length)) bad(`${path} 共 ${lines.length} 行，offset ${offset} 超出范围。`);
  const end = offset - 1 + Math.min(limit, lines.length - offset + 1);
  const content = [];
  let bytes = 0;
  let partialLine = false;
  for (let i = offset - 1; i < end; i++) {
    const text = lines[i];
    const length = Buffer.byteLength(text) + 1;
    if (bytes + length > readByteLimit) {
      if (!content.length) {
        content.push(text.slice(0, 24000));
        partialLine = true;
      }
      break;
    }
    content.push(text);
    bytes += length;
  }
  const endLine = offset + content.length - 1;
  const complete = offset === 1 && endLine === lines.length && !partialLine;
  const nextOffset = endLine < lines.length ? endLine + 1 : undefined;
  return { status: 'passed', files: [{ path, totalLines: lines.length,
    revision: createHash('sha256').update(source).digest('hex'), ...(complete && { complete }),
    snippets: [{ startLine: offset, endLine, content: omitEncodedImages(complete ? source : content.join('\n').replace(/\r$/, '')),
      ...(partialLine && { partialLine }) }]
  }], ...(nextOffset && { nextOffset, nextRead: { file_path: path, offset: nextOffset } }),
    ...(partialLine && { truncated: true }) };
}

export async function readWorkspaceFiles(paths, readFile, range) {
  const files = [];
  const issues = [];
  for (const path of paths) {
    try {
      const { files: [file], nextOffset, nextRead, truncated } = readWorkspaceFile(await readFile(path), { ...range, file_path: path });
      files.push({ ...file, ...(nextOffset && { nextOffset, nextRead }), ...(truncated && { truncated }) });
    } catch (error) {
      issues.push({ path, error: error instanceof Error ? error.message : '读取未完成。' });
    }
  }
  if (!files.length) return { status: 'failed', error: issues.length === 1 ? issues[0].error : '本批文件均未读取成功。', issues };
  return { status: 'passed', files, ...(issues.length && { issues }) };
}

export function workspaceFileChanges(name, args, files) {
  if (name === 'apply_patch') return patchWorkspaceFiles(args.input, files);
  const path = args.file_path;
  if (!textProjectFile.test(path)) bad('edit 和 write 只支持项目文本文件。');
  return { [path]: name === 'write' ? args.content : replaceWorkspaceText(path, files[path], args) };
}
