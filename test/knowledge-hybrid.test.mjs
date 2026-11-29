import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchKnowledgeFiles } from '../server/knowledge-rag.mjs';

test('hybrid search reranks the full deduplicated union, including images beyond six', async () => {
  const chunks = [
    ...Array.from({ length: 29 }, (_, i) => ({
      id: `vector-${i}`, node_id: `vector-${i}`, chunk_index: 0,
      heading: '', content: i < 8 ? '' : `semantic content ${i}`
    })),
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `lexical-${i}`, node_id: `lexical-${i}`, chunk_index: 0,
      heading: '', content: `挖土 lexical-${i}`
    }))
  ];
  const nodes = chunks.map((chunk, i) => ({
    id: chunk.node_id, parent_id: null, node_type: 'file',
    name: `${chunk.id}${i < 8 ? '.png' : '.txt'}`,
    ext: i < 8 ? '.png' : '.txt', state: 'ready', chunk_count: 1
  }));
  const seen = [];
  const loadedImages = [];
  const reranker = async (query, documents) => {
    assert.equal(query, '挖土');
    assert.ok(documents.length <= 6);
    seen.push(...documents);
    // 模拟服务返回乱序且从零开始的批内索引。
    return documents.map((document, index) => ({
      index, relevance_score: typeof document === 'string' && document.includes('lexical-29') ? 0.99 : 0.5
    })).reverse();
  };
  reranker.multimodal = true;
  const result = await searchKnowledgeFiles({
    store: { all(sql) { return sql.includes('FROM knowledge_nodes') ? nodes : chunks; } },
    projectId: 'project', query: '挖土',
    embedder: { async embed() { return [[1, 0]]; } },
    vectorStore: {
      async searchVectors({ limit }) {
        assert.equal(limit, 30);
        return [...chunks.slice(0, 29), chunks[29]].map((chunk) => ({ chunkId: chunk.id, score: 0.9 }));
      }
    },
    reranker,
    async loadImage(projectId, nodeId) {
      assert.equal(projectId, 'project');
      loadedImages.push(nodeId);
      return `data:image/png;base64,${nodeId}`;
    }
  });
  assert.equal(result.candidateCount, 59);
  assert.equal(seen.length, 59);
  assert.equal(new Set(seen.map((document) => typeof document === 'string' ? document : document.image)).size, 59);
  assert.equal(loadedImages.length, 8);
  assert.equal(result.results[0].nodeId, 'lexical-29');
  assert.equal(result.results[0].score, 99);
});
