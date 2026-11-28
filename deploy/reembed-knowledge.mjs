import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { supplementPdfText } from '../server/knowledge.mjs';
import { imageExtensions, isVisualKnowledgeChunk, prepareKnowledgeImage } from '../server/knowledge-image.mjs';
import { buildEmbeddingInput, chunkDocumentText, makeEmbeddingClient, openKnowledgeVectorStore } from '../server/knowledge-vector.mjs';
import { TransientModelError } from '../server/models.mjs';

const [action, model, manifestPath] = process.argv.slice(2);
if (!['prepare', 'apply', 'rollback'].includes(action) || !model || !manifestPath || !process.env.DATA_DIR) {
  throw new Error('Usage: DATA_DIR=... node deploy/reembed-knowledge.mjs prepare|apply|rollback MODEL MANIFEST');
}
const dataDir = resolve(process.env.DATA_DIR);
const db = new DatabaseSync(resolve(dataDir, 'platform.sqlite'), { readOnly: action === 'prepare' });
db.exec('PRAGMA busy_timeout = 5000');

function snapshot() {
  const nodes = db.prepare(`SELECT id, project_id, node_type, name, ext, blob_path, state,
    index_version, content_md, chunk_count, error FROM knowledge_nodes WHERE node_type != 'folder' ORDER BY id`).all();
  const chunks = db.prepare(`SELECT id, project_id, node_id, chunk_index, heading, content, char_start, char_end
    FROM knowledge_chunks ORDER BY node_id, chunk_index, id`).all();
  const fingerprint = createHash('sha256').update(JSON.stringify([nodes, chunks])).digest('hex');
  return { nodes, chunks, fingerprint };
}

