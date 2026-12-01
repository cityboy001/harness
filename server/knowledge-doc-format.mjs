import { PublicError } from './models.mjs';

let schemaPromise;

function editorSchema() {
  // YiiEditor adds Document and the core StarterKit before the configured Yiitap extensions.
  return schemaPromise ??= Promise.all([
    import('@tiptap/core'),
    import('@tiptap/extension-document'),
    import('@tiptap/starter-kit'),
    import('@yiitap/vue')
  ]).then(([{ getSchema }, { default: Document }, { default: StarterKit }, { OStarterKit, Image }]) => getSchema([
    Document,
    StarterKit.configure({ document: false, codeBlock: false, horizontalRule: false, link: false, blockquote: false }),
    ...OStarterKit.configure({ UniqueID: false }),
    Image.configure({ allowBase64: false })
  ]));
}

export const richTextBlockGuide = [
  '使用编辑器的结构化 Tiptap JSON。每个块使用 type、可选 attrs 和 content；文字节点使用 text 和可选 marks。格式直接写入节点属性或 marks。',
  '段落 paragraph 和标题 heading 内放 text 或 hardBreak。标题用 attrs.level（1–6），两者都可用 attrs.textAlign（left、center、right、justify）。',
  '引用 blockquote 或提示框 callout 的 content 是段落等块。callout 可设置 attrs.icon（如 💡）、borderColor、borderColorDark、backColor、backColorDark。',
  '代码块 codeBlock 用 attrs.language（如 javascript）和 attrs.wrap，content 里放一个含完整换行的纯 text 节点。分割线 horizontalRule 不含 content。',
  'bulletList、orderedList 的子节点为 listItem，taskList 的子节点为 taskItem。每项以 paragraph 开头，可含嵌套块。orderedList 支持 attrs.start 和 type，taskItem 用 attrs.checked 布尔值。',
  '表格用 table-wrapper 包含 table，table 包含 tableRow，行内用 tableHeader 或 tableCell，单元格内放 paragraph 等块。单元格支持 colspan、rowspan、colwidth、align 和 background。',
  '文字 marks 支持 bold、italic、strike、underline、code、subscript、superscript。link 使用 attrs.href，可选 title；行内 code 不能与其他 marks 叠加。',
  '图片使用 image 节点，attrs.src 是图片地址，可选 alt、title、width、height；编辑附近的文字时保留图片节点和原有地址。',
  'textStyle 的 attrs 可同时包含 color、backgroundColor、fontFamily；highlight 的 attrs.color 是高亮颜色。颜色优先用十六进制。只给需着色的 text 节点添加标记。',
  '带颜色的文字示例 {"type":"text","text":"重点","marks":[{"type":"bold"},{"type":"textStyle","attrs":{"color":"#c0392b"}}]}。'
].join('\n');

const alignment = new Set(['left', 'center', 'right', 'justify']);
const colorAttributes = new Set(['color', 'backgroundColor', 'background', 'borderColor', 'borderColorDark', 'backColor', 'backColorDark']);
const cssColor = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|[a-z]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([a-z\d.,% +/\-]+\))$/i;
const fontFamily = /^[\p{L}\p{M}\p{N} ,'"_-]+$/u;

function validAttribute(name, value) {
  if (value == null) return !['checked', 'wrap', 'level', 'start', 'colspan', 'rowspan'].includes(name);
  if (colorAttributes.has(name)) return typeof value === 'string' && (value === '' || cssColor.test(value.trim()));
  switch (name) {
    case 'level': return Number.isInteger(value) && value >= 1 && value <= 6;
    case 'start': return Number.isSafeInteger(value) && value >= 0;
    case 'colspan':
    case 'rowspan': return Number.isInteger(value) && value > 0 && value <= 100;
    case 'colwidth': return Array.isArray(value) && value.length <= 100
      && value.every(width => Number.isInteger(width) && width >= 0 && width <= 10000);
    case 'checked':
    case 'wrap': return typeof value === 'boolean';
    case 'align':
    case 'textAlign': return alignment.has(value);
    case 'type': return ['1', 'a', 'A', 'i', 'I'].includes(value);
    case 'language': return typeof value === 'string' && /^[\w+#.-]{0,60}$/.test(value);
    case 'fontFamily': return typeof value === 'string' && fontFamily.test(value);
    case 'href': return typeof value === 'string' && /^(https?:\/\/|mailto:|#|\/)/i.test(value) && !/[\x00-\x20\x7f]/u.test(value);
    default: return typeof value === 'string';
  }
}

export async function validateRichTextBlocks(blocks) {
  const schema = await editorSchema();
  let count = 0;
  function validateAttrs(item, type) {
    if (item.attrs === undefined) return;
    if (!item.attrs || typeof item.attrs !== 'object' || Array.isArray(item.attrs)) {
      throw new PublicError(400, item.type + ' 的 attrs 必须是对象。');
    }
    for (const [name, value] of Object.entries(item.attrs)) {
      if (!Object.hasOwn(type.spec.attrs ?? {}, name) || !validAttribute(name, value)) {
        throw new PublicError(400, item.type + ' 不支持该属性值：' + name + '。');
      }
    }
  }

  function visit(node, depth) {
    const type = typeof node?.type === 'string' && Object.hasOwn(schema.nodes, node.type) ? schema.nodes[node.type] : null;
    if (++count > 20000 || depth > 24 || !type || type === schema.topNodeType) {
      throw new PublicError(400, '文档节点无效，请使用当前编辑器支持的块。');
    }
    if (type.isText && (typeof node.text !== 'string' || !node.text)) {
      throw new PublicError(400, '文字节点不能为空。');
    }
    validateAttrs(node, type);
    if (node.marks !== undefined) {
      if (!Array.isArray(node.marks)) throw new PublicError(400, '文字格式 marks 必须是数组。');
      for (const mark of node.marks) {
        if (typeof mark?.type !== 'string' || !Object.hasOwn(schema.marks, mark.type)) {
          throw new PublicError(400, '无效的文字格式。');
        }
        validateAttrs(mark, schema.marks[mark.type]);
        if (mark.type === 'link' && !mark.attrs?.href) throw new PublicError(400, '链接需要有效的 href。');
      }
    }
    if (node.content !== undefined) {
      if (!Array.isArray(node.content)) throw new PublicError(400, '节点 content 必须是数组。');
      if (type.isLeaf && node.content.length) throw new PublicError(400, node.type + ' 不能包含子节点。');
      node.content.forEach(child => visit(child, depth + 1));
    }
  }

  if (!blocks.length) return;
  blocks.forEach(block => visit(block, 0));
  try {
    schema.nodeFromJSON({ type: 'doc', content: blocks }).check();
  } catch {
    throw new PublicError(400, '文档节点的子节点或文字格式组合无效，请检查块结构和 marks。');
  }
}
