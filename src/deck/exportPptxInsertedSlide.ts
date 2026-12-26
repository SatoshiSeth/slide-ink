import { strFromU8, strToU8 } from "fflate";
import { clamp, isFiniteNumber } from "../util/numbers";
import { EMU_PER_PT, type SlideBoxEmu } from "./exportPptxInk";
import {
  EMPTY_SP_TREE_HEAD,
  WHITE_BG_XML,
  XML_DECLARATION,
  createNsEl,
  findDirectChildByLocalName,
  findZipEntryKey,
  getAllElements,
  getDirectChildElements,
  normalizeZipEntryPath,
  parseIntAttr,
  parseXmlStrict,
  pmlContentType,
  pmlNsAttrs,
  relsPathForPart,
  serializeXmlDocument,
  xfrmXml,
} from "./exportPptxPackage";
import type { PageStyle } from "./types";

export const SLIDE_CONTENT_TYPE = pmlContentType("slide");
export const P14_NS = "http://schemas.microsoft.com/office/powerpoint/2010/main";
export const MIN_SLIDE_ID = 256;
export const MAX_SLIDE_ID = 2147483647;

export interface SectionSlideInsertion {
  anchorSlideId: number | null;
  position: "before" | "after";
  newSlideIds: readonly number[];
}

export function allocateSlideId(usedIds: Set<number>): number {
  let maxId = MIN_SLIDE_ID - 1;
  for (const id of usedIds) {
    if (Number.isInteger(id) && id >= MIN_SLIDE_ID && id <= MAX_SLIDE_ID && id > maxId) maxId = id;
  }
  let id = maxId + 1 > MAX_SLIDE_ID ? MIN_SLIDE_ID : maxId + 1;
  while (usedIds.has(id)) id = id >= MAX_SLIDE_ID ? MIN_SLIDE_ID : id + 1;
  usedIds.add(id);
  return id;
}

export function allocateSlidePartPath(
  slidesDir: string,
  usedLowerPaths: Set<string>,
  startNum: number,
): { partPath: string; nextNum: number } {
  const prefix = slidesDir ? `${slidesDir}/` : "";
  for (let num = Math.max(1, startNum); ; num++) {
    const partPath = normalizeZipEntryPath(`${prefix}slide${num}.xml`);
    const relsPath = relsPathForPart(partPath);
    if (!usedLowerPaths.has(partPath.toLowerCase()) && !usedLowerPaths.has(relsPath.toLowerCase())) {
      usedLowerPaths.add(partPath.toLowerCase());
      usedLowerPaths.add(relsPath.toLowerCase());
      return { partPath, nextNum: num + 1 };
    }
  }
}

