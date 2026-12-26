import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { CONVERTIBLE_EXTENSIONS } from "./types";

const NS_T = "http://schemas.openxmlformats.org";
const NS_S = "http://purl.oclc.org/ooxml";
const REL_T = `${NS_T}/officeDocument/2006/relationships`;
const REL_S = `${NS_S}/officeDocument/relationships`;

export const P_NS_TRANSITIONAL = `${NS_T}/presentationml/2006/main`;
export const P_NS_STRICT = `${NS_S}/presentationml/main`;
export const A_NS_TRANSITIONAL = `${NS_T}/drawingml/2006/main`;
export const A_NS_STRICT = `${NS_S}/drawingml/main`;
export const R_NS_TRANSITIONAL = REL_T;
export const R_NS_STRICT = REL_S;
export const RELS_NS = `${NS_T}/package/2006/relationships`;
export const CT_NS = `${NS_T}/package/2006/content-types`;
export const CUSTOM_PROPS_NS = `${NS_T}/officeDocument/2006/custom-properties`;
export const VT_NS = `${NS_T}/officeDocument/2006/docPropsVTypes`;
export const CUSTOM_PROPS_FMTID = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";
export const CUSTOM_PROPS_REL_TYPE = `${REL_T}/custom-properties`;
export const CUSTOM_PROPS_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.custom-properties+xml";
export const SLIDE_INK_EXPORT_PROPERTY_NAME = "SlideInkExport";
export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
export const EMPTY_SP_TREE_HEAD =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
export const WHITE_BG_XML =
  '<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>' +
  "<a:effectLst/></p:bgPr></p:bg>";

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const PRECOMPRESSED = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".mp4", ".m4a", ".mp3", ".mov", ".zip", ".gz",
]);
const EXPORT_MARKER_RE = new RegExp(
  `<(?:[\\w-]+:)?property\\b[^>]*\\bname=["']${SLIDE_INK_EXPORT_PROPERTY_NAME}["'][^>]*>` +
    `[\\s\\S]*?<(?:[\\w-]+:)?bool>\\s*(?:true|1)\\s*</(?:[\\w-]+:)?bool>`,
  "i",
);

export type PptxErrorCode = "encrypted" | "corrupt" | "unsupported";

export class PptxExportError extends Error {
  readonly code: PptxErrorCode;

  constructor(code: PptxErrorCode, message: string) {
    super(message);
    this.name = "PptxExportError";
    this.code = code;
  }
}

export const ooxmlRelType = (name: string, strict = false): string =>
  `${strict ? REL_S : REL_T}/${name}`;

export const pmlContentType = (kind: string): string =>
  `application/vnd.openxmlformats-officedocument.presentationml.${kind}+xml`;

export const pmlNsAttrs = (
  pNs = P_NS_TRANSITIONAL,
  aNs = A_NS_TRANSITIONAL,
  rNs = R_NS_TRANSITIONAL,
): string => `xmlns:a="${aNs}" xmlns:r="${rNs}" xmlns:p="${pNs}"`;

function isInvalidXmlCharCode(code: number): boolean {
  return (
    code <= 0x08 ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    code === 0xfffe ||
    code === 0xffff
  );
}

function stripInvalidXmlChars(value: string): string {
  let out = "";
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (isInvalidXmlCharCode(value.charCodeAt(i))) {
      out += value.slice(start, i);
      start = i + 1;
    }
  }
  return start === 0 ? value : out + value.slice(start);
}

export const sanitizeXmlText = (value: string): string =>
  stripInvalidXmlChars(value.replace(/\r\n?/g, "\n")).replace(
    /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g,
    (match) => (match.length === 2 ? match : ""),
  );

