import { extname } from 'node:path';
import { Readable } from 'node:stream';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { PublicError } from './models.mjs';
import { extractOfficeText } from './knowledge-office.mjs';
import { imageExtensions } from './knowledge-image.mjs';
export { imageExtensions } from './knowledge-image.mjs';
import { buildEmbeddingInput, chunkDocumentText } from './knowledge-vector.mjs';
import { parseDocument, DomUtils } from 'htmlparser2';
import { cleanReport } from './report-content.mjs';

// 个人知识库单文件上传上限 30 MB
export const knowledgeUploadLimit = 30 * 1024 * 1024;
export const knowledgeNodeLimit = 2000;
export const knowledgeConcurrentParseLimit = 5;

const textLimit = 800000;
const archiveLimit = 64 * 1024 * 1024;

// 表格格式在站内通过 ExcelJS 解析（提取文字与渲染预览共用）
export const spreadsheetExtensions = new Set(['.xlsx']);

const officeDocumentExtensions = new Set(['.docx', '.pptx']);

export const htmlExtensions = new Set(['.html', '.htm']);
const binaryExtensions = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.bz2', '.xz']);

const mimeByExt = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

export function knowledgeFileType(name) {
  const type = extname(name).toLowerCase();
  if (/[/\\\u0000-\u001f\u007f]/u.test(name)) {
    throw new PublicError(400, '文件名包含非法字符。');
  }
  if (['.doc', '.xls', '.ppt'].includes(type)) {
    throw new PublicError(400, `暂不支持旧版 ${type} 格式，请另存为 ${type}x 后上传，以确保可原样预览与精准检索。`);
  }
  return type;
}

export function knowledgeMimeType(ext) {
  return mimeByExt[ext] ?? 'application/octet-stream';
}

function normalizeDocumentText(text) {
  const value = text.replace(/\r\n?/g, '\n').trim();
  if (!value || value.includes('\0')) throw new PublicError(422, '文件中没有可读取的文字内容。');
  if (value.length > textLimit) throw new PublicError(413, '提取的文字过多，请将文件拆分后再上传。');
  return value;
}

export async function supplementPdfText(text, bytes) {
  let task;
  try {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false });
    const pdf = await task.promise;
    const compact = (value) => value.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
    const indexed = compact(text);
    const added = new Set();
    let result = text;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const { items } = await page.getTextContent();
      const pageText = items.map((item) => 'str' in item
        ? item.str + (item.hasEOL ? '\n' : '') : '').join('');
      page.cleanup();
      const lines = [];
      for (const raw of pageText.split('\n')) {
        const line = raw.trim();
        const key = compact(line);
        if (!/[\p{L}\p{N}]/u.test(key) || indexed.includes(key) || added.has(key)) continue;
        added.add(key);
        lines.push(line);
      }
      if (!lines.length) continue;
      const section = '\n\n## PDF 第 ' + number + ' 页文字层\n\n' + lines.join('\n');
      if (result.length + section.length > textLimit) break;
      result += section;
    }
    return result;
  } catch {
    // OCR text remains usable when the PDF text layer cannot be read.
    return text;
  } finally {
    await task?.destroy().catch(() => {});
  }
}

function decodeText(bytes) {
  const encodings = bytes[0] === 0xff && bytes[1] === 0xfe ? ['utf-16le']
    : bytes[0] === 0xfe && bytes[1] === 0xff ? ['utf-16be'] : ['utf-8', 'gb18030'];
  for (const encoding of encodings) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // 尝试下一个常见中文文本编码
    }
  }
  throw new PublicError(422, '无法识别文件编码，请将文件另存为 UTF-8 后重试。');
}

export function knowledgeHtmlFragment(bytes) {
  const source = decodeText(bytes);
  const root = parseDocument(source);
  const body = DomUtils.findOne(node => node.name === 'body', root.children, true);
  const article = body && DomUtils.findOne(node => node.name === 'article' && node.attribs?.class?.split(/\s+/u).includes('report-content'), body.children, true);
  const container = article ?? body;
  return cleanReport(container ? DomUtils.getInnerHTML(container, { encodeEntities: 'utf8' }) : source);
}

export function knowledgeHtmlText(html) {
  return DomUtils.innerText(parseDocument(html.replace(/<\/(?:h[1-6]|p|li|tr|section|div|blockquote)>/giu, '$&\n')).children).trim();
}

