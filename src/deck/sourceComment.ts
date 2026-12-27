import { toUint8Array } from "./deckUtil";

const SLIDE_INK_SOURCE_PREFIX = "%SlideInkSource ";
const HEADER_SCAN_BYTES = 256;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SOURCE_COMMENT_LINE_RE = /^%SlideInkSource ([0-9a-f]{64})$/i;
const latin1Decoder = new TextDecoder("latin1");

export function formatSlideInkSourceComment(sourceHashHex: string): string {
  const normalized = sourceHashHex.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new Error("Invalid Slide Ink source hash");
  }
  return `${SLIDE_INK_SOURCE_PREFIX}${normalized}`;
}

export function readSlideInkSourceHash(pdfBytes: ArrayBuffer | Uint8Array): string | null {
  const bytes = toUint8Array(pdfBytes);
  if (bytes.byteLength < 8) return null;
  const head = latin1Decoder.decode(bytes.subarray(0, Math.min(bytes.byteLength, HEADER_SCAN_BYTES)));
  if (!head.startsWith("%PDF-")) return null;
  const firstBreak = /[\r\n]/.exec(head);
  if (!firstBreak || firstBreak.index < 0) return null;
  let line2Start = firstBreak.index + 1;
  if (head[firstBreak.index] === "\r" && head[line2Start] === "\n") line2Start++;
  let line2End = line2Start;
  while (line2End < head.length && head[line2End] !== "\r" && head[line2End] !== "\n") {
    line2End++;
  }
  const match = SOURCE_COMMENT_LINE_RE.exec(head.slice(line2Start, line2End));
  return match?.[1] ? match[1].toLowerCase() : null;
}
