import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { createApp } from '../server/app.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { imageSize } from 'image-size';
import { makeKnowledgeParser } from '../server/knowledge.mjs';

test('knowledge extracts Office text locally and follows PowerPoint slide order', async () => {
  const parser = makeKnowledgeParser('configured-mineru', async () => {
    assert.fail('Office uploads must not call MinerU');
  });

  const word = new JSZip();
  word.file('word/document.xml', `
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>合同条款</w:t></w:r></w:p>
        <w:p><w:r><w:t>采购</w:t></w:r><w:r><w:t>设备 &amp; 配件</w:t></w:r></w:p>
        <w:tbl><w:tr>
          <w:tc><w:p><w:r><w:t>单价</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>120 元</w:t></w:r></w:p></w:tc>
        </w:tr></w:tbl>
      </w:body>
    </w:document>`);
  assert.deepEqual(await parser.submit('合同.docx', await word.generateAsync({ type: 'nodebuffer' })), {
    text: '# 合同条款\n\n采购设备 & 配件\n\n| 单价 | 120 元 |'
  });

  const deck = new JSZip();
  deck.file('ppt/presentation.xml', `
    <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst>
    </p:presentation>`);
  const slideType = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';
  deck.file('ppt/_rels/presentation.xml.rels', `
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="${slideType}" Target="slides/slide1.xml"/>
      <Relationship Id="rId2" Type="${slideType}" Target="slides/slide2.xml"/>
    </Relationships>`);
  for (const [file, text] of [['slide1.xml', '结果'], ['slide2.xml', '项目介绍']]) {
    deck.file('ppt/slides/' + file, `
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
        xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p>
        </p:txBody></p:sp></p:spTree></p:cSld>
      </p:sld>`);
  }
  assert.deepEqual(await parser.submit('汇报.pptx', await deck.generateAsync({ type: 'nodebuffer' })), {
    text: '## 第 1 页\n\n项目介绍\n\n## 第 2 页\n\n结果'
  });
});

test('MinerU upload prefers accelerated OSS and retries the original signed URL on failure', async () => {
  const signed = 'https://mineru.oss-cn-shanghai.aliyuncs.com/api-upload/image.png?Signature=fixture%2Bsignature';
  const png = Buffer.from('fixture image');
  for (const retry of [false, true]) {
    const urls = [];
    const parser = makeKnowledgeParser('fixture', async (input, options) => {
      if (options.method === 'POST') return Response.json({ code: 0, data: { batch_id: 'batch-1', file_urls: [signed] } });
      urls.push(String(input));
      assert.equal(options.body, png);
      if (retry && urls.length === 1) throw new DOMException('timed out', 'TimeoutError');
      return new Response(null, { status: 200 });
    });
    assert.deepEqual(await parser.submit('image.png', png), { batch: 'batch-1' });
    assert.deepEqual(urls, [
      signed.replace('oss-cn-shanghai', 'oss-accelerate'),
      ...(retry ? [signed] : [])
    ]);
  }
});

// 确定性测试向量生成器：按特征关键词映射到 8 维归一化向量，便于真实测试 LanceDB 检索
function deterministicVector(text) {
  const s = String(text ?? '').toLowerCase();
  const features = [
    s.includes('营收') || s.includes('收入') || s.includes('172') ? 1 : 0,
    s.includes('采购') || s.includes('供应商') ? 1 : 0,
    s.includes('中医') || s.includes('奇人奇法') || s.includes('本草') ? 1 : 0,
    s.includes('表格') || s.includes('预算') || s.includes('580') ? 1 : 0,
    s.includes('季度') || s.includes('财报') ? 1 : 0,
    s.includes('流程') || s.includes('审批') ? 1 : 0,
    s.includes('技术') || s.includes('架构') ? 1 : 0,
    0.1
  ];
  const norm = Math.hypot(...features) || 1;
  return features.map((v) => v / norm);
}

