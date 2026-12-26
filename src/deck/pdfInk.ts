import {
  EncryptedPDFError,
  PDFArray,
  PDFContentStream,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  decodePDFRawStream,
} from "pdf-lib";
import type { DeckLayer, InkModule, SlideInk, SlideTextBox } from "../contracts";
import { orderSlideItemsForDraw, type DrawableSlideItem } from "../ink/strokeOrder";
import {
  encodeDeckRecordSuffix,
  inspectDeckRecord,
  writeDeckRecord,
  type DeckRecord,
} from "./deckRecord";
import { compareStrings, toUint8Array } from "./deckUtil";
import {
  drawSlideInkOnPage,
  ensureSharedPencilPattern,
  getDisplayedSlideSize,
  intersectPdfBoxes,
  prepareObjectAssets,
  type DrawSlideInkState,
  type PdfBox,
  type PreparedObjectAssets,
} from "./exportPdf";
import { computePdfSha256Hex } from "./id";
import { createEmptyDeckPages, slideHasContent, type DeckPagesFile } from "./pages";
import {
  PDF_INK_REUSE_FORMAT,
  canonicalDrawableItem,
  computeSlideReuseKey,
  createSliceYielder,
  extractVerifiedStreamBytes,
  parseReuseTable,
  type PdfInkReuseResource,
  type PdfInkReuseSlideEntry,
  type PdfInkReuseTable,
} from "./pdfInkReuse";
import {
  buildDeckPdf,
  computePagesHash,
  hasEmbeddedSlides,
  readEmbeddedDeckPages,
} from "./pdfPages";
import { errorMessage } from "../util/errors";

export { PDF_INK_REUSE_FORMAT };
export type { PdfInkReuseResource, PdfInkReuseSlideEntry, PdfInkReuseTable };

export const SLIDE_INK_ANNOT_PREFIX = "SlideInk-";
export const LARGE_PDF_THRESHOLD_BYTES = 50 * 1024 * 1024;

const HEADER_SCAN_BYTES = 1024;
const STARTXREF_SCAN_BYTES = 4096;
const LATIN1_DECODER = new TextDecoder("latin1");
const UTF8_ENCODER = new TextEncoder();
const ANNOT_MARKER_BYTES = UTF8_ENCODER.encode("SlideInk-page-");
const EOF_TAIL_RE =
  /startxref[\r\n\s]+(\d+)[\r\n\s]+%%EOF[ \t]*(?:(?:\r\n|\n|\r)%SlideInk[ \t]+\{[^\r\n]*\})?[\r\n\t ]*$/;

const RESOURCE_CATEGORIES: ReadonlyArray<readonly [string, string]> = [
  ["ExtGState", "GS"],
  ["XObject", "XO"],
  ["Font", "F"],
  ["Pattern", "P"],
  ["Shading", "SH"],
  ["ColorSpace", "CS"],
  ["Properties", "PR"],
];

const name = (s: string): PDFName => PDFName.of(s);
const enc = (s: string): Uint8Array => UTF8_ENCODER.encode(s);

export type PdfSkipReason = "encrypted" | "signed" | "damaged";

export interface PdfWritabilityOk {
  ok: true;
  doc: PDFDocument;
  prevStartXRef: number;
  xrefKind: "table" | "stream";
  trailerSize: number;
  trailerRoot: PDFRef;
  trailerInfo?: PDFObject;
  trailerId?: PDFObject;
}

export type PdfWritabilityResult =
  | PdfWritabilityOk
  | { ok: false; reason: PdfSkipReason; detail: string };

export type WritePdfInkResult =
  | {
      status: "written";
      bytes: Uint8Array;
      inkHash: string;
      pagesHash?: string;
      slidesWithInk: number;
      strokeCount: number;
      originalLength: number;
      reuseTable?: PdfInkReuseTable;
    }
  | { status: "removed"; bytes: Uint8Array; originalLength: number }
  | { status: "unchanged"; inkHash: string; pagesHash?: string }
  | { status: "blocked"; reason: PdfSkipReason; detail: string };

const findPdfHeaderOffset = (bytes: Uint8Array): number =>
  LATIN1_DECODER.decode(bytes.subarray(0, Math.min(bytes.byteLength, HEADER_SCAN_BYTES))).indexOf("%PDF-");

export function hasByteSequence(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.byteLength === 0 || haystack.byteLength < needle.byteLength) return false;
  let pos = haystack.indexOf(needle[0]!, 0);
  const limit = haystack.byteLength - needle.byteLength;
  while (pos !== -1 && pos <= limit) {
    let i = 1;
    while (i < needle.byteLength && haystack[pos + i] === needle[i]) i++;
    if (i === needle.byteLength) return true;
    pos = haystack.indexOf(needle[0]!, pos + 1);
  }
  return false;
}

export function extractOriginalPdfBytes(pdfBytes: ArrayBuffer | Uint8Array): {
  originalBytes: Uint8Array;
  record: DeckRecord | null;
  hasAppendedInk: boolean;
  hasForeignTrailingData: boolean;
} {
  const bytes = toUint8Array(pdfBytes);
  const { record, isTrailing } = inspectDeckRecord(bytes);
  if (record?.original && isTrailing && record.original < bytes.byteLength) {
    const prefix = bytes.subarray(0, record.original);
    if (findPdfHeaderOffset(prefix) >= 0) {
      return { originalBytes: prefix, record, hasAppendedInk: true, hasForeignTrailingData: false };
    }
  }
  return {
    originalBytes: bytes,
    record,
    hasAppendedInk: false,
    hasForeignTrailingData: Boolean(record?.original !== undefined && !isTrailing),
  };
}

export function decodePdfTextValue(obj: PDFObject | undefined): string | null {
  return obj instanceof PDFString || obj instanceof PDFHexString ? obj.decodeText() : null;
}

function isSlideInkAnnotationEntry(entry: PDFObject, context: PDFContext): boolean {
  const resolved = context.lookup(entry);
  if (!(resolved instanceof PDFDict)) return false;
  const nm = decodePdfTextValue(resolved.lookup(name("NM")));
  return nm !== null && nm.startsWith(SLIDE_INK_ANNOT_PREFIX);
}

export function pageHasSlideInkAnnotation(pageNode: PDFDict, context: PDFContext): boolean {
  const annots = pageNode.lookupMaybe(name("Annots"), PDFArray);
  if (!annots) return false;
  for (let i = 0; i < annots.size(); i++) {
    const entry = annots.get(i);
    if (entry && isSlideInkAnnotationEntry(entry, context)) return true;
  }
  return false;
}

