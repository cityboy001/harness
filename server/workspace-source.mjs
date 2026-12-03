import { createHash } from 'node:crypto';
import { PublicError } from './models.mjs';

export const webSourcePath = /^(?:[a-z0-9_-]{1,32}\/){0,3}[a-z0-9_-]{1,45}\.(?:html|css|js|json|svg|png|jpe?g|webp|gif)$/i;
export const maxWorkspaceSourceFiles = 256;
// 不超过此大小的源码一律返回全文，避免按行截断后再反复读取。
export const maxFullSourceBytes = 3 * 1024 * 1024;
export const maxWorkspaceSourceBytes = maxFullSourceBytes * 4;
export function workspaceSourceDigest(files) {
  const entries = Object.entries(files ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

const maxMatchesPerTerm = 10;
const path = { type: 'string', description: '项目内相对路径。代码用 .html、.css、.js、.json，图片用 .svg、.png、.jpg、.jpeg、.webp、.gif。例如 css/app.css 或 images/bg-art.svg。' };
const line = { type: 'integer', minimum: 1 };

export const sourceSearchExample = JSON.stringify({ search: { terms: ['.grid{'], paths: ['app.css'], contextLines: 1 } });

export const sourceTool = {
  type: 'function',
  function: {
    name: 'inspect_source',
    description: '读取当前工作区源码。把准备修改的文件和需要参考的文件放进同一个 paths，例如 {"paths":["index.html","app.css","app.js","server.js"]}，一次读取全文。只有不知道项目有哪些文件时传 {}。搜索用 search，文件范围和上下文行数写在 search 内，例如 ' + sourceSearchExample + '。不超过 3MB 的文件直接返回全文，行号不会截断正文。超过 3 MB 才用 reads 指定区间。不要用 shell 或 node 读取源码。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: maxWorkspaceSourceFiles, items: path, description: '一次读取所列文件的全文，例如 ["index.html","app.css"]。' },
        search: {
          type: 'object', additionalProperties: false, required: ['terms'],
          description: '在 search 内填写 terms、可选的 paths 和 contextLines。',
          properties: {
            terms: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 120 },
              description: '区分大小写的字面字符串。返回每个关键词最多 10 个匹配位置。' },
            paths: { type: 'array', minItems: 1, maxItems: 12, items: path, description: '省略时查整个项目。' },
            contextLines: { type: 'integer', minimum: 0, maximum: 8, description: '命中行前后的行数，默认 2。设为 0 时只返回匹配位置。' }
          }
        },
        refresh: { type: 'boolean', description: '源码未变但确实需要重新查看同一批片段时设为 true。' },
        reads: {
          type: 'array', minItems: 1, maxItems: maxWorkspaceSourceFiles,
          items: { type: 'object', additionalProperties: false, required: ['path'],
            properties: { path, startLine: { ...line, description: '含起始行，省略时从第 1 行开始。' },
              endLine: { ...line, description: '含结束行。不超过 3MB 的文件会忽略行号并返回全文。' } } }
        }
      }
    }
  }
};

const editPath = { ...path, description: path.description + ' PNG、JPG、WEBP、GIF 写入不含 data: 前缀的 base64。' };
export const imageSourcePath = /\.(?:svg|png|jpe?g|webp|gif)$/i;
const replaceImageExample = '{"changes":{"images/new-bg.svg":`<svg xmlns="http://www.w3.org/2000/svg">\n<rect width="32" height="32"/>\n</svg>`},"edits":[{"path":"index.html","before":`src="images/old-bg.svg"`,"after":`src="images/new-bg.svg"`}]}';
const quotedEditExample = JSON.stringify({ edits: [{
  path: 'index.html', before: '<button id="save">保存</button>', after: '<button id="save">保存备忘录</button>'
}] });
const multilineEditExample = '{"edits":[{"path":"index.html","before":`<h1>旧标题</h1>\n<p>旧说明</p>`,"after":`<h1>新标题</h1>\n<p>新说明</p>`}]}';
const batchEditFormat = '同一需求中已经确定的修改合在一次调用。edits 没有固定条数上限。一个文件有多个替换点时，每处写一条并重复同一个 path；可以交错写多个文件的替换。数组按顺序应用，before 必须在该步的文件内容中唯一匹配。互相影响的修改优先合成一条，或让后续 before 匹配前一条替换后的正文。';
const removeFileExample = JSON.stringify({ changes: { 'images/old-bg.svg': null } });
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
  + changesFormat + '位图写入不含 data: 前缀的 base64，在 HTML 或 CSS 中用相对路径引用。';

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

