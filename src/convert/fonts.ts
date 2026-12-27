import { unzlibSync } from "fflate";
import { FONT_PACK_ALPHABET, FONT_PACK_DATA, FONT_PACK_ENTRIES } from "./fontPack";
import type { FontBook, FontFace } from "./types";

export interface EmbeddedFontData {
  readonly id: number;
  readonly postScriptName: string;
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  readonly italicAngle: number;
  readonly bbox: readonly number[];
  readonly flags: number;
  readonly stemV: number;
  readonly rawLength: number;
  readonly zlibBytes: Uint8Array;
  readonly slant: number;
  glyphId(codePoint: number): number;
  glyphWidth(glyph: number): number;
}

const OBLIQUE = 0.212557;
const DIGITS = new Uint8Array(128);
for (let i = 0; i < FONT_PACK_ALPHABET.length; i++) DIGITS[FONT_PACK_ALPHABET.charCodeAt(i)] = i;

const FAMILIES: readonly (readonly [RegExp, first: number, hasItalics: boolean])[] = [
  [/mono|^courier|^consolas|^menlo|^monaco|\bcode\b|^lucida console|^inconsolata/, 14, false],
  [/^(calibri|carlito|segoe ui|aptos|candara|corbel|open sans|lato$|source sans|noto sans|roboto$|inter$|sf pro|system-ui|-apple-system|avenir|gill sans|trebuchet|frutiger|myriad|slideink humanist)/, 0, true],
  [/^(cambria|caladea|georgia|constantia|palatino|book antiqua|garamond|eb garamond|source serif|merriweather|lora$|pt serif|charter|iowan|slideink book)/, 4, true],
  [/^(times|nimbus roman|century$|century schoolbook|baskerville|didot|bodoni|rockwell)|^(?!.*sans).*serif/, 10, true],
  [/^/, 8, false],
];

const dataOf = new WeakMap<FontFace, EmbeddedFontData>();
const loaded = new Map<number, FontFace>();

function unpackBase91(start: number, length: number): Uint8Array {
  const out = new Uint8Array(Math.ceil((length * 7) / 8) + 2);
  let size = 0;
  let bits = 0;
  let count = 0;
  for (let i = start; i < start + length; i += 2) {
    const pair = i + 1 < start + length;
    const value = DIGITS[FONT_PACK_DATA.charCodeAt(i)]! + (pair ? DIGITS[FONT_PACK_DATA.charCodeAt(i + 1)]! * 91 : 0);
    bits |= value << count;
    count += !pair ? 8 : (value & 8191) > 88 ? 13 : 14;
    for (; count > 7; count -= 8) {
      out[size++] = bits;
      bits >>= 8;
    }
  }
  return out.subarray(0, size);
}

function loadFont(id: number): FontFace {
  const [name, start, length, rawLength] = FONT_PACK_ENTRIES[id]!;
  const zlibBytes = unpackBase91(start, length);
  const raw = unzlibSync(zlibBytes);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const u16 = (at: number): number => view.getUint16(at);
  const i16 = (at: number): number => view.getInt16(at);
  const tables: Record<string, number> = {};
  for (let at = 12; at < 12 + u16(4) * 16; at += 16) {
    tables[String.fromCharCode(...raw.subarray(at, at + 4))] = view.getUint32(at + 8);
  }
  const { head, hhea, hmtx, maxp, cmap, post, "OS/2": os2 } = tables as Record<"head" | "hhea" | "hmtx" | "maxp" | "cmap" | "post" | "OS/2", number>;
  const scale = 1 / u16(head + 18);
  const thousandths = (value: number): number => Math.round(value * scale * 1000);
  const measured = u16(hhea + 34);
  const widths = Uint16Array.from({ length: u16(maxp + 4) }, (_, glyph) => u16(hmtx + Math.min(glyph, measured - 1) * 4));

  const glyphs = new Uint16Array(65536);
  for (let i = 0; i < u16(cmap + 2); i++) {
    const map = cmap + view.getUint32(cmap + 8 + i * 8);
    if (u16(map) !== 4) continue;
    const size = u16(map + 6);
    for (let at = map + 14; at < map + 14 + size; at += 2) {
      const from = at + size + 2;
      const range = from + size * 2;
      for (let code = u16(from); code <= u16(at) && code < 0xffff; code++) {
        const glyph = u16(range) ? u16(range + u16(range) + (code - u16(from)) * 2) : code;
        if (glyph) glyphs[code] = glyph + i16(from + size);
      }
    }
    break;
  }

  const ascent = u16(os2 + 74) * scale;
  const descent = u16(os2 + 76) * scale;
  const italicAngle = view.getInt32(post + 4) / 65536;
  const face: FontFace = {
    ascent,
    descent,
    lineGap: Math.max(0, (i16(hhea + 4) - i16(hhea + 6) + i16(hhea + 8)) * scale - ascent - descent),
    has: (code) => Boolean(glyphs[code]),
    advance: (code) => widths[glyphs[code] ?? 0]! * scale,
  };
  dataOf.set(face, {
    id,
    postScriptName: name,
    ascent: Math.round(ascent * 1000),
    descent: -Math.round(descent * 1000),
    capHeight: thousandths(i16(os2 + 88)),
    italicAngle,
    bbox: [36, 38, 40, 42].map((offset) => thousandths(i16(head + offset))),
    flags: 32 | (view.getUint32(post + 12) ? 1 : 0) | (/Serif|Book/.test(name) ? 2 : 0) | (italicAngle ? 64 : 0),
    stemV: u16(os2 + 4) >= 600 ? 120 : 80,
    rawLength,
    zlibBytes,
    slant: 0,
    glyphId: (code) => glyphs[code] ?? 0,
    glyphWidth: (glyph) => thousandths(widths[glyph] ?? widths[0]!),
  });
  return face;
}

export function fontData(face: FontFace): EmbeddedFontData | null {
  return dataOf.get(face) ?? null;
}

function loadFace(id: number, slanted: boolean): FontFace {
  const key = slanted ? id + FONT_PACK_ENTRIES.length : id;
  let face = loaded.get(key);
  if (!face) {
    if (slanted) {
      const upright = loadFace(id, false);
      face = { ...upright };
      dataOf.set(face, { ...dataOf.get(upright)!, slant: OBLIQUE });
    } else face = loadFont(id);
    loaded.set(key, face);
  }
  return face;
}

export function createFontBook(): FontBook {
  const faces = new Map<string, FontFace>();
  return {
    face(family, bold, italic) {
      const key = `${family}|${bold}|${italic}`;
      let face = faces.get(key);
      if (!face) {
        const name = family.trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ").toLowerCase();
        const [, first, hasItalics] = FAMILIES.find(([pattern]) => pattern.test(name))!;
        const id = first + (bold ? 1 : 0) + (italic && hasItalics ? 2 : 0);
        face = loadFace(id, italic && !hasItalics);
        faces.set(key, face);
      }
      return face;
    },
  };
}
