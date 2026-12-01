import { rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { PublicError } from './models.mjs';

const localOrigin = 'http://knowledge-inline.invalid';

export function knowledgeInlineImageIds(content, projectId) {
  const ids = new Set();
  const pending = [content];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      pending.push(...node);
      continue;
    }
    if (node.type === 'image' && typeof node.attrs?.src === 'string') {
      try {
        const url = new URL(node.attrs.src, localOrigin);
        const match = url.pathname.match(/\/api\/projects\/([^/]+)\/knowledge\/items\/([^/]+)\/raw$/);
        if (url.origin === localOrigin && match && decodeURIComponent(match[1]) === projectId) {
          ids.add(decodeURIComponent(match[2]));
        }
      } catch {
        // 忽略无效或外部图片地址；只管理本知识库 API 上传的图片。
      }
    }
    if (node.content && typeof node.content === 'object') pending.push(node.content);
  }
  return ids;
}

export function staleKnowledgeInlineImages(store, projectId, documentId, content) {
  const referenced = knowledgeInlineImageIds(content, projectId);
  for (const imageId of referenced) {
    const image = store.get(
      "SELECT id FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id = ? AND node_type = 'file'",
      imageId, projectId, documentId
    );
    if (!image) throw new PublicError(400, '文档引用的图片文件不存在或不属于当前文档，请重新插入图片。');
  }
  return store.all(
    'SELECT id, blob_path, state FROM knowledge_nodes WHERE project_id = ? AND inline_doc_id = ?',
    projectId, documentId
  ).filter(image => image.state !== 'uploading' && !referenced.has(image.id));
}

export async function removeKnowledgeInlineImageBlobs(blobRoot, images) {
  if (!blobRoot || !images.length) return;
  const root = resolve(blobRoot);
  await Promise.all(images.map(({ blob_path: relativePath }) => {
    if (!relativePath) return Promise.resolve();
    const fullPath = resolve(root, relativePath);
    if (!fullPath.startsWith(root + sep)) return Promise.resolve();
    return rm(fullPath, { force: true });
  }));
}
