import { unzlibSync, zlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import { decodeImage, decodePixels, encodeRgbaPixels, type DecodedImage } from "../../src/convert/images";

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function buildPng(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  rawScanlines: Uint8Array,
  options: { interlace?: number; palette?: Uint8Array; trns?: Uint8Array } = {},
): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width, false);
  v.setUint32(4, height, false);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = options.interlace ?? 0;

  const chunks: Uint8Array[] = [sig, pngChunk("IHDR", ihdr)];
  if (options.palette) chunks.push(pngChunk("PLTE", options.palette));
  if (options.trns) chunks.push(pngChunk("tRNS", options.trns));
  chunks.push(pngChunk("IDAT", zlibSync(rawScanlines, { level: 6 })));
  chunks.push(pngChunk("IEND", new Uint8Array(0)));

  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function buildFakeJpeg(width: number, height: number, components: number, adobeApp14 = false): Uint8Array {
  const parts: number[] = [0xff, 0xd8];
  if (adobeApp14) {
    parts.push(
      0xff,
      0xee,
      0x00,
      0x0e,
      0x41,
      0x64,
      0x6f,
      0x62,
      0x65,
      0x00,
      0x64,
      0x00,
      0x00,
      0x00,
      0x00,
      0x02,
    );
  }
  const sofLen = 8 + components * 3;
  parts.push(0xff, 0xc0, (sofLen >> 8) & 0xff, sofLen & 0xff, 8, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, components);
  for (let i = 0; i < components; i++) parts.push(i + 1, 0x11, 0);
  parts.push(0xff, 0xda, 0x00, 0x06, 0x01, 0x01, 0x00, 0x00, 0xff, 0xd9);
  return new Uint8Array(parts);
}

function drawnPixels(image: DecodedImage): number[] {
  const { width, height, bitsPerComponent: depth, decodeParms } = image;
  const raw = unzlibSync(image.data);
  const channels = image.colorSpace === "DeviceRGB" ? 3 : 1;
  const row = (width * channels * depth + 7) >> 3;
  const bpp = Math.max(1, (channels * depth) >> 3);
  const rows = new Uint8Array(row * height);
  let from = 0;
  for (let y = 0; y < height; y++) {
    const filter = decodeParms ? raw[from++]! : 0;
    for (let x = 0; x < row; x++) {
      const at = y * row + x;
      const left = x >= bpp ? rows[at - bpp]! : 0;
      const up = y ? rows[at - row]! : 0;
      const corner = y && x >= bpp ? rows[at - row - bpp]! : 0;
      const target = left + up - corner;
      const nearest = [left, up, corner].reduce((a, b) => (Math.abs(target - b) < Math.abs(target - a) ? b : a));
      rows[at] = raw[from++]! + [0, left, up, (left + up) >> 1, nearest][filter]!;
    }
  }
  const sample = (y: number, index: number): number => {
    const bit = index * depth;
    const byte = rows[y * row + (bit >> 3)]!;
    return depth === 16 ? (byte << 8) | rows[y * row + (bit >> 3) + 1]! : (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
  };
  const smask = image.smask && unzlibSync(image.smask);
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const samples = Array.from({ length: channels }, (_, k) => sample(y, x * channels + k));
      const keyed = image.mask && samples.every((v, k) => v >= image.mask![k * 2]! && v <= image.mask![k * 2 + 1]!);
      const alpha = smask ? smask[y * width + x]! : keyed ? 0 : 255;
      if (image.palette) out.push(...image.palette.subarray(samples[0]! * 3, samples[0]! * 3 + 3), alpha);
      else out.push(...[0, 1, 2].map((k) => Math.round((samples[k % channels]! * 255) / (2 ** depth - 1))), alpha);
    }
  }
  return out;
}

