import { strFromU8, strToU8 } from "fflate";
import type { DeckLayer, SlideInk } from "../contracts";
import type { SlideBoxEmu } from "./exportPptxInk";
import {
  SLIDE_CONTENT_TYPE,
  allocateSlideId,
  allocateSlidePartPath,
  buildInsertedSlideXml,
  updateAppPropsForInsertedSlides,
  updatePresentationSections,
  type SectionSlideInsertion,
} from "./exportPptxInsertedSlide";
import {
  buildPptxSlideItems,
  createMediaAllocator,
  filterInkByPageOrder,
  loadPptxImageAssets,
  serializeSlideUnits,
} from "./exportPptxObjects";
import {
  PptxExportError,
  R_NS_STRICT,
  createNsEl,
  ensureContentTypes,
  findDirectChildByLocalName,
  findPrefixForNamespace,
  findZipEntryKey,
  getAllElements,
  getDirectChildElements,
  getRelIdAttribute,
  isSlideHidden,
  markPackageAsSlideInkExport,
  normalizeZipEntryPath,
  ooxmlRelType,
  openRels,
  parseIntAttr,
  parseRelationships,
  parseXmlStrict,
  readPresentationSlides,
  relativePartPath,
  relsPathForPart,
  relsXml,
  resolveOoxmlNamespaces,
  serializeXmlDocument,
  unzipPptxBytes,
  yieldToUi,
  zipPptxEntries,
  type RelsEditor,
} from "./exportPptxPackage";
import { isInsertedPageKey, type InsertedPage } from "./pages";

export { findDirectChildByLocalName, getRelIdAttribute, isSlideHidden, parseRelationships };

const DEFAULT_SLIDE_CX = 9144000;
const DEFAULT_SLIDE_CY = 6858000;

export interface AnnotatePptxOptions {
  expectedPageCount?: number;
  pageOrder?: readonly number[];
  insertedPages?: readonly InsertedPage[];
  layers?: readonly DeckLayer[];
  readImageBytes?: (file: string) => Promise<Uint8Array | null>;
  onWarning?: (message: string) => void;
  onProgress?: (current: number, total: number) => void;
}

export type AnnotatePptxResult =
  | { ok: true; bytes: Uint8Array; slideCount: number; strokeCount: number }
  | {
      ok: false;
      reason: "slide-count-mismatch";
      visibleSlideCount: number;
      expectedPageCount: number;
    };

interface ExistingSlideRef {
  sldIdEl: Element;
  slideId: number;
  entryKey: string;
  doc: Document;
  visibleNumber: number | null;
}

function createSlideIdAllocator(doc: Document): () => number {
  const used = new Set<number>();
  let maxId = 1;
  for (const el of getAllElements(doc)) {
    const id = el.localName === "cNvPr" ? parseIntAttr(el, "id") : null;
    if (id !== null && id > 0) {
      used.add(id);
      if (id > maxId) maxId = id;
    }
  }
  let nextId = maxId + 1;
  return () => {
    while (used.has(nextId)) nextId++;
    used.add(nextId);
    return nextId++;
  };
}

function parseShapeFragment(
  xml: string,
  pNs: string,
  aNs: string,
  rNs: string,
  pPrefix = "p",
  aPrefix = "a",
): Element | null {
  let body = xml;
  if (pPrefix !== "p") body = body.replace(/<(\/?)p:/g, `<$1${pPrefix ? `${pPrefix}:` : ""}`);
  if (aPrefix !== "a") body = body.replace(/<(\/?)a:/g, `<$1${aPrefix ? `${aPrefix}:` : ""}`);
  const pAttr = pPrefix ? `xmlns:${pPrefix}="${pNs}"` : `xmlns="${pNs}"`;
  const aAttr = aPrefix ? ` xmlns:${aPrefix}="${aNs}"` : "";
  const doc = parseXmlStrict(`<shapes ${pAttr}${aAttr} xmlns:r="${rNs}">${body}</shapes>`, "shapes");
  return getDirectChildElements(doc.documentElement)[0] ?? null;
}

const dirOf = (entryPath: string): string => {
  const norm = normalizeZipEntryPath(entryPath);
  const slash = norm.lastIndexOf("/");
  return slash >= 0 ? norm.slice(0, slash) : "";
};

