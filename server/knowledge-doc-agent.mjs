import { PublicError } from './models.mjs';
import { indexKnowledgeNode } from './knowledge.mjs';

const nodeTypes = new Set(['paragraph', 'heading', 'text', 'hardBreak', 'bulletList', 'orderedList',
  'listItem', 'blockquote', 'codeBlock', 'horizontalRule', 'table', 'tableRow', 'tableCell', 'tableHeader']);
const markTypes = new Set(['bold', 'italic', 'strike', 'underline', 'code', 'link', 'textStyle', 'highlight', 'subscript', 'superscript']);

function validateBlocks(blocks) {
  let count = 0;
  function visit(node, depth) {
    if (++count > 20000 || depth > 24 || !node || typeof node !== 'object' || !nodeTypes.has(node.type)) {
      throw new PublicError(400, '文档节点无效，请使用段落、标题、列表或表格等标准节点。');
    }
    if (node.type === 'text' && (typeof node.text !== 'string' || !node.text)) throw new PublicError(400, '文字节点不能为空。');
    if (node.content !== undefined) {
      if (!Array.isArray(node.content)) throw new PublicError(400, '节点 content 必须是数组。');
      node.content.forEach(child => visit(child, depth + 1));
    }
    const children = node.content ?? [];
    const childTypes = children.map(child => child.type);
    const invalid = ['paragraph', 'heading'].includes(node.type) ? childTypes.some(type => !['text', 'hardBreak'].includes(type))
      : node.type === 'codeBlock' ? childTypes.some(type => type !== 'text')
      : ['text', 'hardBreak', 'horizontalRule'].includes(node.type) ? children.length > 0
      : ['bulletList', 'orderedList'].includes(node.type) ? !children.length || childTypes.some(type => type !== 'listItem')
      : node.type === 'listItem' ? childTypes[0] !== 'paragraph' || childTypes.some(type => ['text', 'hardBreak', 'listItem', 'tableRow', 'tableCell', 'tableHeader'].includes(type))
      : node.type === 'table' ? !children.length || childTypes.some(type => type !== 'tableRow')
      : node.type === 'tableRow' ? !children.length || childTypes.some(type => !['tableCell', 'tableHeader'].includes(type))
      : !children.length || childTypes.some(type => ['text', 'hardBreak', 'listItem', 'tableRow', 'tableCell', 'tableHeader'].includes(type));
    if (invalid || (node.type === 'heading' && node.attrs?.level !== undefined && ![1, 2, 3, 4, 5, 6].includes(node.attrs.level))) throw new PublicError(400, '文档块的子节点或标题级别无效。');
    if (node.marks !== undefined) {
      if (!Array.isArray(node.marks) || node.marks.some(mark => !mark || !markTypes.has(mark.type)
        || (mark.type === 'link' && !/^(https?:\/\/|mailto:|#|\/)/i.test(mark.attrs?.href ?? '')))) {
        throw new PublicError(400, '文字格式或链接无效。');
      }
    }
  }
  blocks.forEach(block => {
    if (['text', 'hardBreak', 'tableRow', 'tableCell', 'tableHeader', 'listItem'].includes(block?.type)) {
      throw new PublicError(400, '顶层必须是段落、标题、列表、表格等块节点。');
    }
    visit(block, 0);
  });
}

function plainText(node) {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  const separator = ['paragraph', 'heading'].includes(node.type) ? '' : node.type === 'tableRow' ? '\t' : '\n\n';
  const text = (node.content ?? []).map(plainText).join(separator);
  return node.type === 'heading' ? '#'.repeat(Math.min(6, Math.max(1, node.attrs?.level ?? 1))) + ' ' + text : text;
}

export function createKnowledgeDocumentTools({ store, projectId, documentId, selection, vectorStore, embedder, newId, signal, onProgress }) {
  const original = store.get("SELECT * FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'doc'", documentId, projectId);
  if (!original) throw new PublicError(404, '找不到可编辑的当前文档。');
  let draft;
  try { draft = JSON.parse(original.content_json); } catch { /* handled below */ }
  if (draft?.type !== 'doc' || !Array.isArray(draft.content)) throw new PublicError(400, '当前文档结构无效。');
  if (selection) {
    const textOf = node => node.type === 'text' ? node.text : (node.content ?? []).map(textOf).join(['paragraph', 'heading', 'codeBlock'].includes(node.type) ? '' : '\n\n');
    const normalize = text => text.replace(/\s+/gu, '');
    const range = draft.content.slice(selection.startBlock, selection.endBlock + 1).map(textOf).join('\n\n');
    if (selection.endBlock >= draft.content.length || !normalize(range).includes(normalize(selection.text))) {
      throw new PublicError(409, '引用内容与当前文档不一致，请重新选择文字。');
    }
  }
  let title = original.name;
  let revision = 0;
  let read = false;
  let reads = 0;
  const definitions = [
    { type: 'function', function: {
      name: 'read_document', description: '读取当前正在编辑的文档。返回从零开始编号的顶层块和草稿版本；长文档可分段读取。修改前必须先读取。',
      parameters: { type: 'object', properties: { start: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, additionalProperties: false }
    } },
    { type: 'function', function: {
      name: 'edit_document', description: '在当前文档草稿中插入、替换或删除顶层块，保留其他块。blocks 使用 Tiptap JSON，例如 [{"type":"paragraph","content":[{"type":"text","text":"新内容"}]}]。支持标题、列表、表格及文字格式。按最新 revision 编辑；成功后会返回新版本。最终答复成功后统一保存。',
      parameters: { type: 'object', properties: {
        revision: { type: 'integer' }, start: { type: 'integer', minimum: 0 }, delete_count: { type: 'integer', minimum: 0 },
        blocks: { type: 'array', items: { type: 'object', additionalProperties: true } },
        title: { type: 'string', description: '需要重命名文档时填写，否则省略。' }
      }, required: ['revision', 'start', 'delete_count', 'blocks'], additionalProperties: false }
    } }
  ];
  const handlers = new Map([
    ['read_document', async ({ start = selection?.startBlock ?? 0, limit = 12 }) => {
      if (!Number.isInteger(start) || start < 0 || start > draft.content.length || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new PublicError(400, '读取范围无效。');
      const blocks = draft.content.slice(start, start + limit).map((block, index) => ({ index: start + index, block }));
      const result = JSON.stringify({ title, revision, total: draft.content.length, blocks, ...(selection ? { selection } : {}) });
      if (Buffer.byteLength(result) > 90000) throw new PublicError(400, '读取内容过多，请减小 limit。');
      read = true;
      reads++;
      onProgress?.('正在阅读当前文档…');
      return result;
    }],
    ['edit_document', async ({ revision: expected, start, delete_count: remove, blocks, title: nextTitle }) => {
      if (!read || expected !== revision) throw new PublicError(409, '请先读取文档并使用最新的草稿 revision。');
      if (!Number.isInteger(start) || !Number.isInteger(remove) || start < 0 || remove < 0 || start + remove > draft.content.length || !Array.isArray(blocks)) throw new PublicError(400, '修改范围无效。');
      if (nextTitle !== undefined && (typeof nextTitle !== 'string' || !nextTitle.trim() || nextTitle.trim().length > 180 || /[/\\\u0000-\u001f\u007f]/u.test(nextTitle))) throw new PublicError(400, '文档标题无效。');
      validateBlocks(blocks);
      const content = [...draft.content.slice(0, start), ...blocks, ...draft.content.slice(start + remove)];
      const next = { ...draft, content: content.length ? content : [{ type: 'paragraph' }] };
      if (Buffer.byteLength(JSON.stringify(next)) > 2 * 1024 * 1024) throw new PublicError(413, '文档内容超过大小限制。');
      draft = next;
      if (nextTitle !== undefined) title = nextTitle.trim();
      revision++;
      onProgress?.('正在修改当前文档…');
      return JSON.stringify({ ok: true, revision, total: draft.content.length, title });
    }]
  ]);
  return { definitions, handlers, progress: () => revision + reads,
    async commit() {
      if (!revision) return;
      signal.throwIfAborted();
      const text = plainText(draft).trim();
      const json = JSON.stringify(draft);
      const now = Date.now();
      store.transaction(() => {
        const current = store.get('SELECT index_version, content_json, name FROM knowledge_nodes WHERE id = ? AND project_id = ?', documentId, projectId);
        if (!current || current.index_version !== original.index_version || current.content_json !== original.content_json || current.name !== original.name) throw new PublicError(409, '文档已被修改，本次 Agent 编辑未保存。请刷新后重试。');
        store.run('UPDATE knowledge_nodes SET name = ?, content_json = ?, content_md = ?, size = ?, state = ?, error = NULL, index_version = ?, updated = ? WHERE id = ? AND project_id = ?',
          title, json, text, Buffer.byteLength(text || json), text ? 'indexing' : 'ready', original.index_version + 1, now, documentId, projectId);
        store.run('UPDATE projects SET updated = ? WHERE id = ?', now, projectId);
      });
      onProgress?.('文档已保存，正在更新索引…');
      await indexKnowledgeNode({ store, vectorStore, embedder, newId, projectId, nodeId: documentId,
        name: title, text, expectedVersion: original.index_version + 1 }).catch(() => {
        store.run("UPDATE knowledge_nodes SET state = 'failed', error = ? WHERE id = ? AND project_id = ? AND index_version = ?",
          '文档已保存，但索引更新失败，请重新索引。', documentId, projectId, original.index_version + 1);
      });
    }
  };
}