export function buildInsertedSlideXml(options: {
  style: PageStyle;
  slideBox: SlideBoxEmu;
  pageWidthPt?: number;
  pageHeightPt?: number;
  pNs: string;
  aNs: string;
  rNs: string;
}): string {
  const { style, slideBox, pageWidthPt, pageHeightPt } = options;
  let guideLines = "";
  if (style === "lined" || style === "grid") {
    const pageW =
      isFiniteNumber(pageWidthPt) && pageWidthPt > 0 ? pageWidthPt : slideBox.cx / EMU_PER_PT;
    const pageH =
      isFiniteNumber(pageHeightPt) && pageHeightPt > 0 ? pageHeightPt : slideBox.cy / EMU_PER_PT;
    const scaleX = slideBox.cx / pageW;
    const scaleY = slideBox.cy / pageH;
    const lineW = Math.max(1, Math.round((style === "lined" ? 0.75 : 0.65) * ((scaleX + scaleY) / 2)));
    const color = style === "lined" ? "D6DBE6" : "DBE0E8";
    const lines: string[] = [];
    let nextId = 2;
    let idx = 1;
    const pushLine = (x: number, y: number, cx: number, cy: number) =>
      lines.push(
        `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${nextId++}" name="Slide Ink Guide ${idx++}"/>` +
          `<p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrmXml(x, y, cx, cy)}` +
          `<a:prstGeom prst="line"><a:avLst/></a:prstGeom>` +
          `<a:ln w="${lineW}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln>` +
          `</p:spPr></p:cxnSp>`,
      );
    const pushHorizontal = (ys: number[], x: number, cx: number) => {
      for (let i = ys.length - 1; i >= 0; i--) {
        pushLine(x, Math.round((pageH - ys[i]!) * scaleY), cx, 0);
      }
    };
    const ys: number[] = [];
    if (style === "lined") {
      const startX = Math.min(36, pageW * 0.1);
      const topLimit = Math.min(pageH - 15, Math.max(495, pageH - 45));
      for (let y = 45; y <= topLimit; y += 30) ys.push(y);
      const lineCx = Math.max(1, Math.round((Math.max(startX, pageW - startX) - startX) * scaleX));
      pushHorizontal(ys, Math.round(startX * scaleX), lineCx);
    } else {
      for (let x = 30; x < pageW; x += 30) pushLine(Math.round(x * scaleX), 0, 0, slideBox.cy);
      for (let y = 30; y < pageH; y += 30) ys.push(y);
      pushHorizontal(ys, 0, slideBox.cx);
    }
    guideLines = lines.join("");
  }
  return (
    `${XML_DECLARATION}\n<p:sld ${pmlNsAttrs(options.pNs, options.aNs, options.rNs)} showMasterSp="0">` +
    `<p:cSld>${WHITE_BG_XML}<p:spTree>${EMPTY_SP_TREE_HEAD}${guideLines}</p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
  );
}

export function updatePresentationSections(
  presDoc: Document,
  presRoot: Element,
  insertions: readonly SectionSlideInsertion[],
): void {
  if (insertions.length === 0) return;
  for (const sectionLst of getAllElements(presRoot).filter((el) => el.localName === "sectionLst")) {
    const sections = getDirectChildElements(sectionLst).filter((el) => el.localName === "section");
    const byId = new Map<number, Element>();
    for (const section of sections) {
      const lst = findDirectChildByLocalName(section, "sldIdLst");
      for (const el of lst ? getDirectChildElements(lst) : []) {
        const id = el.localName === "sldId" ? parseIntAttr(el, "id") : null;
        if (id !== null) byId.set(id, el);
      }
    }
    for (const ins of insertions) {
      if (ins.newSlideIds.length === 0) continue;
      const anchor = ins.anchorSlideId !== null ? byId.get(ins.anchorSlideId) : undefined;
      let parent: Node;
      let refNode: Node | null;
      let ns: string;
      let prefix: string;
      if (anchor?.parentNode) {
        parent = anchor.parentNode;
        refNode = ins.position === "before" ? anchor : anchor.nextSibling;
        ns = anchor.namespaceURI || sectionLst.namespaceURI || P14_NS;
        prefix = anchor.prefix ?? sectionLst.prefix ?? "p14";
      } else {
        if (sections.length === 0) continue;
        const target = ins.position === "before" ? sections[0]! : sections.at(-1)!;
        ns = target.namespaceURI || sectionLst.namespaceURI || P14_NS;
        prefix = target.prefix ?? sectionLst.prefix ?? "p14";
        let lst = findDirectChildByLocalName(target, "sldIdLst");
        if (!lst) target.appendChild((lst = createNsEl(presDoc, ns, prefix, "sldIdLst")));
        parent = lst;
        refNode = ins.position === "before" ? lst.firstChild : null;
      }
      for (const newId of ins.newSlideIds) {
        const el = createNsEl(presDoc, ns, prefix, "sldId", { id: String(newId) });
        parent.insertBefore(el, refNode);
        byId.set(newId, el);
      }
    }
  }
}

export function updateAppPropsForInsertedSlides(
  entries: Record<string, Uint8Array>,
  previousTotalSlideCount: number,
  totalSlideCount: number,
  insertedFinalIndices: readonly number[],
): void {
  if (insertedFinalIndices.length === 0) return;
  const appKey = findZipEntryKey(entries, "docProps/app.xml");
  if (!appKey || !entries[appKey]) return;
  const doc = parseXmlStrict(strFromU8(entries[appKey]), appKey);
  const root = doc.documentElement;
  let changed = false;

  const slidesEl = findDirectChildByLocalName(root, "Slides");
  if (slidesEl) {
    slidesEl.textContent = String(totalSlideCount);
    changed = true;
  }
  const headingVector = findDirectChildByLocalName(root, "HeadingPairs", "vector");
  const titlesVector = findDirectChildByLocalName(root, "TitlesOfParts", "vector");

  if (headingVector && titlesVector) {
    const variants = getDirectChildElements(headingVector).filter((el) => el.localName === "variant");
    let offset = 0;
    for (let i = 0; i + 1 < variants.length; i += 2) {
      const labelChild = getDirectChildElements(variants[i]!)[0];
      const countChild = getDirectChildElements(variants[i + 1]!)[0];
      if (!labelChild || !countChild) break;
      const count = Number.parseInt((countChild.textContent ?? "").trim(), 10);
      if (!Number.isFinite(count) || count < 0) break;
      if ((labelChild.textContent ?? "").trim().toLowerCase() === "slide titles") {
        const titleItems = getDirectChildElements(titlesVector);
        if (offset + count <= titleItems.length) {
          const sample = titleItems[offset] ?? titleItems[0] ?? null;
          const vtNs = sample?.namespaceURI || titlesVector.namespaceURI || "";
          const vtPrefix = sample?.prefix ?? titlesVector.prefix ?? "vt";
          const insertEmpty = (ref: Node | null) =>
            titlesVector.insertBefore(createNsEl(doc, vtNs, vtPrefix, "lpstr", undefined, ""), ref);
          if (count === previousTotalSlideCount) {
            let cur = count;
            for (const finalIdx of [...insertedFinalIndices].sort((a, b) => a - b)) {
              const items = getDirectChildElements(titlesVector);
              insertEmpty(items[offset + clamp(finalIdx, 0, cur++)] ?? null);
            }
          } else {
            const ref = titleItems[offset + count] ?? null;
            for (let k = 0; k < insertedFinalIndices.length; k++) insertEmpty(ref);
          }
          countChild.textContent = String(count + insertedFinalIndices.length);
          titlesVector.setAttribute("size", String(titleItems.length + insertedFinalIndices.length));
          changed = true;
        }
        break;
      }
      offset += count;
    }
  }
  if (changed) entries[appKey] = strToU8(serializeXmlDocument(doc));
}
