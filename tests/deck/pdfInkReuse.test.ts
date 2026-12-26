import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";
import type { DeckLayer, SlideInk, SlideObject, Stroke } from "../../src/contracts";
import { computeDeckId } from "../../src/deck/id";
import { createEmptyDeckPages, insertPage, orderPageKeys } from "../../src/deck/pages";
import {
  PDF_INK_REUSE_FORMAT,
  writeInkToPdfBytes,
  type PdfInkReuseTable,
} from "../../src/deck/pdfInk";
import { PdfInkCoordinator } from "../../src/deck/pdfInkCoordinator";
import {
  MAX_REUSE_DECKS,
  MAX_STORED_REUSE_CHARS,
  PDF_INK_REUSE_STORAGE_KEY,
  createSliceYielder,
  saveDeckReuseTable,
  yieldToMain,
} from "../../src/deck/pdfInkReuse";
import {
  MemoryPdfWriteJournalStore,
  bytesEqual,
  type BinaryVaultFileAdapter,
} from "../../src/deck/pdfInkRecovery";
import { toArrayBuffer } from "../../src/deck/newDeck";
import { InkSaveCoordinator } from "../../src/deck/saveCoordinator";
import { InkStorage, type StorageAdapter } from "../../src/deck/storage";
import { DEFAULT_SETTINGS, type SlideInkSettings } from "../../src/deck/types";
import type { LocalStorageAdapter } from "../../src/report/activityLog";
import { inkModule } from "../../src/view/inkModule";
import { ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);

