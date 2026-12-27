import { unzlibSync, zlibSync } from "fflate";

export type PdfColorSpace = "DeviceGray" | "DeviceRGB" | "DeviceCMYK" | "Indexed";

export interface DecodedImage {
  readonly width: number;
  readonly height: number;
  readonly bitsPerComponent: number;
  readonly colorSpace: PdfColorSpace;
  readonly filter: "DCTDecode" | "FlateDecode";
  readonly data: Uint8Array;
  readonly palette?: Uint8Array;
  readonly decode?: readonly number[];
  readonly mask?: readonly number[];
  readonly decodeParms?: {
    readonly predictor: number;
    readonly colors: number;
    readonly bitsPerComponent: number;
    readonly columns: number;
  };
  readonly smask?: Uint8Array;
}

export interface Pixels<Bytes = Uint8Array> {
  readonly rgba: Bytes;
  readonly width: number;
  readonly height: number;
}

export type DibMode = "copy" | "and" | "or" | "alpha";

const MAX_PIXELS = 1 << 25;
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;
const GIF_PASSES = [[0, 8], [4, 8], [2, 4], [1, 2]] as const;

const SPARE_BYTES = 1 << 16;

const pack = (data: Uint8Array): Uint8Array => zlibSync(data, { level: 4 });
const unpack = (data: Uint8Array, size: number): Uint8Array => unzlibSync(data, { out: new Uint8Array(size + SPARE_BYTES) });
const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function join(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function parseJpeg(bytes: Uint8Array): DecodedImage | null {
  const view = viewOf(bytes);
  const kept = [bytes.subarray(0, 2)];
  let frame = 0;
  let adobe = false;
  let at = 2;
  while (at + 4 <= bytes.length) {
    const marker = bytes[at + 1]!;
    if (bytes[at] !== 0xff) return null;
    if (marker === 0xff) {
      at++;
      continue;
    }
    const alone = marker <= 1 || (marker >= 0xd0 && marker <= 0xd8);
    if (marker === 0xd9 || marker === 0xda) break;
    const end = at + 2 + (alone ? 0 : view.getUint16(at + 2));
    if (end > bytes.length) return null;
    const isAdobe = marker === 0xee && bytes[at + 4] === 0x41 && bytes[at + 5] === 0x64;
    const isFrame = marker === 0xc0 || (marker > 0xc0 && marker < 0xd0 && marker % 4 > 0);
    if (isFrame && end >= at + 10) frame ||= at + 4;
    adobe ||= isAdobe;
    if (isAdobe || marker === 0xe0 || (marker < 0xe0 && !alone)) kept.push(bytes.subarray(at, end));
    at = end;
  }
  if (!frame) return null;
  const height = view.getUint16(frame + 1);
  const width = view.getUint16(frame + 3);
  const colorSpace = ({ 1: "DeviceGray", 3: "DeviceRGB", 4: "DeviceCMYK" } as const)[bytes[frame + 5]!];
  if (!width || !height || !colorSpace) return null;
  kept.push(bytes.subarray(at));
  const size = kept.reduce((sum, part) => sum + part.length, 0);
  return {
    width,
    height,
    bitsPerComponent: bytes[frame]!,
    colorSpace,
    filter: "DCTDecode",
    data: size < bytes.length ? join(kept) : bytes,
    decode: adobe && colorSpace === "DeviceCMYK" ? [1, 0, 1, 0, 1, 0, 1, 0] : undefined,
  };
}

function unfilter(raw: Uint8Array, start: number, row: number, height: number, bpp: number): Uint8Array {
  const out = new Uint8Array(row * height);
  for (let y = 0, from = start, to = 0; y < height; y++) {
    const filter = raw[from++]!;
    for (const end = to + row; to < end; to++, from++) {
      const x = to - end + row;
      const left = x >= bpp ? out[to - bpp]! : 0;
      const up = y ? out[to - row]! : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const corner = y && x >= bpp ? out[to - row - bpp]! : 0;
        const a = Math.abs(up - corner);
        const b = Math.abs(left - corner);
        const c = Math.abs(left + up - 2 * corner);
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      out[to] = raw[from]! + guess;
    }
  }
  return out;
}

function deinterlace(raw: Uint8Array, width: number, height: number, bits: number): Uint8Array {
  const row = (width * bits + 7) >> 3;
  const out = new Uint8Array((row + 1) * height);
  const step = bits >> 3;
  let at = 0;
  for (const [x0, y0, dx, dy] of ADAM7) {
    const columns = Math.ceil((width - x0) / dx);
    const rows = Math.ceil((height - y0) / dy);
    if (columns <= 0 || rows <= 0) continue;
    const size = (columns * bits + 7) >> 3;
    const pixels = unfilter(raw, at, size, rows, step || 1);
    at += (size + 1) * rows;
    for (let y = 0; y < rows; y++) {
      const to = (y0 + y * dy) * (row + 1) + 1;
      for (let x = 0; x < columns; x++) {
        const target = x0 + x * dx;
        if (step) {
          for (let k = 0; k < step; k++) out[to + target * step + k] = pixels[y * size + x * step + k]!;
        } else {
          const value = (pixels[y * size + ((x * bits) >> 3)]! >> (8 - bits - ((x * bits) & 7))) & ((1 << bits) - 1);
          out[to + ((target * bits) >> 3)]! |= value << (8 - bits - ((target * bits) & 7));
        }
      }
    }
  }
  return out;
}

function parsePng(bytes: Uint8Array): DecodedImage | null {
  const view = viewOf(bytes);
  let palette: Uint8Array | undefined;
  let clear: Uint8Array | undefined;
  const parts: Uint8Array[] = [];
  for (let at = 8; at + 12 <= bytes.length; ) {
    const type = view.getUint32(at + 4);
    const end = at + 8 + view.getUint32(at);
    if (end + 4 > bytes.length) return null;
    const data = bytes.subarray(at + 8, end);
    if (type === 0x504c5445) palette = data;
    else if (type === 0x74524e53) clear = data;
    else if (type === 0x49444154) parts.push(data);
    else if (type === 0x49454e44) break;
    at = end + 4;
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const depth = bytes[24]!;
  const type = bytes[25]!;
  const channels = [1, 0, 3, 1, 2, 0, 4][type];
  if (!width || !height || !parts.length || !channels || ![1, 2, 4, 8, 16].includes(depth) || bytes[28]! > 1) return null;
  if (type === 3 && !palette?.length) return null;

  const interlaced = bytes[28] === 1;
  const bits = channels * depth;
  const row = (width * bits + 7) >> 3;
  const stored = join(parts);
  const colors = type & 2 && type !== 3 ? 3 : 1;
  let data: Uint8Array = stored;
  let smask: Uint8Array | undefined;
  if (interlaced || type > 3 || (type === 3 && clear)) {
    if (width * height > MAX_PIXELS) return null;
    let raw = unpack(stored, (row + 1) * height * (interlaced ? 2 : 1) + (interlaced ? 7 * (width + height) : 0));
    if (raw.length < (row + (interlaced ? 0 : 1)) * height) return null;
    if (interlaced) raw = deinterlace(raw, width, height, bits);
    if (type > 3) {
      const step = depth >> 3;
      const solid = colors * step;
      const color = new Uint8Array((width * solid + 1) * height);
      const alpha = new Uint8Array((width * step + 1) * height);
      for (let y = 0, from = 0, c = 0, a = 0; y < height; y++) {
        color[c++] = alpha[a++] = raw[from++]!;
        for (let x = 0; x < width; x++) {
          for (let k = 0; k < solid; k++) color[c++] = raw[from++]!;
          for (let k = 0; k < step; k++) alpha[a++] = raw[from++]!;
        }
      }
      data = pack(color);
      const flat = unfilter(alpha, 0, width * step, height, step);
      if (flat.some((value) => value < 255)) smask = pack(step > 1 ? flat.filter((_, i) => !(i & 1)) : flat);
    } else {
      if (interlaced) data = pack(raw);
      if (type === 3 && clear) {
        const indexes = unfilter(raw, 0, row, height, 1);
        const alpha = new Uint8Array(width * height);
        for (let y = 0, i = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const bit = x * depth;
            const index = (indexes[y * row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
            alpha[i++] = clear[index] ?? 255;
          }
        }
        smask = pack(alpha);
      }
    }
  }
  return {
    width,
    height,
    bitsPerComponent: depth,
    colorSpace: type === 3 ? "Indexed" : colors === 3 ? "DeviceRGB" : "DeviceGray",
    filter: "FlateDecode",
    data,
    palette: type === 3 ? palette : undefined,
    mask:
      clear && type < 3 && clear.length >= colors * 2
        ? Array.from({ length: colors * 2 }, (_, i) => (clear[i & ~1]! << 8) | clear[i | 1]!)
        : undefined,
    decodeParms: { predictor: 15, colors, bitsPerComponent: depth, columns: width },
    smask,
  };
}

function parseGif(bytes: Uint8Array): Pixels | null {
  const view = viewOf(bytes);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  const tableSize = (flags: number): number => (flags & 128 ? 6 << (flags & 7) : 0);
  let at = 13 + tableSize(bytes[10]!);
  let table = 13;
  let clear = -1;
  while (bytes[at] === 0x21) {
    if (bytes[at + 1] === 0xf9 && bytes[at + 3]! & 1) clear = bytes[at + 6]!;
    at += 2;
    while (bytes[at]) at += bytes[at]! + 1;
    at++;
  }
  if (bytes[at] !== 0x2c || !width || !height || width * height > MAX_PIXELS) return null;
  const [left, top, w, h] = [1, 3, 5, 7].map((offset) => view.getUint16(at + offset, true)) as [number, number, number, number];
  const flags = bytes[at + 9]!;
  at += 10;
  if (flags & 128) table = at;
  at += tableSize(flags);
  const least = bytes[at++]!;
  const parts: Uint8Array[] = [];
  while (bytes[at]) {
    parts.push(bytes.subarray(at + 1, at + 1 + bytes[at]!));
    at += bytes[at]! + 1;
  }
  if (!w || !h || w * h > MAX_PIXELS || least > 8 || !parts.length) return null;

  const data = join(parts);
  const indexes = new Uint8Array(w * h).fill(clear < 0 ? 0 : clear);
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  const reset = 1 << least;
  let size = least + 1;
  let next = reset + 2;
  let previous = -1;
  let first = 0;
  let held = 0;
  let count = 0;
  let to = 0;
  for (let from = 0; to < indexes.length; ) {
    while (count < size && from < data.length) {
      held |= data[from++]! << count;
      count += 8;
    }
    if (count < size) break;
    const code = held & ((1 << size) - 1);
    held >>= size;
    count -= size;
    if (code === reset) {
      size = least + 1;
      next = reset + 2;
      previous = -1;
      continue;
    }
    if (code === reset + 1 || code > next || (code === next && previous < 0)) break;
    let depth = 0;
    let entry = code;
    if (code === next) {
      stack[depth++] = first;
      entry = previous;
    }
    for (; entry >= reset; entry = prefix[entry]!) stack[depth++] = suffix[entry]!;
    first = stack[depth++] = entry;
    while (depth) indexes[to++] = stack[--depth]!;
    if (previous >= 0 && next < 4096) {
      prefix[next] = previous;
      suffix[next++] = first;
      if (next === 1 << size && size < 12) size++;
    }
    previous = code;
  }

  const rgba = new Uint8Array(width * height * 4);
  let from = 0;
  for (const [start, step] of flags & 64 ? GIF_PASSES : ([[0, 1]] as const)) {
    for (let y = start; y < h; y += step) {
      for (let x = 0; x < w; x++) {
        const index = indexes[from++]!;
        if (index === clear || left + x >= width || top + y >= height) continue;
        const target = ((top + y) * width + left + x) * 4;
        for (let k = 0; k < 3; k++) rgba[target + k] = bytes[table + index * 3 + k]!;
        rgba[target + 3] = 255;
      }
    }
  }
  return { rgba, width, height };
}

function unpackRuns(bytes: Uint8Array, start: number, width: number, height: number, half: boolean): Uint8Array {
  const out = new Uint8Array(width * height);
  let x = 0;
  let y = 0;
  for (let at = start; y < height && at + 1 < bytes.length; ) {
    const count = bytes[at++]!;
    const value = bytes[at++]!;
    if (!count && value < 2) {
      if (value) break;
      x = 0;
      y++;
    } else if (!count && value === 2) {
      x += bytes[at++]!;
      y += bytes[at++]!;
    } else {
      const length = count || value;
      for (let i = 0; i < length; i++) {
        const byte = count ? value : bytes[at + (half ? i >> 1 : i)]!;
        if (x < width && y < height) out[y * width + x++] = half ? (i & 1 ? byte & 15 : byte >> 4) : byte;
      }
      if (!count) at += ((half ? (length + 1) >> 1 : length) + 1) & ~1;
    }
  }
  return out;
}

export function readDib(bytes: Uint8Array, at: number, pixelsAt: number, mode: DibMode): Pixels | null {
  const view = viewOf(bytes);
  const header = view.getUint32(at, true);
  const core = header === 12;
  const width = core ? view.getUint16(at + 4, true) : view.getInt32(at + 4, true);
  const signed = core ? view.getUint16(at + 6, true) : view.getInt32(at + 8, true);
  const height = Math.abs(signed);
  let depth = view.getUint16(at + (core ? 10 : 14), true);
  const packing = core ? 0 : view.getUint32(at + 16, true);
  if (width <= 0 || !height || width * height > MAX_PIXELS || packing > 3 || ![1, 4, 8, 16, 24, 32].includes(depth)) return null;
  const used = core ? 0 : view.getUint32(at + 32, true);
  const entry = core ? 3 : 4;
  const palette = at + header + (packing === 3 && header === 40 ? 12 : 0);
  let from = pixelsAt || palette + entry * (used || (depth > 8 ? 0 : 1 << depth));
  let source = bytes;
  let stride = ((width * depth + 31) >> 5) * 4;
  if (packing === 1 || packing === 2) {
    source = unpackRuns(bytes, from, width, height, packing === 2);
    from = 0;
    depth = 8;
    stride = width;
  }
  if (from + stride * height > source.length + 3) return null;

  const given = packing === 3 ? [40, 44, 48].map((offset) => view.getUint32(at + offset, true)) : null;
  const masks = (given ?? (depth === 16 ? [0x7c00, 0x3e0, 0x1f] : [0xff0000, 0xff00, 0xff])).map((mask) => {
    const shift = mask && 31 - Math.clz32(mask & -mask);
    return { mask, shift, scale: 255 / (mask >>> shift || 1) };
  });
  const colorAt = (from: number): number => (bytes[from]! << 16) | (bytes[from + 1]! << 8) | bytes[from + 2]!;
  const table = depth > 8 ? [] : Array.from({ length: 1 << depth }, (_, i) => colorAt(palette + i * entry));
  const rgba = new Uint8Array(width * height * 4);
  const out = new Uint32Array(rgba.buffer);
  for (let y = 0, i = 0; y < height; y++) {
    const row = from + (signed < 0 ? y : height - 1 - y) * stride;
    for (let x = 0; x < width; x++, i++) {
      let alpha = 255;
      let color = 0;
      if (depth <= 8) {
        const bit = x * depth;
        color = table[(source[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1)]!;
      } else if (depth === 24) color = colorAt(row + x * 3);
      else {
        const p = row + (x * depth) / 8;
        const value = source[p]! | (source[p + 1]! << 8) | (depth === 32 ? (source[p + 2]! << 16) | (source[p + 3]! << 24) : 0);
        if (mode === "alpha") alpha = value >>> 24;
        for (let k = 0; k < 3; k++) {
          const { mask, shift, scale } = masks[k]!;
          const part = ((value & mask) >>> shift) * scale * (255 / (alpha || 255));
          color |= Math.min(255, Math.round(part)) << (k * 8);
        }
      }
      if ((mode === "and" && color === 0xffffff) || (mode === "or" && !color)) alpha = 0;
      out[i] = color | (alpha << 24);
    }
  }
  return { rgba, width, height };
}

export function encodeRgbaPixels(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): DecodedImage {
  const count = width * height;
  const alpha = new Uint8Array(count);
  const indexes = new Uint8Array(count);
  const seen = new Map<number, number>();
  let clear = false;
  let repeats = 0;
  let last = -1;
  let index = 0;
  for (let i = 0, p = 0; i < count; i++, p += 4) {
    alpha[i] = rgba[p + 3]!;
    if (alpha[i]! < 255) clear = true;
    const color = (rgba[p]! << 16) | (rgba[p + 1]! << 8) | rgba[p + 2]!;
    if (color === last) repeats++;
    else if (seen.size <= 256) {
      index = seen.get(color) ?? seen.size;
      seen.set(color, index);
    }
    last = color;
    indexes[i] = index;
  }
  const smask = clear ? pack(alpha) : undefined;
  const common = { width, height, bitsPerComponent: 8, filter: "FlateDecode", smask } as const;
  if (seen.size <= 256) {
    const palette = Uint8Array.from([...seen.keys()].flatMap((color) => [color >> 16, color >> 8, color]));
    return { ...common, colorSpace: "Indexed", data: pack(indexes), palette };
  }
  const smooth = repeats * 2 < count;
  const row = width * 3;
  const out = new Uint8Array((row + 1) * height);
  for (let y = 0, to = 0, p = 0; y < height; y++) {
    const filter = smooth ? (y ? 2 : 1) : 0;
    out[to++] = filter;
    for (let x = 0; x < width; x++, p += 4) {
      const near = filter === 2 ? p - width * 4 : x && filter ? p - 4 : -1;
      for (let k = 0; k < 3; k++) out[to++] = rgba[p + k]! - (near < 0 ? 0 : rgba[near + k]!);
    }
  }
  const decodeParms = { predictor: 15, colors: 3, bitsPerComponent: 8, columns: width };
  return { ...common, colorSpace: "DeviceRGB", data: pack(out), decodeParms };
}

export function decodeImage(bytes: Uint8Array): DecodedImage | null {
  try {
    const kind = viewOf(bytes).getUint32(0);
    if (kind >>> 16 === 0xffd8) return parseJpeg(bytes);
    if (kind === 0x89504e47) return parsePng(bytes);
    const pixels =
      kind === 0x47494638 ? parseGif(bytes) : kind >>> 16 === 0x424d ? readDib(bytes, 14, viewOf(bytes).getUint32(10, true), "copy") : null;
    return pixels && encodeRgbaPixels(pixels.rgba, pixels.width, pixels.height);
  } catch {
    return null;
  }
}

export function decodePixels(bytes: Uint8Array): Pixels<Uint8ClampedArray> | null {
  const image = decodeImage(bytes);
  if (!image || image.filter !== "FlateDecode") return null;
  const { width, height, bitsPerComponent: depth, palette, mask } = image;
  if (width * height > MAX_PIXELS) return null;
  const channels = image.colorSpace === "DeviceRGB" ? 3 : 1;
  const row = (width * channels * depth + 7) >> 3;
  const raw = unpack(image.data, (row + 1) * height);
  const rows = image.decodeParms ? unfilter(raw, 0, row, height, (channels * depth) >> 3 || 1) : raw;
  const alpha = image.smask && unpack(image.smask, width * height);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const most = (1 << depth) - 1;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      let clear = Boolean(mask);
      for (let k = 0; k < 3; k++) {
        const channel = k % channels;
        const bit = (x * channels + channel) * depth;
        const at = y * row + (bit >> 3);
        const value = depth > 8 ? (rows[at]! << 8) | rows[at + 1]! : (rows[at]! >> (8 - depth - (bit & 7))) & most;
        rgba[i * 4 + k] = palette ? palette[value * 3 + k]! : (value * 255) / most;
        if (mask && (value < mask[channel * 2]! || value > mask[channel * 2 + 1]!)) clear = false;
      }
      rgba[i * 4 + 3] = clear ? 0 : alpha ? alpha[i]! : 255;
    }
  }
  return { rgba, width, height };
}
