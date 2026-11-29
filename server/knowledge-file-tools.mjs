import { PublicError } from './models.mjs';
import { resolveScopedNodes } from './knowledge-rag.mjs';

export function createKnowledgeFileTools({ store, projectId, folderId, cite }) {
  let calls = 0;
  const definitions = [
    { type: 'function', function: {
      name: 'list_knowledge_files', description: '按名称查找或分页列出当前知识库可读取的文件和文档，返回文件 id、路径和解析状态。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30 } }, additionalProperties: false }
    } },
    { type: 'function', function: {
      name: 'read_knowledge_file', description: '按文件 id 分段读取其他文档、PDF、Office 或文本文件的已解析正文，不依赖向量检索。返回来源编号与字符分页信息。图片没有文字时会明确说明。',
      parameters: { type: 'object', properties: { file_id: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 20000 } }, required: ['file_id'], additionalProperties: false }
    } }
  ];
  const nodes = () => resolveScopedNodes(store, projectId, folderId, { includeUnready: true });
  const range = (value, max, label) => {
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new PublicError(400, label + '无效。');
    return value;
  };
  const handlers = new Map([
    ['list_knowledge_files', async ({ query = '', offset = 0, limit = 20 }) => {
      range(offset, 1000000, '分页位置'); range(limit, 30, '每页数量');
      if (!limit || typeof query !== 'string' || query.length > 180) throw new PublicError(400, '查询或分页参数无效。');
      calls++;
      const key = query.trim().normalize('NFKC').toLowerCase();
      const files = nodes().filter(node => !key || node.name.normalize('NFKC').toLowerCase().includes(key));
      return JSON.stringify({ total: files.length, offset, files: files.slice(offset, offset + limit).map(node => ({
        id: node.id, name: node.name, folder: node.folderPath, type: node.nodeType, state: node.state, size: node.size
      })) });
    }],
    ['read_knowledge_file', async ({ file_id: fileId, offset = 0, length = 12000 }) => {
      range(offset, 10000000, '读取位置'); range(length, 20000, '读取长度');
      if (!length || typeof fileId !== 'string') throw new PublicError(400, '文件或读取范围无效。');
      const node = nodes().find(item => item.id === fileId);
      if (!node) throw new PublicError(404, '当前知识库或目录中找不到该文件。');
      calls++;
      const body = store.get('SELECT content_md FROM knowledge_nodes WHERE id = ? AND project_id = ?', fileId, projectId)?.content_md ?? '';
      const text = body.slice(offset, offset + length);
      if (!body.trim()) return JSON.stringify({ status: 'no_readable_text', file: node.name, state: node.state,
        detail: '该文件没有可读取的正文，可能是纯图片或尚未解析完成。' });
      const source = cite({ chunkId: `file:${node.id}:${offset}`, nodeId: node.id, name: node.name,
        folderPath: node.folderPath, content: text, highlight: text.slice(0, 180) });
      return JSON.stringify({ status: 'ok', source: source.number, file: node.name, folder: node.folderPath,
        offset, totalCharacters: body.length, nextOffset: offset + text.length < body.length ? offset + text.length : null, text });
    }]
  ]);
  return { definitions, handlers, get calls() { return calls; } };
}
