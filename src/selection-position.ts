export function reportSelectionPosition(root: HTMLElement, range: Range) {
  const blocks = Array.from(root.childNodes).filter(node => node.nodeType === Node.ELEMENT_NODE ||
    (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()));
  const indices = blocks.flatMap((node, index) => range.intersectsNode(node) ? [index] : []);
  return indices.length ? { start: indices[0]!, end: indices.at(-1)! } : null;
}