export const escapeXmlText = (value: string): string =>
  sanitizeXmlText(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const escapeXmlAttr = (value: string): string =>
  escapeXmlText(value).replace(/"/g, "&quot;");

export const xfrmXml = (x: number, y: number, cx: number, cy: number, rot = 0): string =>
  `<a:xfrm${rot ? ` rot="${Math.round(rot * 60000)}"` : ""}>` +
  `<a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`;

export function parseIntAttr(el: Element | null, name: string): number | null {
  const value = Number.parseInt(el?.getAttribute(name) ?? "", 10);
  return Number.isFinite(value) ? value : null;
}

export function exportedPptxPath(deckPath: string, sourcePath?: string): string {
  let stem = sourcePath || deckPath;
  if (stem.toLowerCase().endsWith(".pdf")) stem = stem.slice(0, -4);
  const ext = CONVERTIBLE_EXTENSIONS.find((e) => stem.toLowerCase().endsWith(`.${e}`));
  return `${ext ? stem.slice(0, -(ext.length + 1)) : stem} (ink).pptx`;
}

export const isOle2EncryptedBytes = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= OLE2_MAGIC.length && OLE2_MAGIC.every((b, i) => bytes[i] === b);

export function hasEncryptedZipEntries(bytes: Uint8Array): boolean {
  const len = bytes.byteLength;
  if (len < 22) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  for (let i = len - 22, min = Math.max(0, len - 65557); i >= min; i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    const cdSize = view.getUint32(i + 12, true);
    const cdOffset = view.getUint32(i + 16, true);
    if (cdOffset + cdSize <= len) {
      for (let pos = cdOffset, end = cdOffset + cdSize; pos + 46 <= end; ) {
        if (view.getUint32(pos, true) !== 0x02014b50) break;
        if ((view.getUint16(pos + 8, true) & 1) !== 0) return true;
        pos +=
          46 +
          view.getUint16(pos + 28, true) +
          view.getUint16(pos + 30, true) +
          view.getUint16(pos + 32, true);
      }
      return false;
    }
    break;
  }
  return len >= 30 && view.getUint32(0, true) === 0x04034b50 && (view.getUint16(6, true) & 1) !== 0;
}

export function unzipPptxBytes(rawBytes: Uint8Array | ArrayBuffer): Record<string, Uint8Array> {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.byteLength < 22) {
    throw new PptxExportError("corrupt", "The PowerPoint file is empty or damaged.");
  }
  if (isOle2EncryptedBytes(bytes) || hasEncryptedZipEntries(bytes)) {
    throw new PptxExportError(
      "encrypted",
      "Cannot export from a password-protected PowerPoint file.",
    );
  }
  try {
    const entries = unzipSync(bytes);
    if (Object.keys(entries).length === 0) {
      throw new PptxExportError("corrupt", "The PowerPoint file is empty or damaged.");
    }
    return entries;
  } catch (error) {
    if (error instanceof PptxExportError) throw error;
    throw new PptxExportError(
      "corrupt",
      "The PowerPoint file is damaged or not a valid .pptx archive.",
    );
  }
}

export function zipPptxEntries(entries: Record<string, Uint8Array>): Uint8Array {
  const payload: Zippable = {};
  for (const [name, data] of Object.entries(entries)) {
    const dot = name.lastIndexOf(".");
    const level = dot >= 0 && PRECOMPRESSED.has(name.slice(dot).toLowerCase()) ? 0 : 6;
    payload[name] = [data, { level }];
  }
  return zipSync(payload);
}

export function normalizeZipEntryPath(entryPath: string): string {
  const stack: string[] = [];
  for (const part of entryPath.replace(/\\/g, "/").replace(/^\/+/, "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") stack.pop();
    else stack.push(part);
  }
  return stack.join("/");
}

export function decodeEntryPath(normalized: string): string {
  try {
    return decodeURIComponent(normalized);
  } catch {
    return normalized;
  }
}

export function resolvePartTarget(basePartPath: string, target: string): string {
  const cleaned = target.replace(/\\/g, "/");
  if (cleaned.startsWith("/")) return normalizeZipEntryPath(cleaned);
  const base = normalizeZipEntryPath(basePartPath);
  const slash = base.lastIndexOf("/");
  return normalizeZipEntryPath(slash >= 0 ? `${base.slice(0, slash)}/${cleaned}` : cleaned);
}

export function relativePartPath(fromPartPath: string, toPartPath: string): string {
  const fromDir = normalizeZipEntryPath(fromPartPath).split("/").filter(Boolean).slice(0, -1);
  const toParts = normalizeZipEntryPath(toPartPath).split("/").filter(Boolean);
  let common = 0;
  while (
    common < fromDir.length &&
    common < toParts.length - 1 &&
    fromDir[common] === toParts[common]
  ) {
    common++;
  }
  return [...new Array<string>(fromDir.length - common).fill(".."), ...toParts.slice(common)].join(
    "/",
  );
}

export function relsPathForPart(partPath: string): string {
  const norm = normalizeZipEntryPath(partPath);
  if (!norm) return "_rels/.rels";
  const slash = norm.lastIndexOf("/");
  return slash < 0
    ? `_rels/${norm}.rels`
    : `${norm.slice(0, slash)}/_rels/${norm.slice(slash + 1)}.rels`;
}

export function findZipEntryKey(
  entries: Record<string, Uint8Array>,
  desiredPath: string,
): string | null {
  const norm = normalizeZipEntryPath(desiredPath);
  if (Object.hasOwn(entries, norm)) return norm;
  const decoded = decodeEntryPath(norm);
  if (decoded !== norm && Object.hasOwn(entries, decoded)) return decoded;
  const lower = decoded.toLowerCase();
  return Object.keys(entries).find((k) => k.toLowerCase() === lower) ?? null;
}

export function parseXmlStrict(xmlText: string, partName: string): Document {
  if (typeof DOMParser === "undefined") {
    throw new PptxExportError("unsupported", "XML parser is unavailable in this environment.");
  }
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xmlText, "application/xml");
  } catch {
    throw new PptxExportError("corrupt", `The PowerPoint part "${partName}" contains invalid XML.`);
  }
  if (
    !doc?.documentElement ||
    doc.documentElement.localName === "parsererror" ||
    doc.getElementsByTagName("parsererror").length > 0
  ) {
    throw new PptxExportError("corrupt", `The PowerPoint part "${partName}" contains invalid XML.`);
  }
  return doc;
}

