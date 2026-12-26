import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckImageLoader, MAX_IDLE_IMAGE_PIXELS } from "../../src/ink/imageLoader";

const closed: string[] = [];

beforeEach(() => {
  closed.length = 0;
  const edge = Math.ceil(Math.sqrt(MAX_IDLE_IMAGE_PIXELS / 2)) + 1;
  vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
    const name = await blob.text();
    return { width: edge, height: edge, close: () => closed.push(name) };
  });
});

afterEach(() => vi.unstubAllGlobals());

function makeLoader() {
  const reads: string[] = [];
  const loader = new DeckImageLoader(async (file) => {
    reads.push(file);
    return new TextEncoder().encode(file);
  });
  return { loader, reads };
}

describe("DeckImageLoader memory", () => {
  it("frees the least recently used pictures outside the kept slides", async () => {
    const { loader, reads } = makeLoader();
    await loader.preload(["a.png", "b.png", "c.png"]);
    loader.trim(new Set(["a.png"]));
    expect(closed).toEqual(["b.png"]);
    expect(loader.get("a.png").status).toBe("ready");
    expect(loader.get("b.png").status).toBe("loading");
    await loader.preload(["b.png"]);
    expect(loader.get("b.png").status).toBe("ready");
    expect(reads).toEqual(["a.png", "b.png", "c.png", "b.png"]);
  });

  it("keeps everything while it fits", async () => {
    const { loader } = makeLoader();
    await loader.preload(["a.png"]);
    loader.trim(new Set());
    expect(closed).toEqual([]);
  });

  it("never frees pictures on kept slides, even above the limit", async () => {
    const { loader } = makeLoader();
    await loader.preload(["a.png", "b.png", "c.png"]);
    loader.trim(new Set(["a.png", "b.png", "c.png"]));
    expect(closed).toEqual([]);
  });
});