function findLastStartXRef(bytes: Uint8Array): number | null {
  const tail = LATIN1_DECODER.decode(bytes.subarray(Math.max(0, bytes.byteLength - STARTXREF_SCAN_BYTES)));
  const re = /startxref[\r\n\s]+(\d+)[\r\n\s]+%%EOF/g;
  let last: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tail)) !== null) {
    const parsed = Number.parseInt(match[1] ?? "", 10);
    if (Number.isInteger(parsed) && parsed >= 0) last = parsed;
  }
  return last;
}

function inspectXRefSectionAt(
  bytes: Uint8Array,
  offset: number,
): { kind: "table" | "stream"; hasEncrypt: boolean; size: number | null } | null {
  if (offset < 0 || offset >= bytes.byteLength) return null;
  let pos = offset;
  while (pos < bytes.byteLength && [0x20, 0x09, 0x0a, 0x0d, 0x0c, 0x00].includes(bytes[pos]!)) pos++;
  const snippet = LATIN1_DECODER.decode(bytes.subarray(pos, Math.min(bytes.byteLength, pos + 16384)));

  let kind: "table" | "stream";
  let dictText: string;
  if (/^xref(?:\r\n|\n|\r|[ \t])/.test(snippet)) {
    const tailText = LATIN1_DECODER.decode(bytes.subarray(pos));
    const trailerIdx = tailText.lastIndexOf("trailer");
    if (trailerIdx < 0) return null;
    const afterTrailer = tailText.slice(trailerIdx);
    const startxrefIdx = afterTrailer.indexOf("startxref");
    dictText = startxrefIdx > 0 ? afterTrailer.slice(0, startxrefIdx) : afterTrailer;
    kind = "table";
  } else if (/^(\d+)\s+(\d+)\s+obj(?:\s|<<)/.test(snippet)) {
    const dictStart = snippet.indexOf("<<");
    const streamIdx = snippet.indexOf("stream", Math.max(0, dictStart));
    const dictEnd = streamIdx > 0 ? streamIdx : snippet.indexOf("endobj");
    if (dictStart < 0 || dictEnd <= dictStart) return null;
    dictText = snippet.slice(dictStart, dictEnd);
    if (!/\/Type\s*\/XRef\b/.test(dictText)) return null;
    kind = "stream";
  } else {
    return null;
  }

  const sizeMatch = /\/Size\s+(\d+)/.exec(dictText)?.[1];
  const parsedSize = sizeMatch ? Number.parseInt(sizeMatch, 10) : NaN;
  return {
    kind,
    hasEncrypt: /\/Encrypt(?:\s|<<|\/|\[|\()/.test(dictText),
    size: Number.isInteger(parsedSize) ? parsedSize : null,
  };
}

function hasSignedFields(fields: PDFArray, context: PDFContext, visited: Set<PDFObject>): boolean {
  for (let i = 0; i < fields.size(); i++) {
    const raw = fields.get(i);
    const field = raw ? context.lookup(raw) : undefined;
    if (!(field instanceof PDFDict) || visited.has(field)) continue;
    visited.add(field);
    if (field.lookup(name("FT")) === name("Sig") && field.has(name("V"))) return true;
    const kids = field.lookupMaybe(name("Kids"), PDFArray);
    if (kids && hasSignedFields(kids, context, visited)) return true;
  }
  return false;
}

export function hasDigitalSignature(doc: PDFDocument): boolean {
  const ctx = doc.context;
  const perms = doc.catalog.lookupMaybe(name("Perms"), PDFDict);
  if (perms && ["DocMDP", "UR3", "UR"].some((k) => perms.has(name(k)))) return true;

  const acroForm = doc.catalog.lookupMaybe(name("AcroForm"), PDFDict);
  if (acroForm) {
    const sigFlags = acroForm.lookupMaybe(name("SigFlags"), PDFNumber);
    if (sigFlags && (sigFlags.asNumber() & 1) !== 0) return true;
    const fields = acroForm.lookupMaybe(name("Fields"), PDFArray);
    if (fields && hasSignedFields(fields, ctx, new Set())) return true;
  }

  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFDict ? obj : obj instanceof PDFStream ? obj.dict : null;
    if (!dict) continue;
    const typeVal = dict.lookup(name("Type"));
    if (
      typeVal === name("Sig") ||
      typeVal === name("DocTimeStamp") ||
      (dict.has(name("ByteRange")) && dict.has(name("Contents"))) ||
      (dict.lookup(name("FT")) === name("Sig") && dict.has(name("V")))
    ) {
      return true;
    }
  }
  return false;
}

export function isBasicValidPdfStructure(pdfBytes: ArrayBuffer | Uint8Array): boolean {
  const bytes = toUint8Array(pdfBytes);
  if (bytes.byteLength < 32 || findPdfHeaderOffset(bytes) < 0) return false;
  const tail = LATIN1_DECODER.decode(bytes.subarray(Math.max(0, bytes.byteLength - STARTXREF_SCAN_BYTES)));
  const match = EOF_TAIL_RE.exec(tail);
  const prevStartXRef = match?.[1] ? Number.parseInt(match[1], 10) : -1;
  return Number.isInteger(prevStartXRef) && inspectXRefSectionAt(bytes, prevStartXRef) !== null;
}

export async function inspectPdfWritability(
  pdfBytes: ArrayBuffer | Uint8Array,
): Promise<PdfWritabilityResult> {
  const bytes = toUint8Array(pdfBytes);
  const fail = (reason: PdfSkipReason, detail: string): PdfWritabilityResult => ({
    ok: false,
    reason,
    detail,
  });
  if (bytes.byteLength < 32 || findPdfHeaderOffset(bytes) < 0) return fail("damaged", "Missing PDF header");
  const prevStartXRef = findLastStartXRef(bytes);
  if (prevStartXRef === null) return fail("damaged", "Missing startxref or %%EOF");
  const xrefInfo = inspectXRefSectionAt(bytes, prevStartXRef);
  if (!xrefInfo) return fail("damaged", "Invalid cross-reference section");
  if (xrefInfo.hasEncrypt) return fail("encrypted", "PDF trailer has /Encrypt");

  let doc: PDFDocument;
  let pageCount = 0;
  try {
    doc = await PDFDocument.load(bytes, {
      ignoreEncryption: false,
      updateMetadata: false,
      throwOnInvalidObject: true,
    });
    if (doc.isEncrypted || doc.context.trailerInfo.Encrypt !== undefined) {
      return fail("encrypted", "PDF is encrypted");
    }
    pageCount = doc.getPageCount();
  } catch (error) {
    if (error instanceof EncryptedPDFError) return fail("encrypted", "PDF is encrypted");
    return fail("damaged", errorMessage(error));
  }
  if (pageCount < 1) return fail("damaged", "PDF has zero pages");

  const trailerRoot =
    doc.context.trailerInfo.Root instanceof PDFRef
      ? doc.context.trailerInfo.Root
      : doc.context.getObjectRef(doc.catalog);
  if (!(trailerRoot instanceof PDFRef)) return fail("damaged", "Missing PDF catalog reference");
  if (hasDigitalSignature(doc)) return fail("signed", "PDF is digitally signed");

  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page || !(page.ref instanceof PDFRef)) return fail("damaged", `Missing page reference at ${i + 1}`);
    try {
      const box = intersectPdfBoxes(page.getMediaBox(), page.getCropBox());
      if (!(box.width > 0 && box.height > 0)) return fail("damaged", `Invalid page bounds at ${i + 1}`);
    } catch {
      return fail("damaged", `Unreadable page bounds at ${i + 1}`);
    }
  }

  return {
    ok: true,
    doc,
    prevStartXRef,
    xrefKind: xrefInfo.kind,
    trailerSize: Math.max(xrefInfo.size ?? 0, doc.context.largestObjectNumber + 1),
    trailerRoot,
    trailerInfo: doc.context.trailerInfo.Info,
    trailerId: doc.context.trailerInfo.ID,
  };
}