function textPreview(ext, bytes) {
  if (binaryExtensions.has(ext)) return null;
  // These container signatures can appear under an arbitrary filename.
  const signature = bytes.subarray(0, 8).toString('hex');
  if (/^(?:504b(?:0304|0506|0708)|377abcaf271c|526172211a07|1f8b|d0cf11e0a1b11ae1|25504446|89504e47)/i.test(signature)) return null;
  try {
    const text = decodeText(bytes);
    if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u.test(text)) return null;
    return text.replace(/\r\n?/g, '\n').slice(0, textLimit);
  } catch (error) {
    if (error instanceof PublicError) return null;
    throw error;
  }
}

function formatCellValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace('T', ' ');
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text ?? '').join('').trim();
    }
    if (value.result !== undefined) return formatCellValue(value.result);
    if (typeof value.text === 'string') return value.text.trim();
    if (typeof value.hyperlink === 'string') return value.text ? String(value.text).trim() : value.hyperlink;
  }
  return String(value).trim();
}

function normalizeCellSearch(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

function locateSpreadsheetCell(workbook, anchors) {
  const needles = anchors.map(normalizeCellSearch).filter(Boolean);
  if (!needles.length) return null;
  let best = null;
  let bestRank = needles.length;
  for (const [sheetIndex, worksheet] of workbook.worksheets.entries()) {
    worksheet.eachRow((row, rowNumber) => {
      if (bestRank === 0) return;
      row.eachCell((cell, column) => {
        if (bestRank === 0) return;
        const text = normalizeCellSearch(formatCellValue(cell.value));
        const rank = needles.findIndex((needle) => text.includes(needle));
        if (rank >= 0 && rank < bestRank) {
          bestRank = rank;
          best = { sheetIndex, row: rowNumber, column };
        }
      });
    });
    if (bestRank === 0) break;
  }
  return best;
}

/**
 * 解析 XLSX 文件为结构化工作表预览数据（供前端多 Sheet 表格渲染）。
 */
export async function parseXlsxPreview(bytes, anchors = []) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(bytes);
  } catch {
    throw new PublicError(422, '无法读取该 Excel 文件，请确认文件未损坏且未加密。');
  }
  const maxRowsPerSheet = 400;
  const maxColsPerSheet = 50;
  const location = locateSpreadsheetCell(workbook, anchors);
  const sheets = [];
  for (const [sheetIndex, worksheet] of workbook.worksheets.entries()) {
    const target = location?.sheetIndex === sheetIndex ? location : null;
    let rowStart = target && target.row > maxRowsPerSheet ? target.row - 20 : 1;
    const columnStart = target && target.column > maxColsPerSheet ? target.column - 5 : 1;
    const colLimit = Math.min(Math.max(worksheet.columnCount || 0, 1), columnStart + maxColsPerSheet - 1);
    const totalRows = worksheet.rowCount || 0;
    const rowLimit = Math.min(totalRows, rowStart + maxRowsPerSheet - 1);
    const rows = [];
    for (let r = rowStart; r <= rowLimit; r++) {
      const row = worksheet.getRow(r);
      const cells = [];
      for (let c = columnStart; c <= colLimit; c++) {
        cells.push(formatCellValue(row.getCell(c).value));
      }
      if (cells.some(Boolean) || rows.length > 0) rows.push(cells);
      else rowStart = r + 1;
    }
    while (rows.length && rows[rows.length - 1].every((cell) => !cell)) rows.pop();
    sheets.push({
      name: worksheet.name,
      totalRows,
      truncated: rowLimit < totalRows || (target !== null && rowStart > 1),
      rowStart,
      columnStart,
      rows
    });
  }
  return { sheets, ...(location ? { location } : {}) };
}

/**
 * 将 XLSX 提取为带工作表标题的 Markdown 表格文本，用于切片与语义检索。
 */
async function extractXlsxText(bytes) {
  const { sheets } = await parseXlsxPreview(bytes);
  const parts = [];
  for (const sheet of sheets) {
    if (!sheet.rows.length) continue;
    const lines = [`## 工作表：${sheet.name}`];
    for (const row of sheet.rows) {
      const cleaned = row.map((cell) => cell.replace(/\s+/g, ' ').replace(/\|/g, '/'));
      if (cleaned.every((cell) => !cell)) continue;
      lines.push('| ' + cleaned.join(' | ') + ' |');
    }
    if (lines.length > 1) parts.push(lines.join('\n'));
  }
  return normalizeDocumentText(parts.join('\n\n'));
}

async function readLimited(stream, maximum) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maximum) throw new PublicError(413, '解析结果过大，请拆分原文件。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function cleanMineruMarkdown(text, allowEmptyText) {
  const stripped = text.replace(/!\[[^\]]*\]\((?:\.\/)?images\/[^)\s]+\)/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!stripped) {
    if (allowEmptyText) return '';
    throw new PublicError(422, '未能从文件中提取到可读文字（仅检测到纯图形区域）。');
  }
  return normalizeDocumentText(stripped);
}

