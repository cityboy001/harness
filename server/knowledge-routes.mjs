import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { imageSize } from 'image-size';
import { PublicError } from './models.mjs';
import {
  imageExtensions,
  htmlExtensions,
  knowledgeHtmlFragment,
  knowledgeHtmlText,
  indexKnowledgeNode,
  knowledgeConcurrentParseLimit,
  knowledgeFileType,
  knowledgeMimeType,
  knowledgeNodeLimit,
  knowledgeUploadLimit,
  parseXlsxPreview,
  supplementPdfText
} from './knowledge.mjs';
import { prepareKnowledgeImage } from './knowledge-image.mjs';
import { knowledgeInlineImageIds, removeKnowledgeInlineImageBlobs, staleKnowledgeInlineImages } from './knowledge-inline-images.mjs';
import { quickSearchKnowledgeNodes, searchKnowledgeFiles } from './knowledge-rag.mjs';

const nodeColumns = 'id, parent_id, node_type, name, ext, mime, size, state, chunk_count, error, created, updated';
const defaultDocJson = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
const imageExtByType = {
  png: ['.png'], jpg: ['.jpg', '.jpeg'], webp: ['.webp'], gif: ['.gif'], bmp: ['.bmp']
};

async function validateInlineImage(ext, bytes) {
  try {
    const image = imageSize(bytes);
    if (!image.width || !image.height || !imageExtByType[image.type]?.includes(ext)) {
      throw new PublicError(422, '图片内容与文件格式不匹配，请重新选择图片。');
    }
    await prepareKnowledgeImage(bytes);
  } catch (error) {
    if (error instanceof PublicError) throw error;
    throw new PublicError(422, '无法读取这张图片，请重新选择 PNG、JPEG、WebP、GIF 或 BMP 文件。');
  }
}

function validateNodeName(value, label = '名称', max = 180) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > max) throw new PublicError(400, `${label}长度应为 1–${max} 个字符。`);
  if (/[/\\\u0000-\u001f\u007f]/u.test(name)) throw new PublicError(400, `${label}不能包含斜杠或控制字符。`);
  return name;
}

function safeBlobPath(blobRoot, relativePath) {
  const root = resolve(blobRoot);
  const full = resolve(blobRoot, relativePath);
  if (!full.startsWith(root + sep)) {
    throw new PublicError(400, '文件路径无效。');
  }
  return full;
}

