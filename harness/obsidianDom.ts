export const createNode = (tag: string): unknown =>
  typeof document === "undefined"
    ? { dataset: {}, style: {}, appendChild: () => undefined }
    : document.createElement(tag);

Object.assign(globalThis, {
  createEl: createNode,
  createDiv: () => createNode("div"),
  createSpan: () => createNode("span"),
  createFragment: () => document.createDocumentFragment(),
});