function layerOrderSignature(layers?: readonly DeckLayer[]): string[] | null {
  if (!layers?.length) return null;
  const sorted = layers
    .slice()
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : compareStrings(a.id, b.id)));
  const only = sorted[0]!;
  if (sorted.length === 1 && only.id === "layer-1" && only.order === 0 && !only.hidden && !only.deleted) {
    return null;
  }
  return sorted.map((l) => `${l.id}|${l.order}|${l.hidden ? 1 : 0}|${l.deleted ? 1 : 0}`);
}

export async function computeInkHash(
  inkBySlide: ReadonlyMap<number, SlideInk>,
  options: { layers?: readonly DeckLayer[]; availableImages?: ReadonlySet<string> } = {},
): Promise<string> {
  const slides = Array.from(inkBySlide.entries())
    .map(
      ([slideNum, ink]) =>
        [slideNum, ink, orderSlideItemsForDraw(ink.strokes, ink.objects, options.layers, true)] as const,
    )
    .filter(([, , ordered]) => ordered.length > 0)
    .sort((a, b) => a[0] - b[0]);
  if (slides.length === 0) return "";

  let hasObjects = false;
  const canonicalSlides = slides.map(([slideNum, ink, ordered]) => {
    if (ordered.some((item) => item.kind === "object")) hasObjects = true;
    return [
      slideNum,
      ink.size.width,
      ink.size.height,
      ordered.map((item) => canonicalDrawableItem(item, options.availableImages)),
    ];
  });
  const layerSignature = layerOrderSignature(options.layers);
  const canonical =
    layerSignature === null && !hasObjects ? canonicalSlides : [layerSignature, canonicalSlides];
  return (await computePdfSha256Hex(enc(JSON.stringify(canonical)))).slice(0, 32);
}

export function readPageContentString(pageNode: PDFDict, context: PDFContext): string {
  const contents = pageNode.lookup(name("Contents"));
  if (!contents) return "";
  const streams: PDFStream[] = [];
  if (contents instanceof PDFStream) {
    streams.push(contents);
  } else if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = context.lookup(contents.get(i));
      if (item instanceof PDFStream) streams.push(item);
    }
  }
  return streams
    .map((s) => {
      if (s instanceof PDFContentStream) return s.getContentsString();
      if (s instanceof PDFRawStream) return LATIN1_DECODER.decode(decodePDFRawStream(s).decode());
      return LATIN1_DECODER.decode(s.getContents());
    })
    .join("\n");
}

function clonePdfObjectIntoContext(
  obj: PDFObject,
  srcContext: PDFContext,
  dstContext: PDFContext,
  allocateRef: () => PDFRef,
  refMap: Map<string, PDFRef>,
  addedObjects: Array<[PDFRef, PDFObject]>,
): PDFObject {
  const clone = (child: PDFObject): PDFObject =>
    clonePdfObjectIntoContext(child, srcContext, dstContext, allocateRef, refMap, addedObjects);

  if (obj instanceof PDFRef) {
    const key = obj.toString();
    const existing = refMap.get(key);
    if (existing) return existing;
    const resolved = srcContext.lookup(obj);
    if (!resolved) return obj;
    const nextRef = allocateRef();
    refMap.set(key, nextRef);
    addedObjects.push([nextRef, clone(resolved)]);
    return nextRef;
  }
  if (obj instanceof PDFDict) {
    const dict = PDFDict.withContext(dstContext);
    for (const [k, v] of obj.entries()) dict.set(k, clone(v));
    return dict;
  }
  if (obj instanceof PDFArray) {
    const arr = PDFArray.withContext(dstContext);
    for (let i = 0; i < obj.size(); i++) {
      const item = obj.get(i);
      if (item) arr.push(clone(item));
    }
    return arr;
  }
  if (obj instanceof PDFStream) {
    const contents = new Uint8Array(obj instanceof PDFRawStream ? obj.contents : obj.getContents());
    const clonedDict = clone(obj.dict) as PDFDict;
    clonedDict.set(name("Length"), PDFNumber.of(contents.byteLength));
    return PDFRawStream.of(clonedDict, contents);
  }
  return obj.clone(dstContext);
}

interface AssetReverseIndex {
  imageByRef: Map<string, string>;
  textImageByRef: Map<string, string>;
  fontByRef: Map<string, string>;
}

function buildAssetReverseIndex(assets: PreparedObjectAssets): AssetReverseIndex {
  const imageByRef = new Map<string, string>();
  const textImageByRef = new Map<string, string>();
  const fontByRef = new Map<string, string>();
  for (const [file, image] of assets.images) imageByRef.set(image.ref.toString(), file);
  for (const [key, image] of assets.textImages) textImageByRef.set(image.ref.toString(), key);
  for (const [fontKey, font] of assets.fonts) fontByRef.set(font.ref.toString(), fontKey);
  return { imageByRef, textImageByRef, fontByRef };
}

function extractExtGStateResource(nameStr: string, dict: PDFDict): PdfInkReuseResource | null {
  const allowedOrder = ["Type", "ca", "CA", "BM"];
  let orderIdx = 0;
  let sawType = false;
  const out: Extract<PdfInkReuseResource, { category: "ExtGState" }> = {
    category: "ExtGState",
    name: nameStr,
  };
  for (const [k, v] of dict.entries()) {
    const key = k.asString().slice(1);
    while (orderIdx < allowedOrder.length && allowedOrder[orderIdx] !== key) orderIdx++;
    if (orderIdx >= allowedOrder.length) return null;
    orderIdx++;
    if (key === "Type") {
      if (v !== name("ExtGState")) return null;
      sawType = true;
    } else if (key === "ca" || key === "CA") {
      if (!(v instanceof PDFNumber)) return null;
      out[key] = v.asNumber();
    } else if (key === "BM") {
      if (!(v instanceof PDFName)) return null;
      out.BM = v.asString().slice(1);
    }
  }
  return sawType ? out : null;
}