test('personal knowledge base supports tree, Yiitap docs, file previews, LanceDB vector search and LLM filtering', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'workbench-knowledge-'));
  const origin = 'http://localhost:3000';

  const zip = new JSZip();
  zip.file('result/full.md', '# 经营简报\n\n本季度核心业务营收 172 万元，同比增长 24%。');
  const pdfArchive = await zip.generateAsync({ type: 'nodebuffer' });
  const imageZip = new JSZip();
  imageZip.file('full.md', '![](images/photo.jpg)');
  const imageArchive = await imageZip.generateAsync({ type: 'nodebuffer' });

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('年度预算');
  sheet.addRow(['部门', '预算金额']);
  sheet.addRow(['研发部', '580 万元']);
  const xlsxBytes = Buffer.from(await workbook.xlsx.writeBuffer());

  let embeddingCalls = 0;
  let ordinaryAnswerAttempts = 0;
  const app = await createApp({
    autoRoute: false,    data,
    origin,
    deepseekKey: 'fixture-model',
    mineruKey: 'fixture-parser',
    async embedder(texts) {
      embeddingCalls++;
      return texts.map((text) => deterministicVector(text));
    },
    async mineruFetch(input, options) {
      const url = new URL(input);
      if (url.hostname === 'mineru.net') {
        assert.equal(options.headers.Authorization, 'Bearer fixture-parser');
        if (url.pathname.endsWith('/file-urls/batch')) {
          const file = JSON.parse(options.body).files[0];
          assert.ok(['经营简报.pdf', 'photo.png'].includes(file.name));
          assert.equal(file.is_ocr, true);
          return Response.json({
            code: 0,
            data: { batch_id: file.name === 'photo.png' ? 'batch-photo' : 'batch-pdf-1', file_urls: ['https://mineru.oss-cn-shanghai.aliyuncs.com/pdf'] }
          });
        }
        return Response.json({
          code: 0,
          data: {
            extract_result: [{ state: 'done', full_zip_url: url.pathname.endsWith('/batch-photo')
              ? 'https://cdn-mineru.openxlab.org.cn/image.zip' : 'https://cdn-mineru.openxlab.org.cn/pdf.zip' }]
          }
        });
      }
      if (options.method === 'PUT') return new Response(null);
      return new Response(url.pathname.endsWith('/image.zip') ? imageArchive : pdfArchive);
    },
    async completion(_model, messages) {
      const system = messages[0]?.content ?? '';
      if (system.includes('检索引擎过滤员')) {
        const payload = JSON.parse(messages[1].content);
        const items = payload.candidates
          .filter((c) => c.content.includes('172') || c.content.includes('580') || c.content.includes('奇人奇法'))
          .map((c) => ({
            idx: c.idx,
            relevant: true,
            score: 95,
            reason: '命中核心数据与关键词',
            highlight: c.content.slice(0, 80)
          }));
        return { message: { role: 'assistant', content: JSON.stringify({ items }) } };
      }
      const last = messages.findLast((entry) => entry.role !== 'system');
      if (last.role === 'tool') {
        const result = JSON.parse(last.content);
        if (result.status === 'file_not_found') {
          return { message: { role: 'assistant', content: '当前目录找不到这份文件。' } };
        }
        assert.equal(result.status, 'ok');
        assert.ok(result.matches.every((match) => match.file === '经营简报.pdf'));
        assert.match(result.matches[0].excerpt, /172 万元/);
        return { message: { role: 'assistant', content: '根据目录资料，本季度营收 172 万元。[1]' } };
      }
      if (last.content === '你好' || last.content.includes('请现在直接用文字回答')) {
        ordinaryAnswerAttempts++;
        return { message: { role: 'assistant', content: ordinaryAnswerAttempts === 1 ? '' : '你好！有什么可以帮你？' } };
      }
      assert.ok(messages.some((entry) => entry.role === 'assistant' && entry.content.includes('你好')));
      const fileName = last.content.includes('经营简报.pdf') ? '经营简报.pdf'
        : last.content.includes('研发预算.xlsx') ? '研发预算.xlsx' : undefined;
      return { message: { role: 'assistant', content: '', tool_calls: [{
        id: 'knowledge-search-1',
        type: 'function',
        function: { name: 'search_knowledge', arguments: JSON.stringify({ query: '季度营收', file_name: fileName }) }
      }] } };
    }
  });

  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true });
  });

  const request = (method, path, payload, cookie, headers) =>
    app.inject({ method, url: '/api' + path, payload, headers: { origin, ...(cookie && { cookie }), ...headers } });

  const reg = await request('POST', '/register', { name: 'kb_tester', password: 'test-password' });
  assert.equal(reg.statusCode, 201);
  const cookie = reg.headers['set-cookie'].split(';')[0];

  // 1. 创建个人知识库项目
  const createdProj = await request('POST', '/projects', { name: '我的知识库', kind: 'knowledge' }, cookie);
  assert.equal(createdProj.statusCode, 201);
  const projectId = createdProj.json().id;
  const kbBase = `/projects/${projectId}/knowledge`;

  async function ask(prompt, folderId = null) {
    const gen = await request('POST', `/projects/${projectId}/generate`, { prompt, modelId: 'platform', folderId }, cookie);
    assert.equal(gen.statusCode, 202);
    for (let i = 0; i < 30; i++) {
      const ws = (await request('GET', `/projects/${projectId}`, undefined, cookie)).json();
      const msg = ws.messages.at(-1);
      if (msg?.state === 'complete') return msg.response;
      if (msg?.state === 'failed') assert.fail(msg.response);
      await wait(100);
    }
    assert.fail('Knowledge answer did not finish');
  }

  const initialEmbeddingCalls = embeddingCalls;
  assert.match(await ask('你好'), /^你好！/);
  assert.equal(ordinaryAnswerAttempts, 2);
  assert.equal(embeddingCalls, initialEmbeddingCalls);

  // 2. 创建嵌套文件夹并验证禁止循环移动
  const rootFolder = (await request('POST', kbBase + '/folders', { name: '奇人奇法', parentId: null }, cookie)).json();
  const subFolder = (await request('POST', kbBase + '/folders', { name: '财务资料', parentId: rootFolder.id }, cookie)).json();
  const badMove = await request('PATCH', kbBase + '/items/' + rootFolder.id, { parentId: subFolder.id }, cookie);
  assert.equal(badMove.statusCode, 400);

  // 3. 在根目录下创建自建文档并保存（触发切片与 LanceDB 向量化）
  const createdDoc = (await request('POST', kbBase + '/docs', { name: '中医随笔', parentId: rootFolder.id }, cookie)).json();
  assert.equal(createdDoc.node_type, 'doc');
  const savedDoc = await request('PUT', kbBase + '/items/' + createdDoc.id + '/doc', {
    name: '中医奇人奇法笔记',
    contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '奇人奇法讲求辩证施治与本草配伍。' }] }] },
    contentMd: '# 奇人奇法笔记\n\n奇人奇法讲求辩证施治与本草配伍。'
  }, cookie);
  assert.equal(savedDoc.statusCode, 200);

  // 4. 拒绝旧版二进制 .doc 格式
  const legacyRes = await request(
    'POST',
    kbBase + '/files?name=' + encodeURIComponent('旧文档.doc'),
    Buffer.from('legacy binary'),
    cookie,
    { 'content-type': 'application/octet-stream' }
  );
  assert.equal(legacyRes.statusCode, 400);

  // 5. 上传 XLSX 到根目录并验证工作表预览 JSON
  const xlsxUpload = await request(
    'POST',
    kbBase + '/files?name=' + encodeURIComponent('研发预算.xlsx'),
    xlsxBytes,
    cookie,
    { 'content-type': 'application/octet-stream' }
  );
  assert.equal(xlsxUpload.statusCode, 201);
  const xlsxNode = xlsxUpload.json();
  assert.equal(xlsxNode.state, 'ready');
  assert.ok(xlsxNode.chunk_count >= 1);

  const sheetRes = await request('GET', kbBase + '/items/' + xlsxNode.id + '/sheet-preview', undefined, cookie);
  assert.equal(sheetRes.statusCode, 200);
  assert.equal(sheetRes.json().sheets[0].name, '年度预算');
  assert.equal(sheetRes.json().sheets[0].rows[1][1], '580 万元');

  const locatedCell = await request(
    'GET',
    kbBase + '/items/' + xlsxNode.id + '/sheet-preview?q=missing&q=' + encodeURIComponent('580 万元'),
    undefined,
    cookie
  );
  assert.equal(locatedCell.statusCode, 200);
  assert.deepEqual(locatedCell.json().location, { sheetIndex: 0, row: 2, column: 2 });

  // 6. 上传 PDF 到子目录，验证同源 iframe PDF 预览响应头与 MinerU 轮询向量化
  const pdfUpload = await request(
    'POST',
    kbBase + '/files?name=' + encodeURIComponent('经营简报.pdf') + '&parentId=' + encodeURIComponent(subFolder.id),
    Buffer.from('%PDF-1.4 synthetic'),
    cookie,
    { 'content-type': 'application/octet-stream' }
  );
  assert.equal(pdfUpload.statusCode, 201);
  const pdfNode = pdfUpload.json();
  assert.equal(pdfNode.state, 'parsing');

  const rawPdf = await request('GET', kbBase + '/items/' + pdfNode.id + '/raw', undefined, cookie);
  assert.equal(rawPdf.statusCode, 200);
  assert.equal(rawPdf.headers['content-type'], 'application/pdf');
  assert.match(String(rawPdf.headers['content-security-policy']), /frame-ancestors 'self'/);

  // 轮询直到 PDF 与自建文档均完成向量索引
  let tree;
  for (let i = 0; i < 15; i++) {
    tree = (await request('GET', kbBase + '/tree', undefined, cookie)).json();
    const pdfLatest = tree.nodes.find((n) => n.id === pdfNode.id);
    const docLatest = tree.nodes.find((n) => n.id === createdDoc.id);
    if (pdfLatest?.state === 'ready' && docLatest?.state === 'ready') break;
    await wait(200);
  }
  assert.equal(tree.nodes.find((n) => n.id === pdfNode.id).state, 'ready');
  assert.equal(tree.nodes.find((n) => n.id === createdDoc.id).state, 'ready');

  // 7. 指定子目录执行混合检索 + LLM 过滤（应只命中子目录下的 PDF，不包含根目录的 XLSX）
  const scopedSearch = await request('POST', kbBase + '/search', {
    query: '本季度营收是多少',
    folderId: subFolder.id
  }, cookie);
  assert.equal(scopedSearch.statusCode, 200);
  const searchJson = scopedSearch.json();
  assert.equal(searchJson.scopedCount, 1);
  assert.equal(searchJson.results.length, 1);
  assert.equal(searchJson.results[0].nodeId, pdfNode.id);
  assert.equal(searchJson.results[0].folderPath, '奇人奇法 / 财务资料');

  // 8. 限定目录范围进行 RAG 问答
  const answer = await ask('营收多少？', subFolder.id);
  assert.match(answer, /172 万元/);
  assert.ok(answer.includes('[[node:' + pdfNode.id + ']]'));

  const beforeNamedLookup = embeddingCalls;
  const namedAnswer = await ask('经营简报.pdf里有什么内容？', subFolder.id);
  assert.ok(namedAnswer.includes('[[node:' + pdfNode.id + ']]'));
  const outOfScope = await ask('研发预算.xlsx里有什么内容？', subFolder.id);
  assert.match(outOfScope, /找不到这份文件/);
  assert.ok(!outOfScope.includes('[[node:'));
  assert.equal(embeddingCalls, beforeNamedLookup);

  const photo = await request('POST', kbBase + '/files?name=photo.png', Buffer.from('photo fixture'), cookie,
    { 'content-type': 'application/octet-stream' });
  assert.equal(photo.statusCode, 201);
  const files = (await request('GET', kbBase + '/tree', undefined, cookie)).json().nodes;
  const readiedPhoto = files.find((file) => file.id === photo.json().id);
  assert.equal(readiedPhoto.state, 'ready');
  assert.equal(readiedPhoto.chunk_count, 0);
  assert.equal(readiedPhoto.error, null);

  // 9. 删除父文件夹并确认子孙节点一并级联删除
  const delFolder = await request('DELETE', kbBase + '/items/' + rootFolder.id, undefined, cookie);
  assert.equal(delFolder.statusCode, 200);
  const afterTree = (await request('GET', kbBase + '/tree', undefined, cookie)).json();
  assert.equal(afterTree.nodes.some((n) => n.id === pdfNode.id || n.id === createdDoc.id), false);
  assert.equal(afterTree.nodes.some((n) => n.id === xlsxNode.id), true);

  // 10. 删除知识库项目清理所有数据
  const delProj = await request('DELETE', `/projects/${projectId}`, undefined, cookie);
  assert.equal(delProj.statusCode, 200);
});

