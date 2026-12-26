import { strFromU8, unzipSync } from "fflate";
import {
  decodeEntryPath,
  findDirectChildByLocalName,
  findZipEntryKey,
  getDirectChildElements,
  hasEncryptedZipEntries,
  isOle2EncryptedBytes,
  isSlideHidden,
  normalizeZipEntryPath,
  parseRelationships,
  parseXmlStrict,
  readPresentationSlides,
  relsPathForPart,
} from "./exportPptxPackage";

export interface ExtractPptxNotesOptions {
  expectedPageCount?: number;
}

export type PptxNotesResult =
  | { ok: true; visibleSlideCount: number; notesBySlide: Map<number, string> }
  | {
      ok: false;
      reason: "encrypted" | "corrupt" | "slide-count-mismatch";
      visibleSlideCount?: number;
      expectedPageCount?: number;
    };

function unzipSelectedPptxParts(
  bytes: Uint8Array,
  wantedPaths: Iterable<string>,
): Record<string, Uint8Array> {
  const wanted = new Set<string>();
  for (const raw of wantedPaths) {
    const norm = normalizeZipEntryPath(raw);
    if (!norm) continue;
    wanted.add(norm.toLowerCase());
    wanted.add(decodeEntryPath(norm).toLowerCase());
  }
  if (wanted.size === 0) return {};
  return unzipSync(bytes, {
    filter: (file) => {
      const norm = normalizeZipEntryPath(file.name);
      return wanted.has(norm.toLowerCase()) || wanted.has(decodeEntryPath(norm).toLowerCase());
    },
  });
}

function isNotesBodyPlaceholder(sp: Element): boolean {
  const ph = findDirectChildByLocalName(sp, "nvSpPr", "nvPr", "ph");
  return (ph?.getAttribute("type") ?? "").trim().toLowerCase() === "body";
}

function extractParagraphText(pEl: Element): string {
  let out = "";
  for (const child of getDirectChildElements(pEl)) {
    if (child.localName === "r" || child.localName === "fld") {
      for (const grand of getDirectChildElements(child)) {
        if (grand.localName === "t") out += grand.textContent ?? "";
      }
    } else if (child.localName === "br") {
      out += "\n";
    } else if (child.localName === "tab") {
      out += "\t";
    }
  }
  return out;
}

function extractNotesBodyText(notesDoc: Document): string {
  const spTree = findDirectChildByLocalName(notesDoc.documentElement, "cSld", "spTree");
  if (!spTree) return "";
  const blocks: string[] = [];
  for (const child of getDirectChildElements(spTree)) {
    if (child.localName !== "sp" || !isNotesBodyPlaceholder(child)) continue;
    const txBody = findDirectChildByLocalName(child, "txBody");
    if (!txBody) continue;
    const combined = getDirectChildElements(txBody)
      .filter((p) => p.localName === "p")
      .map(extractParagraphText)
      .join("\n")
      .replace(/\r\n?/g, "\n")
      .trim();
    if (combined) blocks.push(combined);
  }
  return blocks.join("\n").trim();
}

export function extractPptxSpeakerNotes(
  rawBytes: Uint8Array | ArrayBuffer,
  options: ExtractPptxNotesOptions = {},
): PptxNotesResult {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.byteLength < 22) return { ok: false, reason: "corrupt" };
  if (isOle2EncryptedBytes(bytes) || hasEncryptedZipEntries(bytes)) {
    return { ok: false, reason: "encrypted" };
  }

  try {
    const rootEntries = unzipSelectedPptxParts(bytes, ["_rels/.rels"]);
    const officeRel = parseRelationships(rootEntries, "_rels/.rels", "").find(
      (r) => !r.external && r.type.toLowerCase().endsWith("/officedocument"),
    );
    if (!officeRel) return { ok: false, reason: "corrupt" };

    const presTarget = officeRel.target;
    const presEntries = unzipSelectedPptxParts(bytes, [presTarget, relsPathForPart(presTarget)]);
    const presKey = findZipEntryKey(presEntries, presTarget);
    if (!presKey || !presEntries[presKey]) return { ok: false, reason: "corrupt" };

    const { slides } = readPresentationSlides(presEntries, presKey);
    const slideEntries = unzipSelectedPptxParts(
      bytes,
      slides.flatMap((s) => [s.target, relsPathForPart(s.target)]),
    );

    const visibleSlides: Array<{ slideNumber: number; slideKey: string }> = [];
    for (const { target } of slides) {
      const slideKey = findZipEntryKey(slideEntries, target);
      if (!slideKey || !slideEntries[slideKey]) return { ok: false, reason: "corrupt" };
      const slideDoc = parseXmlStrict(strFromU8(slideEntries[slideKey]), slideKey);
      if (!isSlideHidden(slideDoc.documentElement)) {
        visibleSlides.push({ slideNumber: visibleSlides.length + 1, slideKey });
      }
    }

    if (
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

    const notesTargetBySlide = new Map<number, string>();
    for (const visible of visibleSlides) {
      const notesRel = parseRelationships(
        slideEntries,
        relsPathForPart(visible.slideKey),
        visible.slideKey,
      ).find((r) => !r.external && r.type.toLowerCase().endsWith("/notesslide"));
      if (notesRel) notesTargetBySlide.set(visible.slideNumber, notesRel.target);
    }

    const notesBySlide = new Map<number, string>();
    if (notesTargetBySlide.size > 0) {
      const notesEntries = unzipSelectedPptxParts(bytes, notesTargetBySlide.values());
      for (const [slideNumber, target] of notesTargetBySlide) {
        const key = findZipEntryKey(notesEntries, target);
        if (!key || !notesEntries[key]) continue;
        const text = extractNotesBodyText(parseXmlStrict(strFromU8(notesEntries[key]), key));
        if (text) notesBySlide.set(slideNumber, text);
      }
    }
    return { ok: true, visibleSlideCount: visibleSlides.length, notesBySlide };
  } catch {
    return { ok: false, reason: "corrupt" };
  }
}
