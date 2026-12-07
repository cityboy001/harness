import { createHash } from 'node:crypto';
import { PublicError } from './models.mjs';
import { isBinaryFile, legacyBitmapBytes, legacyBitmapPath, maxTextFileBytes, maxWorkspaceFileBytes, maxWorkspaceFiles,
  maxWorkspaceImagesPerCall, projectFileMime, projectFilePath, projectFileSize, sameProjectFile, textProjectFile, workspaceSnapshotFits } from './project-files.mjs';

export const webSourcePath = projectFilePath;
export const maxWorkspaceSourceFiles = maxWorkspaceFiles;
export const maxFullSourceBytes = maxTextFileBytes;
export const maxWorkspaceSourceBytes = maxWorkspaceFileBytes;
const sourceReadBudget = 48 * 1024;
const sourceReplyBudget = 128 * 1024;
const sourcePageLines = 400;
const maxSourceSearchTerms = 20;
export function workspaceSourceDigest(files) {
  const entries = Object.entries(files ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(entries.map(([path, content]) => isBinaryFile(content)
    ? [path, { bytes: createHash('sha256').update(content).digest('hex') }] : [path, content]))).digest('hex');
}

const maxMatchesPerTerm = 10;
const path = { type: 'string', description: '项目根目录下的相对文件路径，例如 css/app.css、images/bg.jpg 或 docs/guide.pdf。' };
const line = { type: 'integer', minimum: 1 };

export const sourceSearchExample = JSON.stringify({ search: { terms: ['.grid{'], paths: ['app.css'], contextLines: 1 } });

const readProperties = {
  paths: { type: 'array', minItems: 1, maxItems: maxWorkspaceSourceFiles, items: path, description: '批量读取指定文件。小文件可返回全文，长文件返回一页及继续读取的位置。' },
  search: {
    type: 'object', additionalProperties: false, required: ['terms'],
    description: '在 search 内填写 terms、可选的 paths 和 contextLines。',
    properties: {
      terms: { type: 'array', minItems: 1, maxItems: maxSourceSearchTerms, items: { type: 'string', minLength: 1, maxLength: 120 },
        description: `可传 1 至 ${maxSourceSearchTerms} 个区分大小写的字面关键词。每个关键词最多返回 10 个匹配位置。` },
      paths: { type: 'array', minItems: 1, maxItems: 12, items: path, description: '省略时查整个项目。' },
      contextLines: { type: 'integer', minimum: 0, maximum: 8, description: '命中行前后的行数，默认 2。设为 0 时只返回匹配位置。' }
    }
  },
  refresh: { type: 'boolean', description: '设为 true 可重新检查磁盘上的文件版本。' },
  reads: {
    type: 'array', minItems: 1, maxItems: maxWorkspaceSourceFiles,
    items: { type: 'object', additionalProperties: false, required: ['path'],
      properties: { path, startLine: { ...line, description: '含起始行，省略时从第 1 行开始。' },
        endLine: { ...line, description: '含结束行。省略时读取一页。' },
        startColumn: { ...line, description: '从超长单行的该列继续，使用回包 nextReads 中的位置。' } } }
  }
};

const editPath = { ...path, description: path.description + ' 局部替换用于文本。' };
export const imageSourcePath = /\.(?:svg|avif|bmp|ico|png|jpe?g|webp|gif)$/i;