async function readMarkdownFromZip(body, allowEmptyText) {
  const zip = await JSZip.loadAsync(await readLimited(body, archiveLimit));
  const entry = zip.file('full.md') ?? zip.file(/(?:^|\/)full\.md$/i)[0];
  if (!entry) throw new PublicError(422, 'MinerU 的解析结果中没有正文内容。');
  const text = await readLimited(Readable.wrap(entry.nodeStream()), textLimit * 4);
  return cleanMineruMarkdown(new TextDecoder().decode(text), allowEmptyText);
}

function storageUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !(
    url.hostname.endsWith('.aliyuncs.com') || url.hostname.endsWith('.openxlab.org.cn') ||
    url.hostname.endsWith('.opendatalab.com') || url.hostname.endsWith('.mineru.net')
  )) {
    throw new PublicError(502, 'MinerU 返回了不可信的存储地址。');
  }
  return url;
}

function mapMineruError(code, msg) {
  const key = String(code ?? '');
  if (key === 'A0202' || key === 'A0211') {
    return new PublicError(503, 'MinerU API Key 无效或已过期，请检查环境变量 MINERU_API_KEY。');
  }
  if (key === '-60002') return new PublicError(400, 'MinerU 不支持该文件格式，请确认扩展名正确。');
  if (key === '-60003' || key === '-60004') return new PublicError(422, '文件为空或已损坏，请检查后重新上传。');
  if (key === '-60005') return new PublicError(413, '文件大小超出 MinerU 限制。');
  if (key === '-60006') return new PublicError(422, '文件页数超出 MinerU 限制，请拆分后上传。');
  if (key === '-60012') return new PublicError(422, 'MinerU 解析任务已失效，请重新上传。');
  if (key === '-60015' || key === '-60016') return new PublicError(422, 'MinerU 转换该文件失败，请检查文件是否损坏。');
  if (key === '-60018') return new PublicError(429, 'MinerU 今日解析任务额度已达上限，请明天再试。');
  const detail = typeof msg === 'string' && msg.trim() && msg.trim().toLowerCase() !== 'ok' ? `（${msg.trim().slice(0, 80)}）` : '';
  return new PublicError(502, 'MinerU 暂时无法处理文件，请稍后重试。' + detail);
}

/**
 * 纯文本和 Office 文件在站内提取，PDF 和图片 OCR 使用 MinerU。
 */
export function makeKnowledgeParser(key, request = fetch) {
  const fetchTimed = (url, options) =>
    request(url, { redirect: 'error', signal: AbortSignal.timeout(30000), ...options });

  async function uploadToMineru(url, bytes) {
    const destinations = [url];
    if (url.hostname === 'mineru.oss-cn-shanghai.aliyuncs.com') {
      const accelerated = new URL(url);
      accelerated.hostname = 'mineru.oss-accelerate.aliyuncs.com';
      destinations.unshift(accelerated);
    }

    for (const [index, destination] of destinations.entries()) {
      const last = index === destinations.length - 1;
      let response;
      try {
        response = await fetchTimed(destination, { method: 'PUT', body: bytes });
      } catch (error) {
        if (!last) continue;
        const message = error?.name === 'TimeoutError'
          ? '服务器转传文件到 MinerU 存储时超时，请稍后重试。'
          : '服务器暂时无法连接 MinerU 存储，请稍后重试。';
        throw new PublicError(502, message);
      }
      await response.body?.cancel().catch(() => {});
      if (response.ok) return;
      if (last) throw new PublicError(502, 'MinerU 存储未接收文件（HTTP ' + response.status + '），请稍后重试。');
    }
  }

  async function mineru(path, body) {
    if (!key) throw new PublicError(503, 'PDF 和图片 OCR 需要配置 MINERU_API_KEY。');
    const response = await fetchTimed('https://mineru.net/api/v4/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) })
    });
    const value = await response.json().catch(() => null);
    if (!response.ok || !value || value.code !== 0 || !value.data) {
      throw mapMineruError(value?.code ?? response.status, value?.msg);
    }
    return value.data;
  }

  return {
    enabled: Boolean(key),
    async submit(name, bytes) {
      const type = knowledgeFileType(name);
      if (htmlExtensions.has(type)) return { text: knowledgeHtmlText(knowledgeHtmlFragment(bytes)) };
      if (spreadsheetExtensions.has(type)) {
        return { text: await extractXlsxText(bytes) };
      }
      if (officeDocumentExtensions.has(type)) {
        return { text: normalizeDocumentText(await extractOfficeText(type, bytes, textLimit)) };
      }
      const isImage = imageExtensions.has(type);
      if (!isImage && type !== '.pdf') return { text: textPreview(type, bytes) };
      const data = await mineru('file-urls/batch', {
        files: [{ name, is_ocr: true }],
        model_version: isImage ? 'vlm' : 'pipeline'
      });
      if (typeof data.batch_id !== 'string' || !/^[\da-z-]{1,100}$/i.test(data.batch_id) || !data.file_urls?.[0]) {
        throw new PublicError(502, 'MinerU 未返回有效的上传任务。');
      }
      await uploadToMineru(storageUrl(data.file_urls[0]), bytes);
      return { batch: data.batch_id };
    },
    async check(batch, { allowEmptyText = false } = {}) {
      const data = await mineru('extract-results/batch/' + encodeURIComponent(batch));
      const result = data.extract_result?.[0];
      if (result?.state === 'failed') {
        const reason = typeof result.err_msg === 'string' && result.err_msg.trim() ? `（${result.err_msg.trim().slice(0, 80)}）` : '';
        throw new PublicError(422, 'MinerU 解析失败，请检查文件是否损坏或加密。' + reason);
      }
      if (result?.state !== 'done') return null;
      const response = await fetchTimed(storageUrl(result.full_zip_url));
      if (!response.ok) throw new PublicError(502, '暂时无法下载 MinerU 的解析结果。');
      return readMarkdownFromZip(response.body, allowEmptyText);
    }
  };
}

