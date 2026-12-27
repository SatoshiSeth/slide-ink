import { PptxExportError } from "../deck/exportPptxPackage";
import type { XmlNode } from "./types";

interface OpenNode {
  name: string;
  attrs: Record<string, string>;
  children: OpenNode[];
  text: string;
}

const MAX_NODES = 2_000_000;
const MAX_DEPTH = 256;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const decode = (value: string): string =>
  value.includes("&")
    ? value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex: string, dec: string, name: string) => {
        if (name) return ENTITIES[name] ?? whole;
        const code = parseInt(hex || dec, hex ? 16 : 10);
        return code <= 0x10ffff ? String.fromCodePoint(code) : "";
      })
    : value;

const localName = (name: string): string => name.slice(name.indexOf(":") + 1);

const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);

export function parseXml(source: string): XmlNode {
  const top: OpenNode = { name: "", attrs: {}, children: [], text: "" };
  const stack = [top];
  let node = top;
  let at = 0;
  let count = 0;
  for (;;) {
    const open = source.indexOf("<", at);
    if (open < 0) break;
    if (open > at && node !== top) node.text += decode(source.slice(at, open));
    const next = source.charCodeAt(open + 1);
    if (next === 47) {
      at = source.indexOf(">", open) + 1;
      if (!at || stack.length === 1) break;
      stack.pop();
      node = stack[stack.length - 1]!;
      continue;
    }
    if (next === 63) {
      at = source.indexOf("?>", open) + 2;
      if (at < 2) break;
      continue;
    }
    if (next === 33) {
      const cdata = source.startsWith("<![CDATA[", open);
      const end = cdata ? "]]>" : source.startsWith("<!--", open) ? "-->" : ">";
      const close = source.indexOf(end, open);
      if (close < 0) break;
      if (cdata) node.text += source.slice(open + 9, close);
      at = close + end.length;
      continue;
    }
    let i = open + 1;
    let code = source.charCodeAt(i);
    while (i < source.length && !isSpace(code) && code !== 62 && code !== 47) code = source.charCodeAt(++i);
    const child: OpenNode = { name: localName(source.slice(open + 1, i)), attrs: {}, children: [], text: "" };
    if (++count > MAX_NODES) throw new PptxExportError("corrupt", "The PowerPoint file is too complex to convert.");
    if (stack.length <= MAX_DEPTH) node.children.push(child);
    for (;;) {
      while (isSpace(source.charCodeAt(i))) i++;
      code = source.charCodeAt(i);
      if (i >= source.length || code === 62 || code === 47) break;
      const equals = source.indexOf("=", i);
      if (equals < 0) break;
      let quoteAt = equals + 1;
      while (isSpace(source.charCodeAt(quoteAt))) quoteAt++;
      const end = source.indexOf(source[quoteAt]!, quoteAt + 1);
      if (end < 0) break;
      const name = source.slice(i, equals).trim();
      const value = decode(source.slice(quoteAt + 1, end));
      child.attrs[name] = value;
      const colon = name.indexOf(":");
      if (colon > 0 && name.slice(0, colon) !== "xmlns") child.attrs[name.slice(colon + 1)] ??= value;
      i = end + 1;
    }
    at = source.indexOf(">", i) + 1;
    if (!at) break;
    if (source.charCodeAt(at - 2) !== 47) {
      stack.push(child);
      node = child;
    }
  }
  return top.children[0] ?? top;
}

export const child = (node: XmlNode | undefined, name: string): XmlNode | undefined =>
  node?.children.find((entry) => entry.name === name);

export const path = (node: XmlNode | undefined, ...names: string[]): XmlNode | undefined =>
  names.reduce<XmlNode | undefined>(child, node);

export const all = (node: XmlNode | undefined, name: string): XmlNode[] =>
  node?.children.filter((entry) => entry.name === name) ?? [];

export const num = (node: XmlNode | undefined, attribute: string, fallback = 0): number => {
  const value = Number(node?.attrs[attribute]);
  return node?.attrs[attribute] !== undefined && Number.isFinite(value) ? value : fallback;
};

export const flag = (node: XmlNode | undefined, attribute: string, fallback = false): boolean => {
  const value = node?.attrs[attribute];
  return value === undefined ? fallback : value === "1" || value === "true" || value === "on";
};
