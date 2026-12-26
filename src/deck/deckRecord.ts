import { isNonEmptyString } from "../util/numbers";
import { isRecord, toUint8Array } from "./deckUtil";
import { PAGE_STYLES, type PageStyle } from "./types";

export const DECK_RECORD_PREFIX = "%SlideInk ";
export const DECK_ID_RE = /^[0-9a-f]{16}$/;
export const VALID_PAGE_STYLES = new Set<string>(PAGE_STYLES);

const TAIL_SCAN_BYTES = 8192;
const RECORD_RE =
  /(?:^|\r\n|\n|\r)%%EOF[ \t]*(?:\r\n|\n|\r)%SlideInk[ \t]+(\{[^\r\n]*\})(?=\r\n|\n|\r|$)/g;
const TRAILING_RECORD_RE =
  /((?:^|\r\n|\n|\r)%%EOF[ \t]*(?:\r\n|\n|\r))%SlideInk[ \t]+\{[^\r\n]*\}(?:\r\n|\n|\r)*$/;
const decoder = new TextDecoder("latin1");
const encoder = new TextEncoder();

export interface DeckRecord {
  id: string;
  style?: PageStyle;
  original?: number;
  ink?: string;
  pages?: string;
  [key: string]: unknown;
}

export interface DeckRecordInspection {
  record: DeckRecord | null;
  isTrailing: boolean;
  recordStartOffset: number;
  recordEndOffset: number;
}

const EMPTY_INSPECTION: DeckRecordInspection = {
  record: null,
  isTrailing: false,
  recordStartOffset: -1,
  recordEndOffset: -1,
};

export function validateDeckRecord(raw: unknown): DeckRecord | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !DECK_ID_RE.test(raw.id)) return null;
  if (raw.style !== undefined && (typeof raw.style !== "string" || !VALID_PAGE_STYLES.has(raw.style))) {
    return null;
  }
  if (raw.original !== undefined && (!Number.isInteger(raw.original) || (raw.original as number) < 0)) {
    return null;
  }
  if (raw.ink !== undefined && !isNonEmptyString(raw.ink)) return null;
  if (raw.pages !== undefined && !isNonEmptyString(raw.pages)) return null;
  return raw as DeckRecord;
}

export function inspectDeckRecord(pdfBytes: ArrayBuffer | Uint8Array): DeckRecordInspection {
  const bytes = toUint8Array(pdfBytes);
  if (bytes.byteLength < 16) return EMPTY_INSPECTION;
  const start = Math.max(0, bytes.byteLength - TAIL_SCAN_BYTES);
  const tail = decoder.decode(bytes.subarray(start));
  RECORD_RE.lastIndex = 0;
  let record: DeckRecord | null = null;
  let recordStartOffset = -1;
  let recordEndOffset = -1;
  let match: RegExpExecArray | null;
  while ((match = RECORD_RE.exec(tail)) !== null) {
    if (!match[1]) continue;
    try {
      const validated = validateDeckRecord(JSON.parse(match[1]));
      if (validated) {
        record = validated;
        recordStartOffset = start + match.index;
        recordEndOffset = recordStartOffset + match[0].length;
      }
    } catch {
      void 0;
    }
  }
  if (!record) return EMPTY_INSPECTION;
  const isTrailing = /^[\r\n\t ]*$/.test(tail.slice(recordEndOffset - start));
  return { record, isTrailing, recordStartOffset, recordEndOffset };
}

export function readDeckRecord(pdfBytes: ArrayBuffer | Uint8Array): DeckRecord | null {
  return inspectDeckRecord(pdfBytes).record;
}

export function encodeDeckRecordSuffix(baseLastByte: number, record: DeckRecord): Uint8Array {
  const validated = validateDeckRecord(record);
  if (!validated) throw new Error("Invalid Slide Ink deck record");
  const needsNewline = baseLastByte !== 0x0a && baseLastByte !== 0x0d;
  return encoder.encode(`${needsNewline ? "\n" : ""}${DECK_RECORD_PREFIX}${JSON.stringify(validated)}\n`);
}

export function writeDeckRecord(pdfBytes: ArrayBuffer | Uint8Array, record: DeckRecord): Uint8Array {
  const bytes = toUint8Array(pdfBytes);
  const tailStart = Math.max(0, bytes.byteLength - TAIL_SCAN_BYTES);
  const trailingMatch = TRAILING_RECORD_RE.exec(decoder.decode(bytes.subarray(tailStart)));
  const cutLength =
    trailingMatch?.[1] !== undefined
      ? tailStart + trailingMatch.index + trailingMatch[1].length
      : bytes.byteLength;
  const base = bytes.subarray(0, cutLength);
  const lastByte = base.byteLength > 0 ? base[base.byteLength - 1]! : 0x0a;
  const line = encodeDeckRecordSuffix(lastByte, record);
  const out = new Uint8Array(base.byteLength + line.byteLength);
  out.set(base, 0);
  out.set(line, base.byteLength);
  return out;
}
