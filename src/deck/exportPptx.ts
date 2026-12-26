import type { DeckLayer, SlideInk } from "../contracts";
import { annotatePptxWithInk } from "./exportPptxAnnotated";
import {
  exportPdfPicturesToPptx,
  type PdfJsModuleLike,
  type PdfPageRenderer,
} from "./exportPptxPictures";
import { computePdfSha256Hex } from "./id";
import { isInsertedPageKey, type InsertedPage } from "./pages";
import { preparePdfBytesForReading } from "./pdfInk";
import { isConvertedSourceChanged } from "./sourceChanged";

export {
  annotatePptxWithInk,
  type AnnotatePptxOptions,
  type AnnotatePptxResult,
} from "./exportPptxAnnotated";
export * from "./exportPptxInk";
export {
  PptxExportError,
  SLIDE_INK_EXPORT_PROPERTY_NAME,
  exportedPptxPath,
  hasSlideInkExportMarkerInCustomProps,
  unzipPptxBytes,
  zipPptxEntries,
  type PptxErrorCode,
} from "./exportPptxPackage";
export * from "./exportPptxPictures";

export type PptxExportMode = "annotated" | "pictures";

export interface ExportDeckToPptxOptions {
  pdfBytes: Uint8Array | ArrayBuffer;
  pdfPageCount: number;
  pageOrder?: readonly number[];
  insertedPages?: readonly InsertedPage[];
  pdfMtimeMs?: number;
  originalPdfMtimeMs?: number;
  sourcePptxBytes?: Uint8Array | ArrayBuffer;
  sourcePptxMtimeMs?: number;
  currentSourceHash?: string;
  recordedSourceHash?: string;
  inkBySlide: ReadonlyMap<number, SlideInk>;
  layers?: readonly DeckLayer[];
  readImageBytes?: (file: string) => Promise<Uint8Array | null>;
  onWarning?: (message: string) => void;
  loadPdfJs?: () => Promise<PdfJsModuleLike>;
  renderPages?: PdfPageRenderer;
  onProgress?: (current: number, total: number) => void;
}

export interface ExportDeckToPptxResult {
  bytes: Uint8Array;
  mode: PptxExportMode;
  slideCount: number;
  strokeCount: number;
  fallbackReason?: string;
}

export async function exportDeckToPptx(
  options: ExportDeckToPptxOptions,
): Promise<ExportDeckToPptxResult> {
  let fallbackReason: string | undefined;
  const shared = {
    pageOrder: options.pageOrder,
    layers: options.layers,
    readImageBytes: options.readImageBytes,
    onWarning: options.onWarning,
    onProgress: options.onProgress,
  };

  if (options.sourcePptxBytes) {
    let currentSourceHash = options.currentSourceHash;
    if (
      !currentSourceHash &&
      options.recordedSourceHash &&
      options.sourcePptxBytes.byteLength > 0
    ) {
      currentSourceHash = await computePdfSha256Hex(options.sourcePptxBytes);
    }
    const isStale = isConvertedSourceChanged({
      currentSourceHash,
      recordedSourceHash: options.recordedSourceHash,
      sourceMtimeMs: options.sourcePptxMtimeMs,
      originalPdfMtimeMs: options.originalPdfMtimeMs ?? options.pdfMtimeMs,
    });
    if (isStale) {
      fallbackReason =
        "Exported as slide pictures because the source PowerPoint changed " +
        "after it was converted to PDF.";
    } else {
      const expectedPageCount =
        options.pageOrder !== undefined
          ? options.pageOrder.filter((key) => !isInsertedPageKey(key)).length
          : options.pdfPageCount;
      const annotated = await annotatePptxWithInk(options.sourcePptxBytes, options.inkBySlide, {
        ...shared,
        expectedPageCount,
        insertedPages: options.insertedPages,
      });
      if (annotated.ok) {
        return {
          bytes: annotated.bytes,
          mode: "annotated",
          slideCount: annotated.slideCount,
          strokeCount: annotated.strokeCount,
        };
      }
      fallbackReason =
        `Exported as slide pictures because the PowerPoint has ${annotated.visibleSlideCount} ` +
        `visible slides but the PDF has ${annotated.expectedPageCount} pages.`;
    }
  }

  const pictures = await exportPdfPicturesToPptx(
    await preparePdfBytesForReading(options.pdfBytes),
    options.inkBySlide,
    { ...shared, loadPdfJs: options.loadPdfJs, renderPages: options.renderPages },
  );
  return { ...pictures, mode: "pictures", fallbackReason };
}
