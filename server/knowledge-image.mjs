import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { imageSize } from 'image-size';
import { PublicError } from './models.mjs';

export const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const maxInputPixels = 25_000_000;
const maxLongEdge = 1024;
const maxModelBytes = 500 * 1024;

export function isVisualKnowledgeChunk(ext, content) {
  return imageExtensions.has(ext) && content === '';
}

export async function prepareKnowledgeImage(bytes) {
  try {
    const { width, height, type } = imageSize(bytes);
    if (!width || !height || !['png', 'jpg', 'webp', 'gif', 'bmp'].includes(type)) {
      throw new PublicError(422, '无法读取图片，请上传有效的 PNG、JPEG、WebP、GIF 或 BMP 文件。');
    }
    if (width * height > maxInputPixels) {
      throw new PublicError(413, '图片超过 2500 万像素，请缩小尺寸后上传。');
    }
    const source = await loadImage(bytes);
    const scale = Math.min(1, maxLongEdge / Math.max(source.width, source.height));
    const canvas = createCanvas(Math.max(1, Math.round(source.width * scale)), Math.max(1, Math.round(source.height * scale)));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    for (const quality of [80, 65, 50, 35, 20, 10]) {
      const jpeg = canvas.toBuffer('image/jpeg', quality);
      if (jpeg.length <= maxModelBytes) return 'data:image/jpeg;base64,' + jpeg.toString('base64');
    }
    throw new PublicError(413, '压缩后的图片仍然过大，请缩小图片后上传。');
  } catch (error) {
    if (error instanceof PublicError) throw error;
    throw new PublicError(422, '无法解码图片，请检查文件格式或重新导出。');
  }
}

export function makeKnowledgeImageLoader(store, blobRoot) {
  const root = resolve(blobRoot);
  return async (projectId, nodeId) => {
    const node = store.get(
      "SELECT ext, blob_path FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'file' AND inline_doc_id IS NULL",
      nodeId, projectId
    );
    if (!node?.blob_path || !imageExtensions.has(node.ext)) return null;
    const file = resolve(root, node.blob_path);
    if (!file.startsWith(root + sep)) throw new PublicError(400, '图片存储路径无效。');
    const bytes = await readFile(file);
    return prepareKnowledgeImage(bytes);
  };
}
