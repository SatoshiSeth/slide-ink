import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRef,
  PDFString,
  type PDFPage,
} from "pdf-lib";
import type { SlideSize } from "../contracts";
import { isPositiveFinite, isRecord, toUint8Array } from "./deckUtil";
import { getDisplayedSlideSize, intersectPdfBoxes } from "./exportPdf";
import { computePdfSha256Hex } from "./id";
import { drawStyledPage } from "./newDeck";
import {
  createEmptyDeckPages,
  derivedPageKey,
  isInsertedPageKey,
  mergeDeckPages,
  orderPageKeys,
  parseInsertedPage,
  type DeckPagesFile,
  type InsertedPage,
} from "./pages";
import {
  decodePdfTextValue,
  hasByteSequence,
  inspectPdfWritability,
  readPageContentString,
  serializeIncrementalUpdate,
  type PdfSkipReason,
} from "./pdfInk";
import { errorMessage } from "../util/errors";

export const SLIDE_INK_PAGE_KEY = "SlideInkPage";

const UTF8_ENCODER = new TextEncoder();
const PAGE_MARKER_BYTES = UTF8_ENCODER.encode(`/${SLIDE_INK_PAGE_KEY}`);
const name = (s: string): PDFName => PDFName.of(s);

export type BuildDeckPdfResult =
  | { status: "ok"; bytes: Uint8Array; order: number[]; pages: DeckPagesFile; basePages: number }
  | { status: "blocked"; reason: PdfSkipReason; detail: string };

interface PageTreeNode {
  ref: PDFRef;
  dict: PDFDict;
  kids: PDFObject[];
  count: number;
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalJsonValue(value[key]);
    }
    return out;
  }
  return value;
}

