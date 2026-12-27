import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createBrowserConvertHost } from "../../src/convert/host";
import { ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);

interface FakeCanvasState {
  fonts: string[];
  fillStyles: string[];
  filledTexts: Array<{ text: string; x: number; y: number }>;
  drawnImages: Array<{ source: unknown; w: number; h: number }>;
  width: number;
  height: number;
}

function makeFakeContext(state: FakeCanvasState) {
  let font = "";
  let fillStyle = "";
  return {
    get font() {
      return font;
    },
    set font(v: string) {
      font = v;
      state.fonts.push(v);
    },
    get fillStyle() {
      return fillStyle;
    },
    set fillStyle(v: string) {
      fillStyle = v;
      state.fillStyles.push(v);
    },
    textBaseline: "alphabetic",
    textAlign: "left",
    clearRect: vi.fn(),
    measureText: (text: string) => {
      const match = /(\d+(?:\.\d+)?)px/.exec(font);
      const px = match ? Number(match[1]) : 16;
      const w = text.length * px * 0.6;
      return {
        width: w,
        actualBoundingBoxRight: w,
        actualBoundingBoxAscent: px * 0.85,
        actualBoundingBoxDescent: px * 0.2,
      };
    },
    fillText: (text: string, x: number, y: number) => {
      state.filledTexts.push({ text, x, y });
    },
    drawImage: (source: unknown, _x: number, _y: number, w: number, h: number) => {
      state.drawnImages.push({ source, w, h });
    },
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      data.fill(128);
      return { data, width: w, height: h };
    },
  };
}

const origOffscreen = globalThis.OffscreenCanvas;
const origCreateImageBitmap = globalThis.createImageBitmap;
const origActiveDocument = (globalThis as Record<string, unknown>).activeDocument;
const origImage = globalThis.Image;
const origCreateObjectURL = URL.createObjectURL;
const origRevokeObjectURL = URL.revokeObjectURL;

afterEach(() => {
  globalThis.OffscreenCanvas = origOffscreen;
  globalThis.createImageBitmap = origCreateImageBitmap;
  if (origActiveDocument === undefined) {
    delete (globalThis as Record<string, unknown>).activeDocument;
  } else {
    (globalThis as Record<string, unknown>).activeDocument = origActiveDocument;
  }
  globalThis.Image = origImage;
  URL.createObjectURL = origCreateObjectURL;
  URL.revokeObjectURL = origRevokeObjectURL;
});

describe("createBrowserConvertHost", () => {
  it("measures and rasterizes emoji and CJK text at 4x scale using OffscreenCanvas", () => {
    const created: FakeCanvasState[] = [];
    class FakeOffscreenCanvas {
      state: FakeCanvasState;
      constructor(public width: number, public height: number) {
        this.state = {
          fonts: [],
          fillStyles: [],
          filledTexts: [],
          drawnImages: [],
          width,
          height,
        };
        created.push(this.state);
      }
      getContext() {
        return makeFakeContext(this.state);
      }
    }
    globalThis.OffscreenCanvas = FakeOffscreenCanvas as unknown as typeof OffscreenCanvas;

    const host = createBrowserConvertHost();
    expect(host.textAdvance?.("", "Calibri", 20, false, false)).toBe(0);
    const adv = host.textAdvance?.("日本語😀", "Calibri", 20, true, true) ?? 0;
    expect(adv).toBeGreaterThan(0);

    const raster = host.rasterText?.("日本語😀", "Calibri", 20, true, false, {
      r: 1,
      g: 0.5,
      b: 0,
      a: 0.75,
    });
    expect(raster).not.toBeNull();
    expect(raster?.scale).toBe(4);
    expect(raster?.rgba.length).toBe((raster?.width ?? 0) * (raster?.height ?? 0) * 4);
    expect(raster?.advance).toBeCloseTo(adv, 1);
    expect(raster?.ascent).toBeGreaterThan(15);

    const drawCanvas = created.at(-1)!;
    expect(drawCanvas.fonts.at(-1)).toContain("700 80px");
    expect(drawCanvas.fonts.at(-1)).toContain("Apple Color Emoji");
    expect(drawCanvas.fonts.at(-1)).toContain("Hiragino Sans");
    expect(drawCanvas.fillStyles.at(-1)).toBe("rgba(255, 128, 0, 0.75)");
    expect(drawCanvas.filledTexts[0]?.text).toBe("日本語😀");
  });

  it("decodes via createImageBitmap and falls back to <img> for SVG and unsupported formats", async () => {
    const created: FakeCanvasState[] = [];
    class FakeOffscreenCanvas {
      state: FakeCanvasState;
      constructor(public width: number, public height: number) {
        this.state = { fonts: [], fillStyles: [], filledTexts: [], drawnImages: [], width, height };
        created.push(this.state);
      }
      getContext() {
        return makeFakeContext(this.state);
      }
    }
    globalThis.OffscreenCanvas = FakeOffscreenCanvas as unknown as typeof OffscreenCanvas;

    const closeBitmap = vi.fn();
    const createBitmapMock = vi.fn(async () => ({ width: 12, height: 8, close: closeBitmap }));
    globalThis.createImageBitmap = createBitmapMock as unknown as typeof createImageBitmap;

    const host = createBrowserConvertHost();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const decodedBitmap = await host.decodeImage?.(pngBytes, "image/png");
    expect(decodedBitmap).toMatchObject({ width: 12, height: 8 });
    expect(decodedBitmap?.rgba.length).toBe(12 * 8 * 4);
    expect(closeBitmap).toHaveBeenCalledTimes(1);

    const revoked: string[] = [];
    URL.createObjectURL = vi.fn(() => "blob:fake-url");
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });

    const createdImgs: Array<Record<string, unknown>> = [];
    (globalThis as Record<string, unknown>).activeDocument = {
      createElement: (tag: string) => {
        if (tag === "img") {
          const img: Record<string, unknown> = { naturalWidth: 32, naturalHeight: 16 };
          Object.defineProperty(img, "src", {
            set: () => {
              queueMicrotask(() => (img.onload as (() => void) | undefined)?.());
            },
          });
          createdImgs.push(img);
          return img;
        }
        return {};
      },
    };

    const svgBytes = new TextEncoder().encode('<svg viewBox="0 0 32 16"></svg>');
    const decodedSvg = await host.decodeImage?.(svgBytes, "image/svg+xml");
    expect(decodedSvg).toMatchObject({ width: 32, height: 16 });
    expect(createdImgs).toHaveLength(1);
    expect(revoked).toEqual(["blob:fake-url"]);

    createBitmapMock.mockRejectedValueOnce(new Error("Unsupported BMP"));
    const bmpBytes = new Uint8Array([0x42, 0x4d, 0, 0, 0, 0]);
    const decodedBmp = await host.decodeImage?.(bmpBytes, "image/bmp");
    expect(decodedBmp).toMatchObject({ width: 32, height: 16 });
    expect(createdImgs).toHaveLength(2);
  });

  it("yields via pause", async () => {
    const host = createBrowserConvertHost();
    await expect(host.pause?.()).resolves.toBeUndefined();
  });
});