export function serializeXmlDocument(doc: Document): string {
  if (typeof XMLSerializer === "undefined") {
    throw new PptxExportError("unsupported", "XML serializer is unavailable in this environment.");
  }
  const xml = new XMLSerializer().serializeToString(doc);
  return xml.trimStart().startsWith("<?xml") ? xml : `${XML_DECLARATION}\n${xml}`;
}

export function getDirectChildElements(parent: Element): Element[] {
  const out: Element[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1) out.push(node as Element);
  }
  return out;
}

export function findDirectChildByLocalName(
  parent: Element | null,
  ...localNames: string[]
): Element | null {
  let cur = parent;
  for (const name of localNames) {
    if (!cur) return null;
    let found: Element | null = null;
    for (let node = cur.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 1 && (node as Element).localName === name) {
        found = node as Element;
        break;
      }
    }
    cur = found;
  }
  return cur;
}

export function getAllElements(root: Document | Element): Element[] {
  const start = root.nodeType === 9 ? (root as Document).documentElement : (root as Element);
  if (!start) return [];
  const out: Element[] = [];
  const walk = (el: Element): void => {
    out.push(el);
    for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) walk(n as Element);
  };
  walk(start);
  return out;
}

export function createNsEl(
  doc: Document,
  ns: string,
  prefix: string | null | undefined,
  local: string,
  attrs?: Record<string, string>,
  text?: string,
): Element {
  const qName = prefix ? `${prefix}:${local}` : local;
  const node = ns ? doc.createElementNS(ns, qName) : doc.createElement(qName);
  if (attrs) for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

export const relsXml = (items: ReadonlyArray<readonly [string, string, string]>): string =>
  `${XML_DECLARATION}\n<Relationships xmlns="${RELS_NS}">` +
  items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`)
    .join("") +
  `</Relationships>`;

export function parseRelationships(
  entries: Record<string, Uint8Array>,
  relsPath: string,
  basePartPath: string,
): Array<{ id: string; type: string; target: string; external: boolean }> {
  const key = findZipEntryKey(entries, relsPath);
  if (!key || !entries[key]) return [];
  const root = parseXmlStrict(strFromU8(entries[key]), key).documentElement;
  const rels: Array<{ id: string; type: string; target: string; external: boolean }> = [];
  for (const el of getDirectChildElements(root)) {
    if (el.localName !== "Relationship") continue;
    const id = el.getAttribute("Id") ?? "";
    const rawTarget = el.getAttribute("Target") ?? "";
    if (!id || !rawTarget) continue;
    const external = (el.getAttribute("TargetMode") ?? "").toLowerCase() === "external";
    rels.push({
      id,
      type: el.getAttribute("Type") ?? "",
      target: external ? rawTarget : resolvePartTarget(basePartPath, rawTarget),
      external,
    });
  }
  return rels;
}

export function getRelIdAttribute(el: Element): string | null {
  const direct =
    el.getAttributeNS(R_NS_TRANSITIONAL, "id") ||
    el.getAttributeNS(R_NS_STRICT, "id") ||
    el.getAttribute("r:id");
  if (direct) return direct;
  for (let i = 0; el.attributes && i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    if (attr && attr.localName === "id" && attr.prefix) return attr.value;
  }
  return null;
}

export interface RelsEditor {
  rels: Element[];
  add(relType: string, target: string): string;
  save(): void;
}

export function openRels(entries: Record<string, Uint8Array>, partPath: string): RelsEditor {
  const relsPath = relsPathForPart(partPath);
  const key = findZipEntryKey(entries, relsPath);
  const exists = Boolean(key && entries[key]);
  const doc = exists
    ? parseXmlStrict(strFromU8(entries[key!]!), key!)
    : parseXmlStrict(`${XML_DECLARATION}<Relationships xmlns="${RELS_NS}"/>`, relsPath);
  const root = doc.documentElement;
  const rels = getDirectChildElements(root).filter((el) => el.localName === "Relationship");
  const ids = new Set(rels.map((el) => el.getAttribute("Id") ?? "").filter(Boolean));
  let nextNum = Math.max(rels.length, ids.size) + 1;
  let changed = !exists;

  return {
    rels,
    add(relType, target) {
      while (ids.has(`rId${nextNum}`)) nextNum++;
      const id = `rId${nextNum++}`;
      ids.add(id);
      const rel = createNsEl(doc, root.namespaceURI || RELS_NS, root.prefix, "Relationship", {
        Id: id,
        Type: relType,
        Target: target,
      });
      root.appendChild(rel);
      rels.push(rel);
      changed = true;
      return id;
    },
    save() {
      if (changed) entries[key ?? relsPath] = strToU8(serializeXmlDocument(doc));
    },
  };
}

export function ensureContentTypes(
  entries: Record<string, Uint8Array>,
  items: {
    defaults?: ReadonlyArray<readonly [string, string]>;
    overrides?: ReadonlyArray<readonly [string, string]>;
  },
): void {
  const ctKey = findZipEntryKey(entries, "[Content_Types].xml");
  if (!ctKey || !entries[ctKey]) return;
  const doc = parseXmlStrict(strFromU8(entries[ctKey]), ctKey);
  const root = doc.documentElement;
  const children = getDirectChildElements(root);
  const ctNs = root.namespaceURI || CT_NS;
  let changed = false;

  const addMissing = (
    tag: "Default" | "Override",
    keyAttr: "Extension" | "PartName",
    rows?: ReadonlyArray<readonly [string, string]>,
  ): void => {
    if (!rows?.length) return;
    const seen = new Set(
      children
        .filter((el) => el.localName === tag)
        .map((el) => (el.getAttribute(keyAttr) ?? "").toLowerCase()),
    );
    for (const [val, type] of rows) {
      if (seen.has(val.toLowerCase())) continue;
      root.appendChild(
        createNsEl(doc, ctNs, root.prefix, tag, { [keyAttr]: val, ContentType: type }),
      );
      seen.add(val.toLowerCase());
      changed = true;
    }
  };
  addMissing("Default", "Extension", items.defaults);
  addMissing("Override", "PartName", items.overrides);
  if (changed) entries[ctKey] = strToU8(serializeXmlDocument(doc));
}

export const buildCustomPropsXml = (): string =>
  `${XML_DECLARATION}\n<Properties xmlns="${CUSTOM_PROPS_NS}" xmlns:vt="${VT_NS}">` +
  `<property fmtid="${CUSTOM_PROPS_FMTID}" pid="2" name="${SLIDE_INK_EXPORT_PROPERTY_NAME}">` +
  `<vt:bool>true</vt:bool></property></Properties>`;

export function markPackageAsSlideInkExport(entries: Record<string, Uint8Array>): void {
  const customKey = findZipEntryKey(entries, "docProps/custom.xml") ?? "docProps/custom.xml";
  if (entries[customKey]) {
    const doc = parseXmlStrict(strFromU8(entries[customKey]), customKey);
    const root = doc.documentElement;
    let maxPid = 1;
    let existingProp: Element | null = null;
    for (const prop of getDirectChildElements(root)) {
      if (prop.localName !== "property") continue;
      const pid = parseIntAttr(prop, "pid");
      if (pid !== null && pid > maxPid) maxPid = pid;
      if (prop.getAttribute("name") === SLIDE_INK_EXPORT_PROPERTY_NAME) existingProp = prop;
    }
    const existingVt = findPrefixForNamespace(root, VT_NS);
    const vtPrefix = existingVt ?? "vt";
    if (!existingVt) root.setAttribute(`xmlns:${vtPrefix}`, VT_NS);
    const boolEl = createNsEl(doc, VT_NS, vtPrefix, "bool", undefined, "true");
    if (existingProp) {
      while (existingProp.firstChild) existingProp.removeChild(existingProp.firstChild);
      existingProp.appendChild(boolEl);
    } else {
      const propEl = createNsEl(
        doc,
        root.namespaceURI || CUSTOM_PROPS_NS,
        root.prefix,
        "property",
        {
          fmtid: CUSTOM_PROPS_FMTID,
          pid: String(maxPid + 1),
          name: SLIDE_INK_EXPORT_PROPERTY_NAME,
        },
      );
      propEl.appendChild(boolEl);
      root.appendChild(propEl);
    }
    entries[customKey] = strToU8(serializeXmlDocument(doc));
  } else {
    entries[customKey] = strToU8(buildCustomPropsXml());
  }

  ensureContentTypes(entries, {
    overrides: [["/docProps/custom.xml", CUSTOM_PROPS_CONTENT_TYPE]],
  });

  const rootRelsKey = findZipEntryKey(entries, "_rels/.rels");
  if (rootRelsKey && entries[rootRelsKey]) {
    const rels = openRels(entries, "");
    const hasCustom = rels.rels.some(
      (el) =>
        el.getAttribute("Type") === CUSTOM_PROPS_REL_TYPE ||
        normalizeZipEntryPath(el.getAttribute("Target") ?? "").toLowerCase() ===
          "docprops/custom.xml",
    );
    if (!hasCustom) {
      rels.add(CUSTOM_PROPS_REL_TYPE, "docProps/custom.xml");
      rels.save();
    }
  }
}

export function findPrefixForNamespace(el: Element, namespaceUri: string): string | null {
  for (let i = 0; el.attributes && i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    if (attr && attr.value === namespaceUri && attr.name.startsWith("xmlns:")) {
      return attr.name.slice(6);
    }
  }
  return null;
}

export const hasSlideInkExportMarkerInCustomProps = (xmlText: string): boolean =>
  EXPORT_MARKER_RE.test(xmlText);

export const yieldToUi = (): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, 0));

export const isSlideHidden = (slideRoot: Element): boolean => {
  const show = slideRoot.getAttribute("show")?.trim().toLowerCase();
  return show === "0" || show === "false";
};

export function resolveOoxmlNamespaces(root: Element): {
  pNs: string;
  aNs: string;
  rNs: string;
  pPrefix: string;
  isStrict: boolean;
} {
  const pNs = root.namespaceURI || P_NS_TRANSITIONAL;
  const isStrict = pNs === P_NS_STRICT;
  const aNs = isStrict ? A_NS_STRICT : A_NS_TRANSITIONAL;
  const rNs =
    isStrict || findPrefixForNamespace(root, R_NS_STRICT) ? R_NS_STRICT : R_NS_TRANSITIONAL;
  return { pNs, aNs, rNs, pPrefix: root.prefix ?? "", isStrict };
}

export function readPresentationSlides(
  entries: Record<string, Uint8Array>,
  presKey: string,
): {
  presDoc: Document;
  presRoot: Element;
  sldIdLst: Element | null;
  slides: Array<{ sldIdEl: Element; slideId: number; rId: string; target: string }>;
} {
  const presDoc = parseXmlStrict(strFromU8(entries[presKey]!), presKey);
  const presRoot = presDoc.documentElement;
  const sldIdLst = findDirectChildByLocalName(presRoot, "sldIdLst");
  const relById = new Map(
    parseRelationships(entries, relsPathForPart(presKey), presKey)
      .filter((r) => !r.external)
      .map((r) => [r.id, r.target]),
  );
  const slides: Array<{ sldIdEl: Element; slideId: number; rId: string; target: string }> = [];
  if (sldIdLst) {
    for (const child of getDirectChildElements(sldIdLst)) {
      if (child.localName !== "sldId") continue;
      const rId = getRelIdAttribute(child);
      if (!rId) {
        throw new PptxExportError("corrupt", "A slide entry in presentation.xml is missing r:id.");
      }
      const target = relById.get(rId);
      if (!target) {
        throw new PptxExportError(
          "corrupt",
          `Slide relationship "${rId}" is missing from presentation relationships.`,
        );
      }
      slides.push({ sldIdEl: child, slideId: parseIntAttr(child, "id") ?? -1, rId, target });
    }
  }
  return { presDoc, presRoot, sldIdLst, slides };
}