function canonicalAsciiJson(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value)).replace(/[^\x20-\x7e]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function readEmbeddedPageEntry(
  pageNode: PDFDict,
):
  | { kind: "original" }
  | { kind: "inserted"; page: InsertedPage }
  | { kind: "unreadable"; key: number; raw: unknown } {
  const value = pageNode.lookup(name(SLIDE_INK_PAGE_KEY));
  if (value === undefined) return { kind: "original" };
  const text = decodePdfTextValue(value) ?? value.toString();
  let raw: unknown = text;
  try {
    raw = JSON.parse(text);
  } catch {
    void 0;
  }
  const page = parseInsertedPage(raw);
  if (page) return { kind: "inserted", page };
  const rawKey = isRecord(raw) ? raw.key : undefined;
  const key = typeof rawKey === "number" && isInsertedPageKey(rawKey) ? rawKey : derivedPageKey(text);
  return { kind: "unreadable", key, raw };
}

export function hasEmbeddedSlides(pdfBytes: Uint8Array): boolean {
  return hasByteSequence(pdfBytes, PAGE_MARKER_BYTES);
}

export function displayedPageSize(page: PDFPage): SlideSize {
  const cropBox = intersectPdfBoxes(page.getMediaBox(), page.getCropBox());
  const base = getDisplayedSlideSize(cropBox, page.getRotation().angle);
  const rawUnit = page.node.lookupMaybe(name("UserUnit"), PDFNumber)?.asNumber();
  const userUnit = isPositiveFinite(rawUnit) ? rawUnit : 1;
  return { width: base.width * userUnit, height: base.height * userUnit };
}

function readPlainPages(pageCount: number) {
  return {
    file: createEmptyDeckPages(),
    basePages: pageCount,
    physicalKeys: Array.from({ length: pageCount }, (_, i) => i + 1),
  };
}

function readMarkedPages(doc: PDFDocument) {
  const physicalKeys: number[] = [];
  const pages: InsertedPage[] = [];
  const unreadable: unknown[] = [];
  const taken = new Set<number>();
  let basePages = 0;

  for (const pdfPage of doc.getPages()) {
    const entry = readEmbeddedPageEntry(pdfPage.node);
    if (entry.kind === "original") {
      physicalKeys.push(++basePages);
      continue;
    }
    const ownKey = entry.kind === "inserted" ? entry.page.key : entry.key;
    let key = ownKey;
    for (let copy = 1; taken.has(key); copy++) key = derivedPageKey(`${ownKey}:${copy}`);
    taken.add(key);
    physicalKeys.push(key);
    if (entry.kind === "unreadable") unreadable.push(entry.raw);
    else pages.push(key === ownKey ? entry.page : { ...entry.page, key, after: ownKey });
  }

  const file: DeckPagesFile = { version: 1, pages: pages.sort((a, b) => a.key - b.key) };
  if (basePages > 0) file.basePages = basePages;
  if (unreadable.length > 0) file.unreadable = unreadable;
  return { file, basePages, physicalKeys };
}

export function readPhysicalPageKeys(doc: PDFDocument): number[] {
  return readMarkedPages(doc).physicalKeys;
}

export async function readEmbeddedDeckPages(
  pdfBytes: ArrayBuffer | Uint8Array,
): Promise<DeckPagesFile> {
  const bytes = toUint8Array(pdfBytes);
  if (!hasEmbeddedSlides(bytes)) return createEmptyDeckPages();
  try {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    return readMarkedPages(doc).file;
  } catch {
    return createEmptyDeckPages();
  }
}

export async function computePagesHash(
  pages: DeckPagesFile,
  order: readonly number[],
): Promise<string> {
  if (!order.some(isInsertedPageKey)) return "";
  const byKey = new Map(pages.pages.map((p) => [p.key, p]));
  const canonical = order.map((key) =>
    isInsertedPageKey(key) ? [key, canonicalJsonValue(byKey.get(key) ?? null)] : key,
  );
  return (await computePdfSha256Hex(UTF8_ENCODER.encode(JSON.stringify(canonical)))).slice(0, 32);
}

const samePdfRef = (a: PDFObject, b: PDFRef): boolean =>
  a instanceof PDFRef && a.objectNumber === b.objectNumber && a.generationNumber === b.generationNumber;

function indexPageTree(doc: PDFDocument) {
  const ctx = doc.context;
  const rawRoot = doc.catalog.get(name("Pages"));
  const rootRef = rawRoot instanceof PDFRef ? rawRoot : ctx.getObjectRef(doc.catalog.Pages());
  if (!(rootRef instanceof PDFRef)) return null;

  const leafRefs: PDFRef[] = [];
  const parentOfRef = new Map<string, PDFRef>();
  const nodes = new Map<string, PageTreeNode>();
  const visited = new Set<string>();

  const walk = (nodeRef: PDFRef): number => {
    const refKey = nodeRef.toString();
    if (visited.has(refKey)) return 0;
    visited.add(refKey);
    const resolved = ctx.lookup(nodeRef);
    if (!(resolved instanceof PDFDict)) return 0;

    const nodeType = resolved.lookup(name("Type"));
    const kidsArr = resolved.lookupMaybe(name("Kids"), PDFArray);
    if (nodeType === name("Pages") || (nodeType !== name("Page") && kidsArr)) {
      const kids: PDFObject[] = [];
      let subtreeLeaves = 0;
      if (kidsArr) {
        for (let i = 0; i < kidsArr.size(); i++) {
          const kid = kidsArr.get(i);
          if (!kid) continue;
          kids.push(kid);
          if (kid instanceof PDFRef) {
            parentOfRef.set(kid.toString(), nodeRef);
            subtreeLeaves += walk(kid);
          }
        }
      }
      const rawCount = resolved.lookupMaybe(name("Count"), PDFNumber);
      nodes.set(refKey, {
        ref: nodeRef,
        dict: resolved,
        kids,
        count: rawCount ? rawCount.asNumber() : subtreeLeaves,
      });
      return subtreeLeaves;
    }
    leafRefs.push(nodeRef);
    return 1;
  };

  walk(rootRef);
  return { leafRefs, parentOfRef, nodes };
}

export async function buildDeckPdf(
  originalBytes: ArrayBuffer | Uint8Array,
  pages: DeckPagesFile,
  hasContent: (key: number) => boolean,
  knownPageCount?: number,
): Promise<BuildDeckPdfResult> {
  const bytes = toUint8Array(originalBytes);
  const blocked = (reason: PdfSkipReason, detail: string): BuildDeckPdfResult => ({
    status: "blocked",
    reason,
    detail,
  });

  if (knownPageCount !== undefined && pages.pages.length === 0 && !hasEmbeddedSlides(bytes)) {
    return {
      status: "ok",
      bytes,
      order: readPlainPages(knownPageCount).physicalKeys,
      pages,
      basePages: knownPageCount,
    };
  }

  let readDoc: PDFDocument;
  let pageCount = 0;
  try {
    readDoc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    pageCount = readDoc.getPageCount();
  } catch (error) {
    const check = await inspectPdfWritability(bytes);
    if (!check.ok) return blocked(check.reason, check.detail);
    return blocked("damaged", errorMessage(error));
  }
  if (pageCount < 1) return blocked("damaged", "PDF has zero pages");

  const embedded = hasEmbeddedSlides(bytes) ? readMarkedPages(readDoc) : readPlainPages(pageCount);
  const mergedPages = mergeDeckPages(pages, embedded.file);
  const unreadableKeys = embedded.physicalKeys.filter(
    (key) => isInsertedPageKey(key) && !mergedPages.pages.some((page) => page.key === key),
  );
  const wanted = orderPageKeys(embedded.basePages, mergedPages, hasContent);
  const wantedSet = new Set([...wanted, ...unreadableKeys]);
  const physicalSet = new Set(embedded.physicalKeys);

  if (
    embedded.physicalKeys.every((key) => wantedSet.has(key)) &&
    wanted.every((key) => physicalSet.has(key))
  ) {
    return {
      status: "ok",
      bytes,
      order: embedded.physicalKeys,
      pages: mergedPages,
      basePages: embedded.basePages,
    };
  }

  const writability = await inspectPdfWritability(bytes);
  if (!writability.ok) return blocked(writability.reason, writability.detail);

  const ctx = writability.doc.context;
  const tree = indexPageTree(writability.doc);
  if (!tree || tree.leafRefs.length !== embedded.physicalKeys.length || tree.leafRefs.length < 1) {
    return blocked("damaged", "Unreadable PDF page tree");
  }

  const dirtyNodes = new Set<PageTreeNode>();
  const adjustCountUpwards = (startParentRef: PDFRef, delta: number): void => {
    let cur: PDFRef | undefined = startParentRef;
    while (cur) {
      const key = cur.toString();
      const node = tree.nodes.get(key);
      if (!node) break;
      node.count += delta;
      node.dict.set(name("Count"), PDFNumber.of(node.count));
      dirtyNodes.add(node);
      cur = tree.parentOfRef.get(key);
    }
  };

  const survivingLeaves: Array<{ ref: PDFRef; key: number }> = [];
  for (let i = 0; i < tree.leafRefs.length; i++) {
    const ref = tree.leafRefs[i]!;
    const key = embedded.physicalKeys[i]!;
    if (isInsertedPageKey(key) && !wantedSet.has(key)) {
      const parentRef = tree.parentOfRef.get(ref.toString());
      if (!parentRef) return blocked("damaged", "Missing parent page tree node");
      const node = tree.nodes.get(parentRef.toString());
      const idx = node ? node.kids.findIndex((item) => samePdfRef(item, ref)) : -1;
      if (node && idx >= 0) {
        node.kids.splice(idx, 1);
        adjustCountUpwards(parentRef, -1);
      }
    } else {
      survivingLeaves.push({ ref, key });
    }
  }
  if (survivingLeaves.length < 1) return blocked("damaged", "PDF has no base pages");

  const survivingRefByKey = new Map(survivingLeaves.map((leaf) => [leaf.key, leaf.ref]));
  const pageByKey = new Map(mergedPages.pages.map((p) => [p.key, p]));
  const pendingBeforeFirst: InsertedPage[] = [];
  const insertsAfterExisting = new Map<string, InsertedPage[]>();
  let lastExistingRef: PDFRef | null = null;

  for (const key of wanted) {
    const existingRef = survivingRefByKey.get(key);
    if (existingRef) {
      lastExistingRef = existingRef;
      continue;
    }
    const entry = pageByKey.get(key);
    if (!entry) continue;
    if (lastExistingRef === null) {
      pendingBeforeFirst.push(entry);
    } else {
      const refKey = lastExistingRef.toString();
      const bucket = insertsAfterExisting.get(refKey);
      if (bucket) bucket.push(entry);
      else insertsAfterExisting.set(refKey, [entry]);
    }
  }

  const order = pendingBeforeFirst.map((entry) => entry.key);
  const splices: Array<{ targetRef: PDFRef; entries: InsertedPage[]; offset: 0 | 1 }> = [];
  if (pendingBeforeFirst.length > 0) {
    splices.push({ targetRef: survivingLeaves[0]!.ref, entries: pendingBeforeFirst, offset: 0 });
  }
  for (const leaf of survivingLeaves) {
    order.push(leaf.key);
    const entries = insertsAfterExisting.get(leaf.ref.toString());
    if (entries?.length) {
      for (const entry of entries) order.push(entry.key);
      splices.push({ targetRef: leaf.ref, entries, offset: 1 });
    }
  }

  let nextObjNum = writability.trailerSize;
  const allocateRef = (): PDFRef => PDFRef.of(nextObjNum++, 0);
  const modifiedObjects: Array<[PDFRef, PDFObject]> = [];
  const scratchDoc = splices.length > 0 ? await PDFDocument.create() : null;

  const createInsertedPageObject = (entry: InsertedPage, parentRef: PDFRef): PDFRef => {
    const scratchPage = scratchDoc!.addPage([entry.width, entry.height]);
    drawStyledPage(scratchPage, entry.style);
    const contentRef = allocateRef();
    modifiedObjects.push([
      contentRef,
      ctx.flateStream(readPageContentString(scratchPage.node, scratchDoc!.context)),
    ]);
    const escaped = canonicalAsciiJson(entry)
      .replace(/\\/g, "\\\\")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)");
    const pageRef = allocateRef();
    modifiedObjects.push([
      pageRef,
      ctx.obj({
        Type: name("Page"),
        Parent: parentRef,
        MediaBox: [0, 0, entry.width, entry.height],
        CropBox: [0, 0, entry.width, entry.height],
        Rotate: 0,
        UserUnit: 1,
        Resources: {},
        Contents: contentRef,
        [SLIDE_INK_PAGE_KEY]: PDFString.of(escaped),
      }),
    ]);
    return pageRef;
  };

  for (const { targetRef, entries, offset } of splices) {
    const parentRef = tree.parentOfRef.get(targetRef.toString());
    if (!parentRef) return blocked("damaged", "Missing parent page tree node");
    const node = tree.nodes.get(parentRef.toString());
    if (!node) return blocked("damaged", "Missing parent Kids array");
    const idx = node.kids.findIndex((item) => samePdfRef(item, targetRef));
    if (idx < 0) return blocked("damaged", "Leaf missing from parent Kids");
    const newRefs = entries.map((entry) => createInsertedPageObject(entry, parentRef));
    node.kids.splice(idx + offset, 0, ...newRefs);
    adjustCountUpwards(parentRef, newRefs.length);
  }

  for (const node of dirtyNodes) {
    const nextKids = PDFArray.withContext(ctx);
    for (const item of node.kids) nextKids.push(item);
    node.dict.set(name("Kids"), nextKids);
    modifiedObjects.push([node.ref, node.dict]);
  }

  const finalBytes =
    modifiedObjects.length > 0
      ? serializeIncrementalUpdate(bytes, writability, modifiedObjects, nextObjNum)
      : bytes;
  return { status: "ok", bytes: finalBytes, order, pages: mergedPages, basePages: embedded.basePages };
}
