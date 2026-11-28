export function normalizeSourceText(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

export function sourceAnchors(highlight = '', excerpt = '', spreadsheet = false) {
  const lines = excerpt.replace(/…$/u, '').split(spreadsheet ? /[\n|]/u : /[\n。！？；]/u);
  const candidates = [highlight, ...lines];
  return [...new Set(candidates.map((text) => text
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)/u, '')
    .replace(/\*\*|__|`/gu, '')
    .trim()
    .slice(0, 90))
    .filter((text, index) => normalizeSourceText(text).length >= (index === 0 ? 1 : 4)
      && /[\p{L}\p{N}]/u.test(text)))].slice(0, 6);
}

export function findSourceText(root: HTMLElement, selector: string, anchors: string[]) {
  if (!anchors.length) return null;
  const blocks = [...root.querySelectorAll<HTMLElement>(selector)].map((element) => ({
    element, text: normalizeSourceText(element.textContent ?? '')
  }));
  for (const anchor of anchors) {
    const needle = normalizeSourceText(anchor);
    const match = blocks.find(({ text }) => text.includes(needle));
    if (match) return { element: match.element, needle };
  }
  return null;
}

export function markSourceText(element: HTMLElement, needle: string) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const offsets: Array<{ node: Node; start: number; end: number }> = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    let start = 0;
    for (const character of node.textContent ?? '') {
      const end = start + character.length;
      const normalized = normalizeSourceText(character);
      text += normalized;
      for (let i = 0; i < normalized.length; i++) offsets.push({ node, start, end });
      start = end;
    }
  }
  const index = text.indexOf(needle);
  const range = document.createRange();
  if (index < 0) range.selectNodeContents(element);
  else {
    const first = offsets[index];
    const last = offsets[index + needle.length - 1];
    range.setStart(first.node, first.start);
    range.setEnd(last.node, last.end);
  }
  CSS.highlights?.set('kb-source-hit', new Highlight(range));
}

export function clearSourceMark() {
  CSS.highlights?.delete('kb-source-hit');
}