export function omitEncodedImages(text) {
  return text.replace(/data:image\/[\w.+-]+(?:;[\w=.-]+)*;base64,[A-Za-z0-9+/=]+|(?:\/9j\/|iVBORw0KGgo|UklGR|R0lGOD)[A-Za-z0-9+/=]{100,}/g,
    '[图片内容已省略]');
}
const replaceImageExample = '{"changes":{"images/new-bg.svg":`<svg xmlns="http://www.w3.org/2000/svg">\n<rect width="32" height="32"/>\n</svg>`},"edits":[{"path":"index.html","before":`src="images/old-bg.svg"`,"after":`src="images/new-bg.svg"`}]}';
const quotedEditExample = JSON.stringify({ edits: [{
  path: 'index.html', before: '<button id="save">保存</button>', after: '<button id="save">保存备忘录</button>'
}] });
const multilineEditExample = '{"edits":[{"path":"index.html","before":`<h1>旧标题</h1>\n<p>旧说明</p>`,"after":`<h1>新标题</h1>\n<p>新说明</p>`}]}';
const batchEditFormat = '同一需求中已经确定的修改合在一次调用。edits 没有固定条数上限。一个文件有多个替换点时，每处写一条并重复同一个 path；可以交错写多个文件的替换。数组按顺序应用，before 必须在该步的文件内容中唯一匹配。互相影响的修改优先合成一条，或让后续 before 匹配前一条替换后的正文。';
const removeFileExample = JSON.stringify({ changes: { 'images/old-bg.svg': null } });
const candidateExample = JSON.stringify({ operation: 'write',
  downloads: [{ url: 'https://example.com/pink.webp', path: 'images/candidate.webp' }],
  view: ['images/candidate.webp'] });
const commitImageExample = JSON.stringify({ operation: 'write',
  transfers: [{ from: 'images/candidate.webp', to: 'images/bg.webp', move: true }],
  changes: { 'images/rejected.webp': null },
  edits: [{ path: 'index.html', before: 'src="images/old.webp"', after: 'src="images/bg.webp"' }] });
const changesFormat = 'changes 是 JSON 对象，键是项目相对路径，值是完整文件内容。删除文件用 null，例如 ' + removeFileExample + '。';
const jsonSourceText = '标准 JSON 字符串内，源码双引号写成 ' + JSON.stringify('"').slice(1, -1)
  + '，源码反斜杠写成 ' + JSON.stringify('\\').slice(1, -1)
  + '，真实换行写成 ' + JSON.stringify('\n').slice(1, -1) + '。每个值只转义一次。';
export const sourceEditRetryHint = '短片段用标准 JSON。' + jsonSourceText + '示例 ' + quotedEditExample + '。';
export const sourceEditExampleText = sourceEditRetryHint
  + '长段正文可用成对反引号包住 before、after 或 changes 的文件内容。反引号外不加双引号，正文里的引号、反斜杠、真实换行都照原文写。示例 ' + multilineEditExample
  + '。正文含反引号时，两端使用比正文中任意连续反引号更长的反引号。空正文或以反引号开头、结尾的正文使用标准 JSON 字符串。路径和键用双引号。'
  + batchEditFormat
  + '写入素材并更新引用示例：' + replaceImageExample + '。'
  + changesFormat + '用 downloads 下载到项目路径，或用 Shell 直接生成文件。transfers 可原样复制或移动；HTML/CSS 中用相对路径引用。';

export function parseSourceEditArguments(raw) {
  function parse(text) {
    try { return JSON.parse(text); } catch (error) {
      const trailing = /^Unexpected non-whitespace character after JSON at position (\d+)/.exec(error.message);
      if (trailing && /^[}\]]+\s*$/.test(text.slice(Number(trailing[1])))) {
        throw new PublicError(422, '外层对象已经结束，末尾还有多余的 } 或 ]。请删除多余的结束括号后重试。');
      }
      const position = /at position (\d+)/.exec(error.message)?.[1];
      if (position && /^\s*-\s*\d/.test(text.slice(Number(position)))) {
        throw new PublicError(422, '字符串值后出现减法表达式。before 和 after 必须分别是纯文本字符串，写完值后用逗号或结束括号。');
      }
      throw new PublicError(422, '请检查外层对象的括号、逗号以及字段名的双引号。');
    }
  }
  if (!raw.includes('`')) return parse(raw);
  try { return JSON.parse(raw); } catch { /* The arguments may contain raw backtick values. */ }
  // Skip JSON strings and copy each backtick-delimited body without interpreting it.
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|`+/g;
  const backticks = /`+/g;
  const parts = [];
  let offset = 0;
  for (let token; (token = tokens.exec(raw));) {
    if (token[0][0] !== '`') continue;
    let previous = token.index - 1;
    while (previous >= 0 && /\s/.test(raw[previous])) previous--;
    if (raw[previous] !== ':') throw new PublicError(422, '反引号正文只能出现在冒号后的值位置。');
    const start = tokens.lastIndex;
    backticks.lastIndex = start;
    let closing;
    while ((closing = backticks.exec(raw)) && closing[0].length < token[0].length) {}
    if (!closing || closing[0] !== token[0]) throw new PublicError(422, '正文两端的反引号未成对。');
    if (/^\s*"/.test(raw.slice(backticks.lastIndex))) {
      throw new PublicError(422, '反引号结束后多了一个双引号。请删掉双引号，或改用完整的标准 JSON 字符串。');
    }
    parts.push(raw.slice(offset, token.index), JSON.stringify(raw.slice(start, closing.index)));
    offset = tokens.lastIndex = backticks.lastIndex;
  }
  parts.push(raw.slice(offset));
  return parse(parts.join(''));
}