function canRebuildReuseResources(
  resources: readonly PdfInkReuseResource[],
  assets: PreparedObjectAssets,
): boolean {
  for (const res of resources) {
    if (res.category === "XObject") {
      if (res.kind === "image" && !assets.images.has(res.key)) return false;
      if (res.kind === "textImage" && !assets.textImages.has(res.key)) return false;
    } else if (res.category === "Font" && !assets.fonts.has(res.font)) {
      return false;
    }
  }
  return true;
}

function tryBuildReusedAppearanceForm(
  entry: PdfInkReuseSlideEntry,
  sourcePdfBytes: Uint8Array,
  cropBox: PdfBox,
  scratchDoc: PDFDocument,
  assets: PreparedObjectAssets,
  getPencilTemplate: () => PDFRawStream,
  dstContext: PDFContext,
  allocateRef: () => PDFRef,
  addedObjects: Array<[PDFRef, PDFObject]>,
  refMap: Map<string, PDFRef>,
): PDFStream | null {
  const compressed = extractVerifiedStreamBytes(sourcePdfBytes, entry.offset, entry.length);
  if (!compressed || !canRebuildReuseResources(entry.resources, assets)) return null;

  const dstResources = PDFDict.withContext(dstContext);
  const subDicts = new Map<string, PDFDict>();
  const getSub = (category: string): PDFDict => {
    let sub = subDicts.get(category);
    if (!sub) {
      sub = PDFDict.withContext(dstContext);
      subDicts.set(category, sub);
      dstResources.set(name(category), sub);
    }
    return sub;
  };

  for (const res of entry.resources) {
    const sub = getSub(res.category);
    if (res.category === "ExtGState") {
      const dictObj: Record<string, string | number> = { Type: "ExtGState" };
      if (res.ca !== undefined) dictObj.ca = res.ca;
      if (res.CA !== undefined) dictObj.CA = res.CA;
      if (res.BM !== undefined) dictObj.BM = res.BM;
      sub.set(name(res.name), dstContext.obj(dictObj));
    } else if (res.category === "XObject") {
      const image = res.kind === "image" ? assets.images.get(res.key)! : assets.textImages.get(res.key)!;
      sub.set(
        name(res.name),
        clonePdfObjectIntoContext(
          image.ref,
          scratchDoc.context,
          dstContext,
          allocateRef,
          refMap,
          addedObjects,
        ),
      );
    } else if (res.category === "Font") {
      const font = assets.fonts.get(res.font)!;
      sub.set(
        name(res.name),
        clonePdfObjectIntoContext(
          font.ref,
          scratchDoc.context,
          dstContext,
          allocateRef,
          refMap,
          addedObjects,
        ),
      );
    } else if (res.category === "Pattern") {
      const tmpl = getPencilTemplate();
      const patRef = allocateRef();
      const clonedDict = clonePdfObjectIntoContext(
        tmpl.dict,
        scratchDoc.context,
        dstContext,
        allocateRef,
        refMap,
        addedObjects,
      ) as PDFDict;
      clonedDict.set(name("Length"), PDFNumber.of(tmpl.contents.byteLength));
      addedObjects.push([patRef, PDFRawStream.of(clonedDict, new Uint8Array(tmpl.contents))]);
      sub.set(name(res.name), patRef);
    } else if (res.category === "ColorSpace") {
      const csRef = allocateRef();
      const csArr = PDFArray.withContext(dstContext);
      csArr.push(name("Pattern"));
      csArr.push(name("DeviceRGB"));
      addedObjects.push([csRef, csArr]);
      sub.set(name(res.name), csRef);
    }
  }

  return dstContext.stream(compressed, {
    Type: name("XObject"),
    Subtype: name("Form"),
    FormType: 1,
    BBox: [0, 0, cropBox.width, cropBox.height],
    Matrix: [1, 0, 0, 1, 0, 0],
    Resources: dstResources,
    Filter: "FlateDecode",
  });
}