describe("images", () => {
  it("returns null for unknown or truncated formats", () => {
    expect(decodeImage(new Uint8Array([]))).toBeNull();
    expect(decodeImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBeNull();
    expect(decodeImage(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
  });

  it("passes JPEG through as DCTDecode with Adobe CMYK inverted decode", () => {
    const rgb = buildFakeJpeg(320, 240, 3);
    const decodedRgb = decodeImage(rgb);
    expect(decodedRgb).not.toBeNull();
    expect(decodedRgb!.filter).toBe("DCTDecode");
    expect(decodedRgb!.colorSpace).toBe("DeviceRGB");
    expect(decodedRgb!.width).toBe(320);
    expect(decodedRgb!.height).toBe(240);
    expect(decodedRgb!.data).toBe(rgb);
    expect(decodedRgb!.decode).toBeUndefined();

    const cmyk = buildFakeJpeg(100, 50, 4, true);
    const decodedCmyk = decodeImage(cmyk);
    expect(decodedCmyk!.colorSpace).toBe("DeviceCMYK");
    expect(decodedCmyk!.decode).toEqual([1, 0, 1, 0, 1, 0, 1, 0]);
  });

  it("passes non-interlaced PNG color types 0, 2, 3 without tRNS straight through", () => {
    const rawRgb = new Uint8Array([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 0]);
    const pngRgb = buildPng(2, 2, 8, 2, rawRgb);
    const decRgb = decodeImage(pngRgb)!;
    expect(decRgb.colorSpace).toBe("DeviceRGB");
    expect(decRgb.decodeParms).toEqual({ predictor: 15, colors: 3, bitsPerComponent: 8, columns: 2 });
    expect(decRgb.smask).toBeUndefined();
    expect(unzlibSync(decRgb.data)).toEqual(rawRgb);

    const rawGray = new Uint8Array([0, 10, 200, 0, 50, 150]);
    const pngGray = buildPng(2, 2, 8, 0, rawGray);
    const decGray = decodeImage(pngGray)!;
    expect(decGray.colorSpace).toBe("DeviceGray");
    expect(decGray.decodeParms?.colors).toBe(1);

    const palette = new Uint8Array([255, 0, 0, 0, 255, 0]);
    const rawIdx = new Uint8Array([0, 0, 1, 0, 1, 0]);
    const pngIdx = buildPng(2, 2, 8, 3, rawIdx, { palette });
    const decIdx = decodeImage(pngIdx)!;
    expect(decIdx.colorSpace).toBe("Indexed");
    expect(decIdx.palette).toEqual(palette);
    expect(decIdx.decodeParms?.predictor).toBe(15);
  });

  it("decodes RGBA, Gray+Alpha, Indexed+tRNS, and filtered PNGs with SMask split", () => {
    const rgbaScan = new Uint8Array([
      0, 255, 0, 0, 128, 0, 255, 0, 255,
      1, 0, 0, 255, 255, 10, 20, 30, 0,
    ]);
    const pngRgba = buildPng(2, 2, 8, 6, rgbaScan);
    const decRgba = decodeImage(pngRgba)!;
    expect(decRgba.colorSpace).toBe("DeviceRGB");
    expect(decRgba.smask).toBeDefined();
    expect(drawnPixels(decRgba)).toEqual([255, 0, 0, 128, 0, 255, 0, 255, 0, 0, 255, 255, 10, 20, 29, 255]);

    const opaqueScan = new Uint8Array([0, 10, 20, 30, 255]);
    const decOpaque = decodeImage(buildPng(1, 1, 8, 6, opaqueScan))!;
    expect(decOpaque.smask).toBeUndefined();

    const gaScan = new Uint8Array([0, 100, 64, 200, 255]);
    const decGa = decodeImage(buildPng(2, 1, 8, 4, gaScan))!;
    expect(decGa.colorSpace).toBe("DeviceGray");
    expect(drawnPixels(decGa)).toEqual([100, 100, 100, 64, 200, 200, 200, 255]);

    const palette = new Uint8Array([255, 0, 0, 0, 0, 255]);
    const trns = new Uint8Array([0, 255]);
    const decIdxTrns = decodeImage(buildPng(2, 1, 8, 3, new Uint8Array([0, 0, 1]), { palette, trns }))!;
    expect(drawnPixels(decIdxTrns)).toEqual([255, 0, 0, 0, 0, 0, 255, 255]);
  });

  it("decodes Adam7 interlaced PNGs", () => {
    const rawInterlaced = new Uint8Array([
      0, 10, 20, 30,
      0, 40, 50, 60,
      0, 70, 80, 90, 100, 110, 120,
    ]);
    const png = buildPng(2, 2, 8, 2, rawInterlaced, { interlace: 1 });
    const dec = decodeImage(png)!;
    expect(dec.width).toBe(2);
    expect(dec.height).toBe(2);
    expect(drawnPixels(dec)).toEqual([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
  });

  it("encodes RGBA pixels with SMask only when alpha < 255", () => {
    const opaque = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]);
    const imgOpaque = encodeRgbaPixels(opaque, 2, 1);
    expect(imgOpaque.smask).toBeUndefined();
    expect(drawnPixels(imgOpaque)).toEqual(Array.from(opaque));

    const semi = new Uint8ClampedArray([255, 0, 0, 128, 0, 255, 0, 255]);
    const imgSemi = encodeRgbaPixels(semi, 2, 1);
    expect(imgSemi.smask).toBeDefined();
    expect(drawnPixels(imgSemi)).toEqual(Array.from(semi));
  });

  it("keeps every pixel of pictures with many colors, smooth or flat", () => {
    for (const smooth of [true, false]) {
      const rgba = new Uint8ClampedArray(40 * 30 * 4);
      for (let i = 0; i < 1200; i++) {
        const v = smooth ? i : Math.floor(i / 4);
        rgba.set([v & 255, (v * 3) & 255, (v >> 3) & 255, 255], i * 4);
      }
      const image = encodeRgbaPixels(rgba, 40, 30);
      expect(image.colorSpace).toBe("DeviceRGB");
      expect(drawnPixels(image)).toEqual(Array.from(rgba));
    }
  });

  it("splits 16-bit alpha, color keys and small bit depths without losing pixels", () => {
    const deep = decodeImage(buildPng(1, 2, 16, 6, new Uint8Array([0, 255, 255, 0, 0, 0, 0, 128, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0])))!;
    expect(drawnPixels(deep)).toEqual([255, 0, 0, 128, 255, 0, 0, 128]);

    const keyed = decodeImage(buildPng(2, 1, 8, 2, new Uint8Array([0, 1, 2, 3, 9, 8, 7]), { trns: new Uint8Array([0, 1, 0, 2, 0, 3]) }))!;
    expect(drawnPixels(keyed)).toEqual([1, 2, 3, 0, 9, 8, 7, 255]);

    const palette = new Uint8Array([255, 0, 0, 0, 255, 0]);
    const woven = decodeImage(buildPng(3, 1, 1, 3, new Uint8Array([0, 0, 0, 128, 0, 128]), { palette, interlace: 1 }))!;
    expect(drawnPixels(woven)).toEqual([255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255]);
  });

  it("gives plain pixels of every stored form, and none for JPEG", () => {
    const palette = new Uint8Array([255, 0, 0, 0, 255, 0]);
    const files = [
      buildPng(1, 2, 16, 6, new Uint8Array([0, 255, 255, 0, 0, 0, 0, 128, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0])),
      buildPng(2, 2, 8, 2, new Uint8Array([1, 1, 2, 3, 9, 8, 7, 4, 5, 5, 5, 6, 6, 6]), { trns: new Uint8Array([0, 1, 0, 2, 0, 3]) }),
      buildPng(3, 1, 1, 3, new Uint8Array([0, 0, 0, 128, 0, 128]), { palette, interlace: 1 }),
      buildPng(2, 1, 8, 3, new Uint8Array([0, 0, 1]), { palette, trns: new Uint8Array([7]) }),
      buildPng(5, 1, 2, 0, new Uint8Array([0, 0b00011011, 0b01000000])),
    ];
    for (const file of files) expect(Array.from(decodePixels(file)!.rgba)).toEqual(drawnPixels(decodeImage(file)!));
    expect(decodePixels(buildFakeJpeg(20, 10, 3, false))).toBeNull();
  });

  it("drops JPEG metadata but keeps what changes the colors", () => {
    const plain = buildFakeJpeg(20, 10, 4, true);
    const notes = [0xff, 0xe1, 0, 6, 1, 2, 3, 4, 0xff, 0xfe, 0, 4, 9, 9];
    const noisy = new Uint8Array([...plain.subarray(0, 2), ...notes, ...plain.subarray(2)]);
    const image = decodeImage(noisy)!;
    expect(image.data).toEqual(plain);
    expect(image.decode).toEqual([1, 0, 1, 0, 1, 0, 1, 0]);
  });

  it("reads the first GIF frame with transparency, offset and interlacing", () => {
    const table = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];
    const control = [0x21, 0xf9, 4, 1, 0, 0, 0, 0];
    const screen = (w: number, h: number): number[] => [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w, 0, h, 0, 0x81, 0, 0, ...table];
    const codes = (values: readonly number[]): number[] => {
      let bits = "";
      for (const value of [4, ...values.flatMap((v) => [v, 4]), 5]) bits = value.toString(2).padStart(3, "0") + bits;
      const bytes: number[] = [];
      for (let end = bits.length; end > 0; end -= 8) bytes.push(parseInt(bits.slice(Math.max(0, end - 8), end), 2));
      return [2, bytes.length, ...bytes, 0, 0x3b];
    };
    const small = decodeImage(new Uint8Array([...screen(3, 2), ...control, 0x2c, 1, 0, 1, 0, 2, 0, 1, 0, 0, ...codes([1, 0])]))!;
    expect(drawnPixels(small).filter((_, i) => i % 4 === 3)).toEqual([0, 0, 0, 0, 255, 0]);
    expect(drawnPixels(small).slice(16, 20)).toEqual([255, 0, 0, 255]);

    const woven = decodeImage(new Uint8Array([...screen(1, 5), 0x2c, 0, 0, 0, 0, 1, 0, 5, 0, 0x40, ...codes([1, 2, 3, 0, 1])]))!;
    expect(drawnPixels(woven).filter((_, i) => i % 4 < 3)).toEqual([255, 0, 0, 0, 0, 0, 0, 0, 255, 255, 0, 0, 0, 255, 0]);
  });

  it("reads BMP files bottom up, with runs and with 16 bits", () => {
    const bmp = (depth: number, packing: number, colors: readonly number[], data: readonly number[]): Uint8Array => {
      const out = new Uint8Array(54 + colors.length + data.length);
      const view = new DataView(out.buffer);
      out.set([0x42, 0x4d]);
      view.setUint32(10, 54 + colors.length, true);
      view.setUint32(14, 40, true);
      view.setInt32(18, 2, true);
      view.setInt32(22, 2, true);
      view.setUint16(28, depth, true);
      view.setUint32(30, packing, true);
      view.setUint32(46, colors.length / 4, true);
      out.set(colors, 54);
      out.set(data, 54 + colors.length);
      return out;
    };
    const colors = [0, 0, 255, 0, 255, 0, 0, 0];
    const red = [255, 0, 0, 255];
    const blue = [0, 0, 255, 255];
    const expected = [...red, ...red, ...red, ...blue];
    expect(drawnPixels(decodeImage(bmp(1, 0, colors, [0x40, 0, 0, 0, 0, 0, 0, 0]))!)).toEqual(expected);
    expect(drawnPixels(decodeImage(bmp(8, 1, colors, [1, 0, 1, 1, 0, 0, 2, 0, 0, 1]))!)).toEqual(expected);
    expect(drawnPixels(decodeImage(bmp(16, 0, [], [0, 0x7c, 0x1f, 0, 0, 0x7c, 0, 0x7c]))!)).toEqual(expected);
  });

  it("returns null for damaged files of every format", () => {
    const png = buildPng(2, 2, 8, 6, new Uint8Array(18));
    for (const start of [Array.from(png), [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 9, 0, 9, 0], [0x42, 0x4d, 0, 0, 0], [0xff, 0xd8, 0xff, 0xc0, 0, 17]]) {
      expect(decodeImage(new Uint8Array(start.slice(0, 40)))).toBeNull();
    }
  });
});