export const sourceEditTool = {
  type: 'function',
  function: {
    name: 'edit_source',
    description: '修改项目源码。局部替换用 edits，重写整个文件或新建文件用 changes。' + sourceEditExampleText,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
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
      }
    }
  }
};

const validPath = value => typeof value === 'string' && webSourcePath.test(value);
const rasterExtensions = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
function fileExtension(name) {
  return name.slice(name.lastIndexOf('.') + 1).toLowerCase();
}
// 位图在项目里保存为 base64 文本，预览时再转成 data URL。
export function validateProjectImage(name, value) {
  if (typeof value === 'string') assertImageContent(name, value, message => { throw new PublicError(422, message); });
}
function assertImageContent(name, value, bad) {
  const ext = fileExtension(name);
  if (ext === 'svg') {
    if (!/<svg[\s>]/i.test(value)) bad('文件 ' + name + ' 必须是包含 svg 标签的 SVG 文本。');
    return;
  }
  if (!rasterExtensions.has(ext)) return;
  const body = value.trim().replace(/\s/g, '');
  if (body.startsWith('data:')) bad('文件 ' + name + ' 写入不含 data: 前缀的 base64。');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 === 1) bad('文件 ' + name + ' 必须是不含 data: 前缀的 base64。');
}
const validLine = value => Number.isSafeInteger(value) && value >= 1;
const hasOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