/**
 * 将节点正文切片、调用 Embedding 模型并同步写入 SQLite 与 LanceDB。
 */
export async function indexKnowledgeNode({
  store, vectorStore, embedder, newId, projectId, nodeId, name, text, image, expectedVersion, signal, background = false
}) {
  const normalized = String(text ?? '').trim();
  if (!normalized && !image) {
    store.transaction(() => {
      const current = store.get('SELECT index_version FROM knowledge_nodes WHERE id = ? AND project_id = ?', nodeId, projectId);
      if (!current || (expectedVersion !== undefined && current.index_version !== expectedVersion)) return;
      store.run('DELETE FROM knowledge_chunks WHERE node_id = ?', nodeId);
      store.run("UPDATE knowledge_nodes SET state = 'ready', chunk_count = 0, error = NULL, updated = ? WHERE id = ?", Date.now(), nodeId);
    });
    await vectorStore.deleteNodeVectors([nodeId]);
    return { chunkCount: 0 };
  }

  const rawChunks = chunkDocumentText(normalized);
  const chunks = rawChunks.map((chunk) => ({
    id: newId(),
    ...chunk
  }));
  const inputs = chunks.map((chunk) => buildEmbeddingInput(name, chunk));
  if (image) {
    chunks.push({ id: newId(), chunkIndex: chunks.length, heading: '', content: '', charStart: 0, charEnd: 0 });
    inputs.push({ image });
  }
  const vectors = await embedder.embed(inputs, { signal, background });

  // 写入前校验节点是否存在且版本未被更新，避免并发编辑覆盖新索引
  const latest = store.get('SELECT index_version FROM knowledge_nodes WHERE id = ? AND project_id = ?', nodeId, projectId);
  if (!latest || (expectedVersion !== undefined && latest.index_version !== expectedVersion)) {
    return { skipped: true };
  }

  await vectorStore.upsertNodeVectors({ projectId, nodeId, chunks, vectors });

  store.transaction(() => {
    const check = store.get('SELECT index_version FROM knowledge_nodes WHERE id = ? AND project_id = ?', nodeId, projectId);
    if (!check || (expectedVersion !== undefined && check.index_version !== expectedVersion)) return;
    store.run('DELETE FROM knowledge_chunks WHERE node_id = ?', nodeId);
    for (const chunk of chunks) {
      store.run(
        `INSERT INTO knowledge_chunks (id, project_id, node_id, chunk_index, heading, content, char_start, char_end)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        chunk.id, projectId, nodeId, chunk.chunkIndex, chunk.heading, chunk.content, chunk.charStart, chunk.charEnd
      );
    }
    store.run(
      "UPDATE knowledge_nodes SET state = 'ready', chunk_count = ?, error = NULL, updated = ? WHERE id = ?",
      chunks.length, Date.now(), nodeId
    );
    store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), projectId);
  });

  return { chunkCount: chunks.length };
}