export function registerKnowledgeRoutes(app, {
  root, store, ownedProject, newId, parser, embedder, reranker, vectorStore, blobRoot, loadImage, limit, modelConfig, completeText
}) {
  const basePath = root + '/projects/:id/knowledge';
  const activeChecks = new Set();
  const activeIndexes = new Set();

  function library(request) {
    const item = ownedProject(request);
    if (item.kind !== 'knowledge') throw new PublicError(404, '知识库不存在。');
    return item;
  }

  function assertFolderParent(projectId, parentId) {
    if (parentId == null || parentId === '') return null;
    if (typeof parentId !== 'string') throw new PublicError(400, '父目录标识无效。');
    const folder = store.get(
      'SELECT id, node_type FROM knowledge_nodes WHERE id = ? AND project_id = ?',
      parentId, projectId
    );
    if (!folder || folder.node_type !== 'folder') {
      throw new PublicError(404, '目标文件夹不存在。');
    }
    return folder.id;
  }

  function assertNotDescendant(projectId, nodeId, targetParentId) {
    if (!targetParentId) return;
    if (targetParentId === nodeId) throw new PublicError(400, '不能将文件夹移动到自身下面。');
    const rows = store.all('SELECT id, parent_id FROM knowledge_nodes WHERE project_id = ?', projectId);
    const parentById = new Map(rows.map((r) => [r.id, r.parent_id]));
    const seen = new Set();
    let cur = targetParentId;
    while (cur && !seen.has(cur)) {
      if (cur === nodeId) throw new PublicError(400, '不能将文件夹移动到自己的子目录下面。');
      seen.add(cur);
      cur = parentById.get(cur);
    }
  }

  function collectSubtree(projectId, rootNodeId) {
    const rows = store.all(
      'SELECT id, parent_id, blob_path, node_type, inline_doc_id FROM knowledge_nodes WHERE project_id = ?',
      projectId
    );
    const childrenMap = new Map();
    const byId = new Map();
    for (const row of rows) {
      byId.set(row.id, row);
      if (!row.parent_id) continue;
      const list = childrenMap.get(row.parent_id);
      if (list) list.push(row.id);
      else childrenMap.set(row.parent_id, [row.id]);
    }
    const collected = [];
    const queue = [rootNodeId];
    const visited = new Set([rootNodeId]);
    while (queue.length) {
      const id = queue.shift();
      const node = byId.get(id);
      if (node) collected.push(node);
      for (const childId of childrenMap.get(id) ?? []) {
        if (!visited.has(childId)) {
          visited.add(childId);
          queue.push(childId);
        }
      }
    }
    const subtreeDocuments = new Set(collected.filter(node => node.node_type === 'doc').map(node => node.id));
    for (const node of rows) {
      if (node.inline_doc_id && subtreeDocuments.has(node.inline_doc_id) && !visited.has(node.id)) {
        visited.add(node.id);
        collected.push(node);
      }
    }
    return collected;
  }

  function scheduleIndex({ projectId, nodeId, name, text, image, expectedVersion }) {
    const key = `${nodeId}:${expectedVersion}`;
    if (activeIndexes.has(key)) return;
    activeIndexes.add(key);
    void (async () => {
      const visual = image === undefined && embedder.multimodal ? await loadImage(projectId, nodeId) : image;
      await indexKnowledgeNode({
        store, vectorStore, embedder, newId, projectId, nodeId, name, text, image: visual, expectedVersion, background: true
      });
    })().catch((error) => {
      const current = store.get('SELECT index_version FROM knowledge_nodes WHERE id = ? AND project_id = ?', nodeId, projectId);
      if (!current || current.index_version !== expectedVersion) return;
      const msg = error instanceof PublicError ? error.message : '向量化索引失败，请检查向量模型配置后点击重试。';
      store.run("UPDATE knowledge_nodes SET state = 'failed', error = ?, updated = ? WHERE id = ?", msg, Date.now(), nodeId);
    }).finally(() => {
      activeIndexes.delete(key);
    });
  }

  async function withPdfText(node, text) {
    if (node.ext !== '.pdf' || !node.blob_path) return text;
    const bytes = await readFile(safeBlobPath(blobRoot, node.blob_path)).catch(() => null);
    return bytes ? supplementPdfText(text, bytes) : text;
  }

  async function pollParsingNode(node, projectId) {
    const { id, name, batch, updated, index_version: version } = node;
    if (activeChecks.has(id)) return;
    const now = Date.now();
    const changed = store.run(
      "UPDATE knowledge_nodes SET checked = ? WHERE id = ? AND state = 'parsing' AND checked <= ?",
      now, id, now - 5000
    ).changes;
    if (!changed) return;
    activeChecks.add(id);
    try {
      if (now - updated > 24 * 3600000) throw new PublicError(422, '解析任务已超时，请重新上传。');
      const parsed = await parser.check(batch, { allowEmptyText: imageExtensions.has(node.ext) });
      if (parsed !== null) {
        const text = await withPdfText(node, parsed);
        const isImage = imageExtensions.has(node.ext);
        const image = isImage && embedder.multimodal ? await loadImage(projectId, id) : null;
        const nextVersion = version + 1;
        const shouldIndex = Boolean(text || image);
        const { changes } = store.run(
          "UPDATE knowledge_nodes SET content_md = ?, state = ?, batch = NULL, error = NULL, image_ocr = ?, index_version = ?, updated = ? WHERE id = ? AND index_version = ? AND state = 'parsing'",
          text, shouldIndex ? 'indexing' : 'ready', isImage ? 2 : 0, nextVersion, Date.now(), id, version
        );
        if (changes && shouldIndex) {
          scheduleIndex({ projectId, nodeId: id, name, text, image, expectedVersion: nextVersion });
        }
      }
    } catch (error) {
      if (error instanceof PublicError && error.statusCode < 500) {
        store.run(
          "UPDATE knowledge_nodes SET state = 'failed', error = ?, batch = NULL, updated = ? WHERE id = ?",
          error.message, Date.now(), id
        );
      }
    } finally {
      activeChecks.delete(id);
    }
  }

  async function startImageOcr(node, projectId) {
    const { changes } = store.run(
      "UPDATE knowledge_nodes SET state = 'uploading', image_ocr = 1, error = NULL, updated = ? WHERE id = ? AND project_id = ? AND state IN ('ready', 'failed')",
      Date.now(), node.id, projectId
    );
    if (!changes) return;
    try {
      const bytes = await readFile(safeBlobPath(blobRoot, node.blob_path));
      const { batch } = await parser.submit(node.name, bytes);
      store.run("UPDATE knowledge_nodes SET state = 'parsing', batch = ?, checked = 0, updated = ? WHERE id = ?", batch, Date.now(), node.id);
    } catch (error) {
      store.run("UPDATE knowledge_nodes SET state = 'failed', error = ?, updated = ? WHERE id = ?",
        error instanceof PublicError ? error.message : '无法提交图片 OCR，请重新索引。', Date.now(), node.id);
    }
  }

  // 获取完整目录树与文件列表，同时推进解析中的 MinerU 任务
  app.get(basePath + '/tree', async (request) => {
    const project = library(request);
    const pending = store.all(
      "SELECT id, name, batch, updated, index_version, ext, blob_path FROM knowledge_nodes WHERE project_id = ? AND state = 'parsing'",
      project.id
    );
    await Promise.all(pending.map((row) => pollParsingNode(row, project.id)));
    if (parser.enabled) {
      const { count } = store.get(
        "SELECT count(*) AS count FROM knowledge_nodes WHERE project_id = ? AND state IN ('uploading', 'parsing')", project.id
      );
      const slots = knowledgeConcurrentParseLimit - count;
      if (slots > 0) {
        const legacyImages = store.all(
          "SELECT id, name, blob_path FROM knowledge_nodes WHERE project_id = ? AND node_type = 'file' AND inline_doc_id IS NULL AND ext = '.png' AND state = 'ready' AND image_ocr = 0 AND coalesce(content_md, '') = '' LIMIT ?",
          project.id, slots
        );
        for (const node of legacyImages) void startImageOcr(node, project.id);
      }
    }
    const nodes = store.all(
      `SELECT ${nodeColumns} FROM knowledge_nodes
       WHERE project_id = ? AND inline_doc_id IS NULL
       ORDER BY CASE WHEN node_type = 'folder' THEN 0 ELSE 1 END, updated DESC, created DESC`,
      project.id
    );
    return {
      mineru: parser.enabled,
      embedding: embedder.enabled,
      imageEmbedding: embedder.multimodal,
      rerank: Boolean(reranker),
      nodes
    };
  });

  app.get(basePath + '/folders', async (request) => {
    const project = library(request);
    return store.all("SELECT id, name, parent_id FROM knowledge_nodes WHERE project_id = ? AND node_type = 'folder'", project.id);
  });

  // 新建文件夹
  app.post(basePath + '/folders', async (request, reply) => {
    const project = library(request);
    const name = validateNodeName(request.body?.name, '文件夹名称', 100);
    const parentId = assertFolderParent(project.id, request.body?.parentId);
    const total = store.get('SELECT count(*) AS total FROM knowledge_nodes WHERE project_id = ?', project.id).total;
    if (total >= knowledgeNodeLimit) throw new PublicError(409, `单个知识库最多保存 ${knowledgeNodeLimit} 个节点。`);
    const now = Date.now();
    const id = newId();
    store.run(
      `INSERT INTO knowledge_nodes (id, project_id, parent_id, node_type, name, state, created, updated)
       VALUES (?, ?, ?, 'folder', ?, 'ready', ?, ?)`,
      id, project.id, parentId, name, now, now
    );
    store.run('UPDATE projects SET updated = ? WHERE id = ?', now, project.id);
    return reply.code(201).send(store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, id));
  });

  // 新建自建在线文档（Yiitap 编辑器可编辑）
  app.post(basePath + '/docs', async (request, reply) => {
    const project = library(request);
    const name = validateNodeName(request.body?.name ?? '未命名文档', '文档标题', 180);
    const parentId = assertFolderParent(project.id, request.body?.parentId);
    const total = store.get('SELECT count(*) AS total FROM knowledge_nodes WHERE project_id = ?', project.id).total;
    if (total >= knowledgeNodeLimit) throw new PublicError(409, `单个知识库最多保存 ${knowledgeNodeLimit} 个节点。`);
    const now = Date.now();
    const id = newId();
    store.run(
      `INSERT INTO knowledge_nodes (id, project_id, parent_id, node_type, name, content_json, content_md, state, created, updated)
       VALUES (?, ?, ?, 'doc', ?, ?, '', 'ready', ?, ?)`,
      id, project.id, parentId, name, defaultDocJson, now, now
    );
    store.run('UPDATE projects SET updated = ? WHERE id = ?', now, project.id);
    return reply.code(201).send(store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, id));
  });

  // 获取单个节点详情（文档返回 JSON+Markdown，文件返回解析正文）
  app.get(basePath + '/items/:itemId', async (request) => {
    const project = library(request);
    const node = store.get(
      `SELECT ${nodeColumns}, content_json, content_md FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id IS NULL`,
      request.params.itemId, project.id
    );
    if (!node) throw new PublicError(404, '找不到该知识库条目。');
    return node;
  });

  app.get(basePath + '/items/:itemId/html-preview', async (request) => {
    const project = library(request);
    const row = store.get("SELECT ext, blob_path FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'file'",
      request.params.itemId, project.id);
    if (!row?.blob_path || !htmlExtensions.has(row.ext)) throw new PublicError(404, '找不到 HTML 报告。');
    const bytes = await readFile(safeBlobPath(blobRoot, row.blob_path));
    return { html: knowledgeHtmlFragment(bytes) };
  });

  // 重命名或移动目录位置
  app.patch(basePath + '/items/:itemId', async (request) => {
    const project = library(request);
    const existing = store.get(
      `SELECT ${nodeColumns}, content_md, index_version FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id IS NULL`,
      request.params.itemId, project.id
    );
    if (!existing) throw new PublicError(404, '找不到该知识库条目。');

    let nextName = existing.name;
    let nameChanged = false;
    if (request.body?.name !== undefined) {
      nextName = validateNodeName(request.body.name, existing.node_type === 'folder' ? '文件夹名称' : '名称', 180);
      nameChanged = nextName !== existing.name;
    }

    let nextParentId = existing.parent_id;
    if (Object.hasOwn(request.body ?? {}, 'parentId')) {
      nextParentId = assertFolderParent(project.id, request.body.parentId);
      if (existing.node_type === 'folder') {
        assertNotDescendant(project.id, existing.id, nextParentId);
      }
    }

    const now = Date.now();
    const indexable = existing.content_md || (embedder.multimodal && imageExtensions.has(existing.ext));
    const shouldReindex = nameChanged && indexable && existing.state === 'ready';
    const nextVersion = shouldReindex ? existing.index_version + 1 : existing.index_version;
    store.run(
      'UPDATE knowledge_nodes SET name = ?, parent_id = ?, index_version = ?, state = ?, updated = ? WHERE id = ?',
      nextName, nextParentId, nextVersion, shouldReindex ? 'indexing' : existing.state, now, existing.id
    );
    store.run('UPDATE projects SET updated = ? WHERE id = ?', now, project.id);

    if (shouldReindex) {
      scheduleIndex({
        projectId: project.id,
        nodeId: existing.id,
        name: nextName,
        text: existing.content_md,
        expectedVersion: nextVersion
      });
    }

    return store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, existing.id);
  });

  // 保存自建文档内容并触发切片向量化更新
  app.register(async (docScope) => {
    docScope.put(basePath + '/items/:itemId/doc', {
      bodyLimit: 4 * 1024 * 1024
    }, async (request) => {
      const project = library(request);
      const existing = store.get(
        'SELECT id, node_type, name, index_version FROM knowledge_nodes WHERE id = ? AND project_id = ?',
        request.params.itemId, project.id
      );
      if (!existing || existing.node_type !== 'doc') {
        throw new PublicError(404, '找不到可编辑的自建文档。');
      }
      const nextName = request.body?.name !== undefined
        ? validateNodeName(request.body.name, '文档标题', 180)
        : existing.name;
      const contentJsonRaw = request.body?.contentJson;
      if (!contentJsonRaw || typeof contentJsonRaw !== 'object') {
        throw new PublicError(400, '文档结构数据无效。');
      }
      const contentJson = JSON.stringify(contentJsonRaw);
      const contentMd = typeof request.body?.contentMd === 'string' ? request.body.contentMd : '';
      const size = Buffer.byteLength(contentMd || contentJson, 'utf8');
      const now = Date.now();
      const nextVersion = existing.index_version + 1;
      const nextState = contentMd.trim() ? 'indexing' : 'ready';
      const staleImages = staleKnowledgeInlineImages(store, project.id, existing.id, contentJsonRaw);

      store.transaction(() => {
        store.run(
          `UPDATE knowledge_nodes
           SET name = ?, content_json = ?, content_md = ?, size = ?, state = ?, error = NULL, index_version = ?, updated = ?
           WHERE id = ?`,
          nextName, contentJson, contentMd, size, nextState, nextVersion, now, existing.id
        );
        for (const image of staleImages) {
          store.run('DELETE FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id = ?',
            image.id, project.id, existing.id);
        }
        store.run('UPDATE projects SET updated = ? WHERE id = ?', now, project.id);
      });
      await removeKnowledgeInlineImageBlobs(blobRoot, staleImages);

      if (contentMd.trim()) {
        scheduleIndex({
          projectId: project.id,
          nodeId: existing.id,
          name: nextName,
          text: contentMd,
          expectedVersion: nextVersion
        });
      } else {
        await indexKnowledgeNode({
          store, vectorStore, embedder, newId,
          projectId: project.id,
          nodeId: existing.id,
          name: nextName,
          text: '',
          expectedVersion: nextVersion
        });
      }

      return store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, existing.id);
    });
  });

  // 手动重新触发某个文档或文件的向量化索引
  app.post(basePath + '/items/:itemId/reindex', async (request) => {
    const project = library(request);
    const node = store.get(
      'SELECT id, node_type, name, content_md, index_version, ext, blob_path, state, image_ocr FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id IS NULL',
      request.params.itemId, project.id
    );
    if (!node || node.node_type === 'folder') throw new PublicError(404, '找不到可重建索引的文件或文档。');
    if (!['ready', 'failed'].includes(node.state)) throw new PublicError(409, '文件正在处理中，请稍后重试。');
    if (imageExtensions.has(node.ext) && parser.enabled && node.image_ocr !== 2 && !node.content_md?.trim()) {
      await startImageOcr(node, project.id);
      return store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, node.id);
    }
    const visual = embedder.multimodal && imageExtensions.has(node.ext);
    const text = htmlExtensions.has(node.ext) && node.blob_path
      ? knowledgeHtmlText(knowledgeHtmlFragment(await readFile(safeBlobPath(blobRoot, node.blob_path))))
      : await withPdfText(node, node.content_md ?? '');
    if (!text.trim() && !visual) {
      throw new PublicError(409, '该条目还没有可索引的正文内容，请先等待解析完成或补充内容。');
    }
    const image = visual ? await loadImage(project.id, node.id) : null;
    const nextVersion = node.index_version + 1;
    const { changes } = store.run(
      "UPDATE knowledge_nodes SET content_md = ?, state = 'indexing', error = NULL, index_version = ?, updated = ? WHERE id = ? AND index_version = ?",
      text, nextVersion, Date.now(), node.id, node.index_version
    );
    if (changes) scheduleIndex({
      projectId: project.id,
      nodeId: node.id,
      name: node.name,
      text,
      image,
      expectedVersion: nextVersion
    });
    const latest = store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, node.id);
    if (!latest) throw new PublicError(404, '找不到可重建索引的文件或文档。');
    return latest;
  });

  // 删除节点（若为文件夹则递归清理磁盘文件、SQLite 切片与 LanceDB 向量）
  app.delete(basePath + '/items/:itemId', async (request) => {
    const project = library(request);
    const target = store.get(
      'SELECT id FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id IS NULL',
      request.params.itemId, project.id
    );
    if (!target) throw new PublicError(404, '找不到要删除的条目。');
    const subtree = collectSubtree(project.id, target.id);
    const nodeIds = subtree.map((n) => n.id);
    const running = store.get("SELECT chat_id FROM messages WHERE project_id = ? AND state = 'running'", project.id);
    if (running && nodeIds.includes(running.chat_id)) throw new PublicError(409, '请先停止该文档的 Agent，再删除文档。');
    const blobPaths = subtree.map((n) => n.blob_path).filter(Boolean);

    store.run('DELETE FROM knowledge_nodes WHERE id = ? AND project_id = ?', target.id, project.id);
    store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), project.id);

    await vectorStore.deleteNodeVectors(nodeIds);
    await Promise.all(blobPaths.map((rel) => rm(safeBlobPath(blobRoot, rel), { force: true })));
    return { ok: true, deleted: nodeIds.length };
  });

  // 原始二进制文件流式预览与下载（PDF 同源 iframe 放行）
  app.get(basePath + '/items/:itemId/raw', async (request, reply) => {
    const project = library(request);
    const node = store.get(
      "SELECT id, name, ext, mime, blob_path FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'file'",
      request.params.itemId, project.id
    );
    if (!node || !node.blob_path) throw new PublicError(404, '找不到原始文件。');
    const filePath = safeBlobPath(blobRoot, node.blob_path);
    const download = htmlExtensions.has(node.ext) || request.query?.download === '1';
    const disposition = download ? 'attachment' : 'inline';
    reply
      .header('Content-Type', node.mime || knowledgeMimeType(node.ext))
      .header('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(node.name)}`)
      .header('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'")
      .header('Cache-Control', 'private, max-age=300');
    return reply.send(createReadStream(filePath));
  });

  // XLSX 多工作表预览数据
  app.get(basePath + '/items/:itemId/sheet-preview', async (request) => {
    const project = library(request);
    const node = store.get(
      "SELECT id, name, ext, blob_path FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'file'",
      request.params.itemId, project.id
    );
    if (!node || !node.blob_path || node.ext !== '.xlsx') {
      throw new PublicError(404, '找不到可预览的 Excel 文件。');
    }
    const bytes = await readFile(safeBlobPath(blobRoot, node.blob_path));
    const anchors = [request.query.q].flat()
      .filter((value) => typeof value === 'string')
      .slice(0, 6)
      .map((value) => value.trim().slice(0, 90));
    return parseXlsxPreview(bytes, anchors);
  });

  async function saveKnowledgeFile(project, { name, ext = knowledgeFileType(name), parentId, bytes, extractedText, keepOnParseFailure = false }) {
    name = validateNodeName(name, '文件名');
    parentId = assertFolderParent(project.id, parentId);
    if (!bytes.length || bytes.length > knowledgeUploadLimit) throw new PublicError(413, '文件大小超过限制或文件为空。');
    const mime = knowledgeMimeType(ext);
    const isImage = imageExtensions.has(ext);
    const image = embedder.multimodal && isImage && !parser.enabled ? await prepareKnowledgeImage(bytes) : null;
    const counts = store.get(
      `SELECT count(*) AS total,
       count(CASE WHEN state IN ('uploading', 'parsing') THEN 1 END) AS pending
       FROM knowledge_nodes WHERE project_id = ?`,
      project.id
    );
    if (counts.total >= knowledgeNodeLimit) {
      throw new PublicError(409, `每个知识库最多保存 ${knowledgeNodeLimit} 个节点。`);
    }
    if (counts.pending >= knowledgeConcurrentParseLimit) {
      throw new PublicError(409, `该知识库同时最多解析 ${knowledgeConcurrentParseLimit} 个文件，请等待已有任务完成。`);
    }

    const id = newId();
    const relPath = join(project.id, id);
    const fullPath = safeBlobPath(blobRoot, relPath);
    const now = Date.now();

    assertFolderParent(project.id, parentId);
    store.run(
      `INSERT INTO knowledge_nodes (id, project_id, parent_id, node_type, name, ext, mime, size, blob_path, state, created, updated)
       VALUES (?, ?, ?, 'file', ?, ?, ?, ?, ?, 'uploading', ?, ?)`,
      id, project.id, parentId, name, ext, mime, bytes.length, relPath, now, now
    );

    try {
      await mkdir(join(blobRoot, project.id), { recursive: true });
      await writeFile(fullPath, bytes);
      if (!store.get('SELECT id FROM knowledge_nodes WHERE id = ?', id)) throw new PublicError(404, '目标目录已删除。');
      let parsed;
      try {
        parsed = extractedText !== undefined ? { text: extractedText }
          : image ? { text: '' } : await parser.submit(name, bytes);
      } catch (error) {
        if (!keepOnParseFailure) throw error;
        const errorText = error instanceof PublicError ? error.message : '无法提取文件正文。';
        store.run("UPDATE knowledge_nodes SET state = 'failed', error = ?, updated = ? WHERE id = ?", errorText, Date.now(), id);
        store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), project.id);
        return store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, id);
      }
      const { batch, text } = parsed;
      if (batch) {
        store.run(
          "UPDATE knowledge_nodes SET state = 'parsing', batch = ?, image_ocr = ?, updated = ? WHERE id = ?",
          batch, isImage ? 1 : 0, Date.now(), id
        );
        store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), project.id);
        return store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, id);
      }

      if (!text?.trim() && !image) {
        store.run("UPDATE knowledge_nodes SET content_md = ?, state = 'ready', updated = ? WHERE id = ?", text, Date.now(), id);
        store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), project.id);
        return store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, id);
      }

      // 写入本地提取的正文并尝试向量化入库
      store.run(
        "UPDATE knowledge_nodes SET content_md = ?, state = 'indexing', updated = ? WHERE id = ?",
        text, Date.now(), id
      );
      try {
        await indexKnowledgeNode({
          store, vectorStore, embedder, newId,
          projectId: project.id,
          nodeId: id,
          name,
          text,
          image,
          expectedVersion: 1
        });
      } catch (indexError) {
        const msg = indexError instanceof PublicError ? indexError.message : '向量化索引失败，请检查向量模型配置后重试。';
        store.run("UPDATE knowledge_nodes SET state = 'failed', error = ?, updated = ? WHERE id = ?", msg, Date.now(), id);
      }
      store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), project.id);
      return store.get(`SELECT ${nodeColumns} FROM knowledge_nodes WHERE id = ?`, id);
    } catch (error) {
      store.run('DELETE FROM knowledge_nodes WHERE id = ?', id);
      await rm(fullPath, { force: true });
      if (error instanceof PublicError) throw error;
      throw new PublicError(502, '上传或解析服务暂时不可用，请重试。');
    }
  }

  // 上传原始文件到指定目录（支持拖拽直传）
  app.register(async (upload) => {
    upload.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    upload.post(basePath + '/items/:itemId/images', {
      bodyLimit: knowledgeUploadLimit,
      onRequest: async (request) => {
        const project = library(request);
        limit('knowledge-upload:' + project.user_id, 60, 3600000);
      }
    }, async (request, reply) => {
      const project = library(request);
      const document = store.get(
        "SELECT id, parent_id FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'doc' AND inline_doc_id IS NULL",
        request.params.itemId, project.id
      );
      if (!document) throw new PublicError(404, '找不到可插入图片的自建文档。');
      const name = validateNodeName(request.query?.name, '图片文件名', 180);
      const ext = knowledgeFileType(name);
      if (!imageExtensions.has(ext)) throw new PublicError(415, '只支持 PNG、JPEG、WebP、GIF 或 BMP 图片。');
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > knowledgeUploadLimit) {
        throw new PublicError(413, '图片文件超过大小限制或为空。');
      }
      await validateInlineImage(ext, bytes);

      const total = store.get('SELECT count(*) AS total FROM knowledge_nodes WHERE project_id = ?', project.id).total;
      if (total >= knowledgeNodeLimit) throw new PublicError(409, `单个知识库最多保存 ${knowledgeNodeLimit} 个节点。`);

      const id = newId();
      const relativePath = join(project.id, id);
      const fullPath = safeBlobPath(blobRoot, relativePath);
      const now = Date.now();
      store.run(
        `INSERT INTO knowledge_nodes (id, project_id, parent_id, inline_doc_id, node_type, name, ext, mime, size, blob_path, state, created, updated)
         VALUES (?, ?, ?, ?, 'file', ?, ?, ?, ?, ?, 'uploading', ?, ?)`,
        id, project.id, document.id, document.id, name, ext, knowledgeMimeType(ext), bytes.length, relativePath, now, now
      );

      try {
        await mkdir(join(blobRoot, project.id), { recursive: true });
        await writeFile(fullPath, bytes);
        const saved = store.run(
          "UPDATE knowledge_nodes SET state = 'ready', updated = ? WHERE id = ? AND project_id = ? AND inline_doc_id = ?",
          Date.now(), id, project.id, document.id
        );
        if (!saved.changes) throw new PublicError(404, '文档已删除，无法保存图片。');
        store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), project.id);
        const src = root + '/projects/' + encodeURIComponent(project.id) + '/knowledge/items/' + encodeURIComponent(id) + '/raw';
        return reply.code(201).send({ id, name, mime: knowledgeMimeType(ext), size: bytes.length, src });
      } catch (error) {
        store.run('DELETE FROM knowledge_nodes WHERE id = ? AND project_id = ?', id, project.id);
        await rm(fullPath, { force: true });
        if (error instanceof PublicError) throw error;
        throw new PublicError(502, '图片上传失败，请稍后重试。');
      }
    });
    upload.delete(basePath + '/items/:itemId/images/:imageId', async (request) => {
      const project = library(request);
      const document = store.get(
        "SELECT id, content_json FROM knowledge_nodes WHERE id = ? AND project_id = ? AND node_type = 'doc' AND inline_doc_id IS NULL",
        request.params.itemId, project.id
      );
      if (!document) throw new PublicError(404, '找不到当前文档。');
      const image = store.get(
        "SELECT id, blob_path FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id = ? AND node_type = 'file'",
        request.params.imageId, project.id, document.id
      );
      if (!image) throw new PublicError(404, '找不到该文档图片。');
      let referenced;
      try {
        referenced = knowledgeInlineImageIds(JSON.parse(document.content_json), project.id);
      } catch {
        throw new PublicError(409, '文档正在更新，请稍后再删除图片。');
      }
      if (referenced.has(image.id)) throw new PublicError(409, '请先从正文移除该图片并保存，再删除图片文件。');
      store.transaction(() => {
        store.run('DELETE FROM knowledge_nodes WHERE id = ? AND project_id = ? AND inline_doc_id = ?', image.id, project.id, document.id);
        store.run('UPDATE projects SET updated = ? WHERE id = ?', Date.now(), project.id);
      });
      await removeKnowledgeInlineImageBlobs(blobRoot, [image]);
      return { ok: true };
    });
    upload.post(basePath + '/image-search', { bodyLimit: knowledgeUploadLimit }, async (request) => {
      const project = library(request);
      limit('knowledge-search:' + project.user_id, 60, 600000);
      if (!embedder.enabled || !embedder.multimodal) throw new PublicError(503, '图片搜索需要配置多模态向量模型。');
      if (!Buffer.isBuffer(request.body) || !request.body.length) throw new PublicError(400, '请粘贴有效的图片。');
      const folderId = assertFolderParent(project.id, request.query?.folderId);
      const queryImage = await prepareKnowledgeImage(request.body);
      return searchKnowledgeFiles({
        store, vectorStore, embedder, projectId: project.id, folderId, query: '', queryImage
      });
    });
    upload.post(basePath + '/files', {
      bodyLimit: knowledgeUploadLimit,
      onRequest: async (request) => {
        const project = library(request);
        limit('knowledge-upload:' + project.user_id, 60, 3600000);
      }
    }, async (request, reply) => {
      const project = library(request);
      const name = validateNodeName(request.query?.name, '文件名', 180);
      const ext = knowledgeFileType(name);
      const parentId = assertFolderParent(project.id, request.query?.parentId);
      const bytes = request.body;
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new PublicError(400, '请选择非空文件。');

      return reply.code(201).send(await saveKnowledgeFile(project, { name, ext, parentId, bytes, keepOnParseFailure: htmlExtensions.has(ext) }));
    });
  });

  // 弹窗即时全文检索（按目录范围快速匹配文件名与正文摘录）
  app.get(basePath + '/quick-search', async (request) => {
    const project = library(request);
    const query = typeof request.query?.q === 'string' ? request.query.q.trim().slice(0, 200) : '';
    const folderId = request.query?.folderId ? assertFolderParent(project.id, request.query.folderId) : null;
    return quickSearchKnowledgeNodes({
      store,
      projectId: project.id,
      folderId,
      query
    });
  });

  // 智能搜索（指定目录范围 -> LanceDB 向量 + 字面混合召回 -> LLM 相关性过滤）
  app.post(basePath + '/search', async (request) => {
    const project = library(request);
    limit('knowledge-search:' + project.user_id, 60, 600000);
    const query = typeof request.body?.query === 'string' ? request.body.query.trim() : '';
    if (!query || query.length > 500) {
      throw new PublicError(400, '请输入 1–500 个字符的搜索内容。');
    }
    const folderId = request.body?.folderId ? assertFolderParent(project.id, request.body.folderId) : null;
    const modelId = typeof request.body?.modelId === 'string' && request.body.modelId.trim()
      ? request.body.modelId.trim()
      : 'platform';
    if (!reranker && modelId === 'demo') {
      throw new PublicError(400, '请选择支持大模型推理的配置来执行智能过滤搜索。');
    }
    const complete = reranker ? undefined : completeText(modelConfig(modelId, project.user_id));
    return searchKnowledgeFiles({
      store,
      vectorStore,
      embedder,
      projectId: project.id,
      folderId,
      query,
      reranker,
      loadImage,
      complete
    });
  });

  return { saveKnowledgeFile };
}
