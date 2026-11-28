import { posix } from 'node:path';
import { Readable } from 'node:stream';
import { DomUtils, parseDocument } from 'htmlparser2';
import JSZip from 'jszip';
import { PublicError } from './models.mjs';

const officeXmlLimit = 32 * 1024 * 1024;

const tagName = (node) => node?.name?.split(':').at(-1);
const descendants = (node, name) => DomUtils.findAll((child) => tagName(child) === name, node.children);

function paragraphText(paragraph) {
  return DomUtils.findAll((node) => ['t', 'br', 'cr', 'tab'].includes(tagName(node)), paragraph.children)
    .map((node) => {
      const name = tagName(node);
      if (name === 't') return DomUtils.textContent(node);
      return name === 'tab' ? '\t' : '\n';
    }).join('').trim();
}

function* textBlocks(container, word) {
  for (const child of container.children ?? []) {
    const name = tagName(child);
    if (name === 'p') {
      const text = paragraphText(child);
      if (!text) continue;
      const properties = word && child.children.find((node) => tagName(node) === 'pPr');
      const style = properties && descendants(properties, 'pStyle')[0];
      const styleName = style && Object.entries(style.attribs).find(([key]) => key.split(':').at(-1) === 'val')?.[1];
      const depth = styleName && /^(?:heading|标题)\s*([1-6])$/iu.exec(styleName)?.[1];
      yield depth ? '#'.repeat(Number(depth)) + ' ' + text : text;
    } else if (name === 'tbl') {
      const rows = descendants(child, 'tr').map((row) =>
        row.children.filter((cell) => tagName(cell) === 'tc').map((cell) =>
          descendants(cell, 'p').map(paragraphText).filter(Boolean).join(' ')
            .replace(/\s+/gu, ' ').replace(/\|/g, '/')
        )
      ).filter((row) => row.some(Boolean));
      if (rows.length) yield rows.map((row) => '| ' + row.join(' | ') + ' |').join('\n');
    } else if (child.children) {
      yield* textBlocks(child, word);
    }
  }
}

async function* officeTextParts(type, readXml) {
  if (type === '.docx') {
    const document = await readXml('word/document.xml', 'document');
    const body = descendants(document, 'body')[0];
    if (!body) throw new Error('Missing Word document body');
    yield* textBlocks(body, true);
    return;
  }

  const presentation = await readXml('ppt/presentation.xml', 'presentation');
  const slideList = descendants(presentation, 'sldIdLst')[0];
  const slides = slideList ? descendants(slideList, 'sldId') : [];
  if (!slides.length) return;
  const relationships = await readXml('ppt/_rels/presentation.xml.rels', 'Relationships');
  const slideTargets = new Map(
    descendants(relationships, 'Relationship')
      .filter(({ attribs }) => attribs.Type?.endsWith('/slide') && attribs.TargetMode !== 'External' && attribs.Target)
      .map(({ attribs }) => [attribs.Id, posix.resolve('/ppt', attribs.Target).slice(1)])
  );
  // The presentation manifest carries the display order, which can differ from filenames.
  for (const [index, slide] of slides.entries()) {
    const relationship = Object.entries(slide.attribs).find(([name]) => name.endsWith(':id'))?.[1];
    const target = slideTargets.get(relationship);
    if (!target) throw new Error('Missing slide relationship');
    const slideXml = await readXml(target, 'sld');
    const shapeTree = descendants(slideXml, 'spTree')[0];
    if (!shapeTree) throw new Error('Missing slide shape tree');
    const blocks = textBlocks(shapeTree, false);
    const first = blocks.next();
    if (first.done) continue;
    yield `## 第 ${index + 1} 页`;
    yield first.value;
    yield* blocks;
  }
}

export async function extractOfficeText(type, bytes, textLimit) {
  try {
    const zip = await JSZip.loadAsync(bytes);
    let remainingXmlBytes = officeXmlLimit;
    async function readXml(path, root) {
      const entry = zip.file(path);
      if (!entry) throw new Error('Missing Office XML part');
      const chunks = [];
      for await (const chunk of Readable.wrap(entry.nodeStream())) {
        remainingXmlBytes -= chunk.length;
        if (remainingXmlBytes < 0) throw new PublicError(413, 'Office 文档正文过大，请拆分后上传。');
        chunks.push(chunk);
      }
      const document = parseDocument(Buffer.concat(chunks).toString('utf8'), { xmlMode: true });
      if (!document.children.some((node) => tagName(node) === root)) throw new Error('Invalid Office XML part');
      return document;
    }

    const parts = [];
    let length = 0;
    for await (const part of officeTextParts(type, readXml)) {
      if (parts.length) length += 2;
      length += part.length;
      if (length > textLimit) throw new PublicError(413, '提取的文字过多，请将文件拆分后再上传。');
      parts.push(part);
    }
    return parts.join('\n\n');
  } catch (error) {
    if (error instanceof PublicError) throw error;
    throw new PublicError(422, '无法读取该 Office 文件，请确认文件未损坏且未加密。');
  }
}
