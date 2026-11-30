import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import * as lancedb from '@lancedb/lancedb';
import { PublicError, TransientModelError } from './models.mjs';

export const knowledgeMultimodalEmbeddingModel = 'Qwen/Qwen3-VL-Embedding-8B';
export const knowledgeMultimodalRerankModel = 'Qwen/Qwen3-VL-Reranker-8B';

const TABLE_PREFIX = 'knowledge_vectors_';
const SAFE_ID = /^[a-zA-Z0-9_-]{1,80}$/;

function assertSafeId(value, label = '标识') {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) {
    throw new PublicError(400, label + '格式无效。');
  }
  return value;
}

/**
 * 将文档正文按 Markdown 标题与段落边界切分为结构化切片，记录章节上下文与字符区间。
 */
export function chunkDocumentText(rawText, options = {}) {
  const targetSize = options.targetSize ?? 680;
  const maxSize = options.maxSize ?? 860;
  const overlap = options.overlap ?? 110;
  const text = String(rawText ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return [];

  // 先按行识别标题层级，将文档拆成带偏移量和章节路径的段落块
  const lines = text.split('\n');
  const headingStack = [];
  const blocks = [];
  let cursor = 0;
  let bufLines = [];
  let bufStart = 0;
  let bufHeading = '';

  const currentHeading = () => headingStack.map((item) => item.title).join(' > ');
  const flushBlock = (endOffset) => {
    const content = bufLines.join('\n').trim();
    if (content) {
      blocks.push({ heading: bufHeading, content, start: bufStart, end: endOffset });
    }
    bufLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineStart = cursor;
    const lineEnd = cursor + line.length;
    cursor = lineEnd + 1;

    const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      flushBlock(lineStart);
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, title });
      bufHeading = currentHeading();
      bufStart = lineStart;
      bufLines = [line];
      continue;
    }

    if (!line.trim()) {
      flushBlock(lineStart);
      continue;
    }

    if (!bufLines.length) {
      bufStart = lineStart;
      bufHeading = currentHeading();
    }
    bufLines.push(line);
  }
  flushBlock(text.length);

  // 对超长单块按句末标点或硬边界再细分
  const atomicBlocks = [];
  for (const block of blocks) {
    if (block.content.length <= maxSize) {
      atomicBlocks.push(block);
      continue;
    }
    let pos = 0;
    while (pos < block.content.length) {
      let end = Math.min(block.content.length, pos + targetSize);
      if (end < block.content.length) {
        const slice = block.content.slice(pos, Math.min(block.content.length, pos + maxSize));
        let cut = -1;
        for (const sep of ['\n', '。', '！', '？', '；', '. ', '; ']) {
          const idx = slice.lastIndexOf(sep);
          if (idx >= Math.floor(targetSize * 0.45)) {
            cut = Math.max(cut, idx + sep.length);
          }
        }
        if (cut > 0) end = pos + cut;
      }
      const part = block.content.slice(pos, end).trim();
      if (part) {
        atomicBlocks.push({
          heading: block.heading,
          content: part,
          start: block.start + pos,
          end: block.start + end
        });
      }
      if (end >= block.content.length) break;
      pos = Math.max(end - overlap, pos + 1);
    }
  }

  // 将相邻小块合并到目标大小，片间保留重叠尾部
  const chunks = [];
  let acc = '';
  let accHeading = '';
  let accStart = 0;
  let accEnd = 0;

  const pushChunk = () => {
    const cleaned = acc.trim();
    if (!cleaned) return;
    chunks.push({
      chunkIndex: chunks.length,
      heading: accHeading,
      content: cleaned,
      charStart: accStart,
      charEnd: accEnd
    });
  };

  for (const block of atomicBlocks) {
    const candidate = acc ? acc + '\n\n' + block.content : block.content;
    const headingChanged = acc && block.heading !== accHeading && acc.length >= Math.floor(targetSize * 0.45);
    if (acc && (candidate.length > maxSize || headingChanged)) {
      pushChunk();
      const tail = overlap > 0 && acc.length > overlap ? acc.slice(-overlap).trim() : '';
      if (tail && !headingChanged && tail.length + 2 + block.content.length <= maxSize) {
        acc = tail + '\n\n' + block.content;
        accStart = Math.max(accStart, accEnd - tail.length);
      } else {
        acc = block.content;
        accStart = block.start;
      }
      accHeading = block.heading;
      accEnd = block.end;
    } else {
      if (!acc) {
        accStart = block.start;
        accHeading = block.heading;
      } else if (!accHeading && block.heading) {
        accHeading = block.heading;
      }
      acc = candidate;
      accEnd = block.end;
    }
  }
  pushChunk();
  return chunks;
}

