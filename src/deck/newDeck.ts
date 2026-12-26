import { PDFDocument, rgb, type PDFPage } from "pdf-lib";
import { DECK_ID_RE, VALID_PAGE_STYLES, readDeckRecord, writeDeckRecord } from "./deckRecord";
import { randomHex, replaceControlChars } from "./deckUtil";
import { extractOriginalPdfBytes } from "./pdfInk";
import type { PageStyle } from "./types";

export const NEW_DECK_PAGE_WIDTH = 960;
export const NEW_DECK_PAGE_HEIGHT = 540;
export const DEFAULT_NEW_DECK_NAME = "Untitled deck";

const LINED_MARGIN_X = 36;
const LINED_BOTTOM_Y = 45;
const LINED_TOP_Y = 495;
const LINED_STEP = 30;
const LINED_THICKNESS = 0.75;
const LINED_COLOR = rgb(0.84, 0.86, 0.9);

const GRID_STEP = 30;
const GRID_THICKNESS = 0.65;
const GRID_COLOR = rgb(0.86, 0.88, 0.91);

const INVALID_FILENAME_CHARS_RE = /[\\/:*?"<>|#^[\]]+/g;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MAX_DECK_NAME_LENGTH = 120;

export interface CreatedDeckPdf {
  bytes: Uint8Array;
  deckId: string;
  style: PageStyle;
}

export function generateDeckId(): string {
  return randomHex(8);
}

export function sanitizeDeckName(rawName: string): string {
  let cleaned = rawName.trim();
  if (cleaned.toLowerCase().endsWith(".pdf")) cleaned = cleaned.slice(0, -4).trim();
  cleaned = replaceControlChars(cleaned, " ")
    .replace(INVALID_FILENAME_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (cleaned.length > MAX_DECK_NAME_LENGTH) {
    cleaned = cleaned.slice(0, MAX_DECK_NAME_LENGTH).replace(/[.\s]+$/g, "");
  }
  if (!cleaned) return DEFAULT_NEW_DECK_NAME;
  return WINDOWS_RESERVED_NAME_RE.test(cleaned) ? `${cleaned} deck` : cleaned;
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

export function drawStyledPage(page: PDFPage, style: string): void {
  const { width, height } = page.getSize();
  page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });

  if (style === "lined") {
    const startX = Math.min(LINED_MARGIN_X, width * 0.1);
    const endX = Math.max(startX, width - startX);
    const maxY =
      height > LINED_TOP_Y + LINED_BOTTOM_Y
        ? height - LINED_BOTTOM_Y
        : Math.min(LINED_TOP_Y, height - 15);
    for (let y = LINED_BOTTOM_Y; y <= maxY; y += LINED_STEP) {
      page.drawLine({
        start: { x: startX, y },
        end: { x: endX, y },
        thickness: LINED_THICKNESS,
        color: LINED_COLOR,
      });
    }
    return;
  }

  if (style === "grid") {
    const gridStyle = { thickness: GRID_THICKNESS, color: GRID_COLOR };
    for (let x = GRID_STEP; x < width; x += GRID_STEP) {
      page.drawLine({ start: { x, y: 0 }, end: { x, y: height }, ...gridStyle });
    }
    for (let y = GRID_STEP; y < height; y += GRID_STEP) {
      page.drawLine({ start: { x: 0, y }, end: { x: width, y }, ...gridStyle });
    }
  }
}

export async function createNewDeckPdf(
  style: PageStyle,
  options?: { deckId?: string; pageCount?: number },
): Promise<CreatedDeckPdf> {
  if (!VALID_PAGE_STYLES.has(style)) throw new Error(`Invalid page style: ${style}`);
  const pageCount = options?.pageCount ?? 1;
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new Error(`Invalid page count: ${pageCount}`);
  }
  const deckId = options?.deckId ?? generateDeckId();
  if (!DECK_ID_RE.test(deckId)) throw new Error(`Invalid embedded deck id: ${deckId}`);

  const pdfDoc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    drawStyledPage(pdfDoc.addPage([NEW_DECK_PAGE_WIDTH, NEW_DECK_PAGE_HEIGHT]), style);
  }
  const bytes = writeDeckRecord(await pdfDoc.save(), { id: deckId, style });
  return { bytes, deckId, style };
}

export function rewriteDeckRecordId(
  pdfBytes: Uint8Array | ArrayBuffer,
  nextDeckId?: string,
): { bytes: Uint8Array; deckId: string; style?: PageStyle } {
  const { originalBytes } = extractOriginalPdfBytes(pdfBytes);
  const record = readDeckRecord(originalBytes) ?? readDeckRecord(pdfBytes);
  if (!record) throw new Error("Deck does not carry a Slide Ink id.");
  let deckId = nextDeckId ?? generateDeckId();
  while (!nextDeckId && deckId === record.id) deckId = generateDeckId();
  if (!DECK_ID_RE.test(deckId)) throw new Error(`Invalid embedded deck id: ${deckId}`);
  const nextRecord: { id: string; style?: PageStyle } = { id: deckId };
  if (record.style) nextRecord.style = record.style;
  return { bytes: writeDeckRecord(originalBytes, nextRecord), deckId, style: record.style };
}
