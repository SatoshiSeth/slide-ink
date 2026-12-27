import { inflateSync, strFromU8 } from "fflate";
import { PptxExportError } from "../deck/exportPptxPackage";
import type { DeckPackage, Part, XmlNode } from "./types";
import { all, parseXml } from "./xml";

const MAX_ENTRIES = 10000;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const BIG = 0xffffffff;
const NO_NODE: XmlNode = { name: "", attrs: {}, children: [], text: "" };

interface Entry {
  readonly packed: number;
  readonly size: number;
  readonly offset: number;
  readonly method: number;
}

const damaged = (): PptxExportError => new PptxExportError("corrupt", "The PowerPoint file is empty or damaged.");
const encrypted = (): PptxExportError =>
  new PptxExportError("encrypted", "Cannot convert a password-protected PowerPoint file.");

export function resolveRelTarget(base: string, target: string): string {
  const out: string[] = [];
  for (const step of (/^[\\/]/.test(target) ? target : `${base}/../${target}`).split(/[\\/]/)) {
    if (step === "..") out.pop();
    else if (step && step !== ".") out.push(step);
  }
  return out.join("/");
}

function keyOf(path: string): string {
  let key = resolveRelTarget("", `/${path}`);
  if (key.includes("%")) {
    try {
      key = decodeURIComponent(key);
    } catch {
      return key.toLowerCase();
    }
  }
  return key.toLowerCase();
}

function readBigSizes(view: DataView, at: number, end: number, values: number[]): number[] {
  while (at + 4 <= end && view.getUint16(at, true) !== 1) at += 4 + view.getUint16(at + 2, true);
  at += 4;
  return values.map((value) => {
    if (value !== BIG || at + 8 > end) return value;
    at += 8;
    return view.getUint32(at - 8, true) + view.getUint32(at - 4, true) * 2 ** 32;
  });
}

function readDirectory(bytes: Uint8Array, view: DataView): Map<string, Entry> {
  if (bytes.length < 22) throw damaged();
  if (view.getUint32(0) === 0xd0cf11e0) throw encrypted();
  let tail = bytes.length - 22;
  while (tail >= 0 && view.getUint32(tail, true) !== 0x06054b50) tail--;
  if (tail < 0) throw damaged();
  const entries = new Map<string, Entry>();
  let at = view.getUint32(tail + 16, true);
  for (let left = view.getUint16(tail + 10, true); left > 0; left--) {
    if (at + 46 > tail || view.getUint32(at, true) !== 0x02014b50 || entries.size > MAX_ENTRIES) throw damaged();
    if (view.getUint16(at + 8, true) & 1) throw encrypted();
    const name = at + 46;
    const extra = name + view.getUint16(at + 28, true);
    const end = extra + view.getUint16(at + 30, true);
    const sizes = [24, 20, 42].map((field) => view.getUint32(at + field, true));
    if (end > tail) throw damaged();
    const [size, packed, offset] = readBigSizes(view, extra, end, sizes) as [number, number, number];
    entries.set(keyOf(strFromU8(bytes.subarray(name, extra))), { size, packed, offset, method: view.getUint16(at + 10, true) });
    at = end + view.getUint16(at + 32, true);
  }
  if (!entries.size) throw damaged();
  return entries;
}

export function openPackage(source: Uint8Array): DeckPackage {
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const entries = readDirectory(source, view);
  const contents = new Map<string, Uint8Array>();
  const parts = new Map<string, Part>();
  let total = 0;

  const bytes = (path: string): Uint8Array | null => {
    const key = keyOf(path);
    const known = contents.get(key);
    const entry = entries.get(key);
    if (known || !entry) return known ?? null;
    const { size, packed, offset, method } = entry;
    total += size;
    if (size > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES || offset + 30 > source.length) throw damaged();
    const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    if (view.getUint32(offset, true) !== 0x04034b50 || start + packed > source.length) throw damaged();
    let data = source.subarray(start, start + packed);
    if (method) {
      try {
        data = inflateSync(data, { out: new Uint8Array(size) });
      } catch {
        throw damaged();
      }
    }
    contents.set(key, data);
    return data;
  };

  const readRelations = (path: string): readonly XmlNode[] => {
    const slash = path.lastIndexOf("/") + 1;
    const data = bytes(`${path.slice(0, slash)}_rels/${path.slice(slash)}.rels`);
    return data ? all(parseXml(strFromU8(data)), "Relationship") : [];
  };

  const part = (path: string): Part | null => {
    const key = keyOf(path);
    const known = parts.get(key);
    if (known) return known;
    const data = key ? bytes(key) : null;
    if (key && !data) return null;
    let relations: readonly XmlNode[] | undefined;
    const find = (test: (relation: XmlNode) => boolean): string | null => {
      const { Target, TargetMode } = (relations ??= readRelations(path)).find(test)?.attrs ?? {};
      if (!Target) return null;
      return TargetMode?.toLowerCase() === "external" ? Target : resolveRelTarget(path, Target);
    };
    const kind = (type = ""): string => type.slice(type.lastIndexOf("/") + 1);
    const made: Part = {
      path,
      root: data ? parseXml(strFromU8(data)) : NO_NODE,
      target: (id) => find(({ attrs }) => attrs.Id === id),
      targetOfType: (type) => find(({ attrs }) => kind(attrs.Type) === kind(type)),
    };
    parts.set(key, made);
    return made;
  };

  return { part, bytes };
}
