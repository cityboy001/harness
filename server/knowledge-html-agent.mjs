import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DomUtils, parseDocument } from 'htmlparser2';
import { PublicError } from './models.mjs';
import { cleanReport, reportDocument } from './report-content.mjs';
import { indexKnowledgeNode, knowledgeHtmlFragment, knowledgeHtmlText } from './knowledge.mjs';

export function htmlBlocks(html) {
  return parseDocument(html).children
    .filter(node => node.type === 'tag' || (node.type === 'text' && node.data.trim()))
    .map(node => DomUtils.getOuterHTML(node, { encodeEntities: 'utf8' }));
}

const compact = value => value.replace(/\s+/gu, '');

export function selectionInHtml(html, text) {
  return compact(knowledgeHtmlText(html)).includes(compact(text));
}

function ownedBlob(root, path) {
  const full = resolve(root, path);
  if (!full.startsWith(resolve(root) + sep)) throw new PublicError(400, '文件路径无效。');
  return full;
}

export async function createKnowledgeHtmlTools({ store, projectId, documentId, selection, blobRoot, vectorStore, embedder, newId, signal, onProgress }) {
  const row = store.get("SELECT name, blob_path, index_version FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'file' AND ext IN ('.html', '.htm')", documentId, projectId);
  if (!row?.blob_path) throw new PublicError(404, '找不到可编辑的 HTML 报告。');
  const previousPath = ownedBlob(blobRoot, row.blob_path);
  let html = knowledgeHtmlFragment(await readFile(previousPath));
  let blocks = htmlBlocks(html);
  if (selection && (selection.endBlock >= blocks.length ||
      !selectionInHtml(blocks.slice(selection.startBlock, selection.endBlock + 1).join(''), selection.text))) {
    throw new PublicError(409, '选区与当前报告不一致，请重新选择。');
  }
  let revision = 0;
  let reads = 0;
  const definitions = [
    { type: 'function', function: { name: 'read_document',
      description: '读取当前 HTML 报告的顶层 HTML 块、索引和草稿版本。修改前先读取；有选区时，从其所在块开始读。',
      parameters: { type: 'object', additionalProperties: false, properties: {
        start: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 }
      } }
    } },
    { type: 'function', function: { name: 'edit_document',
      description: '编辑当前 HTML 报告草稿的顶层块。blocks 是 HTML 字符串数组，每项为一个完整的标题、段落、章节、列表、表格或图表等块。按索引替换相关块。成功回答后统一保存。',
      parameters: { type: 'object', additionalProperties: false, required: ['revision', 'start', 'delete_count', 'blocks'],
        properties: { revision: { type: 'integer' }, start: { type: 'integer', minimum: 0 },
          delete_count: { type: 'integer', minimum: 0 }, blocks: { type: 'array', items: { type: 'string' } }
        }
      }
    } }
  ];
  const handlers = new Map([
    ['read_document', async ({ start = selection?.startBlock ?? 0, limit = 12 }) => {
      if (!Number.isInteger(start) || start < 0 || start > blocks.length || !Number.isInteger(limit) || limit < 1 || limit > 20) {
        throw new PublicError(400, '读取范围无效。');
      }
      const result = JSON.stringify({ title: row.name, format: 'html', revision, total: blocks.length,
        blocks: blocks.slice(start, start + limit).map((block, index) => ({ index: start + index, html: block })), ...(selection && { selection }) });
      if (Buffer.byteLength(result) > 260000) throw new PublicError(400, '读取内容过多，请减小 limit。');
      reads++;
      onProgress?.('正在阅读 HTML 报告…');
      return result;
    }],
    ['edit_document', async ({ revision: expected, start, delete_count: count, blocks: replacement }) => {
      if (!reads || expected !== revision) throw new PublicError(409, '请先读取报告并使用最新的草稿 revision。');
      if (!Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count < 0 || start + count > blocks.length
        || !Array.isArray(replacement) || replacement.some(value => typeof value !== 'string')) {
        throw new PublicError(400, '报告修改范围或 HTML 块无效。');
      }
      html = cleanReport([...blocks.slice(0, start), ...replacement, ...blocks.slice(start + count)].join('\n'));
      blocks = htmlBlocks(html);
      revision++;
      onProgress?.('正在修改 HTML 报告…');
      return JSON.stringify({ ok: true, revision, total: blocks.length });
    }]
  ]);

  return { definitions, handlers, progress: () => reads + revision,
    async commit() {
      if (!revision) return;
      signal.throwIfAborted();
      const text = knowledgeHtmlText(html);
      const content = reportDocument(html);
      const relativePath = join(projectId, documentId + '-' + newId() + '.html');
      const nextPath = ownedBlob(blobRoot, relativePath);
      const version = row.index_version + 1;
      try {
        await writeFile(nextPath, content, { flag: 'wx' });
        signal.throwIfAborted();
        const updated = Date.now();
        store.transaction(() => {
          const result = store.run(`UPDATE knowledge_nodes SET blob_path = ?, content_md = ?, size = ?, state = 'indexing',
            error = NULL, index_version = ?, updated = ? WHERE id = ? AND project_id = ? AND blob_path = ? AND name = ? AND index_version = ?`,
          relativePath, text, Buffer.byteLength(content), version, updated, documentId, projectId, row.blob_path, row.name, row.index_version);
          if (!result.changes) throw new PublicError(409, '报告已被修改或删除，本次编辑未保存。');
          store.run('UPDATE projects SET updated = ? WHERE id = ?', updated, projectId);
        });
      } catch (error) {
        if (error.code !== 'EEXIST') await rm(nextPath, { force: true }).catch(() => {});
        throw error;
      }
      await rm(previousPath, { force: true }).catch(() => {});
      onProgress?.('报告已保存，正在更新索引…');
      await indexKnowledgeNode({ store, vectorStore, embedder, newId, projectId, nodeId: documentId, name: row.name,
        text, expectedVersion: version }).catch(() => {
        store.run("UPDATE knowledge_nodes SET state = 'failed', error = ? WHERE id = ? AND project_id = ? AND index_version = ?",
          '报告已保存，但索引更新失败，请重新索引。', documentId, projectId, version);
      });
    }
  };
}