/**
 * 拼接文件名与章节标题前缀，提升切片语义向量区分度。
 */
export function buildEmbeddingInput(fileName, chunk) {
  const header = chunk.heading ? `[${fileName} | ${chunk.heading}]` : `[${fileName}]`;
  return `${header}\n${chunk.content}`;
}

function embeddingEndpoint(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new PublicError(500, '环境变量 EMBEDDING_BASE_URL 格式无效。');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new PublicError(500, '环境变量 EMBEDDING_BASE_URL 必须以 http:// 或 https:// 开头。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (!url.pathname.endsWith('/embeddings')) {
    url.pathname = url.pathname + '/embeddings';
  }
  return url;
}

async function requestOpenAiEmbeddings({ baseUrl, apiKey, model, request }, input, { signal, background }) {
  const endpoint = embeddingEndpoint(baseUrl);
  const timeoutMs = background && model === knowledgeMultimodalEmbeddingModel ? 90000 : 45000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;

  let response;
  let body;
  try {
    response = await request(endpoint, {
      method: 'POST',
      signal: combined,
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model, input })
    });
    body = await response.text();
  } catch {
    signal?.throwIfAborted();
    throw new TransientModelError(502, combined.aborted ? '向量服务请求超时，请重试。' : '与向量服务的连接中断。');
  }

  if ([401, 403].includes(response.status)) {
    throw new PublicError(422, '向量服务拒绝了请求，请检查 EMBEDDING_API_KEY 和模型权限。');
  }
  if (response.status === 402) {
    throw new PublicError(429, '向量服务账户余额不足，请前往服务商充值后重试。');
  }
  if ([429, 502, 503, 504].includes(response.status)) {
    const header = response.headers.get('Retry-After');
    const retryAfter = !header ? 0 : /^\d+$/.test(header) ? Number(header) * 1000
      : Math.max(0, Date.parse(header) - Date.now()) || 0;
    throw new TransientModelError(response.status, '向量服务暂时无法接收请求，请稍后重试。', retryAfter);
  }
  if (response.status !== 200) {
    throw new PublicError(502, '向量服务返回 HTTP ' + response.status + '，请检查 EMBEDDING_BASE_URL 与 EMBEDDING_MODEL。');
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new PublicError(502, '向量服务返回了无法解析的 JSON 响应。');
  }
  if (!Array.isArray(parsed?.data) || parsed.data.length !== input.length) {
    throw new PublicError(502, '向量服务返回的向量数量与请求不一致。');
  }
  const ordered = [...parsed.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return ordered.map((item) => {
    if (!Array.isArray(item?.embedding) || !item.embedding.length) {
      throw new PublicError(502, '向量服务返回了空的向量数据。');
    }
    return item.embedding.map((n) => Number(n));
  });
}

/**
 * 创建 OpenAI 兼容 Embedding 客户端；支持测试注入自定义 embedder。
 */
