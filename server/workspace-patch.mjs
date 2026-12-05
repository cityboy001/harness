import { applyHunks, parsePatch, PatchParseError } from '@deepseek-ai/dsh-fs-patch';
import { PublicError } from './models.mjs';
import { projectFilePath, textProjectFile } from './project-files.mjs';

const bad = message => { throw new PublicError(422, message + ' 本次未写入。'); };
const lineText = line => line.endsWith('\r') ? line.slice(0, -1) : line;

function nearby(lines, index) {
  const start = Math.max(index - 1, 0);
  return lines.slice(start, Math.max(index + 2, 3))
    .map((line, i) => `${start + i + 1} | ${lineText(line).slice(0, 85)}`).join('\n');
}

function checkedPath(value) {
  const path = value.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '');
  if (!projectFilePath.test(path)) bad(`补丁文件路径无效：${value.slice(0, 100)}。`);
  return path;
}

export function replaceWorkspaceText(path, source, { old_string, new_string, replace_all }) {
  if (typeof source !== 'string') bad(`未找到可编辑的文本文件 ${path}。`);
  const replacement = source.includes('\r\n') ? new_string.replace(/(?<!\r)\n/g, '\r\n') : new_string;
  const old = source.includes('\r\n') ? old_string.replace(/(?<!\r)\n/g, '\r\n') : old_string;
  const first = source.indexOf(old);
  if (first < 0) {
    const lines = source.split('\n');
    const hint = old_string.split(/\r?\n/).find(line => line.trim())?.trim();
    const line = hint ? lines.findIndex(value => value.includes(hint)) : -1;
    bad(`${path} 中找不到 old_string。用 read 或 grep 核对当前原文。\n${nearby(lines, line)}`);
  }
  if (replace_all) return source.replaceAll(old, () => replacement);
  if (source.indexOf(old, first + 1) >= 0) {
    const line = source.slice(0, first).split('\n').length - 1;
    bad(`${path} 的 old_string 匹配多处，请补充上下文或明确使用 replace_all。\n${nearby(source.split('\n'), line)}`);
  }
  return source.slice(0, first) + replacement + source.slice(first + old.length);
}

function applyWorkspaceHunks(source, hunks, path) {
  if (!hunks.length) return source;
  const normalized = source.replace(/\r\n/gu, '\n');
  const result = applyHunks(normalized, hunks);
  if (!result.ok) {
    const { hunkLineNumber, stage, searchStart, pattern } = result.failure;
    const lines = normalized.split('\n');
    const first = pattern.findIndex(line => line.trim());
    const hint = first < 0 ? -1 : lines.findIndex((line, index) =>
      index >= searchStart + first && line.trim() === pattern[first].trim());
    const start = hint < 0 ? searchStart : hint - first;
    const mismatch = hint < 0 ? 0 : pattern.findIndex((line, i) => lines[start + i]?.trim() !== line.trim());
    const site = Math.min(start + Math.max(0, mismatch), lines.length - 1);
    bad(`${path} 补丁第 ${hunkLineNumber} 行的${stage === 'context' ? ' @@ 定位行' : '上下文'}不匹配。请按下面行号核对当前原文，再重写该段补丁。\n${nearby(lines, site)}`);
  }
  if (hunks.every(({ oldLines, newLines }) => oldLines.length === newLines.length &&
      oldLines.every((line, index) => line === newLines[index]))) return source;
  const after = source && !source.endsWith('\n') ? result.after.replace(/\n$/u, '') : result.after;
  if (after === normalized) return source;
  return source.includes('\r\n') ? after.replace(/\n/gu, '\r\n') : after;
}

function parseWorkspacePatch(input) {
  const lines = input.replace(/\r\n/gu, '\n').split('\n');
  // Preserve the project's existing move-only form. DSH can parse an update with a context-only hunk.
  const moveOnly = new Set();
  const prepared = lines.flatMap((line, index) => {
    const source = /^\*\*\* Update File: (.+)$/u.exec(lines[index - 1] ?? '');
    if (!source || !line.startsWith('*** Move to: ') ||
        !/^\*\*\* (?:(?:Add|Update|Delete) File: |End Patch$)/u.test(lines[index + 1] ?? '')) return [line];
    moveOnly.add(index + 1);
    return [line, ' '];
  });
  let operations;
  try {
    operations = parsePatch(prepared.join('\n'));
  } catch (error) {
    if (!(error instanceof PatchParseError)) throw error;
    let lineNumber = error.lineNumber;
    let inserted = 0;
    for (const line of moveOnly) {
      if (line + ++inserted >= error.lineNumber) break;
      lineNumber--;
    }
    bad(`补丁第 ${lineNumber} 行格式无效：${error.reason}。每段统一用 @@ 定位，用 +、- 和空格标记修改及上下文。`);
  }
  if (!moveOnly.size) return operations;
  const syntheticHunks = new Set([...moveOnly].map((line, index) => line + index + 1));
  return operations.map(operation => operation.kind === 'update' && operation.moveTo &&
    syntheticHunks.has(operation.hunks[0]?.lineNumber) ? { ...operation, hunks: [] } : operation);
}

export function patchWorkspaceFiles(input, files) {
  const operations = parseWorkspacePatch(input);
  const changes = Object.create(null);
  const current = path => Object.hasOwn(changes, path) ? changes[path] : Object.hasOwn(files, path) ? files[path] : null;
  for (const operation of operations) {
    const path = checkedPath(operation.path);
    const old = current(path);
    if (operation.kind === 'delete') {
      if (old === null) bad(`待删除文件 ${path} 不存在。`);
      changes[path] = null;
      continue;
    }
    if (!textProjectFile.test(path)) bad(`补丁只能新增或修改文本文件：${path}。`);
    if (operation.kind === 'add') {
      if (old !== null) bad(`待新增文件 ${path} 已存在。需整体替换时用 write，局部修改时用 Update File。`);
      changes[path] = operation.content;
      continue;
    }
    if (typeof old !== 'string') bad(`找不到可更新的文本文件 ${path}。`);
    const target = operation.moveTo ? checkedPath(operation.moveTo) : path;
    if (operation.moveTo) {
      if (!textProjectFile.test(target) || path === target || current(target) !== null) bad(`补丁移动目标 ${target} 无效或已经存在。`);
      changes[path] = null;
    }
    changes[target] = applyWorkspaceHunks(old, operation.hunks, path);
  }
  return changes;
}
