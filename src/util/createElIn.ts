export function createElIn<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
): HTMLElementTagNameMap[K] {
  const node = createEl(tag);
  return node.ownerDocument === doc ? node : doc.adoptNode(node);
}