export async function annotatePptxWithInk(
  pptxBytes: Uint8Array | ArrayBuffer,
  inkBySlide: ReadonlyMap<number, SlideInk>,
  options: AnnotatePptxOptions = {},
): Promise<AnnotatePptxResult> {
  const entries = unzipPptxBytes(pptxBytes);
  const officeRel = parseRelationships(entries, "_rels/.rels", "").find(
    (r) => !r.external && r.type.toLowerCase().endsWith("/officedocument"),
  );
  if (!officeRel) {
    throw new PptxExportError("corrupt", "The PowerPoint file is missing its presentation relationship.");
  }
  const presKey = findZipEntryKey(entries, officeRel.target);
  if (!presKey || !entries[presKey]) {
    throw new PptxExportError("corrupt", "The PowerPoint file is missing presentation.xml.");
  }

  const { presDoc, presRoot, sldIdLst, slides } = readPresentationSlides(entries, presKey);
  const sldSz = findDirectChildByLocalName(presRoot, "sldSz");
  const parsedCx = parseIntAttr(sldSz, "cx");
  const parsedCy = parseIntAttr(sldSz, "cy");
  const slideBox: SlideBoxEmu = {
    x: 0,
    y: 0,
    cx: parsedCx && parsedCx > 0 ? parsedCx : DEFAULT_SLIDE_CX,
    cy: parsedCy && parsedCy > 0 ? parsedCy : DEFAULT_SLIDE_CY,
  };

  const orderedSlides: ExistingSlideRef[] = [];
  const visibleSlides: ExistingSlideRef[] = [];
  for (const s of slides) {
    const slideKey = findZipEntryKey(entries, s.target);
    if (!slideKey || !entries[slideKey]) {
      throw new PptxExportError("corrupt", `Referenced slide part "${s.target}" is missing.`);
    }
    const slideDoc = parseXmlStrict(strFromU8(entries[slideKey]), slideKey);
    const hidden = isSlideHidden(slideDoc.documentElement);
    const ref: ExistingSlideRef = {
      sldIdEl: s.sldIdEl,
      slideId: s.slideId,
      entryKey: slideKey,
      doc: slideDoc,
      visibleNumber: hidden ? null : visibleSlides.length + 1,
    };
    orderedSlides.push(ref);
    if (!hidden) visibleSlides.push(ref);
  }

  let hasInsertedKeys = false;
  if (options.pageOrder !== undefined) {
    const originalKeys = options.pageOrder.filter((k) => !isInsertedPageKey(k));
    hasInsertedKeys = originalKeys.length < options.pageOrder.length;
    const expected = options.expectedPageCount ?? originalKeys.length;
    const invalid =
      new Set(originalKeys).size !== originalKeys.length ||
      originalKeys.some((k) => !Number.isInteger(k) || k < 1 || k > visibleSlides.length);
    if (visibleSlides.length !== originalKeys.length || visibleSlides.length !== expected || invalid) {
      return {
        ok: false,
        reason: "slide-count-mismatch",
        visibleSlideCount: visibleSlides.length,
        expectedPageCount: expected,
      };
    }
  } else if (
    options.expectedPageCount !== undefined &&
    visibleSlides.length !== options.expectedPageCount
  ) {
    return {
      ok: false,
      reason: "slide-count-mismatch",
      visibleSlideCount: visibleSlides.length,
      expectedPageCount: options.expectedPageCount,
    };
  }

  let slidesToAnnotate: Array<{ key: number; entryKey: string; doc: Document }>;
  if (options.pageOrder !== undefined && hasInsertedKeys) {
    const insertedMeta = new Map((options.insertedPages ?? []).map((p) => [p.key, p]));
    const usedIds = new Set<number>();
    for (const el of getAllElements(presRoot)) {
      const id = el.localName === "sldId" ? parseIntAttr(el, "id") : null;
      if (id !== null && id > 0) usedIds.add(id);
    }
    const usedLower = new Set(Object.keys(entries).map((k) => k.toLowerCase()));
    const presDir = dirOf(presKey);
    const slidesDir = orderedSlides[0]
      ? dirOf(orderedSlides[0].entryKey)
      : presDir
        ? `${presDir}/slides`
        : "slides";
    let nextNum = 1;
    for (const k of Object.keys(entries)) {
      const n = Number.parseInt(
        /(?:^|\/)slide(\d+)\.xml$/i.exec(normalizeZipEntryPath(k))?.[1] ?? "",
        10,
      );
      if (Number.isFinite(n) && n >= nextNum) nextNum = n + 1;
    }

    const ns = resolveOoxmlNamespaces(presRoot);
    const existingR = findPrefixForNamespace(presRoot, ns.rNs);
    const presRPrefix = existingR ?? "r";
    if (!existingR) presRoot.setAttribute(`xmlns:${presRPrefix}`, ns.rNs);

    let targetLst = sldIdLst;
    if (!targetLst) {
      targetLst = createNsEl(presDoc, ns.pNs, ns.pPrefix, "sldIdLst");
      const masterLst = findDirectChildByLocalName(presRoot, "sldMasterIdLst");
      const ref = masterLst?.nextSibling ?? findDirectChildByLocalName(presRoot, "sldSz");
      if (ref) presRoot.insertBefore(targetLst, ref);
      else presRoot.appendChild(targetLst);
    }

    const listEl = targetLst;

    const presRels = openRels(entries, presKey);
    const slideRelType = ooxmlRelType("slide", ns.isStrict);
    const layoutRelDefault = ooxmlRelType("slideLayout", ns.rNs === R_NS_STRICT);

    const findLayout = (neighbor: ExistingSlideRef | null): { target: string; type: string } | null => {
      for (const cand of new Set([neighbor, ...visibleSlides, ...orderedSlides])) {
        if (!cand) continue;
        const rel = parseRelationships(entries, relsPathForPart(cand.entryKey), cand.entryKey).find(
          (r) => !r.external && r.type.toLowerCase().endsWith("/slidelayout"),
        );
        if (rel) return { target: rel.target, type: rel.type };
      }
      const fallback = Object.keys(entries).find(
        (k) => k.toLowerCase().includes("slidelayouts/") && k.toLowerCase().endsWith(".xml"),
      );
      return fallback ? { target: fallback, type: layoutRelDefault } : null;
    };

    const grouped = new Map<number, number[]>();
    let anchorOrig = 0;
    for (const key of options.pageOrder) {
      if (!isInsertedPageKey(key)) anchorOrig = key;
      else {
        const list = grouped.get(anchorOrig) ?? [];
        list.push(key);
        grouped.set(anchorOrig, list);
      }
    }

    const insertedByKey = new Map<number, { entryKey: string; doc: Document }>();
    const newPaths: string[] = [];
    const newIdsSet = new Set<number>();
    const sectionInsertions: SectionSlideInsertion[] = [];

    const insertGroup = (
      keys: readonly number[],
      neighbor: ExistingSlideRef | null,
      refNode: Node | null,
      position: "before" | "after",
    ): void => {
      const groupIds: number[] = [];
      for (const pageKey of keys) {
        const newId = allocateSlideId(usedIds);
        newIdsSet.add(newId);
        const alloc = allocateSlidePartPath(slidesDir, usedLower, nextNum);
        nextNum = alloc.nextNum;
        newPaths.push(alloc.partPath);
        const relId = presRels.add(slideRelType, relativePartPath(presKey, alloc.partPath));
        const layout = findLayout(neighbor);
        entries[relsPathForPart(alloc.partPath)] = strToU8(
          relsXml(
            layout ? [["rId1", layout.type, relativePartPath(alloc.partPath, layout.target)]] : [],
          ),
        );
        const meta = insertedMeta.get(pageKey);
        const sInk = inkBySlide.get(pageKey);
        const xml = buildInsertedSlideXml({
          style: meta?.style ?? "blank",
          slideBox,
          pageWidthPt: meta?.width ?? sInk?.size.width,
          pageHeightPt: meta?.height ?? sInk?.size.height,
          pNs: ns.pNs,
          aNs: ns.aNs,
          rNs: ns.rNs,
        });
        entries[alloc.partPath] = strToU8(xml);
        insertedByKey.set(pageKey, { entryKey: alloc.partPath, doc: parseXmlStrict(xml, alloc.partPath) });
        const sldIdEl = createNsEl(presDoc, ns.pNs, ns.pPrefix, "sldId", { id: String(newId) });
        sldIdEl.setAttributeNS(ns.rNs, `${presRPrefix}:id`, relId);
        listEl.insertBefore(sldIdEl, refNode);
        groupIds.push(newId);
      }
      sectionInsertions.push({
        anchorSlideId: neighbor && neighbor.slideId > 0 ? neighbor.slideId : null,
        position,
        newSlideIds: groupIds,
      });
    };

    const leading = grouped.get(0);
    if (leading?.length) {
      const first = visibleSlides[0] ?? null;
      insertGroup(leading, first, first?.sldIdEl ?? null, "before");
    }
    for (const v of visibleSlides) {
      const trailing = grouped.get(v.visibleNumber!);
      if (trailing?.length) insertGroup(trailing, v, v.sldIdEl.nextSibling, "after");
    }

    updatePresentationSections(presDoc, presRoot, sectionInsertions);
    const finalIds = getDirectChildElements(listEl).filter((el) => el.localName === "sldId");
    const insertedIndices = finalIds
      .map((el, idx) => (newIdsSet.has(parseIntAttr(el, "id") ?? -1) ? idx : -1))
      .filter((idx) => idx >= 0);

    entries[presKey] = strToU8(serializeXmlDocument(presDoc));
    presRels.save();
    ensureContentTypes(entries, {
      overrides: newPaths.map((p) => [`/${normalizeZipEntryPath(p)}`, SLIDE_CONTENT_TYPE]),
    });
    updateAppPropsForInsertedSlides(entries, orderedSlides.length, finalIds.length, insertedIndices);

    slidesToAnnotate = options.pageOrder.map((key) => {
      const ref = isInsertedPageKey(key) ? insertedByKey.get(key)! : visibleSlides[key - 1]!;
      return { key, entryKey: ref.entryKey, doc: ref.doc };
    });
  } else {
    slidesToAnnotate = (options.pageOrder ?? visibleSlides.map((_, i) => i + 1)).map((key) => {
      const v = visibleSlides[key - 1]!;
      return { key, entryKey: v.entryKey, doc: v.doc };
    });
  }

  let totalStrokes = 0;
  const assets = await loadPptxImageAssets(
    filterInkByPageOrder(inkBySlide, options.pageOrder),
    options.layers,
    options.readImageBytes,
    options.onWarning,
  );
  const usedExtensions = new Set<"png" | "jpg">();
  const allocateMedia = createMediaAllocator(entries, assets, usedExtensions, "image");

  for (let i = 0; i < slidesToAnnotate.length; i++) {
    const slideEntry = slidesToAnnotate[i]!;
    const slideInk = inkBySlide.get(slideEntry.key);
    const units = slideInk ? buildPptxSlideItems(slideInk, slideBox, options.layers, assets) : [];

    if (units.length > 0) {
      const slideRoot = slideEntry.doc.documentElement;
      const spTree = findDirectChildByLocalName(slideRoot, "cSld", "spTree");
      if (!spTree) {
        throw new PptxExportError("corrupt", `Slide "${slideEntry.entryKey}" is missing its shape tree.`);
      }
      const { pNs, aNs, rNs, pPrefix } = resolveOoxmlNamespaces(slideRoot);
      const existingAPrefix = findPrefixForNamespace(slideRoot, aNs);
      const aPrefix = existingAPrefix ?? "a";
      const extLst = findDirectChildByLocalName(spTree, "extLst");
      let rels: RelsEditor | undefined;

      const { shapes, strokeCount } = serializeSlideUnits(
        units,
        createSlideIdAllocator(slideEntry.doc),
        (file) => {
          const media = allocateMedia(file);
          if (!media) return null;
          rels ??= openRels(entries, slideEntry.entryKey);
          return rels.add(
            ooxmlRelType("image", rNs === R_NS_STRICT),
            relativePartPath(slideEntry.entryKey, media.path),
          );
        },
      );
      totalStrokes += strokeCount;

      for (const shape of shapes) {
        const fragment =
          shape.kind === "ink"
            ? parseShapeFragment(shape.xml, pNs, aNs, rNs, pPrefix, aPrefix)
            : parseShapeFragment(shape.xml, pNs, aNs, rNs);
        if (!fragment) continue;
        const imported = slideEntry.doc.importNode(fragment, true);
        if (shape.kind === "ink" && existingAPrefix === null && aPrefix) {
          imported.setAttribute(`xmlns:${aPrefix}`, aNs);
        }
        if (extLst) spTree.insertBefore(imported, extLst);
        else spTree.appendChild(imported);
      }

      rels?.save();
      entries[slideEntry.entryKey] = strToU8(serializeXmlDocument(slideEntry.doc));
    }

    options.onProgress?.(i + 1, slidesToAnnotate.length);
    if ((i + 1) % 5 === 0) await yieldToUi();
  }

  if (usedExtensions.size > 0) {
    ensureContentTypes(entries, {
      defaults: [...usedExtensions].map((ext) => [ext, ext === "png" ? "image/png" : "image/jpeg"]),
    });
  }
  markPackageAsSlideInkExport(entries);
  return {
    ok: true,
    bytes: zipPptxEntries(entries),
    slideCount: slidesToAnnotate.length,
    strokeCount: totalStrokes,
  };
}
