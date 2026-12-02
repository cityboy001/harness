import { createHash } from 'node:crypto';
import { PublicError } from './models.mjs';

export const webSourcePath = /^(?:[a-z0-9_-]{1,32}\/){0,3}[a-z0-9_-]{1,45}\.(?:html|css|js|json)$/i;
export const maxWorkspaceSourceFiles = 256;
const maxMatchesPerTerm = 10;
const path = { type: 'string', description: '项目内相对源码路径，例如 css/app.css。' };
const line = { type: 'integer', minimum: 1 };

export const sourceTool = {
  type: 'function',
  function: {
    name: 'inspect_source',
    description: '读取当前工作区源码。小项目可传 {} 一次读完整项目，或用 paths 一次读完多个文件。也支持关键词和行区间。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: maxWorkspaceSourceFiles, items: path, description: '一次读取所列文件的全文，例如 ["index.html","app.css"]。' },
        search: {
          type: 'object', additionalProperties: false, required: ['terms'],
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
              endLine: { ...line, description: '含结束行，省略时读到文件末尾。' } } }
        }
      }
    }
  }
};

const validPath = value => typeof value === 'string' && webSourcePath.test(value);
const validLine = value => Number.isSafeInteger(value) && value >= 1;
const hasOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));

export function validateSourceInspection(input) {
  const bad = message => { throw new PublicError(422, message); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('inspect_source 参数必须是对象。');
  const { search, paths, reads, readings, refresh } = input;
  const unknown = Object.keys(input).find(key => !['search', 'paths', 'reads', 'readings', 'refresh'].includes(key));
  if (unknown) bad('inspect_source 不支持字段 ' + JSON.stringify(unknown.slice(0, 60)) + '。全文用 paths，区间用 reads，关键词用 search。');
  if (reads !== undefined && readings !== undefined) bad('readings 是 reads 的别名，只需保留 reads。');
  const sections = reads === undefined ? readings : reads;
  if (refresh !== undefined && typeof refresh !== 'boolean') bad('refresh 需要布尔值。');
  if (paths !== undefined && (!Array.isArray(paths) || !paths.length || paths.length > maxWorkspaceSourceFiles || !paths.every(validPath))) {
    bad('paths 需要项目内的源码路径，每次最多 ' + maxWorkspaceSourceFiles + ' 个。');
  }
  if (search !== undefined) {
    if (!hasOnly(search, ['terms', 'paths', 'contextLines']) || !Array.isArray(search.terms) ||
        !search.terms.length || search.terms.length > 8 || search.terms.some(term =>
          typeof term !== 'string' || !term.trim() || term.length > 120 || /[\r\n]/.test(term))) {
      bad('search.terms 需要 1 至 8 个非空的单行关键词，每个最多 120 字符。');
    }
    if (search.paths !== undefined && (!Array.isArray(search.paths) || !search.paths.length ||
        search.paths.length > 12 || !search.paths.every(validPath))) bad('search.paths 需要 1 至 12 个项目内的源码路径。');
    if (search.contextLines !== undefined && (!Number.isInteger(search.contextLines) ||
        search.contextLines < 0 || search.contextLines > 8)) bad('search.contextLines 需要 0 至 8 的整数。');
  }
  if (sections !== undefined && (!Array.isArray(sections) || !sections.length || sections.length > maxWorkspaceSourceFiles || sections.some(read =>
    !hasOnly(read, ['path', 'startLine', 'endLine']) || !validPath(read.path) ||
    (read.startLine !== undefined && !validLine(read.startLine)) ||
    (read.endLine !== undefined && (!validLine(read.endLine) || read.endLine < (read.startLine ?? 1)))))) {
    bad('reads 需要项目内路径和有效的行号区间，结束行须大于或等于起始行。');
  }
  return {
    all: search === undefined && paths === undefined && sections === undefined,
    ...(search && { search: { terms: [...new Set(search.terms)], contextLines: search.contextLines ?? 2,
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
    const complete = fullPaths.has(name);
    const snippets = complete ? [{ startLine: 1, endLine: sourceLines.length, content: source }]
      : mergeLineRanges(ranges.get(name)).map(({ startLine, endLine }) =>
        ({ startLine, endLine, content: sourceLines.slice(startLine - 1, endLine).join('\n') }));
    files.push({ path: name, revision, totalLines: sourceLines.length, ...(complete && { complete }), snippets });
  }
  return { status: 'passed', matches, files, ...(issues.length && { issues }) };
}
