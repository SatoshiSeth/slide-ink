import { setIcon } from "obsidian";
import { createElIn } from "../util/createElIn";

type Child = Node | string | null | undefined | false;

export interface ElOptions {
  doc?: Document;
  class?: string;
  text?: string;
  icon?: string;
  title?: string;
  label?: string;
  hidden?: boolean;
  disabled?: boolean;
  data?: Record<string, string>;
  attrs?: Record<string, string>;
  style?: Partial<CSSStyleDeclaration>;
  on?: { [K in keyof HTMLElementEventMap]?: (event: HTMLElementEventMap[K]) => void };
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElOptions = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = options.doc ? createElIn(options.doc, tag) : createEl(tag);
  if (tag === "button") (node as HTMLButtonElement).type = "button";
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;
  if (options.icon) setIcon(node, options.icon);
  if (options.title !== undefined) node.title = options.title;
  if (options.label !== undefined) node.setAttribute("aria-label", options.label);
  if (options.hidden) node.hidden = true;
  if (options.disabled) (node as HTMLButtonElement).disabled = true;
  if (options.data) Object.assign(node.dataset, options.data);
  for (const [name, value] of Object.entries(options.attrs ?? {})) node.setAttribute(name, value);
  if (options.style) Object.assign(node.style, options.style);
  for (const [name, listener] of Object.entries(options.on ?? {})) {
    node.addEventListener(name, listener as EventListener);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}