export function makeEmbeddingClient({ baseUrl, apiKey, model, embedder, request = fetch } = {}) {
  const configured = Boolean(embedder || (baseUrl && apiKey && model));
  return {
    enabled: configured,
    multimodal: model === knowledgeMultimodalEmbeddingModel,
    async embed(texts, { signal, background = false } = {}) {
      if (!texts.length) return [];
      if (!configured) {
        throw new PublicError(503, '平台尚未配置向量模型（请在环境变量中设置 EMBEDDING_BASE_URL、EMBEDDING_API_KEY、EMBEDDING_MODEL）。');
      }
      if (embedder) {
        const result = await embedder(texts, { signal });
        if (!Array.isArray(result) || result.length !== texts.length) {
          throw new PublicError(502, '向量生成结果数量不匹配。');
        }
        return result;
      }
      const batchSize = 16;
      const vectors = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        signal?.throwIfAborted();
        const slice = texts.slice(i, i + batchSize);
        const config = { baseUrl, apiKey, model, request };
        const options = { signal, background };
        let batchVectors;
        try {
          batchVectors = await requestOpenAiEmbeddings(config, slice, options);
        } catch (error) {
          if (!background || !(error instanceof TransientModelError) || error.retryAfter > 10000) throw error;
          await wait(Math.max(1000, error.retryAfter), undefined, { signal });
          batchVectors = await requestOpenAiEmbeddings(config, slice, options);
        }
        vectors.push(...batchVectors);
      }
      return vectors;
    }
  };
}

export function makeRerankClient({ baseUrl, apiKey, model, request = fetch } = {}) {
  if (!baseUrl || !apiKey || !model) return null;
  const rerank = async (query, documents, { signal } = {}) => {
    const endpoint = embeddingEndpoint(baseUrl);
    endpoint.pathname = endpoint.pathname.replace(/\/embeddings$/, '/rerank');
    const timeout = AbortSignal.timeout(30000);
    let response;
    try {
      response = await request(endpoint, {
        method: 'POST',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, query, documents, top_n: documents.length, return_documents: false })
      });
    } catch {
      signal?.throwIfAborted();
      throw new PublicError(502, '无法连接重排序服务，请稍后重试。');
    }
    if (!response.ok) {
      throw new PublicError(response.status === 429 ? 429 : 502, '重排序服务返回 HTTP ' + response.status + '。');
    }
    const body = await response.json().catch(() => null);
    const seen = new Set();
    const results = body?.results;
    if (!Array.isArray(results) || results.length !== documents.length || results.some((item) => {
      const index = item?.index;
      const score = item?.relevance_score;
      if (!Number.isInteger(index) || index < 0 || index >= documents.length || seen.has(index)
          || !Number.isFinite(score) || score < 0 || score > 1) return true;
      seen.add(index);
      return false;
    })) {
      throw new PublicError(502, '重排序服务返回了无效的相关性结果。');
    }
    return results;
  };
  rerank.multimodal = model === knowledgeMultimodalRerankModel;
  return rerank;
}

/**
 * 打开本地嵌入式 LanceDB 向量库（按模型与向量维度分表）。
 */