function transaction(begin, fn) {
  db.exec(begin);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function prepare() {
  const { nodes, chunks, fingerprint } = transaction('BEGIN', snapshot);
  if (nodes.some((node) => ['uploading', 'parsing', 'indexing'].includes(node.state))) {
    throw new Error('Knowledge files are still being processed. Re-run after they finish.');
  }
  const client = makeEmbeddingClient({
    baseUrl: process.env.EMBEDDING_BASE_URL,
    apiKey: process.env.EMBEDDING_API_KEY,
    model
  });
  const vectors = openKnowledgeVectorStore(dataDir, { model });
  const byNode = new Map();
  for (const chunk of chunks) {
    if (!byNode.has(chunk.node_id)) byNode.set(chunk.node_id, []);
    byNode.get(chunk.node_id).push(chunk);
  }
  const updates = [];
  let total = 0;
  let documents = 0;
  try {
    for (const node of nodes) {
      const previousChunks = byNode.get(node.id) ?? [];
      let text = node.content_md ?? '';
      let image;
      const needsImage = client.multimodal && imageExtensions.has(node.ext);
      const needsPdfText = node.ext === '.pdf' && text.trim();
      if (node.blob_path && (needsImage || needsPdfText)) {
        const blobRoot = resolve(dataDir, 'knowledge-blobs');
        const path = resolve(blobRoot, node.blob_path);
        if (!path.startsWith(blobRoot + sep)) throw new Error('Unexpected knowledge blob path');
        const bytes = await readFile(path);
        if (needsImage) image = await prepareKnowledgeImage(bytes);
        if (needsPdfText) text = await supplementPdfText(text, bytes);
      }
      const recut = text !== (node.content_md ?? '') || (!previousChunks.length && text.trim());
      const indexed = recut
        ? chunkDocumentText(text).map((chunk) => ({
            id: randomUUID(), project_id: node.project_id, node_id: node.id,
            chunk_index: chunk.chunkIndex, heading: chunk.heading, content: chunk.content,
            char_start: chunk.charStart, char_end: chunk.charEnd
          }))
        : [...previousChunks];
      const newImageChunk = image && !indexed.some((chunk) => isVisualKnowledgeChunk(node.ext, chunk.content));
      if (newImageChunk) {
        indexed.push({
          id: randomUUID(), project_id: node.project_id, node_id: node.id, chunk_index: indexed.length,
          heading: '', content: '', char_start: 0, char_end: 0
        });
      }
      if (!indexed.length) continue;
      const inputs = indexed.map((chunk) => isVisualKnowledgeChunk(node.ext, chunk.content) && image
        ? { image } : buildEmbeddingInput(node.name, chunk));
      let embeddings;
      for (let attempt = 1; ; attempt++) {
        try {
          embeddings = await client.embed(inputs);
          break;
        } catch (error) {
          if (!(error instanceof TransientModelError) || attempt === 4) throw error;
          await wait(1000 * 2 ** attempt);
        }
      }
      await vectors.upsertNodeVectors({
        projectId: node.project_id, nodeId: node.id,
        chunks: indexed.map((chunk) => ({ id: chunk.id, chunkIndex: chunk.chunk_index })),
        vectors: embeddings
      });
      const hits = await vectors.searchVectors({
        projectId: node.project_id, nodeIds: [node.id], queryVector: embeddings[0], limit: indexed.length
      });
      const ids = new Set(hits.map((hit) => hit.chunkId));
      if (ids.size !== indexed.length || indexed.some((chunk) => !ids.has(chunk.id))) {
        throw new Error('Vector verification failed for node ' + node.id);
      }
      const imageReady = Boolean(image && node.state !== 'ready');
      if (recut || newImageChunk || imageReady) updates.push({ node, previousChunks, text, indexed, imageReady });
      documents++;
      total += indexed.length;
      console.log(`Prepared ${documents} files and ${total} vectors.`);
    }
  } finally {
    await vectors.close();
  }
  await writeFile(manifestPath, JSON.stringify({ model, fingerprint, updates, documents, total }), {
    flag: 'wx', mode: 0o600
  });
  console.log(JSON.stringify({ model, documents, total, refreshedText: updates.length }));
}

function replaceChunks(node, text, chunks) {
  db.prepare('UPDATE knowledge_nodes SET content_md = ?, chunk_count = ? WHERE id = ?').run(text, chunks.length, node.id);
  db.prepare('DELETE FROM knowledge_chunks WHERE node_id = ?').run(node.id);
  const insert = db.prepare(`INSERT INTO knowledge_chunks
    (id, project_id, node_id, chunk_index, heading, content, char_start, char_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const chunk of chunks) {
    insert.run(chunk.id, chunk.project_id, chunk.node_id, chunk.chunk_index, chunk.heading, chunk.content, chunk.char_start, chunk.char_end);
  }
}

async function switchChunks() {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.model !== model) throw new Error('The manifest belongs to another model.');
  transaction('BEGIN IMMEDIATE', () => {
    if (action === 'apply' && snapshot().fingerprint !== manifest.fingerprint) {
      throw new Error('Knowledge data changed during preparation. Prepare a new index before switching.');
    }
    for (const { node, text, indexed, previousChunks, imageReady } of manifest.updates) {
      if (action === 'apply') {
        replaceChunks(node, text, indexed);
        if (imageReady) db.prepare("UPDATE knowledge_nodes SET state = 'ready', error = NULL WHERE id = ?").run(node.id);
      } else {
        const current = db.prepare('SELECT id FROM knowledge_chunks WHERE node_id = ? ORDER BY chunk_index, id').all(node.id);
        const version = db.prepare('SELECT index_version FROM knowledge_nodes WHERE id = ?').get(node.id);
        if (version?.index_version !== node.index_version || current.length !== indexed.length
            || current.some((chunk, index) => chunk.id !== indexed[index].id)) {
          throw new Error('Knowledge data changed after switching. Refusing to roll back edited data.');
        }
        replaceChunks(node, node.content_md, previousChunks);
        db.prepare('UPDATE knowledge_nodes SET chunk_count = ?, state = ?, error = ? WHERE id = ?').run(node.chunk_count, node.state, node.error, node.id);
      }
    }
  });
  console.log(JSON.stringify({ action, documents: manifest.documents, vectors: manifest.total, refreshedText: manifest.updates.length }));
}

try {
  if (action === 'prepare') await prepare();
  else await switchChunks();
} finally {
  db.close();
}