async function buildCanonicalAppearanceForm(
  scratchDoc: PDFDocument,
  scratchPageNode: PDFDict,
  cropBox: PdfBox,
  dstContext: PDFContext,
  allocateRef: () => PDFRef,
  addedObjects: Array<[PDFRef, PDFObject]>,
  refMap: Map<string, PDFRef>,
  recordReuse?: {
    assetIndex: AssetReverseIndex;
    pencil: DrawSlideInkState["sharedPencil"];
  },
  maybeYield?: (force?: boolean) => Promise<void>,
): Promise<{ stream: PDFStream; resources: PdfInkReuseResource[] | null }> {
  const rawContent = readPageContentString(scratchPageNode, scratchDoc.context);
  const srcResources = scratchPageNode.lookupMaybe(name("Resources"), PDFDict);
  const dstResources = PDFDict.withContext(dstContext);
  const renameMap = new Map<string, string>();
  const recorded: PdfInkReuseResource[] | null = recordReuse ? [] : null;
  let reusable = Boolean(recordReuse);

  if (srcResources) {
    for (const [catName, prefix] of RESOURCE_CATEGORIES) {
      const catKey = name(catName);
      const subDict = srcResources.lookupMaybe(catKey, PDFDict);
      if (!subDict || subDict.entries().length === 0) continue;

      const nextSub = PDFDict.withContext(dstContext);
      const dedupeExtGState = new Map<string, string>();
      let seq = 1;

      for (const [nameKey, rawVal] of subDict.entries()) {
        const oldEncoded = nameKey.asString().slice(1);
        const resolved = scratchDoc.context.lookup(rawVal);
        let valueToClone: PDFObject = rawVal;

        if (catName === "ExtGState" && resolved instanceof PDFDict) {
          const sig = resolved.toString();
          const existingCanonical = dedupeExtGState.get(sig);
          if (existingCanonical) {
            renameMap.set(oldEncoded, existingCanonical);
            continue;
          }
          dedupeExtGState.set(sig, `${prefix}${seq}`);
          valueToClone = resolved;
        }

        const canonicalName = `${prefix}${seq++}`;
        renameMap.set(oldEncoded, canonicalName);
        nextSub.set(
          name(canonicalName),
          clonePdfObjectIntoContext(
            valueToClone,
            scratchDoc.context,
            dstContext,
            allocateRef,
            refMap,
            addedObjects,
          ),
        );

        if (reusable && recorded && recordReuse) {
          let entry: PdfInkReuseResource | null = null;
          if (catName === "ExtGState" && resolved instanceof PDFDict) {
            entry = extractExtGStateResource(canonicalName, resolved);
          } else if (catName === "XObject" && rawVal instanceof PDFRef) {
            const refKey = rawVal.toString();
            const imgFile = recordReuse.assetIndex.imageByRef.get(refKey);
            const textKey = imgFile ? undefined : recordReuse.assetIndex.textImageByRef.get(refKey);
            if (imgFile) entry = { category: "XObject", name: canonicalName, kind: "image", key: imgFile };
            else if (textKey) {
              entry = { category: "XObject", name: canonicalName, kind: "textImage", key: textKey };
            }
          } else if (catName === "Font" && rawVal instanceof PDFRef) {
            const fontKey = recordReuse.assetIndex.fontByRef.get(rawVal.toString());
            if (fontKey) entry = { category: "Font", name: canonicalName, font: fontKey };
          } else if (catName === "Pattern" && rawVal instanceof PDFRef) {
            if (recordReuse.pencil && rawVal.toString() === recordReuse.pencil.patternRef.toString()) {
              entry = { category: "Pattern", name: canonicalName, kind: "pencilPattern" };
            }
          } else if (catName === "ColorSpace" && rawVal instanceof PDFRef) {
            if (recordReuse.pencil && rawVal.toString() === recordReuse.pencil.colorSpaceRef.toString()) {
              entry = { category: "ColorSpace", name: canonicalName, kind: "pencilColorSpace" };
            }
          }
          if (entry) recorded.push(entry);
          else reusable = false;
        }
      }
      if (nextSub.entries().length > 0) dstResources.set(catKey, nextSub);
    }
  }

  const canonicalContent =
    renameMap.size > 0
      ? rawContent.replace(/\/([A-Za-z0-9._+\-#]+)/g, (full, token: string) =>
          renameMap.has(token) ? `/${renameMap.get(token)}` : full,
        )
      : rawContent;

  if (maybeYield) await maybeYield(canonicalContent.length >= 65536);

  const stream = dstContext.flateStream(canonicalContent, {
    Type: name("XObject"),
    Subtype: name("Form"),
    FormType: 1,
    BBox: [0, 0, cropBox.width, cropBox.height],
    Matrix: [1, 0, 0, 1, 0, 0],
    Resources: dstResources,
  });
  return { stream, resources: reusable && recorded ? recorded : null };
}

function serializePdfObject(obj: PDFObject): Uint8Array {
  const buf = new Uint8Array(obj.sizeInBytes());
  obj.copyBytesInto(buf, 0);
  return buf;
}

function writeBigEndian(target: Uint8Array, pos: number, value: number, byteWidth: number): void {
  let remaining = value;
  for (let i = byteWidth - 1; i >= 0; i--) {
    target[pos + i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
}

function groupContiguousEntries(
  entries: ReadonlyArray<{ objectNumber: number; generationNumber: number; offset: number }>,
): Array<Array<{ objectNumber: number; generationNumber: number; offset: number }>> {
  const groups: Array<Array<{ objectNumber: number; generationNumber: number; offset: number }>> = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (last && entry.objectNumber === last.at(-1)!.objectNumber + 1) last.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export function serializeIncrementalUpdate(
  baseBytes: Uint8Array,
  info: PdfWritabilityOk,
  modifiedObjects: Array<[PDFRef, PDFObject]>,
  nextObjNum: number,
  trailingRecord?: DeckRecord,
  streamLocations?: Map<number, { offset: number; length: number }>,
): Uint8Array {
  modifiedObjects.sort((a, b) => a[0].objectNumber - b[0].objectNumber);
  const sep = enc("\n");
  const chunks: Uint8Array[] = [baseBytes, sep];
  let offset = baseBytes.byteLength + sep.byteLength;

  const entries: Array<{ objectNumber: number; generationNumber: number; offset: number }> = [];
  for (const [ref, obj] of modifiedObjects) {
    entries.push({ objectNumber: ref.objectNumber, generationNumber: ref.generationNumber, offset });
    const head = enc(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
    const body = serializePdfObject(obj);
    const tail = enc("\nendobj\n");
    if (streamLocations && obj instanceof PDFStream) {
      const dictLen = obj.dict.sizeInBytes();
      const contentsLen = obj.getContentsSize();
      if (dictLen + 18 + contentsLen === body.byteLength) {
        streamLocations.set(ref.objectNumber, {
          offset: offset + head.byteLength + dictLen + 8,
          length: contentsLen,
        });
      }
    }
    chunks.push(head, body, tail);
    offset += head.byteLength + body.byteLength + tail.byteLength;
  }

  const ctx = info.doc.context;
  const xrefOffset = offset;
  const sharedTrailer = {
    Root: info.trailerRoot,
    Prev: info.prevStartXRef,
    ...(info.trailerInfo ? { Info: info.trailerInfo } : {}),
    ...(info.trailerId ? { ID: info.trailerId } : {}),
  };

  if (info.xrefKind === "table") {
    const lines = ["xref\n"];
    for (const group of groupContiguousEntries(entries)) {
      lines.push(`${group[0]!.objectNumber} ${group.length}\n`);
      for (const e of group) {
        lines.push(
          `${String(e.offset).padStart(10, "0")} ${String(e.generationNumber).padStart(5, "0")} n \r\n`,
        );
      }
    }
    chunks.push(
      enc(lines.join("")),
      enc("trailer\n"),
      serializePdfObject(ctx.obj({ Size: nextObjNum, ...sharedTrailer })),
      enc(`\nstartxref\n${xrefOffset}\n%%EOF\n`),
    );
  } else {
    const allEntries = [...entries, { objectNumber: nextObjNum, generationNumber: 0, offset: xrefOffset }];
    const offsetWidth = xrefOffset > 0xffffffff ? 5 : 4;
    const rowWidth = 3 + offsetWidth;
    const rawTable = new Uint8Array(allEntries.length * rowWidth);
    for (let i = 0; i < allEntries.length; i++) {
      const e = allEntries[i]!;
      const rowPos = i * rowWidth;
      rawTable[rowPos] = 1;
      writeBigEndian(rawTable, rowPos + 1, e.offset, offsetWidth);
      writeBigEndian(rawTable, rowPos + 1 + offsetWidth, e.generationNumber, 2);
    }
    const xrefStream = ctx.flateStream(rawTable, {
      Type: name("XRef"),
      Size: nextObjNum + 1,
      W: [1, offsetWidth, 2],
      Index: groupContiguousEntries(allEntries).flatMap((g) => [g[0]!.objectNumber, g.length]),
      ...sharedTrailer,
    });
    chunks.push(
      enc(`${nextObjNum} 0 obj\n`),
      serializePdfObject(xrefStream),
      enc(`\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`),
    );
  }

  if (trailingRecord) chunks.push(encodeDeckRecordSuffix(0x0a, trailingRecord));
  return concatChunks(chunks);
}

function buildFilteredAnnots(
  pageNode: PDFDict,
  context: PDFContext,
): { kept: PDFObject[]; removedAny: boolean } {
  const existing = pageNode.lookupMaybe(name("Annots"), PDFArray);
  if (!existing) return { kept: [], removedAny: false };
  const kept: PDFObject[] = [];
  let removedAny = false;
  for (let i = 0; i < existing.size(); i++) {
    const entry = existing.get(i);
    if (!entry) continue;
    if (isSlideInkAnnotationEntry(entry, context)) removedAny = true;
    else kept.push(entry);
  }
  return { kept, removedAny };
}

function setPageAnnots(pageNode: PDFDict, ctx: PDFContext, annots: readonly PDFObject[]): void {
  if (annots.length === 0) {
    pageNode.delete(name("Annots"));
    return;
  }
  const arr = PDFArray.withContext(ctx);
  for (const item of annots) arr.push(item);
  pageNode.set(name("Annots"), arr);
}

function makeDeckRecord(
  deckId: string,
  baseRecord: DeckRecord | null,
  originalLength: number,
  inkHash: string,
  pagesHash: string,
): DeckRecord {
  const next: DeckRecord = { id: deckId };
  if (baseRecord?.style) next.style = baseRecord.style;
  next.original = originalLength;
  if (inkHash) next.ink = inkHash;
  if (pagesHash) next.pages = pagesHash;
  return next;
}

function stripAnnotsOnDoc(doc: PDFDocument): Array<[PDFRef, PDFObject]> {
  const modified: Array<[PDFRef, PDFObject]> = [];
  for (const page of doc.getPages()) {
    const { kept, removedAny } = buildFilteredAnnots(page.node, doc.context);
    if (!removedAny) continue;
    setPageAnnots(page.node, doc.context, kept);
    modified.push([page.ref, page.node]);
  }
  return modified;
}

export async function stripSlideInkAnnotations(
  pdfBytes: ArrayBuffer | Uint8Array,
): Promise<{ bytes: Uint8Array; removedAny: boolean }> {
  const bytes = toUint8Array(pdfBytes);
  const writability = await inspectPdfWritability(bytes);
  if (!writability.ok) {
    try {
      const fallbackDoc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
      const modified = stripAnnotsOnDoc(fallbackDoc);
      if (modified.length === 0) return { bytes, removedAny: false };
      return { bytes: await fallbackDoc.save(), removedAny: true };
    } catch {
      return { bytes, removedAny: false };
    }
  }

  const modifiedObjects = stripAnnotsOnDoc(writability.doc);
  if (modifiedObjects.length === 0) return { bytes, removedAny: false };
  return {
    bytes: serializeIncrementalUpdate(bytes, writability, modifiedObjects, writability.trailerSize),
    removedAny: true,
  };
}

export async function preparePdfBytesForReading(
  pdfBytes: ArrayBuffer | Uint8Array,
): Promise<Uint8Array> {
  const bytes = toUint8Array(pdfBytes);
  const extracted = extractOriginalPdfBytes(bytes);
  if (extracted.hasAppendedInk) return extracted.originalBytes;
  if (!extracted.hasForeignTrailingData && !hasByteSequence(bytes, ANNOT_MARKER_BYTES)) return bytes;
  return (await stripSlideInkAnnotations(bytes)).bytes;
}

async function resolveDeckId(
  explicitId: string | undefined,
  extractedRecord: DeckRecord | null,
  baseRecord: DeckRecord | null,
  baseBytes: Uint8Array,
): Promise<string> {
  return (
    explicitId ??
    extractedRecord?.id ??
    baseRecord?.id ??
    (await computePdfSha256Hex(baseBytes)).slice(0, 16)
  );
}

export async function removeInkFromPdfBytes(
  pdfBytes: ArrayBuffer | Uint8Array,
  options?: {
    pages?: DeckPagesFile;
    order?: readonly number[];
    deckId?: string;
    hasContent?: (key: number) => boolean;
  },
): Promise<
  | { status: "removed"; bytes: Uint8Array; originalLength: number }
  | { status: "unchanged" }
  | { status: "blocked"; reason: PdfSkipReason; detail: string }
> {
  const bytes = toUint8Array(pdfBytes);
  const extracted = extractOriginalPdfBytes(bytes);

  if (extracted.hasAppendedInk) {
    const baseBytes = extracted.originalBytes;
    const effectivePages =
      options?.pages ??
      (extracted.record?.pages ? await readEmbeddedDeckPages(bytes) : createEmptyDeckPages());

    if (effectivePages.pages.length === 0 && !extracted.record?.pages) {
      const copy = new Uint8Array(baseBytes);
      return { status: "removed", bytes: copy, originalLength: copy.byteLength };
    }

    const orderSet = options?.order ? new Set(options.order) : null;
    const built = await buildDeckPdf(baseBytes, effectivePages, (key) =>
      Boolean(options?.hasContent?.(key) || orderSet?.has(key)),
    );
    if (built.status === "blocked") return built;

    const nextPagesHash = await computePagesHash(built.pages, built.order);
    if (!nextPagesHash) {
      const copy = new Uint8Array(baseBytes);
      return { status: "removed", bytes: copy, originalLength: copy.byteLength };
    }
    if (!extracted.record?.ink && extracted.record?.pages === nextPagesHash) return { status: "unchanged" };

    const baseRecord = inspectDeckRecord(baseBytes).record;
    const deckId = await resolveDeckId(options?.deckId, extracted.record, baseRecord, baseBytes);
    const nextRecord = makeDeckRecord(deckId, baseRecord, baseBytes.byteLength, "", nextPagesHash);
    return {
      status: "removed",
      bytes: writeDeckRecord(built.bytes, nextRecord),
      originalLength: baseBytes.byteLength,
    };
  }

  if (!extracted.hasForeignTrailingData && !hasByteSequence(bytes, ANNOT_MARKER_BYTES)) {
    return { status: "unchanged" };
  }
  const writability = await inspectPdfWritability(bytes);
  if (!writability.ok) return { status: "blocked", reason: writability.reason, detail: writability.detail };
  const stripped = await stripSlideInkAnnotations(bytes);
  return stripped.removedAny
    ? { status: "removed", bytes: stripped.bytes, originalLength: bytes.byteLength }
    : { status: "unchanged" };
}

export function snapshotInkMap(inkBySlide: ReadonlyMap<number, SlideInk>): Map<number, SlideInk> {
  const out = new Map<number, SlideInk>();
  for (const [key, ink] of inkBySlide) {
    out.set(key, {
      ...ink,
      size: { width: ink.size.width, height: ink.size.height },
      strokes: ink.strokes.slice(),
      ...(ink.objects ? { objects: ink.objects.slice() } : {}),
      deleted: ink.deleted.slice(),
    });
  }
  return out;
}

export function snapshotDeckPages(pages: DeckPagesFile): DeckPagesFile {
  return {
    ...pages,
    pages: pages.pages.map((p) => ({ ...p })),
    ...(pages.unreadable ? { unreadable: pages.unreadable.slice() } : {}),
  };
}

export async function writeInkToPdfBytes(
  currentPdfBytes: ArrayBuffer | Uint8Array,
  inkBySlide: ReadonlyMap<number, SlideInk>,
  strokeOutline: InkModule["strokeOutline"],
  options?: {
    deckId?: string;
    layers?: readonly DeckLayer[];
    availableImages?: ReadonlySet<string>;
    readImageBytes?: (file: string) => Promise<Uint8Array | null>;
    rasterizeTextBox?: (box: SlideTextBox) => Promise<Uint8Array | null>;
    onWarning?: (message: string) => void;
    pages?: DeckPagesFile;
    order?: readonly number[];
    hasContent?: (key: number) => boolean;
    reuseTable?: PdfInkReuseTable | null;
    inkHash?: string;
  },
): Promise<WritePdfInkResult> {
  const bytes = toUint8Array(currentPdfBytes);
  const inkSnapshot = snapshotInkMap(inkBySlide);
  const layersSnapshot = options?.layers?.map((l) => ({ ...l }));
  const availableImagesSnapshot = options?.availableImages ? new Set(options.availableImages) : undefined;
  const pagesSnapshot = options?.pages ? snapshotDeckPages(options.pages) : undefined;
  const orderSnapshot = options?.order?.slice();
  const wantReuseTable = options !== undefined && options.reuseTable !== undefined;
  const parsedInputReuse = wantReuseTable ? parseReuseTable(options.reuseTable) : null;
  const maybeYield = createSliceYielder();

  const extracted = extractOriginalPdfBytes(bytes);
  const baseBytes = extracted.originalBytes;
  const nextInkHash =
    options?.inkHash !== undefined
      ? options.inkHash
      : await computeInkHash(inkSnapshot, {
          layers: layersSnapshot,
          availableImages: availableImagesSnapshot,
        });

  let effectivePages: DeckPagesFile;
  if (pagesSnapshot !== undefined) {
    effectivePages = pagesSnapshot;
  } else if (extracted.hasAppendedInk && extracted.record?.pages) {
    effectivePages = await readEmbeddedDeckPages(bytes);
  } else {
    effectivePages = createEmptyDeckPages();
  }

  const orderSet = orderSnapshot ? new Set(orderSnapshot) : null;
  const hasContent = (key: number): boolean =>
    Boolean(options?.hasContent?.(key) || orderSet?.has(key) || slideHasContent(inkSnapshot.get(key)));

  const plainBase =
    effectivePages.pages.length === 0 && !extracted.record?.pages && !hasEmbeddedSlides(baseBytes);

  let withSlidesBytes = baseBytes;
  let pageOrder: number[] = [];
  let nextPagesHash = "";
  let builtPages = effectivePages;

  if (!plainBase) {
    const built = await buildDeckPdf(baseBytes, effectivePages, hasContent);
    if (built.status === "blocked") return built;
    withSlidesBytes = built.bytes;
    pageOrder = built.order;
    builtPages = built.pages;
    nextPagesHash = await computePagesHash(built.pages, pageOrder);
  }

  if (!nextInkHash && !nextPagesHash) {
    const removed = await removeInkFromPdfBytes(bytes, {
      pages: builtPages,
      order: pageOrder.length > 0 ? pageOrder : orderSnapshot,
      deckId: options?.deckId,
    });
    return removed.status === "unchanged" ? { status: "unchanged", inkHash: "" } : removed;
  }

  if (
    extracted.hasAppendedInk &&
    extracted.record &&
    (extracted.record.ink ?? "") === nextInkHash &&
    (extracted.record.pages ?? "") === nextPagesHash
  ) {
    return {
      status: "unchanged",
      inkHash: nextInkHash,
      ...(nextPagesHash ? { pagesHash: nextPagesHash } : {}),
    };
  }

  const baseRecord = extracted.hasAppendedInk ? inspectDeckRecord(baseBytes).record : extracted.record;
  const deckId = await resolveDeckId(options?.deckId, null, baseRecord, baseBytes);

  if (!nextInkHash) {
    let slidePdfBytes = withSlidesBytes;
    if (extracted.hasForeignTrailingData || hasByteSequence(slidePdfBytes, ANNOT_MARKER_BYTES)) {
      const check = await inspectPdfWritability(slidePdfBytes);
      if (!check.ok) return { status: "blocked", reason: check.reason, detail: check.detail };
      slidePdfBytes = (await stripSlideInkAnnotations(slidePdfBytes)).bytes;
    }
    const nextRecord = makeDeckRecord(deckId, baseRecord, baseBytes.byteLength, "", nextPagesHash);
    const writtenBytes = writeDeckRecord(slidePdfBytes, nextRecord);
    return {
      status: "written",
      bytes: writtenBytes,
      inkHash: "",
      pagesHash: nextPagesHash,
      slidesWithInk: 0,
      strokeCount: 0,
      originalLength: baseBytes.byteLength,
      ...(wantReuseTable
        ? {
            reuseTable: {
              format: PDF_INK_REUSE_FORMAT,
              fileHash: await computePdfSha256Hex(writtenBytes),
              slides: {},
            },
          }
        : {}),
    };
  }

  const activeReuse =
    parsedInputReuse && (await computePdfSha256Hex(bytes)) === parsedInputReuse.fileHash
      ? parsedInputReuse
      : null;

  const writability = await inspectPdfWritability(withSlidesBytes);
  if (!writability.ok) return { status: "blocked", reason: writability.reason, detail: writability.detail };

  const ctx = writability.doc.context;
  const pages = writability.doc.getPages();
  let nextObjNum = writability.trailerSize;
  const allocateRef = (): PDFRef => PDFRef.of(nextObjNum++, 0);
  const modifiedObjects: Array<[PDFRef, PDFObject]> = [];
  let slidesWithInk = 0;
  let strokeCount = 0;

  const orderedByKey = new Map<number, DrawableSlideItem[]>();
  for (let i = 0; i < pages.length; i++) {
    const pageKey = pageOrder[i] ?? i + 1;
    const slideInk = inkSnapshot.get(pageKey);
    if (!slideInk) continue;
    const ordered = orderSlideItemsForDraw(slideInk.strokes, slideInk.objects, layersSnapshot, true);
    if (ordered.length > 0) orderedByKey.set(pageKey, ordered);
  }

  let scratchDoc: PDFDocument | null = null;
  let assets: PreparedObjectAssets | null = null;
  let assetIndex: AssetReverseIndex | null = null;
  let assetImageKeys: ReadonlySet<string> | null = null;
  let sharedRefMap: Map<string, PDFRef> | null = null;
  let pencilTemplate: PDFRawStream | null = null;

  if (orderedByKey.size > 0) {
    scratchDoc = await PDFDocument.create();
    assets = await prepareObjectAssets(scratchDoc, inkSnapshot, {
      layers: layersSnapshot,
      orderedBySlide: orderedByKey.values(),
      readImageBytes: options?.readImageBytes,
      rasterizeTextBox: options?.rasterizeTextBox,
      onWarning: options?.onWarning,
    });
    if (wantReuseTable) {
      assetIndex = buildAssetReverseIndex(assets);
      assetImageKeys = new Set(assets.images.keys());
    }
    sharedRefMap = new Map();
  }

  const getPencilTemplate = (): PDFRawStream => {
    if (!pencilTemplate) {
      const created = ensureSharedPencilPattern(scratchDoc!);
      pencilTemplate = scratchDoc!.context.lookup(created.patternRef) as PDFRawStream;
    }
    return pencilTemplate;
  };

  const pendingReuse: Array<{
    pageKey: number;
    formObjNum: number;
    slideKey: string;
    resources: PdfInkReuseResource[];
  }> = [];

  await maybeYield();

  for (let i = 0; i < pages.length; i++) {
    await maybeYield();
    const page = pages[i];
    if (!page) continue;
    const pageKey = pageOrder[i] ?? i + 1;
    const slideInk = inkSnapshot.get(pageKey);
    const ordered = orderedByKey.get(pageKey);
    const { kept, removedAny } = buildFilteredAnnots(page.node, ctx);
    if (!ordered && !removedAny) continue;

    let annotRef: PDFRef | null = null;
    if (ordered && slideInk && scratchDoc && assets && sharedRefMap) {
      const cropBox = intersectPdfBoxes(page.getMediaBox(), page.getCropBox());
      const rotation = page.getRotation().angle;
      let slideKey = "";
      let formStream: PDFStream | null = null;
      let recordedResources: PdfInkReuseResource[] | null = null;

      if (wantReuseTable && assetImageKeys) {
        const displayed = getDisplayedSlideSize(cropBox, rotation);
        const scaleX = slideInk.size.width > 0 ? displayed.width / slideInk.size.width : 1;
        const scaleY = slideInk.size.height > 0 ? displayed.height / slideInk.size.height : 1;
        slideKey = await computeSlideReuseKey({
          cropBox,
          rotation,
          scaleX,
          scaleY,
          slideSize: slideInk.size,
          ordered,
          assets,
          imageKeys: assetImageKeys,
        });
        const cachedEntry = activeReuse?.slides[String(pageKey)];
        if (cachedEntry && cachedEntry.slideKey === slideKey) {
          formStream = tryBuildReusedAppearanceForm(
            cachedEntry,
            bytes,
            cropBox,
            scratchDoc,
            assets,
            getPencilTemplate,
            ctx,
            allocateRef,
            modifiedObjects,
            sharedRefMap,
          );
          if (formStream) recordedResources = cachedEntry.resources;
        }
      }

      if (!formStream) {
        const scratchPage = scratchDoc.addPage([cropBox.width, cropBox.height]);
        const drawState: DrawSlideInkState = { sharedPencil: null, gsCache: new Map() };
        const drew = drawSlideInkOnPage(scratchPage, slideInk, strokeOutline, {
          cropBox,
          rotation,
          originX: cropBox.x,
          originY: cropBox.y,
          state: drawState,
          layers: layersSnapshot,
          orderedItems: ordered,
          images: assets.images,
          textImages: assets.textImages,
          fonts: assets.fonts,
        });
        if (!drew && !removedAny) continue;
        if (drew) {
          const built = await buildCanonicalAppearanceForm(
            scratchDoc,
            scratchPage.node,
            cropBox,
            ctx,
            allocateRef,
            modifiedObjects,
            sharedRefMap,
            wantReuseTable && assetIndex ? { assetIndex, pencil: drawState.sharedPencil } : undefined,
            maybeYield,
          );
          formStream = built.stream;
          recordedResources = built.resources;
        }
      }

      if (formStream) {
        const formRef = allocateRef();
        modifiedObjects.push([formRef, formStream]);
        if (wantReuseTable && slideKey && recordedResources) {
          pendingReuse.push({
            pageKey,
            formObjNum: formRef.objectNumber,
            slideKey,
            resources: recordedResources,
          });
        }
        annotRef = allocateRef();
        modifiedObjects.push([
          annotRef,
          ctx.obj({
            Type: name("Annot"),
            Subtype: name("Stamp"),
            Rect: [cropBox.x, cropBox.y, cropBox.x + cropBox.width, cropBox.y + cropBox.height],
            F: 4,
            NM: PDFString.of(`${SLIDE_INK_ANNOT_PREFIX}page-${pageKey}`),
            P: page.ref,
            AP: ctx.obj({ N: formRef }),
          }),
        ]);
        slidesWithInk++;
        for (const item of ordered) if (item.kind === "stroke") strokeCount++;
      }
    }

    setPageAnnots(page.node, ctx, annotRef ? [...kept, annotRef] : kept);
    modifiedObjects.push([page.ref, page.node]);
  }

  if (modifiedObjects.length === 0 && !nextPagesHash) {
    if (extracted.hasAppendedInk) {
      const copy = new Uint8Array(baseBytes);
      return { status: "removed", bytes: copy, originalLength: copy.byteLength };
    }
    return { status: "unchanged", inkHash: nextInkHash };
  }

  await maybeYield();

  const streamLocations = wantReuseTable
    ? new Map<number, { offset: number; length: number }>()
    : undefined;
  const nextRecord = makeDeckRecord(deckId, baseRecord, baseBytes.byteLength, nextInkHash, nextPagesHash);
  const finalBytes =
    modifiedObjects.length > 0
      ? serializeIncrementalUpdate(
          withSlidesBytes,
          writability,
          modifiedObjects,
          nextObjNum,
          nextRecord,
          streamLocations,
        )
      : writeDeckRecord(withSlidesBytes, nextRecord);

  let nextReuseTable: PdfInkReuseTable | undefined;
  if (wantReuseTable) {
    const slides: Record<string, PdfInkReuseSlideEntry> = {};
    for (const item of pendingReuse) {
      const loc = streamLocations?.get(item.formObjNum);
      if (loc) {
        slides[String(item.pageKey)] = {
          slideKey: item.slideKey,
          offset: loc.offset,
          length: loc.length,
          resources: item.resources,
        };
      }
    }
    nextReuseTable = {
      format: PDF_INK_REUSE_FORMAT,
      fileHash: await computePdfSha256Hex(finalBytes),
      slides,
    };
  }

  return {
    status: "written",
    bytes: finalBytes,
    inkHash: nextInkHash,
    ...(nextPagesHash ? { pagesHash: nextPagesHash } : {}),
    slidesWithInk,
    strokeCount,
    originalLength: baseBytes.byteLength,
    ...(nextReuseTable ? { reuseTable: nextReuseTable } : {}),
  };
}
