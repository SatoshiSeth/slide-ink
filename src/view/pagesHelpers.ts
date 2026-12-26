import { Platform } from "obsidian";
import type { SlideInk } from "../contracts";
import {
  isInsertedPageKey,
  orderPageKeys,
  slideHasContent,
  type DeckPagesFile,
} from "../deck/pages";
import type { PdfSkipReason } from "../deck/pdfInk";
import { clamp, isFiniteNumber } from "../util/numbers";

export type PdfInsertBlockReason = PdfSkipReason | "read-only";

export interface PdfJsInspectPage {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent?(): Promise<{ items: ReadonlyArray<unknown> }>;
  getOperatorList?(params?: { annotationMode?: number }): Promise<{ fnArray: ArrayLike<number> }>;
  cleanup(): void;
}

export interface PdfJsInspectDoc {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfJsInspectPage>;
}

const IMAGE_OP_NAMES = [
  "beginInlineImage",
  "paintImageMaskXObject",
  "paintImageMaskXObjectGroup",
  "paintImageXObject",
  "paintInlineImageXObject",
  "paintInlineImageXObjectGroup",
  "paintImageXObjectRepeat",
  "paintImageMaskXObjectRepeat",
  "paintSolidColorImageMask",
  "paintJpegXObject",
] as const;

const FALLBACK_IMAGE_OP_CODES = [63, 82, 83, 84, 85, 86, 87, 88, 89, 90];
const SIZE_TOLERANCE_PT = 1.5;
const ANNOTATIONS_DISABLED = 0;

const BLOCK_REASON_TEXT: Record<PdfInsertBlockReason, string> = {
  encrypted: "password protected",
  signed: "digitally signed",
  "read-only": "read-only",
  damaged: "damaged",
};

export function blockedInsertMessage(reason: PdfInsertBlockReason): string {
  return `Cannot add a slide because this PDF is ${BLOCK_REASON_TEXT[reason] ?? "damaged"}.`;
}

export function blockedOpenSlidesMessage(reason: PdfInsertBlockReason): string {
  const detail = BLOCK_REASON_TEXT[reason] ?? "damaged";
  return `Could not show added slides because this PDF is ${detail}. Showing the original pages.`;
}

interface NodeFsLike {
  constants?: { W_OK?: number };
  promises?: { access?: (p: string, mode?: number) => Promise<void> };
  accessSync?: (p: string, mode?: number) => void;
}

export async function isDeckFileWritableOnDesktop(
  adapter: unknown,
  filePath: string,
): Promise<boolean> {
  if (Platform?.isMobile) return true;
  const fsAdapter = adapter as { getFullPath?: (normalizedPath: string) => string } | null;
  const req =
    typeof window !== "undefined"
      ? (window as unknown as { require?: (id: string) => unknown }).require
      : undefined;
  if (typeof fsAdapter?.getFullPath !== "function" || typeof req !== "function") return true;
  try {
    const fullPath = fsAdapter.getFullPath(filePath);
    const fsMod = fullPath ? (req("fs") as NodeFsLike | null) : null;
    if (!fsMod) return true;
    const wOk = fsMod.constants?.W_OK ?? 2;
    if (typeof fsMod.promises?.access === "function") {
      await fsMod.promises.access(fullPath, wOk);
    } else if (typeof fsMod.accessSync === "function") {
      fsMod.accessSync(fullPath, wOk);
    }
    return true;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return code !== "EACCES" && code !== "EPERM" && code !== "EROFS";
  }
}

function resolveImageOpCodes(pdfOps?: Record<string, number>): ReadonlySet<number> {
  const mapped = pdfOps
    ? IMAGE_OP_NAMES.map((name) => pdfOps[name]).filter((code): code is number => typeof code === "number")
    : [];
  return new Set(mapped.length > 0 ? mapped : FALLBACK_IMAGE_OP_CODES);
}

export async function detectBakedInSlides(params: {
  pdfDoc: PdfJsInspectDoc;
  pdfOps?: Record<string, number>;
  fromPages: DeckPagesFile;
  fromInk: ReadonlyMap<number, SlideInk>;
  newOriginalPageCount: number;
  newPdfHasEmbeddedSlides: boolean;
}): Promise<boolean> {
  const { pdfDoc, pdfOps, fromPages, fromInk, newOriginalPageCount, newPdfHasEmbeddedSlides } = params;
  if (newPdfHasEmbeddedSlides || !fromPages.basePages || fromPages.pages.length === 0) return false;

  const oldOrder = orderPageKeys(fromPages.basePages, fromPages, (key) =>
    slideHasContent(fromInk.get(key)),
  );
  if (newOriginalPageCount !== oldOrder.length || pdfDoc.numPages !== oldOrder.length) return false;

  const entryByKey = new Map(fromPages.pages.map((page) => [page.key, page]));
  const insertedPositions: Array<{ position: number; width: number; height: number }> = [];
  for (let i = 0; i < oldOrder.length; i++) {
    const key = oldOrder[i]!;
    if (!isInsertedPageKey(key)) continue;
    const entry = entryByKey.get(key);
    if (!entry) return false;
    insertedPositions.push({ position: i + 1, width: entry.width, height: entry.height });
  }
  if (insertedPositions.length === 0) return false;

  const imageOpCodes = resolveImageOpCodes(pdfOps);
  for (const target of insertedPositions) {
    const page = await pdfDoc.getPage(target.position);
    try {
      const vp = page.getViewport({ scale: 1 });
      if (
        Math.abs(vp.width - target.width) > SIZE_TOLERANCE_PT ||
        Math.abs(vp.height - target.height) > SIZE_TOLERANCE_PT ||
        typeof page.getTextContent !== "function" ||
        typeof page.getOperatorList !== "function"
      ) {
        return false;
      }
      const textContent = await page.getTextContent();
      for (const item of textContent.items) {
        const str = (item as { str?: unknown } | null)?.str;
        if (typeof str === "string" && str.trim().length > 0) return false;
      }
      const opList = await page.getOperatorList({ annotationMode: ANNOTATIONS_DISABLED });
      for (let i = 0; i < opList.fnArray.length; i++) {
        if (imageOpCodes.has(opList.fnArray[i]!)) return false;
      }
    } finally {
      page.cleanup();
    }
  }

  return true;
}

export function resolveBookmarkPosition(
  bookmark: { slide: number; pageKey?: number },
  order: readonly number[],
): number {
  if (order.length === 0) return 1;
  if (bookmark.pageKey !== undefined) {
    const idx = order.indexOf(bookmark.pageKey);
    if (idx >= 0) return idx + 1;
  }
  const pos = isFiniteNumber(bookmark.slide) ? Math.floor(bookmark.slide) : 1;
  return clamp(pos, 1, order.length);
}
