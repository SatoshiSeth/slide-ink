import { inspectDeckRecord } from "./deckRecord";
import { bytesToHex, toUint8Array } from "./deckUtil";
import { readSlideInkSourceHash } from "./sourceComment";
import { CONVERTIBLE_EXTENSIONS } from "./types";

const DECK_ID_HEX_LENGTH = 16;
const CONFLICT_SUFFIX = "(?:\\s+\\d+|\\s+\\([^)]+\\)|\\s+copy(?:\\s+\\d+)?|\\.sync-conflict-[^.]+)";
const CANONICAL_SLIDE_RE = /^slide-(\d{4,})\.json$/;
const CORRUPT_SLIDE_RE = /^slide-\d{4,}\.corrupt-/i;
const CONFLICT_SLIDE_RE = new RegExp(`^slide-(\\d{4,})${CONFLICT_SUFFIX}\\.json$`, "i");
const NAMED_RE = {
  layers: {
    canonical: /^layers\.json$/,
    corrupt: /^layers\.corrupt-/i,
    conflict: new RegExp(`^layers${CONFLICT_SUFFIX}\\.json$`, "i"),
  },
  pages: {
    canonical: /^pages\.json$/,
    corrupt: /^pages\.corrupt-/i,
    conflict: new RegExp(`^pages${CONFLICT_SUFFIX}\\.json$`, "i"),
  },
} as const;
const BASE36_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";
const STROKE_TIME_PAD = 9;
const STROKE_RAND_LENGTH = 10;

function basename(filename: string): string {
  const slash = filename.lastIndexOf("/");
  return slash >= 0 ? filename.slice(slash + 1) : filename;
}

export async function computePdfSha256Hex(pdfBytes: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = toUint8Array(pdfBytes);
  const input =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return bytesToHex(new Uint8Array(digest));
}

const contentDeckId = async (bytes: Uint8Array): Promise<string> =>
  (readSlideInkSourceHash(bytes) ?? (await computePdfSha256Hex(bytes))).slice(0, DECK_ID_HEX_LENGTH);

export async function computeDeckId(pdfBytes: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = toUint8Array(pdfBytes);
  const { record, isTrailing } = inspectDeckRecord(bytes);
  if (
    record?.original !== undefined &&
    isTrailing &&
    record.original > 0 &&
    record.original < bytes.byteLength
  ) {
    const orig = bytes.subarray(0, record.original);
    const origRecord = inspectDeckRecord(orig).record;
    return origRecord ? origRecord.id : contentDeckId(orig);
  }
  if (record) return record.id;
  return contentDeckId(bytes);
}

export function formatSlideFilename(slideNumber: number): string {
  if (!Number.isInteger(slideNumber) || slideNumber < 1) {
    throw new Error(`Invalid slide number: ${slideNumber}`);
  }
  return `slide-${String(slideNumber).padStart(4, "0")}.json`;
}

export interface ParsedSlideFilename {
  slide: number;
  isConflict: boolean;
}

export function parseSlideFilename(filename: string): ParsedSlideFilename | null {
  const base = basename(filename);
  if (CORRUPT_SLIDE_RE.test(base)) return null;
  const canonicalMatch = CANONICAL_SLIDE_RE.exec(base);
  const match = canonicalMatch ?? CONFLICT_SLIDE_RE.exec(base);
  if (!match?.[1]) return null;
  const slide = Number.parseInt(match[1], 10);
  if (!Number.isInteger(slide) || slide < 1) return null;
  return { slide, isConflict: !canonicalMatch };
}

export interface ParsedLayersFilename {
  isConflict: boolean;
}

export interface ParsedPagesFilename {
  isConflict: boolean;
}

function parseNamedFilename(filename: string, kind: keyof typeof NAMED_RE): { isConflict: boolean } | null {
  const base = basename(filename);
  const patterns = NAMED_RE[kind];
  if (patterns.corrupt.test(base)) return null;
  if (patterns.canonical.test(base)) return { isConflict: false };
  if (patterns.conflict.test(base)) return { isConflict: true };
  return null;
}

export function parseLayersFilename(filename: string): ParsedLayersFilename | null {
  return parseNamedFilename(filename, "layers");
}

export function parsePagesFilename(filename: string): ParsedPagesFilename | null {
  return parseNamedFilename(filename, "pages");
}

export function convertedPdfPathForSource(sourcePath: string): string {
  return `${sourcePath}.pdf`;
}

export function isConvertibleExtension(ext: string): boolean {
  return (CONVERTIBLE_EXTENSIONS as readonly string[]).includes(ext.toLowerCase());
}

export function generateStrokeId(nowMs: number = Date.now()): string {
  const timePart = Math.max(0, Math.floor(nowMs)).toString(36).padStart(STROKE_TIME_PAD, "0");
  const bytes = new Uint8Array(STROKE_RAND_LENGTH);
  crypto.getRandomValues(bytes);
  let randPart = "";
  for (let i = 0; i < STROKE_RAND_LENGTH; i++) {
    randPart += BASE36_CHARS[(bytes[i] ?? 0) % 36] ?? "0";
  }
  return `${timePart}-${randPart}`;
}