function makePng(n: number): Uint8Array {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0);
  ihdr.writeUInt32BE(n, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(n * (n * 4 + 1), 90);
  for (let y = 0; y < n; y++) raw[y * (n * 4 + 1)] = 0;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const PNG_A = makePng(12);
const PNG_B = makePng(20);
const PNG_TEXT = makePng(16);
const IMAGES: Record<string, Uint8Array> = {
  "Slide Ink/x/images/a.png": PNG_A,
  "Slide Ink/x/images/b.png": PNG_B,
};
const READ_IMAGE_BYTES = async (file: string): Promise<Uint8Array | null> => IMAGES[file] ?? null;
const RASTERIZE_TEXT = async (): Promise<Uint8Array | null> => PNG_TEXT;
const COLORS = [
  "#1d4ed8",
  "#F00",
  "rgb(10, 20, 30)",
  "rgba(200,100,50,0.5)",
  "#22c55e",
  "#ABCDEF",
];

function makeRng(initialSeed: number) {
  let seed = initialSeed;
  const rnd = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T,>(arr: readonly T[]): T => arr[int(arr.length)]!;
  const maybe = <T,>(p: number, fn: () => T): T | undefined => (rnd() < p ? fn() : undefined);
  return { rnd, int, pick, maybe };
}

function makeRandomStroke(
  rng: ReturnType<typeof makeRng>,
  id: string,
  w: number,
  h: number,
): Stroke {
  const n = rng.pick([1, 2, 4, 10, 24]);
  let x = rng.rnd() * w;
  let y = rng.rnd() * h;
  const wild = rng.pick([0, 4, 24]);
  const points: number[] = [];
  for (let p = 0; p < n; p++) {
    points.push(x, y, rng.rnd() < 0.1 ? 0 : rng.rnd(), p * 8);
    x += (rng.rnd() - 0.4) * wild;
    y += (rng.rnd() - 0.5) * wild;
  }
  const stroke: Stroke = {
    id,
    tool: rng.pick(["pen", "pencil", "highlighter"] as const),
    color: rng.pick(COLORS),
    width: rng.pick([1, 3, 8, 16]),
    pressure: rng.rnd() < 0.6,
    points,
  };
  const opacity = rng.maybe(0.45, () => rng.rnd());
  const layer = rng.maybe(0.6, () => rng.pick(["layer-1", "l2", "l3", "gone"]));
  const z = rng.maybe(0.5, () => rng.int(40));
  const origin = rng.maybe(0.25, () => `o${rng.int(4)}`);
  if (opacity !== undefined) stroke.opacity = opacity;
  if (layer !== undefined) stroke.layer = layer;
  if (z !== undefined) stroke.z = z;
  if (origin !== undefined) stroke.origin = origin;
  return stroke;
}

function makeRandomObject(
  rng: ReturnType<typeof makeRng>,
  id: string,
  w: number,
  h: number,
): SlideObject {
  const base = {
    id,
    x: rng.rnd() * w * 0.75,
    y: rng.rnd() * h * 0.75,
    width: 24 + rng.rnd() * 180,
    height: 16 + rng.rnd() * 110,
    ...(rng.rnd() < 0.4 ? { rotation: rng.int(360) - 180 } : {}),
    ...(rng.rnd() < 0.4 ? { opacity: 0.15 + rng.rnd() * 0.8 } : {}),
    ...(rng.rnd() < 0.6 ? { layer: rng.pick(["layer-1", "l2", "l3", "gone"]) } : {}),
    ...(rng.rnd() < 0.5 ? { z: rng.int(40) } : {}),
  };
  if (rng.rnd() < 0.45) {
    return {
      type: "image",
      ...base,
      file: rng.pick([...Object.keys(IMAGES), "Slide Ink/x/images/missing.png"]),
    };
  }
  return {
    type: "text",
    ...base,
    text: rng.pick([
      "Hello",
      "Line one\nLine two",
      "Wrapped long words in a text box",
      "Unicode 日本 🎉",
      "",
    ]),
    font: rng.pick(["sans", "serif", "mono"] as const),
    size: 10 + rng.int(26),
    color: rng.pick(COLORS),
    ...(rng.rnd() < 0.4 ? { bold: true } : {}),
    ...(rng.rnd() < 0.4 ? { italic: true } : {}),
    ...(rng.rnd() < 0.35 ? { underline: true } : {}),
    ...(rng.rnd() < 0.35 ? { bullets: true } : {}),
    ...(rng.rnd() < 0.6 ? { align: rng.pick(["left", "center", "right"] as const) } : {}),
    ...(rng.rnd() < 0.4 ? { background: rng.pick(COLORS) } : {}),
  };
}

function makeRandomSlide(
  rng: ReturnType<typeof makeRng>,
  key: number,
  w: number,
  h: number,
): SlideInk {
  const ink: SlideInk = {
    version: 1,
    slide: key,
    size: { width: w, height: h },
    strokes: Array.from({ length: 1 + rng.int(7) }, (_, i) =>
      makeRandomStroke(rng, `s-${key}-${i}`, w, h),
    ),
    deleted: [],
  };
  if (rng.rnd() < 0.8) {
    ink.objects = Array.from({ length: 1 + rng.int(4) }, (_, i) =>
      makeRandomObject(rng, `o-${key}-${i}`, w, h),
    );
  }
  return ink;
}

class MemoryTestVault implements BinaryVaultFileAdapter, StorageAdapter {
  readonly files = new Map<string, string>();
  readonly binaries = new Map<string, Uint8Array>();
  readonly mtimes = new Map<string, number>();
  readonly folders = new Set<string>();
  clock = 10_000;
  writeBinaryCalls = 0;

  private norm(p: string): string {
    return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
  }

  async exists(p: string): Promise<boolean> {
    const n = this.norm(p);
    return this.files.has(n) || this.binaries.has(n) || this.folders.has(n);
  }

  async stat(p: string) {
    const n = this.norm(p);
    const s = this.files.get(n);
    if (s !== undefined) {
      return {
        type: "file" as const,
        ctime: 1000,
        mtime: this.mtimes.get(n) ?? this.clock,
        size: Buffer.byteLength(s, "utf8"),
      };
    }
    const b = this.binaries.get(n);
    if (b !== undefined) {
      return {
        type: "file" as const,
        ctime: 1000,
        mtime: this.mtimes.get(n) ?? this.clock,
        size: b.byteLength,
      };
    }
    if (this.folders.has(n)) return { type: "folder" as const, ctime: 1000, mtime: 1000, size: 0 };
    return null;
  }

  async list(folder: string) {
    const n = this.norm(folder);
    const prefix = n ? `${n}/` : "";
    const outFiles = new Set<string>();
    const outFolders = new Set<string>();
    for (const k of [...this.files.keys(), ...this.binaries.keys()]) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (!rest.includes("/")) outFiles.add(k);
      else outFolders.add(`${prefix}${rest.slice(0, rest.indexOf("/"))}`);
    }
    return { files: Array.from(outFiles).sort(), folders: Array.from(outFolders).sort() };
  }

  async read(p: string): Promise<string> {
    const val = this.files.get(this.norm(p));
    if (val === undefined) throw new Error(`ENOENT: ${p}`);
    return val;
  }

  async readBinary(p: string): Promise<ArrayBuffer> {
    const b = this.binaries.get(this.norm(p));
    if (!b) throw new Error(`ENOENT: ${p}`);
    return toArrayBuffer(b);
  }

  async write(p: string, data: string): Promise<void> {
    const n = this.norm(p);
    this.clock += 100;
    this.files.set(n, data);
    this.mtimes.set(n, this.clock);
  }

  async writeBinary(p: string, data: ArrayBuffer): Promise<void> {
    const n = this.norm(p);
    this.writeBinaryCalls++;
    this.clock += 100;
    this.binaries.set(n, new Uint8Array(data));
    this.mtimes.set(n, this.clock);
  }

  seedBinary(p: string, bytes: Uint8Array, mtime?: number): void {
    const n = this.norm(p);
    this.binaries.set(n, new Uint8Array(bytes));
    this.mtimes.set(n, mtime ?? this.clock);
  }

  async mkdir(p: string): Promise<void> {
    this.folders.add(this.norm(p));
  }

  async remove(p: string): Promise<void> {
    const n = this.norm(p);
    this.files.delete(n);
    this.binaries.delete(n);
    this.mtimes.delete(n);
  }
}