const writeProperties = {
  edits: {
    type: 'array', minItems: 1,
    description: batchEditFormat,
    items: {
      type: 'object', additionalProperties: false, required: ['path', 'before', 'after'],
      properties: {
        path: editPath,
        before: { type: 'string', minLength: 1, description: '从 path 对应的最新源码复制唯一原文。' + jsonSourceText },
        after: { type: 'string', description: '替换后的正文。用空字符串删除这段原文。' + jsonSourceText }
      }
    }
  },
  changes: {
    type: 'object', minProperties: 1,
    additionalProperties: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    description: changesFormat + '可以和 edits 一起提交，例如 ' + replaceImageExample,
  }
};
const imagePaths = { type: 'array', minItems: 1, maxItems: maxWorkspaceImagesPerCall, items: path };

export const workspaceFilesTool = {
  type: 'function',
  function: {
    name: 'workspace_files',
    description: '操作项目工作区的文本和二进制文件。read 无参数时列文件信息，search 定位，reads 读指定行，paths 批量读小文件。例如 ' + sourceSearchExample +
      '。用 read 查询源码，优先一次查多个文件或关键词。view 按项目路径看图。write 可同时新增、修改、移动、删除不同文件，并用 read 查询或 view 看写入后的文件。删除用 changes 中的 null。' +
      '先下载到候选路径并看图：' + candidateExample + '。选定后原子更新引用并清理：' + commitImageExample +
      '。transfers 可直接覆盖已有目标，每个目标只能写一次，不要先用 changes 删除它。原样移动保持扩展名类型。edits 可对同一文件顺序提交多条。读写示例：{"operation":"write","changes":{"notes.txt":"新内容","unused.svg":null},"read":{"paths":["index.html","notes.txt"]}}。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['read', 'write', 'view'] },
        ...readProperties,
        ...writeProperties,
        read: { type: 'object', additionalProperties: false, properties: readProperties,
          description: 'write 成功后查询。使用与独立 read 相同的 paths、reads、search；优先指定所需文件。' },
        view: { ...imagePaths, description: 'write 成功后看 1 至 3 张图。下载候选时填入它们的路径，一次取得图片内容。' },
        downloads: { type: 'array', minItems: 1, maxItems: 3,
          description: '从任务容器下载文件并原样写到项目路径。可和 edits 一起更新引用，例如 [{"url":"https://example.com/background.jpg","path":"images/bg.jpg"}]。',
          items: { type: 'object', additionalProperties: false, required: ['url', 'path'],
            properties: { url: { type: 'string', description: '实际文件的 HTTP 或 HTTPS 地址。' }, path } } },
        transfers: { type: 'array', minItems: 1, maxItems: maxWorkspaceSourceFiles,
          description: '复制或移动实际文件。例 [{"from":"images/candidate.jpg","to":"images/background.jpg","move":true}]。move 为 false 时保留原文件。',
          items: { type: 'object', additionalProperties: false, required: ['from', 'to', 'move'],
            properties: { from: path, to: path, move: { type: 'boolean' } } } },
      },
    },
  },
};