export function validateSourceInspection(input) {
  const bad = message => { throw new PublicError(422, message); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('inspect_source 参数必须是对象。');
  const { search, paths, reads, readings, refresh, contextLines: topLevelContextLines } = input;
  const unknown = Object.keys(input).find(key => !['search', 'paths', 'reads', 'readings', 'refresh', 'contextLines'].includes(key));
  if (unknown) bad('inspect_source 不支持字段 ' + JSON.stringify(unknown.slice(0, 60)) + '。全文用 paths，区间用 reads，关键词用 search。');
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
        !search.terms.length || search.terms.length > 8 || search.terms.some(term =>
          typeof term !== 'string' || !term.trim() || term.length > 120 || /[\r\n]/.test(term))) {
      bad('search.terms 需要 1 至 8 个非空的单行关键词，每个最多 120 字符。');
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
    !hasOnly(read, ['path', 'startLine', 'endLine']) || !validPath(read.path) ||
    (read.startLine !== undefined && !validLine(read.startLine)) ||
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
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('edit_source 参数必须是对象。');
  const unknown = Object.keys(input).find(key => key !== 'edits' && key !== 'changes');
  if (unknown) bad('edit_source 不支持字段 ' + JSON.stringify(unknown.slice(0, 60)) + '。局部替换用 edits，重写整个文件或新建用 changes。');
  const { edits, changes: replacements } = input;
  if (edits === undefined && replacements === undefined) bad('请提供 edits 或 changes。');
  if (replacements !== undefined && (replacements === null || typeof replacements !== 'object' || Array.isArray(replacements))) {
    bad(changesFormat + '写入并更新引用示例 ' + replaceImageExample + '。');
  }
  if (edits !== undefined && (!Array.isArray(edits) || !edits.length)) bad('edits 必须是包含至少一条局部替换的数组。');
}

export function applySourceEdits(files, input) {
  validateSourceEditShape(input);
  const bad = message => { throw new PublicError(422, message); };
  const { edits, changes: replacements } = input;
  const changes = Object.assign(Object.create(null), replacements);
  for (const [name, value] of Object.entries(changes)) {
    if (!validPath(name)) bad('不支持的文件路径 ' + JSON.stringify(name.slice(0, 96)) + '。代码用 .html、.css、.js、.json，图片用 .svg、.png、.jpg、.jpeg、.webp、.gif。');
    if (value !== null && typeof value !== 'string') bad('文件 ' + name + ' 的内容必须是字符串。删除已有文件时使用 null。');
  }
  for (const [index, edit] of (edits ?? []).entries()) {
    const { path: name, before, after } = edit ?? {};
    const label = '第 ' + (index + 1) + ' 条局部替换';
    if (!validPath(name)) bad(label + '的文件路径缺失或格式不支持。代码用 .html、.css、.js、.json，图片用 .svg、.png、.jpg、.jpeg、.webp、.gif。');
    const location = label + '涉及文件 ' + name;
    if (!hasOnly(edit, ['path', 'before', 'after'])) bad(location + '，每条替换只接受 path、before 和 after。');
    const source = Object.hasOwn(changes, name) ? changes[name] : files?.[name];
    if (typeof source !== 'string') bad(location + '，该文件不存在或已在本次提交中删除。新文件请写入 changes。');
    if (typeof before !== 'string' || !before) bad(location + '，原文 before 必须是非空字符串。');
    if (typeof after !== 'string') bad(location + '，替换内容 after 必须是字符串。');
    const start = source.indexOf(before);
    if (start < 0 || start !== source.lastIndexOf(before)) {
      if (start < 0 && before.includes('\\n') && source.includes(before.replaceAll('\\n', '\n'))) {
        bad(location + '，before 中有字面 \\n，文件里对应位置是真实换行。请在反引号里直接另起一行后重试。');
      }
      const matchingPaths = start < 0 ? [...new Set([...Object.keys(files), ...Object.keys(changes)])]
        .filter(path => path !== name &&
          (Object.hasOwn(changes, path) ? changes[path] : files[path])?.includes(before)).slice(0, 3) : [];
      const hint = matchingPaths.length ? '这段原文出现在 ' + matchingPaths.join('、') + '。请核对 path。'
        : '请使用 inspect_source 的 search 查找当前原文，再从目标文件复制唯一片段。';
      bad(location + (start < 0 ? '，找不到这段原文。' : '，这段原文出现多次。') + 'before 需要唯一匹配。' + hint + '本批替换尚未写入。');
    }
    changes[name] = source.slice(0, start) + after + source.slice(start + before.length);
  }
  const diff = Object.create(null);
  for (const [name, value] of Object.entries(changes)) {
    const current = Object.hasOwn(files, name) ? files[name] : undefined;
    if (value === current) continue;
    if (typeof value === 'string') {
      assertImageContent(name, value, bad);
      if (Buffer.byteLength(value) > maxFullSourceBytes) bad('文件 ' + name + ' 超过 3MB，不能写入。');
    }
    if ((name === 'index.html' || name === 'server.js') && (value === null || !value.trim())) bad('不能删除或清空 ' + name + '。');
    if (value === null && current === undefined) bad('不能删除不存在的文件 ' + name + '。');
    diff[name] = value;
  }
  if (!Object.keys(diff).length) {
    const submittedFiles = replacements === undefined ? 0 : Object.keys(replacements).length;
    bad(submittedFiles || edits?.length
      ? '提交内容与当前源码相同，没有写入。'
      : 'changes 是空对象，没有文件可写。键必须是文件路径，值必须是完整内容；局部修改用 edits。' + sourceEditExampleText);
  }
  return diff;
}

export async function inspectWorkspaceSource(input, { readFile, allFiles }) {
  const { all, search, reads } = validateSourceInspection(input);
  const sources = all || (search && !search.paths) ? new Map(Object.entries(await allFiles())) : new Map();
  const issues = [];
  for (const name of new Set([...reads.map(read => read.path), ...(search?.paths ?? [])])) {
    if (!sources.has(name)) sources.set(name, await readFile(name));
    if (sources.get(name) === null) issues.push({ path: name, error: '未找到源码文件。' });
  }
  const lines = new Map([...sources].filter(([, source]) => source !== null).map(([name, source]) =>
    [name, source ? source.replace(/\r?\n$/, '').split(/\r?\n/) : []]));
  const ranges = new Map();
  const fullPaths = new Set(all ? sources.keys() :
    reads.filter(read => read.startLine === undefined && read.endLine === undefined).map(read => read.path));
  function addRange(name, startLine, endLine) {
    if (!ranges.has(name)) ranges.set(name, []);
    ranges.get(name).push({ startLine, endLine });
  }
  for (const read of reads) {
    if (fullPaths.has(read.path)) continue;
    const sourceLines = lines.get(read.path);
    if (!sourceLines) continue;
    const from = read.startLine ?? 1;
    const end = Math.min(read.endLine ?? sourceLines.length, sourceLines.length);
    if (from > end) issues.push({ path: read.path, startLine: from, totalLines: sourceLines.length, error: '请求范围内没有源码行。' });
    else addRange(read.path, from, end);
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
  for (const name of new Set([...fullPaths, ...ranges.keys()])) {
    const sourceLines = lines.get(name);
    if (!sourceLines) continue;
    const source = sources.get(name);
    const revision = createHash('sha256').update(source).digest('hex');
    const complete = fullPaths.has(name) || Buffer.byteLength(source) <= maxFullSourceBytes;
    const snippets = complete ? [{ startLine: 1, endLine: sourceLines.length, content: source }]
      : mergeLineRanges(ranges.get(name)).map(({ startLine, endLine }) =>
        ({ startLine, endLine, content: sourceLines.slice(startLine - 1, endLine).join('\n') }));
    files.push({ path: name, revision, totalLines: sourceLines.length, ...(complete && { complete }), snippets });
  }
  return { status: 'passed', matches, files, ...(issues.length && { issues }) };
}