export function openKnowledgeVectorStore(dataDir, { model } = {}) {
  const prefix = model ? TABLE_PREFIX + createHash('sha256').update(model).digest('hex').slice(0, 16) + '_' : TABLE_PREFIX;
  const dimensions = /^\d+$/;
  const dir = join(dataDir, 'lancedb');
  let dbPromise = null;
  const tableCache = new Map();
  let writeChain = Promise.resolve();

  function enqueueWrite(action) {
    const next = writeChain.then(action, action);
    writeChain = next.catch(() => {});
    return next;
  }

  async function getDb() {
    if (!dbPromise) {
      dbPromise = mkdir(dir, { recursive: true }).then(() => lancedb.connect(dir));
    }
    return dbPromise;
  }

  async function listVectorTableNames() {
    const db = await getDb();
    const names = await db.tableNames();
    return names.filter((name) => name.startsWith(prefix) && dimensions.test(name.slice(prefix.length)));
  }

  async function getTable(name) {
    if (tableCache.has(name)) return tableCache.get(name);
    const db = await getDb();
    const table = await db.openTable(name);
    tableCache.set(name, table);
    return table;
  }

  async function deleteFromAllTables(predicate) {
    const names = await listVectorTableNames();
    for (const name of names) {
      const table = await getTable(name);
      await table.delete(predicate);
    }
  }

  return {
    async upsertNodeVectors({ projectId, nodeId, chunks, vectors }) {
      assertSafeId(projectId, '知识库');
      assertSafeId(nodeId, '节点');
      return enqueueWrite(async () => {
        await deleteFromAllTables(`node_id = '${nodeId}'`);
        if (!chunks.length) return;
        const dim = vectors[0]?.length;
        if (!dim) throw new PublicError(502, '向量维度无效。');
        const rows = chunks.map((chunk, index) => {
          const vec = vectors[index];
          if (!Array.isArray(vec) || vec.length !== dim) {
            throw new PublicError(502, '切片向量维度不一致。');
          }
          return {
            chunk_id: chunk.id,
            project_id: projectId,
            node_id: nodeId,
            chunk_index: chunk.chunkIndex,
            vector: vec
          };
        });
        const tableName = prefix + dim;
        const db = await getDb();
        const existing = await db.tableNames();
        if (existing.includes(tableName)) {
          const table = await getTable(tableName);
          await table.add(rows);
        } else {
          const table = await db.createTable(tableName, rows);
          tableCache.set(tableName, table);
        }
      });
    },

    async deleteNodeVectors(nodeIds) {
      if (!nodeIds?.length) return;
      const safeIds = nodeIds.map((id) => assertSafeId(id, '节点'));
      return enqueueWrite(async () => {
        const inList = safeIds.map((id) => `'${id}'`).join(', ');
        await deleteFromAllTables(`node_id IN (${inList})`);
      });
    },

    async deleteProjectVectors(projectId) {
      assertSafeId(projectId, '知识库');
      return enqueueWrite(async () => {
        await deleteFromAllTables(`project_id = '${projectId}'`);
      });
    },

    async searchVectors({ projectId, nodeIds, chunkIds, queryVector, limit = 24 }) {
      assertSafeId(projectId, '知识库');
      if (!nodeIds?.length || !queryVector?.length || chunkIds?.length === 0) return [];
      const safeIds = nodeIds.map((id) => assertSafeId(id, '节点'));
      const tableName = prefix + queryVector.length;
      const db = await getDb();
      const names = await db.tableNames();
      if (!names.includes(tableName)) return [];
      const table = await getTable(tableName);

      if (chunkIds || safeIds.length <= 400) {
        const column = chunkIds ? 'chunk_id' : 'node_id';
        const ids = chunkIds ? chunkIds.map(id => assertSafeId(id, '切片')) : safeIds;
        const inList = ids.map((id) => `'${id}'`).join(', ');
        const rows = await table
          .vectorSearch(queryVector)
          .distanceType('cosine')
          .where(`project_id = '${projectId}' AND ${column} IN (${inList})`)
          .select(['chunk_id', 'node_id', 'chunk_index', '_distance'])
          .limit(limit)
          .toArray();
        return rows.map((row) => ({
          chunkId: String(row.chunk_id),
          nodeId: String(row.node_id),
          chunkIndex: Number(row.chunk_index),
          distance: Number(row._distance ?? 1),
          score: Math.max(0, 1 - Number(row._distance ?? 1))
        }));
      }

      // 节点数超过 400 时按项目范围召回较大候选再精确过滤子树节点
      const allowed = new Set(safeIds);
      const rows = await table
        .vectorSearch(queryVector)
        .distanceType('cosine')
        .where(`project_id = '${projectId}'`)
        .select(['chunk_id', 'node_id', 'chunk_index', '_distance'])
        .limit(Math.min(limit * 8, 500))
        .toArray();
      return rows
        .filter((row) => allowed.has(String(row.node_id)))
        .slice(0, limit)
        .map((row) => ({
          chunkId: String(row.chunk_id),
          nodeId: String(row.node_id),
          chunkIndex: Number(row.chunk_index),
          distance: Number(row._distance ?? 1),
          score: Math.max(0, 1 - Number(row._distance ?? 1))
        }));
    },

    async close() {
      tableCache.clear();
      if (dbPromise) {
        const db = await dbPromise.catch(() => null);
        db?.close?.();
        dbPromise = null;
      }
    }
  };
}