export function workspaceFileRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PublicError(422, 'workspace_files 参数必须是对象。');
  const { operation, ...options } = input;
  if (operation === 'read') validateSourceInspection(options);
  else if (operation === 'write') {
    const { read, view, ...write } = options;
    validateSourceEditShape(write);
    if (read !== undefined) validateSourceInspection(read);
    if (view !== undefined && !validImagePaths(view)) throw new PublicError(422, 'write.view 需要 1 至 3 个不同的项目图片路径。');
    return { operation, options: write, read, view };
  }
  else if (operation !== 'view' || Object.keys(options).length !== 1 || !Array.isArray(options.paths) ||
      !validImagePaths(options.paths)) {
    throw new PublicError(422, 'workspace_files 使用 read、write 或 view；view 需要 1 至 3 个项目图片路径。');
  }
  return { operation, options };
}

const validPath = value => typeof value === 'string' && webSourcePath.test(value);
const validImagePaths = paths => Array.isArray(paths) && paths.length >= 1 && paths.length <= maxWorkspaceImagesPerCall &&
  new Set(paths).size === paths.length && paths.every(name => validPath(name) && imageSourcePath.test(name));
const validLine = value => Number.isSafeInteger(value) && value >= 1;
const hasOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

export function validateSourceInspection(input) {
  const bad = message => { throw new PublicError(422, message); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('文件读取参数必须是对象。');
  const { search, paths, reads, readings, refresh, contextLines: topLevelContextLines } = input;
  const unknown = Object.keys(input).find(key => !['search', 'paths', 'reads', 'readings', 'refresh', 'contextLines'].includes(key));
  if (unknown) bad('文件读取不支持字段 ' + JSON.stringify(unknown.slice(0, 60)) + '。全文用 paths，区间用 reads，关键词用 search。');
  if (topLevelContextLines !== undefined && search === undefined) {
    bad('contextLines 用于关键词搜索。请放进 search，并提供 search.terms，例如 ' + sourceSearchExample + '。');
  }
  if (reads !== undefined && readings !== undefined) bad('readings 是 reads 的别名，只需保留 reads。');
  const sections = reads === undefined ? readings : reads;
  if (refresh !== undefined && typeof refresh !== 'boolean') bad('refresh 需要布尔值。');
  if (paths !== undefined && (!Array.isArray(paths) || !paths.length || paths.length > maxWorkspaceSourceFiles || !paths.every(validPath))) {
    bad('paths 需要项目内的源码路径，每次最多 ' + maxWorkspaceSourceFiles + ' 个。');
  }
  let contextLines;
  if (search !== undefined) {
    if (!hasOnly(search, ['terms', 'paths', 'contextLines']) || !Array.isArray(search.terms) ||
        !search.terms.length || search.terms.length > maxSourceSearchTerms || search.terms.some(term =>
          typeof term !== 'string' || !term.trim() || term.length > 120 || /[\r\n]/.test(term))) {
      bad(`search.terms 需要 1 至 ${maxSourceSearchTerms} 个非空的单行关键词，每个最多 120 字符。`);
    }
    if (search.paths !== undefined && (!Array.isArray(search.paths) || !search.paths.length ||
        search.paths.length > 12 || !search.paths.every(validPath))) bad('search.paths 需要 1 至 12 个项目内的源码路径。');
    if (topLevelContextLines !== undefined && search.contextLines !== undefined && topLevelContextLines !== search.contextLines) {
      bad('两处 contextLines 的值不一致，请在 search.contextLines 保留所需行数。');
    }
    contextLines = search.contextLines === undefined ? topLevelContextLines : search.contextLines;
    if (contextLines !== undefined && (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > 8)) {
      bad('search.contextLines 需要 0 至 8 的整数。');
    }
  }
  if (sections !== undefined && (!Array.isArray(sections) || !sections.length || sections.length > maxWorkspaceSourceFiles || sections.some(read =>
    !hasOnly(read, ['path', 'startLine', 'endLine', 'startColumn']) || !validPath(read.path) ||
    (read.startLine !== undefined && !validLine(read.startLine)) ||
    (read.startColumn !== undefined && !validLine(read.startColumn)) ||
    (read.endLine !== undefined && (!validLine(read.endLine) || read.endLine < (read.startLine ?? 1)))))) {
    bad('reads 需要项目内路径和有效的行号区间，结束行须大于或等于起始行。');
  }
  return {
    all: search === undefined && paths === undefined && sections === undefined,
    ...(search && { search: { terms: [...new Set(search.terms)], contextLines: contextLines ?? 2,
      ...(search.paths && { paths: [...new Set(search.paths)] }) } }),
    reads: [...(paths ?? []).map(path => ({ path })), ...(sections ?? [])]
  };
}

export function mergeLineRanges(ranges) {
  const merged = [];
  for (const range of [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)) {
    const previous = merged.at(-1);
    if (previous && range.startLine <= previous.endLine + 1) previous.endLine = Math.max(previous.endLine, range.endLine);
    else merged.push({ startLine: range.startLine, endLine: range.endLine });
  }
  return merged;
}

export function validateSourceEditShape(input) {
  const bad = message => { throw new PublicError(422, message); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('文件写入参数必须是对象。');
  const unknown = Object.keys(input).find(key => !['edits', 'changes', 'transfers', 'downloads'].includes(key));
  if (unknown) bad('文件写入不支持字段 ' + JSON.stringify(unknown.slice(0, 60)) + '。');
  const { edits, changes: replacements, transfers, downloads } = input;
  if (edits === undefined && replacements === undefined && transfers === undefined && downloads === undefined) bad('请提供 edits、changes、transfers 或 downloads。');
  if (replacements !== undefined && (replacements === null || typeof replacements !== 'object' || Array.isArray(replacements))) {
    bad(changesFormat + '写入并更新引用示例 ' + replaceImageExample + '。');
  }
  if (edits !== undefined && (!Array.isArray(edits) || !edits.length)) bad('edits 必须是包含至少一条局部替换的数组。');
  if (transfers !== undefined && (!Array.isArray(transfers) || !transfers.length || transfers.length > maxWorkspaceSourceFiles ||
      transfers.some(item => !hasOnly(item, ['from', 'to', 'move']) || !validPath(item.from) || !validPath(item.to) ||
        item.from === item.to || typeof item.move !== 'boolean'))) bad('transfers 需要不同的项目相对路径 from、to 和布尔值 move。');
  if (downloads !== undefined) {
    if (!Array.isArray(downloads) || !downloads.length || downloads.length > 3 ||
        downloads.some(item => !hasOnly(item, ['url', 'path']) || !validPath(item.path) || !downloadUrl(item.url))) {
      bad('downloads 需要 1 至 3 个实际文件网址和对应的项目路径。');
    }
  }
  const writers = new Map(Object.keys(replacements ?? {}).map(path => [path, 'changes']));
  function claim(path, operation) {
    if (writers.has(path)) bad('文件路径冲突：' + path + ' 同时被 ' + writers.get(path) + ' 和 ' + operation +
      ' 写入。本批未写入。移动或下载可直接覆盖旧目标，目标只提交一次。');
    writers.set(path, operation);
  }
  for (const { path } of downloads ?? []) claim(path, 'downloads');
  for (const { from, to, move } of transfers ?? []) {
    claim(to, 'transfers（来自 ' + from + '）');
    if (move) claim(from, 'transfers（移出到 ' + to + '）');
  }
  for (const { from } of transfers ?? []) {
    if (Object.hasOwn(replacements ?? {}, from) || downloads?.some(item => item.path === from) ||
        transfers.some(item => item.to === from)) {
      bad('文件路径冲突：传送源 ' + from + ' 同时是本批写入目标。请使用写入前就存在的源文件。本批未写入。');
    }
  }
}

function downloadUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

export function applySourceEdits(files, input, downloaded = new Map()) {
  validateSourceEditShape(input);
  const bad = message => { throw new PublicError(422, message); };
  const { edits, changes: replacements, transfers, downloads } = input;
  const changes = Object.assign(Object.create(null), replacements);
  for (const [name, value] of Object.entries(changes)) {
    if (!validPath(name)) bad('不支持的文件路径 ' + JSON.stringify(name.slice(0, 96)) + '。代码用 .html、.css、.js、.json，图片用 .svg、.png、.jpg、.jpeg、.webp、.gif。');
    if (value !== null && (typeof value !== 'string' || !textProjectFile.test(name))) {
      bad('changes 只写入文本。二进制文件 ' + name + ' 可用 downloads、Shell 或 transfers 写入；删除使用 null。');
    }
  }
  for (const { path } of downloads ?? []) {
    if (!downloaded.has(path)) bad('尚未下载文件 ' + path + '。');
    changes[path] = downloaded.get(path);
  }
  for (const { from, to, move } of transfers ?? []) {
    if (!Object.hasOwn(files, from)) bad('传送源不存在：' + from + '（目标 ' + to + '）。本批未写入。');
    if (textProjectFile.test(from) !== textProjectFile.test(to)) bad('复制和移动保留文件原始类型：' + from + ' → ' + to + '。');
    if (isBinaryFile(files[from]) && projectFileMime(from) !== projectFileMime(to)) {
      bad('文件类型冲突：' + from + ' → ' + to + '。复制和移动保留原始字节，请使用匹配的目标扩展名。本批未写入。');
    }
    changes[to] = files[from];
    if (move) changes[from] = null;
  }
  for (const [index, edit] of (edits ?? []).entries()) {
    const { path: name, before, after } = edit ?? {};
    const label = '第 ' + (index + 1) + ' 条局部替换';
    if (!validPath(name)) bad(label + '的文件路径缺失或格式不支持。代码用 .html、.css、.js、.json，图片用 .svg、.png、.jpg、.jpeg、.webp、.gif。');
    const location = label + '涉及文件 ' + name;
    if (!hasOnly(edit, ['path', 'before', 'after'])) bad(location + '，每条替换只接受 path、before 和 after。');
    const source = Object.hasOwn(changes, name) ? changes[name] : files?.[name];
    if (typeof source !== 'string') bad(location + '，该文件不是可编辑的文本或不存在。新建文本文件请用 changes。');
    if (typeof before !== 'string' || !before) bad(location + '，原文 before 必须是非空字符串。');
    if (typeof after !== 'string') bad(location + '，替换内容 after 必须是字符串。');
    const start = source.indexOf(before);
    if (start < 0 || start !== source.lastIndexOf(before)) {
      if (start < 0 && before.includes('\\n') && source.includes(before.replaceAll('\\n', '\n'))) {
        bad(location + '，before 中有字面 \\n，文件里对应位置是真实换行。请在反引号里直接另起一行后重试。');
      }
      const matchingPaths = start < 0 ? [...new Set([...Object.keys(files), ...Object.keys(changes)])]
        .filter(path => {
          const content = Object.hasOwn(changes, path) ? changes[path] : files[path];
          return path !== name && typeof content === 'string' && content.includes(before);
        }).slice(0, 3) : [];
      const hint = matchingPaths.length ? '这段原文出现在 ' + matchingPaths.join('、') + '。请核对 path。'
        : '请使用 workspace_files 的 read 和 search 查找当前原文，再从目标文件复制唯一片段。';
      bad(location + (start < 0 ? '，找不到这段原文。' : '，这段原文出现多次。') + 'before 需要唯一匹配。' + hint + '本批替换尚未写入。');
    }
    changes[name] = source.slice(0, start) + after + source.slice(start + before.length);
  }
  const diff = Object.create(null);
  for (const [name, value] of Object.entries(changes)) {
    const current = Object.hasOwn(files, name) ? files[name] : undefined;
    if (typeof value === 'string') {
      if (/\.svg$/i.test(name) && !/<svg[\s>]/i.test(value)) bad('文件 ' + name + ' 必须是包含 svg 标签的 SVG 文本。');
      if (Buffer.byteLength(value) > maxFullSourceBytes) bad('文件 ' + name + ' 超过 3MB，不能写入。');
    }
    if ((name === 'index.html' || name === 'server.js') && (typeof value !== 'string' || !value.trim())) bad('不能删除或清空 ' + name + '。');
    if (sameProjectFile(value, current) || (value === null && current === undefined)) continue;
    diff[name] = value;
  }
  if (!Object.keys(diff).length) {
    const submittedFiles = replacements === undefined ? 0 : Object.keys(replacements).length;
    if (submittedFiles || edits?.length || transfers?.length || downloads?.length) return diff;
    bad('changes 是空对象，没有文件可写。键必须是文件路径，值必须是完整内容；局部修改用 edits。' + sourceEditExampleText);
  }
  const next = new Map(Object.entries(files));
  for (const [name, content] of Object.entries(diff)) {
    if (content === null) next.delete(name);
    else next.set(name, content);
  }
  const canonical = new Map();
  for (const name of next.keys()) {
    const key = name.toLowerCase();
    if (canonical.has(key)) bad('文件路径冲突：' + canonical.get(key) + ' 和 ' + name + ' 仅大小写不同。本批未写入。');
    canonical.set(key, name);
  }
  if (!workspaceSnapshotFits(Object.fromEntries(next))) {
    bad('提交后会超过项目文件数量或大小上限。');
  }
  return diff;
}

function readSourcePage(lines, { startLine, endLine, startColumn = 1 }, budget) {
  const page = [];
  const lastLine = Math.min(endLine, startColumn > 1 ? startLine : startLine + sourcePageLines - 1);
  let line = startLine;
  let column = startColumn;
  for (; line <= lastLine; line++, column = 1) {
    const text = omitEncodedImages(lines[line - 1]).slice(column - 1);
    const delimiterBytes = page.length ? 2 : 0;
    const bytes = Buffer.byteLength(JSON.stringify(text)) - 2;
    if (bytes + delimiterBytes > budget) {
      if (!page.length && budget > 0) {
        let end = 0;
        for (const character of text) {
          const size = Buffer.byteLength(JSON.stringify(character)) - 2;
          if (size > budget) break;
          budget -= size;
          end += character.length;
        }
        if (end) {
          page.push(text.slice(0, end));
          column += end;
        }
      }
      break;
    }
    budget -= bytes + delimiterBytes;
    page.push(text);
  }
  const partialLine = startColumn > 1 || column > 1 && line === startLine;
  return { budget,
    ...(page.length && { snippet: { startLine, endLine: partialLine && line === startLine ? line : line - 1,
      ...(partialLine && { partialLine: true, startColumn }), content: page.join('\n') } }),
    ...(line <= endLine && { next: { startLine: line, endLine, ...(column > 1 && { startColumn: column }) } }) };
}

export function boundSourceInspection(result) {
  if (Buffer.byteLength(JSON.stringify(result)) <= sourceReplyBudget) return result;
  return { status: 'failed', error: '读取结果超过单次 128 KiB 上限。请减少本次的文件、搜索范围或读取区间。' };
}

export async function inspectWorkspaceSource(input, { readFile, allFiles }) {
  const { all, search, reads } = validateSourceInspection(input);
  const sources = all || (search && !search.paths) ? new Map(Object.entries(await allFiles())) : new Map();
  const issues = [];
  for (const name of new Set([...reads.map(read => read.path), ...(search?.paths ?? [])])) {
    if (!sources.has(name)) sources.set(name, await readFile(name));
    if (sources.get(name) === null) issues.push({ path: name, error: '未找到源码文件。' });
  }
  const lines = new Map([...sources].filter(([name, source]) => typeof source === 'string' && !legacyBitmapPath.test(name)).map(([name, source]) =>
    [name, source ? source.replace(/\r?\n$/, '').split(/\r?\n/) : []]));
  const ranges = new Map();
  const fullPaths = new Set(reads.filter(read => read.startLine === undefined && read.endLine === undefined &&
    read.startColumn === undefined).map(read => read.path));
  function addRange(name, startLine, endLine, startColumn) {
    if (!ranges.has(name)) ranges.set(name, []);
    ranges.get(name).push({ startLine, endLine, ...(startColumn > 1 && { startColumn }) });
  }
  for (const read of reads) {
    if (fullPaths.has(read.path)) continue;
    const sourceLines = lines.get(read.path);
    if (!sourceLines) continue;
    const from = read.startLine ?? 1;
    const end = Math.min(read.endLine ?? sourceLines.length, sourceLines.length);
    if (from > end) issues.push({ path: read.path, startLine: from, totalLines: sourceLines.length, error: '请求范围内没有源码行。' });
    else if ((read.startColumn ?? 1) > omitEncodedImages(sourceLines[from - 1]).length + 1) {
      issues.push({ path: read.path, startLine: from, error: '起始列超过该行范围。' });
    } else addRange(read.path, from, end, read.startColumn);
  }
  const matches = search?.terms.map(term => ({ term, locations: [], truncated: false })) ?? [];
  if (search) {
    for (const [name, sourceLines] of lines) {
      if (search.paths && !search.paths.includes(name)) continue;
      for (const [index, text] of sourceLines.entries()) {
        for (const match of matches) {
          if (match.truncated || !text.includes(match.term)) continue;
          if (match.locations.length === maxMatchesPerTerm) {
            match.truncated = true;
            continue;
          }
          const line = index + 1;
          match.locations.push({ path: name, line });
          if (search.contextLines) addRange(name, Math.max(1, line - search.contextLines), Math.min(sourceLines.length, line + search.contextLines));
        }
      }
      if (matches.every(match => match.truncated)) break;
    }
  }
  const files = [];
  const nextReads = [];
  let budget = sourceReadBudget;
  const requestedPaths = all ? sources.keys() : [...reads.map(read => read.path), ...ranges.keys(),
    ...(search?.paths ?? []).filter(name => !textProjectFile.test(name))];
  for (const name of new Set(requestedPaths)) {
    const source = sources.get(name);
    const bytes = isBinaryFile(source) ? source : legacyBitmapBytes(name, source);
    if (bytes) {
      const mime = projectFileMime(name);
      files.push({ path: name, kind: mime.startsWith('image/') ? 'image' : 'binary', mime, size: projectFileSize(bytes), snippets: [] });
      continue;
    }
    const sourceLines = lines.get(name);
    if (!sourceLines) continue;
    const revision = createHash('sha256').update(source).digest('hex');
    const file = { path: name, revision, size: Buffer.byteLength(source), totalLines: sourceLines.length, snippets: [] };
    files.push(file);
    const whole = fullPaths.has(name);
    if (whole && sourceLines.length <= sourcePageLines) {
      const content = omitEncodedImages(source);
      const bytes = Buffer.byteLength(JSON.stringify(content)) - 2;
      if (bytes <= budget) {
        budget -= bytes;
        file.complete = true;
        file.snippets.push({ startLine: 1, endLine: sourceLines.length, content });
        continue;
      }
    }
    const selected = ranges.get(name) ?? [];
    const pages = whole ? [{ startLine: 1, endLine: sourceLines.length }]
      : [...mergeLineRanges(selected.filter(range => !range.startColumn)), ...selected.filter(range => range.startColumn)];
    for (const range of pages) {
      const page = readSourcePage(sourceLines, range, budget);
      budget = page.budget;
      if (page.snippet) file.snippets.push(page.snippet);
      if (page.next) nextReads.push({ path: name, ...page.next });
    }
  }
  return boundSourceInspection({ status: 'passed', matches, files, ...(nextReads.length && { nextReads }), ...(issues.length && { issues }) });
}