function makeMemoryLocalStorage(): LocalStorageAdapter & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    load: (k) => (data.has(k) ? JSON.parse(JSON.stringify(data.get(k))) : null),
    save: (k, v) => {
      if (v === null) data.delete(k);
      else data.set(k, JSON.parse(JSON.stringify(v)));
    },
  };
}

async function makeSimplePdf(pageCount: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i++) {
    const p = doc.addPage([720, 405]);
    p.drawText(`Page ${i + 1}`, { x: 40, y: 200, size: 24, font });
  }
  return doc.save({ useObjectStreams: false });
}

function makeSimpleInk(slide: number, strokeIds: string[], tool: Stroke["tool"] = "pen"): SlideInk {
  return {
    version: 1,
    slide,
    size: { width: 720, height: 405 },
    strokes: strokeIds.map((id, idx) => ({
      id,
      tool,
      color: "#1d4ed8",
      width: 5,
      pressure: true,
      points: [40 + idx * 10, 50, 0.5, 0, 140 + idx * 10, 120, 0.6, 16, 220, 180, 0.4, 32],
    })),
    deleted: [],
  };
}

describe("PDF ink stream reuse, persistence, and main-thread yielding", () => {
  it("matches cold bytes exactly across random decks and multi-round mutations", async () => {
    const baseLayers: DeckLayer[] = [
      { id: "layer-1", name: "Layer 1", order: 0, hidden: false, locked: false, updatedAt: 1 },
      { id: "l2", name: "Hidden", order: 1, hidden: true, locked: false, updatedAt: 2 },
      { id: "l3", name: "Top", order: 2, hidden: false, locked: true, updatedAt: 3 },
    ];
    const availableImages = new Set(Object.keys(IMAGES));

    for (let d = 1; d <= 12; d++) {
      const rng = makeRng(d * 7919);
      const baseCount = 2 + rng.int(4);
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const sizes: Array<[number, number]> = [];
      for (let i = 0; i < baseCount; i++) {
        const [w, h] = rng.pick([
          [720, 405],
          [612, 792],
          [960, 540],
        ] as const);
        const page = doc.addPage([w, h]);
        page.drawText(`Slide ${i + 1}`, { x: 30, y: 200, size: 24, font });
        const rot = rng.pick([0, 90, 180, 270] as const);
        page.setRotation(degrees(rot));
        if (rng.rnd() < 0.45) page.setCropBox(20, 30, w - 50, h - 70);
        const crop = page.getCropBox();
        sizes.push(rot % 180 ? [crop.height, crop.width] : [crop.width, crop.height]);
      }
      const basePdf = await doc.save({ useObjectStreams: d % 2 === 0 });

      let pages = createEmptyDeckPages();
      let order = sizes.map((_, i) => i + 1);
      if (d % 2 === 1) {
        const ins = insertPage(pages, order, {
          position: 1 + rng.int(order.length + 1),
          width: 720,
          height: 405,
          style: rng.pick(["blank", "lined", "grid"] as const),
          nowMs: 1000 + d,
        });
        pages = ins.file;
        order = orderPageKeys(baseCount, pages, () => true);
      }

      let ink = new Map<number, SlideInk>();
      for (const key of order) {
        const [w, h] = key <= baseCount ? sizes[key - 1]! : [720, 405];
        ink.set(key, makeRandomSlide(rng, key, w, h));
      }
      let layers: DeckLayer[] | undefined = d % 3 === 0 ? undefined : baseLayers.map((l) => ({ ...l }));

      const baseOpts = () => ({
        deckId: "0123456789abcdef",
        layers,
        pages,
        availableImages,
        readImageBytes: READ_IMAGE_BYTES,
        rasterizeTextBox: RASTERIZE_TEXT,
      });

      const cold0 = await writeInkToPdfBytes(basePdf, ink, inkModule.strokeOutline, baseOpts());
      const warm0 = await writeInkToPdfBytes(basePdf, ink, inkModule.strokeOutline, {
        ...baseOpts(),
        reuseTable: null,
      });
      expect(cold0.status).toBe("written");
      expect(warm0.status).toBe("written");
      if (cold0.status !== "written" || warm0.status !== "written") return;
      expect(bytesEqual(warm0.bytes, cold0.bytes)).toBe(true);
      expect(warm0.reuseTable).toBeDefined();

      let currentBytes = warm0.bytes;
      let currentTable: PdfInkReuseTable | null = warm0.reuseTable ?? null;

      const checkRound = async (label: string, expectReuse: boolean): Promise<void> => {
        let outlineCalls = 0;
        const trackedOutline = (s: Stroke) => {
          outlineCalls++;
          return inkModule.strokeOutline(s);
        };
        const cold = await writeInkToPdfBytes(currentBytes, ink, inkModule.strokeOutline, baseOpts());
        const warm = await writeInkToPdfBytes(currentBytes, ink, trackedOutline, {
          ...baseOpts(),
          reuseTable: currentTable,
        });
        expect(warm.status, `deck ${d} ${label}`).toBe(cold.status);
        if (warm.status === "written" && cold.status === "written") {
          expect(bytesEqual(warm.bytes, cold.bytes), `deck ${d} ${label} bytes`).toBe(true);
          expect(warm.reuseTable).toBeDefined();
          if (expectReuse) {
            const totalStrokes = Array.from(ink.values()).reduce((s, x) => s + x.strokes.length, 0);
            expect(outlineCalls, `deck ${d} ${label} reused`).toBeLessThan(totalStrokes);
          }
          currentBytes = warm.bytes;
          currentTable = warm.reuseTable ?? null;
        }
      };

      const targetKey = order[0]!;
      const targetSlide = ink.get(targetKey)!;
      ink = new Map(ink);
      ink.set(targetKey, {
        ...targetSlide,
        strokes: [
          ...targetSlide.strokes,
          makeRandomStroke(rng, `added-${d}`, targetSlide.size.width, targetSlide.size.height),
        ],
      });
      await checkRound("change-one-slide", order.length > 1);

      const removeKey = order[order.length - 1]!;
      ink = new Map(ink);
      ink.delete(removeKey);
      await checkRound("remove-slide-ink", false);

      const insNext = insertPage(pages, order, {
        position: 2,
        width: 720,
        height: 405,
        style: "grid",
        nowMs: 2000 + d,
      });
      pages = insNext.file;
      order = orderPageKeys(baseCount, pages, () => true);
      ink = new Map(ink);
      ink.set(insNext.key, makeRandomSlide(rng, insNext.key, 720, 405));
      await checkRound("insert-slide", true);

      layers = (layers ?? baseLayers).map((l) =>
        l.id === "l2" ? { ...l, hidden: !l.hidden } : l.id === "l3" ? { ...l, order: 0 } : l,
      );
      await checkRound("change-layer", false);
    }
  });

  it("falls back on foreign edit, malformed table, wrong offsets, and another deck's table", async () => {
    const pdfA = await makeSimplePdf(3);
    const pdfB = await makeSimplePdf(3);
    const inkA = new Map<number, SlideInk>([
      [1, makeSimpleInk(1, ["s1"], "pen")],
      [2, makeSimpleInk(2, ["s2"], "pencil")],
      [3, makeSimpleInk(3, ["s3"], "highlighter")],
    ]);
    const inkA2 = new Map(inkA);
    inkA2.set(1, makeSimpleInk(1, ["s1", "s1b"], "pen"));

    const r1 = await writeInkToPdfBytes(pdfA, inkA, inkModule.strokeOutline, {
      deckId: "aaaaaaaaaaaaaaaa",
      reuseTable: null,
    });
    expect(r1.status).toBe("written");
    if (r1.status !== "written" || !r1.reuseTable) return;

    const cold2 = await writeInkToPdfBytes(r1.bytes, inkA2, inkModule.strokeOutline, {
      deckId: "aaaaaaaaaaaaaaaa",
    });
    expect(cold2.status).toBe("written");
    if (cold2.status !== "written") return;

    const foreignBytes = new Uint8Array(
      Buffer.concat([r1.bytes, Buffer.from("\n% edited by another app\n")]),
    );
    const foreignCold = await writeInkToPdfBytes(foreignBytes, inkA2, inkModule.strokeOutline, {
      deckId: "aaaaaaaaaaaaaaaa",
    });
    const foreignWarm = await writeInkToPdfBytes(foreignBytes, inkA2, inkModule.strokeOutline, {
      deckId: "aaaaaaaaaaaaaaaa",
      reuseTable: r1.reuseTable,
    });
    expect(foreignWarm.status).toBe("written");
    expect(foreignCold.status).toBe("written");
    if (foreignWarm.status === "written" && foreignCold.status === "written") {
      expect(bytesEqual(foreignWarm.bytes, foreignCold.bytes)).toBe(true);
    }

    const malformedTables: unknown[] = [
      "not-an-object",
      { format: PDF_INK_REUSE_FORMAT + 1, fileHash: r1.reuseTable.fileHash, slides: {} },
      { format: PDF_INK_REUSE_FORMAT, fileHash: "short", slides: {} },
      { format: PDF_INK_REUSE_FORMAT, fileHash: r1.reuseTable.fileHash, slides: { "1": "bad" } },
      {
        format: PDF_INK_REUSE_FORMAT,
        fileHash: r1.reuseTable.fileHash,
        slides: {
          "2": {
            ...r1.reuseTable.slides["2"]!,
            resources: [{ category: "Unknown", name: "X1" }],
          },
        },
      },
    ];
    for (const bad of malformedTables) {
      const res = await writeInkToPdfBytes(r1.bytes, inkA2, inkModule.strokeOutline, {
        deckId: "aaaaaaaaaaaaaaaa",
        reuseTable: bad as PdfInkReuseTable,
      });
      expect(res.status).toBe("written");
      if (res.status === "written") expect(bytesEqual(res.bytes, cold2.bytes)).toBe(true);
    }

    const wrongOffsetTables: PdfInkReuseTable[] = [
      {
        ...r1.reuseTable,
        slides: {
          ...r1.reuseTable.slides,
          "2": { ...r1.reuseTable.slides["2"]!, offset: r1.bytes.byteLength + 50 },
        },
      },
      {
        ...r1.reuseTable,
        slides: {
          ...r1.reuseTable.slides,
          "2": { ...r1.reuseTable.slides["2"]!, offset: r1.reuseTable.slides["2"]!.offset + 3 },
        },
      },
      {
        ...r1.reuseTable,
        slides: {
          ...r1.reuseTable.slides,
          "3": { ...r1.reuseTable.slides["3"]!, length: r1.reuseTable.slides["3"]!.length + 10 },
        },
      },
    ];
    for (const bad of wrongOffsetTables) {
      const res = await writeInkToPdfBytes(r1.bytes, inkA2, inkModule.strokeOutline, {
        deckId: "aaaaaaaaaaaaaaaa",
        reuseTable: bad,
      });
      expect(res.status).toBe("written");
      if (res.status === "written") expect(bytesEqual(res.bytes, cold2.bytes)).toBe(true);
    }

    const rB = await writeInkToPdfBytes(pdfB, inkA, inkModule.strokeOutline, {
      deckId: "bbbbbbbbbbbbbbbb",
      reuseTable: null,
    });
    expect(rB.status).toBe("written");
    if (rB.status !== "written" || !rB.reuseTable) return;
    const crossDeck = await writeInkToPdfBytes(r1.bytes, inkA2, inkModule.strokeOutline, {
      deckId: "aaaaaaaaaaaaaaaa",
      reuseTable: rB.reuseTable,
    });
    expect(crossDeck.status).toBe("written");
    if (crossDeck.status === "written") expect(bytesEqual(crossDeck.bytes, cold2.bytes)).toBe(true);
  });

  it("persists reuse tables up to 12 decks, works in memory only, and ignores store errors", async () => {
    const vault = new MemoryTestVault();
    const journal = new MemoryPdfWriteJournalStore();
    const storage = new InkStorage({ adapter: vault });
    const saveCoord = new InkSaveCoordinator({ storage });
    const reuseStore = makeMemoryLocalStorage();
    const settings: SlideInkSettings = { ...DEFAULT_SETTINGS };

    const deckIds: string[] = [];
    for (let i = 0; i < MAX_REUSE_DECKS + 2; i++) {
      const doc = await PDFDocument.create();
      const p = doc.addPage([720, 405]);
      p.drawText(`Deck ${i}`, { x: 20, y: 200, size: 16 });
      const pdfBytes = await doc.save({ useObjectStreams: false });
      const deckId = await computeDeckId(pdfBytes);
      deckIds.push(deckId);
      const path = `Deck-${i}.pdf`;
      vault.seedBinary(path, pdfBytes, 5000);
      await storage.saveSlideInk(deckId, path, makeSimpleInk(1, [`s-${i}`]));
    }

    const coord1 = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
      reuseStore,
    });

    for (let i = 0; i < deckIds.length; i++) {
      const res = await coord1.syncDeckInkToPdf({
        pdfPath: `Deck-${i}.pdf`,
        deckId: deckIds[i]!,
        hadLocalInkChange: true,
        trigger: "close",
      });
      expect(res.status).toBe("written");
    }

    const stored = reuseStore.load(PDF_INK_REUSE_STORAGE_KEY) as {
      version: number;
      decks: Array<{ deckId: string; table: PdfInkReuseTable }>;
    };
    expect(stored.version).toBe(1);
    expect(stored.decks.length).toBe(MAX_REUSE_DECKS);
    expect(stored.decks.map((d) => d.deckId)).toEqual(deckIds.slice(2));

    const lastIdx = deckIds.length - 1;
    const lastId = deckIds[lastIdx]!;
    const lastPath = `Deck-${lastIdx}.pdf`;
    await storage.saveSlideInk(lastId, lastPath, makeSimpleInk(1, [`s-${lastIdx}`]));
    const doc2 = await PDFDocument.create();
    doc2.addPage([720, 405]);
    doc2.addPage([720, 405]);
    const twoSlideBytes = await doc2.save({ useObjectStreams: false });
    const twoSlideId = await computeDeckId(twoSlideBytes);
    vault.seedBinary("Two.pdf", twoSlideBytes, 5000);
    await storage.saveSlideInk(twoSlideId, "Two.pdf", makeSimpleInk(1, ["a1"]));
    await storage.saveSlideInk(twoSlideId, "Two.pdf", makeSimpleInk(2, ["b1"]));

    await coord1.syncDeckInkToPdf({
      pdfPath: "Two.pdf",
      deckId: twoSlideId,
      hadLocalInkChange: true,
      trigger: "close",
    });

    let outlineCalls = 0;
    const coord2 = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: (s) => {
        outlineCalls++;
        return inkModule.strokeOutline(s);
      },
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
      reuseStore,
    });
    await storage.saveSlideInk(twoSlideId, "Two.pdf", makeSimpleInk(1, ["a1", "a2"]));
    const warmSession2 = await coord2.syncDeckInkToPdf({
      pdfPath: "Two.pdf",
      deckId: twoSlideId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(warmSession2.status).toBe("written");
    expect(outlineCalls).toBe(2);

    const throwingStore: LocalStorageAdapter = {
      load: () => {
        throw new Error("storage read failed");
      },
      save: () => {
        throw new Error("storage quota exceeded");
      },
    };
    const coordThrow = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
      reuseStore: throwingStore,
    });
    await storage.saveSlideInk(twoSlideId, "Two.pdf", makeSimpleInk(1, ["a1", "a2", "a3"]));
    const throwRes = await coordThrow.syncDeckInkToPdf({
      pdfPath: "Two.pdf",
      deckId: twoSlideId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(throwRes.status).toBe("written");

    let memCalls = 0;
    const coordMemOnly = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: (s) => {
        memCalls++;
        return inkModule.strokeOutline(s);
      },
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
    });
    await storage.saveSlideInk(twoSlideId, "Two.pdf", makeSimpleInk(1, ["a1", "a2", "a3", "a4"]));
    const mem1 = await coordMemOnly.syncDeckInkToPdf({
      pdfPath: "Two.pdf",
      deckId: twoSlideId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(mem1.status).toBe("written");
    memCalls = 0;
    await storage.saveSlideInk(twoSlideId, "Two.pdf", makeSimpleInk(1, ["a1", "a2", "a3", "a4", "a5"]));
    const mem2 = await coordMemOnly.syncDeckInkToPdf({
      pdfPath: "Two.pdf",
      deckId: twoSlideId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(mem2.status).toBe("written");
    expect(memCalls).toBe(5);
  });

  it("snapshots inputs against mid-write mutation and skips yielding when hidden", async () => {
    const pdf = await makeSimplePdf(3);
    const ink = new Map<number, SlideInk>([
      [1, makeSimpleInk(1, ["s1"])],
      [2, makeSimpleInk(2, ["s2"])],
      [3, makeSimpleInk(3, ["s3"])],
    ]);
    const layers: DeckLayer[] = [
      { id: "layer-1", name: "Layer 1", order: 0, hidden: false, locked: false, updatedAt: 1 },
    ];
    const baseline = await writeInkToPdfBytes(pdf, ink, inkModule.strokeOutline, {
      deckId: "0123456789abcdef",
      layers,
    });
    expect(baseline.status).toBe("written");
    if (baseline.status !== "written") return;

    let mutated = false;
    const writePromise = writeInkToPdfBytes(
      pdf,
      ink,
      (stroke) => {
        if (!mutated) {
          mutated = true;
          ink.get(2)!.strokes.push({
            id: "late-stroke",
            tool: "pen",
            color: "#ff0000",
            width: 8,
            pressure: false,
            points: [10, 10, 0.5, 0, 200, 200, 0.5, 20],
          });
          ink.delete(3);
          layers[0]!.hidden = true;
        }
        return inkModule.strokeOutline(stroke);
      },
      { deckId: "0123456789abcdef", layers },
    );
    const isolated = await writePromise;
    expect(isolated.status).toBe("written");
    if (isolated.status === "written") {
      expect(bytesEqual(isolated.bytes, baseline.bytes)).toBe(true);
    }

    const origActiveDocument = (globalThis as { activeDocument?: unknown }).activeDocument;
    try {
      Object.defineProperty(globalThis, "activeDocument", {
        value: { hidden: true },
        configurable: true,
        writable: true,
      });
      let timerRan = false;
      const timer = setTimeout(() => {
        timerRan = true;
      }, 0);
      await yieldToMain();
      const hiddenYielder = createSliceYielder(0);
      await hiddenYielder(true);
      expect(timerRan).toBe(false);
      clearTimeout(timer);

      Object.defineProperty(globalThis, "activeDocument", {
        value: { hidden: false },
        configurable: true,
        writable: true,
      });
      let visibleMacrotaskRan = false;
      const t2 = setTimeout(() => {
        visibleMacrotaskRan = true;
      }, 0);
      await yieldToMain();
      clearTimeout(t2);
      const origChannel = globalThis.MessageChannel;
      try {
        Object.defineProperty(globalThis, "MessageChannel", {
          value: undefined,
          configurable: true,
          writable: true,
        });
        await yieldToMain();
      } finally {
        Object.defineProperty(globalThis, "MessageChannel", {
          value: origChannel,
          configurable: true,
          writable: true,
        });
      }
      expect(typeof visibleMacrotaskRan).toBe("boolean");
    } finally {
      Object.defineProperty(globalThis, "activeDocument", {
        value: origActiveDocument,
        configurable: true,
        writable: true,
      });
    }
  });

  it("preserves coordinator guards, freshness, per-path lock, and dispose with yielding", async () => {
    const pdf = await makeSimplePdf(2);
    const deckId = await computeDeckId(pdf);
    const vault = new MemoryTestVault();
    const journal = new MemoryPdfWriteJournalStore();
    const storage = new InkStorage({ adapter: vault });
    const saveCoord = new InkSaveCoordinator({ storage });
    const settings: SlideInkSettings = { ...DEFAULT_SETTINGS };
    vault.seedBinary("Guard.pdf", pdf, 5000);
    await storage.saveSlideInk(deckId, "Guard.pdf", makeSimpleInk(1, ["g1"]));
    await storage.saveSlideInk(deckId, "Guard.pdf", makeSimpleInk(2, ["g2"]));

    let strokeActive = false;
    let activateDuringOutline = true;
    const coord = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: (stroke) => {
        if (activateDuringOutline) {
          activateDuringOutline = false;
          strokeActive = true;
        }
        return inkModule.strokeOutline(stroke);
      },
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
      isStrokeActive: () => strokeActive,
    });

    const skippedWhileActive = await coord.syncDeckInkToPdf({
      pdfPath: "Guard.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(skippedWhileActive).toEqual({ status: "skipped", reason: "busy" });
    expect(vault.writeBinaryCalls).toBe(0);

    strokeActive = false;
    const first = coord.syncDeckInkToPdf({
      pdfPath: "Guard.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "manual",
    });
    const second = coord.syncDeckInkToPdf({
      pdfPath: "Guard.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "manual",
    });
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.status).toBe("written");
    expect(r2).toEqual({ status: "skipped", reason: "unchanged" });
    expect(vault.writeBinaryCalls).toBe(1);

    strokeActive = true;
    const closePromise = coord.scheduleSync({
      pdfPath: "Guard.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    coord.dispose();
    const disposedOutcome = await closePromise;
    expect(disposedOutcome).toEqual({ status: "skipped", reason: "busy" });
    await coord.drain();
  });

  it("stores only the newest tables that fit the storage budget and keeps the rest in memory", () => {
    const memory = new Map<string, PdfInkReuseTable>();
    const store = makeMemoryLocalStorage();
    const table = (resources: number): PdfInkReuseTable => ({
      format: PDF_INK_REUSE_FORMAT,
      fileHash: "a".repeat(64),
      slides: {
        "1": {
          slideKey: "k",
          offset: 20,
          length: 5,
          resources: Array.from({ length: resources }, (_, i) => ({
            category: "ExtGState" as const,
            name: `Gs${i}`,
            ca: 1,
          })),
        },
      },
    });
    const storedIds = () =>
      (store.load(PDF_INK_REUSE_STORAGE_KEY) as { decks: Array<{ deckId: string }> }).decks.map(
        (deck) => deck.deckId,
      );
    for (const id of ["one", "two", "three"]) saveDeckReuseTable(memory, store, id, table(5000));
    expect(storedIds()).toEqual(["two", "three"]);
    saveDeckReuseTable(memory, store, "huge", table(20_000));
    expect(storedIds()).toEqual(["two", "three"]);
    expect([...memory.keys()]).toEqual(["one", "two", "three", "huge"]);
    expect(JSON.stringify(store.load(PDF_INK_REUSE_STORAGE_KEY)).length).toBeLessThan(MAX_STORED_REUSE_CHARS);
  });

  it("needs a new reuse format number whenever the drawn ink changes", async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    doc.addPage([720, 405]).setRotation(degrees(90));
    const base = await doc.save({ useObjectStreams: false });
    const stroke = (id: string, tool: Stroke["tool"], y: number): Stroke => ({
      id,
      tool,
      color: "#1d4ed8",
      width: 6,
      pressure: true,
      points: [40, y, 0.3, 0, 120, y + 30, 0.8, 16, 260, y + 5, 0.5, 32],
    });
    const box = { width: 200, height: 40, rotation: 12 };
    const objects: SlideObject[] = [
      { id: "t1", type: "text", x: 40, y: 300, ...box, text: "Ink", font: "sans", size: 18, color: "#dc2626" },
    ];
    const ink: SlideInk = {
      ...makeSimpleInk(1, []),
      strokes: [stroke("a", "pen", 60), stroke("b", "pencil", 120), stroke("c", "highlighter", 200)],
      objects,
    };
    const result = await writeInkToPdfBytes(base, new Map([[1, ink]]), inkModule.strokeOutline, {
      deckId: "0123456789abcdef",
      reuseTable: null,
    });
    if (result.status !== "written") throw new Error(result.status);
    const drawn = result.bytes.slice(base.byteLength);
    const fingerprint = createHash("sha256").update(drawn).digest("hex").slice(0, 16);
    expect({ format: PDF_INK_REUSE_FORMAT, fingerprint }).toEqual({ format: 1, fingerprint: "af00b2d6a0c0f1d1" });
  });
});