test('multimodal knowledge indexes a compressed image without MinerU and reranks by its content', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'workbench-knowledge-image-'));
  const origin = 'http://localhost:3000';
  const model = 'Qwen/Qwen3-VL-Embedding-8B';
  let submittedImage;
  let rerankedImage;
  const app = await createApp({
    autoRoute: false,    data, origin, embeddingModel: model, embeddingBaseUrl: 'https://fixture.example/v1',
    embeddingApiKey: 'fixture', rerankModel: 'Qwen/Qwen3-VL-Reranker-8B',
    async embedder(inputs) {
      for (const item of inputs) if (item.image) submittedImage = item.image;
      return inputs.map(() => [1, 0]);
    },
    async rerankFetch(url, options) {
      assert.equal(url.pathname, '/v1/rerank');
      const payload = JSON.parse(options.body);
      assert.equal(payload.query, '蓝色背景上的红色方块');
      rerankedImage = payload.documents[0].image;
      return Response.json({ results: [{ index: 0, relevance_score: 0.3 }] });
    },
    async mineruFetch() { assert.fail('Multimodal image upload must bypass MinerU'); }
  });
  t.after(async () => {
    await app.close();
    await rm(data, { recursive: true, force: true });
  });
  const request = (method, path, payload, cookie, extra) =>
    app.inject({ method, url: '/api' + path, payload, headers: { origin, ...(cookie && { cookie }), ...extra } });
  const reg = await request('POST', '/register', { name: 'multimodal_tester', password: 'test-password' });
  const cookie = reg.headers['set-cookie'].split(';')[0];
  const project = await request('POST', '/projects', { name: 'Multimodal', kind: 'knowledge' }, cookie);
  const base = '/projects/' + project.json().id + '/knowledge';
  const canvas = createCanvas(1254, 900);
  const context = canvas.getContext('2d');
  context.fillStyle = 'blue';
  context.fillRect(0, 0, 1254, 900);
  context.fillStyle = 'red';
  context.fillRect(100, 100, 500, 500);
  const image = canvas.toBuffer('image/png');
  const upload = await request('POST', base + '/files?name=picture.png', image, cookie,
    { 'content-type': 'application/octet-stream' });
  assert.equal(upload.statusCode, 201);
  assert.equal(upload.json().state, 'ready');
  assert.equal(upload.json().chunk_count, 1);
  const compressed = Buffer.from(submittedImage.split(',')[1], 'base64');
  assert.equal(imageSize(compressed).width, 1024);
  assert.ok(compressed.length <= 500 * 1024);
  const result = await request('POST', base + '/search', { query: '蓝色背景上的红色方块' }, cookie);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().results[0].nodeId, upload.json().id);
  assert.equal(rerankedImage, submittedImage);
  const original = await request('GET', base + '/items/' + upload.json().id + '/raw', undefined, cookie);
  assert.deepEqual(original.rawPayload, image);
});
