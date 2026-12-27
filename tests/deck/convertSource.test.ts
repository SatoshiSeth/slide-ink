import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { strFromU8, strToU8, zipSync } from "fflate";
import { writeDeckRecord } from "../../src/deck/deckRecord";
import { computeDeckId, computePdfSha256Hex } from "../../src/deck/id";
import {
  buildCustomPropsXml,
  hasSlideInkExportMarkerInCustomProps,
} from "../../src/deck/exportPptxPackage";
import { PdfInkCoordinator } from "../../src/deck/pdfInkCoordinator";
import { MemoryPdfWriteJournalStore } from "../../src/deck/pdfInkRecovery";
import { InkSaveCoordinator } from "../../src/deck/saveCoordinator";
import { InkStorage } from "../../src/deck/storage";
import { DEFAULT_SETTINGS, type SlideInkSettings } from "../../src/deck/types";
import { ActivityLog } from "../../src/report/activityLog";
import { inkModule } from "../../src/view/inkModule";
import { makeSlideInk, makeStroke } from "../helpers/builders";
import { MemoryLocalStorage, MemoryStorageAdapter } from "../helpers/memoryAdapter";
import { createMockTFile, ensureGlobalWindow } from "../helpers/obsidianMock";

vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

const convertPptxMock = vi.fn();
vi.mock("../../src/convert/convert", () => ({
  convertPptx: (...args: unknown[]) => convertPptxMock(...args),
}));

import { TFile, type App } from "obsidian";
import {
  ConvertSourceError,
  formatConvertWarningsNotice,
  inspectExistingConvertedPdf,
  moveConvertedPdfOnRename,
  openConvertedDeck,
  resolvePptxSourceFile,
} from "../../src/deck/convertSource";
import { formatSlideInkSourceComment, readSlideInkSourceHash } from "../../src/deck/sourceComment";

beforeAll(ensureGlobalWindow);
afterEach(() => {
  convertPptxMock.mockReset();
});

function makeFakePptx(label: string, extraEntries?: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8("<Types/>"),
    "ppt/presentation.xml": strToU8(`<p:presentation>${label}</p:presentation>`),
  };
  for (const [k, v] of Object.entries(extraEntries ?? {})) entries[k] = strToU8(v);
  return zipSync(entries);
}

function makePdfWithComment(comment: string | null, tag = "body"): Uint8Array {
  const line2 = comment ? `${comment}\n` : "";
  const body = `%PDF-1.7\n${line2}1 0 obj\n<< /Tag (${tag}) >>\nendobj\n`;
  return new TextEncoder().encode(
    `${body}xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
  );
}

function createMockVaultEnv() {
  const adapter = new MemoryStorageAdapter();
  const files = new Map<string, TFile>();
  const writes: string[] = [];

  const seed = (filePath: string, bytes: Uint8Array): TFile => {
    adapter.clock += 10;
    adapter.seedBinary(filePath, bytes, adapter.clock);
    const existing = files.get(filePath);
    if (existing) {
      existing.stat = { ctime: 1000, mtime: adapter.clock, size: bytes.byteLength };
      return existing;
    }
    const created = createMockTFile<TFile>(TFile, filePath, bytes.byteLength, adapter.clock);
    files.set(filePath, created);
    return created;
  };

  const app = {
    vault: {
      adapter,
      getAbstractFileByPath: (p: string) => files.get(p) ?? null,
      readBinary: async (f: TFile) => adapter.readBinary(f.path),
      createBinary: async (p: string, data: ArrayBuffer) => {
        if (files.has(p)) throw new Error("File already exists");
        writes.push(`create:${p}`);
        return seed(p, new Uint8Array(data));
      },
      modifyBinary: async (f: TFile, data: ArrayBuffer) => {
        writes.push(`modify:${f.path}`);
        seed(f.path, new Uint8Array(data));
      },
    },
  } as unknown as App;

  const storage = new InkStorage({ adapter, now: () => 1700000000000 });
  const saveCoordinator = new InkSaveCoordinator({ storage });
  const journal = new MemoryPdfWriteJournalStore();
  const settings: SlideInkSettings = structuredClone(DEFAULT_SETTINGS);
  const activityLog = new ActivityLog({
    storage: new MemoryLocalStorage(),
    now: () => 1700000000000,
    counterFlushMs: 0,
  });
  const pdfInkCoordinator = new PdfInkCoordinator({
    vault: {
      exists: (p) => adapter.exists(p),
      stat: async (p) => {
        const st = await adapter.stat(p);
        return st ? { mtime: st.mtime, size: st.size } : null;
      },
      readBinary: (p) => adapter.readBinary(p),
      writeBinary: async (p, data) => {
        writes.push(`coordWrite:${p}`);
        seed(p, new Uint8Array(data));
      },
    },
    journal,
    storage,
    saveCoordinator,
    strokeOutline: inkModule.strokeOutline,
    getSettings: () => settings,
    updateSettings: async (u) => u(settings),
    activityLog,
  });

  return { app, adapter, files, writes, seed, storage, saveCoordinator, pdfInkCoordinator, activityLog };
}

describe("SlideInkSource comment reader and writer", () => {
  const hash = "a1b2c3d4".repeat(8);

  it("formats and parses the second-line source hash across line endings", () => {
    const comment = formatSlideInkSourceComment(hash.toUpperCase());
    expect(comment).toBe(`%SlideInkSource ${hash}`);

    expect(readSlideInkSourceHash(new TextEncoder().encode(`%PDF-1.7\n${comment}\n1 0 obj`))).toBe(hash);
    expect(readSlideInkSourceHash(new TextEncoder().encode(`%PDF-1.4\r\n${comment}\r\n1 0 obj`))).toBe(hash);
    expect(readSlideInkSourceHash(new TextEncoder().encode(`%PDF-1.7\r${comment}\r1 0 obj`))).toBe(hash);
  });

  it("returns null for foreign PDFs, wrong line, or invalid hashes", () => {
    expect(readSlideInkSourceHash(makePdfWithComment(null))).toBeNull();
    expect(readSlideInkSourceHash(new TextEncoder().encode(`%PDF-1.7\n%other\n%SlideInkSource ${hash}\n`))).toBeNull();
    expect(readSlideInkSourceHash(new TextEncoder().encode("%PDF-1.7\n%SlideInkSource short\n"))).toBeNull();
    expect(() => formatSlideInkSourceComment("not-a-hash")).toThrow();
  });

  it("formats deduplicated converter warnings into one short notice", () => {
    expect(formatConvertWarningsNotice([])).toBe("");
    expect(formatConvertWarningsNotice(["3D charts.", "3D charts", "SmartArt"])).toBe(
      "Some parts could not be shown: 3D charts, SmartArt.",
    );
  });
});

describe("openConvertedDeck", () => {
  it("converts missing PDF, passes sourceComment, and logs metrics without file names", async () => {
    const env = createMockVaultEnv();
    const pptxBytes = makeFakePptx("Secret Lecture");
    const sourceFile = env.seed("Private/SecretTalk.pptx", pptxBytes);
    const expectedHash = await computePdfSha256Hex(pptxBytes);

    let receivedComment = "";
    convertPptxMock.mockImplementation(
      async (
        _bytes: Uint8Array,
        _host: unknown,
        onSlide: ((done: number, total: number) => void) | undefined,
        sourceComment: string,
      ) => {
        receivedComment = sourceComment;
        onSlide?.(1, 2);
        onSlide?.(2, 2);
        return {
          pdf: makePdfWithComment(sourceComment, "v1"),
          slides: 2,
          warnings: ["3D charts"],
        };
      },
    );

    const progress: Array<[number, number]> = [];
    const result = await openConvertedDeck(
      env.app,
      sourceFile,
      (done, total) => progress.push([done, total]),
      {
        pdfInkCoordinator: env.pdfInkCoordinator,
        storage: env.storage,
        saveCoordinator: env.saveCoordinator,
        activityLog: env.activityLog,
      },
    );

    expect(receivedComment).toBe(`%SlideInkSource ${expectedHash}`);
    expect(result.converted).toBe(true);
    expect(result.pdfFile.path).toBe("Private/SecretTalk.pptx.pdf");
    expect(result.warnings).toEqual(["3D charts"]);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(env.writes).toEqual(["create:Private/SecretTalk.pptx.pdf"]);

    const events = env.activityLog.getEvents();
    const convEvent = events.find((e) => e.type === "pptx_converted");
    expect(convEvent).toMatchObject({ type: "pptx_converted", ok: true, slides: 2, warnings: 1 });
    expect(JSON.stringify(events)).not.toMatch(/SecretTalk|Private/);
  });

  it("opens an existing Slide Ink PDF unchanged when source bytes match", async () => {
    const env = createMockVaultEnv();
    const pptxBytes = makeFakePptx("Same");
    const sourceFile = env.seed("Talk.pptx", pptxBytes);
    const hash = await computePdfSha256Hex(pptxBytes);
    env.seed("Talk.pptx.pdf", makePdfWithComment(formatSlideInkSourceComment(hash), "same"));

    const result = await openConvertedDeck(env.app, sourceFile);
    expect(result.converted).toBe(false);
    expect(convertPptxMock).not.toHaveBeenCalled();
    expect(env.writes).toHaveLength(0);
  });

  it("reconverts and replaces safely when source changed on a Slide Ink PDF", async () => {
    const env = createMockVaultEnv();
    const oldPptx = makeFakePptx("Old");
    const newPptx = makeFakePptx("New");
    const oldHash = await computePdfSha256Hex(oldPptx);
    const newHash = await computePdfSha256Hex(newPptx);
    env.seed("Talk.pptx.pdf", makePdfWithComment(formatSlideInkSourceComment(oldHash), "old"));
    const sourceFile = env.seed("Talk.pptx", newPptx);

    convertPptxMock.mockImplementation(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => ({
        pdf: makePdfWithComment(comment, "new"),
        slides: 3,
        warnings: [],
      }),
    );

    const result = await openConvertedDeck(env.app, sourceFile, undefined, {
      pdfInkCoordinator: env.pdfInkCoordinator,
      storage: env.storage,
      saveCoordinator: env.saveCoordinator,
    });

    expect(result.converted).toBe(true);
    expect(env.writes).toEqual(["coordWrite:Talk.pptx.pdf"]);
    const diskBytes = new Uint8Array(await env.adapter.readBinary("Talk.pptx.pdf"));
    expect(readSlideInkSourceHash(diskBytes)).toBe(newHash);
  });

  it("never overwrites a foreign PDF automatically, but replaces it when forced", async () => {
    const env = createMockVaultEnv();
    const pptxBytes = makeFakePptx("Deck");
    const sourceFile = env.seed("Talk.pptx", pptxBytes);
    const foreignPdf = makePdfWithComment(null, "helper-or-user");
    env.seed("Talk.pptx.pdf", foreignPdf);

    const first = await openConvertedDeck(env.app, sourceFile);
    expect(first.converted).toBe(false);
    expect(convertPptxMock).not.toHaveBeenCalled();
    expect(new Uint8Array(await env.adapter.readBinary("Talk.pptx.pdf"))).toEqual(foreignPdf);

    convertPptxMock.mockImplementation(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => ({
        pdf: makePdfWithComment(comment, "forced"),
        slides: 1,
        warnings: [],
      }),
    );

    const forced = await openConvertedDeck(env.app, sourceFile, undefined, {
      force: true,
      pdfInkCoordinator: env.pdfInkCoordinator,
    });
    expect(forced.converted).toBe(true);
    expect(readSlideInkSourceHash(new Uint8Array(await env.adapter.readBinary("Talk.pptx.pdf")))).toBe(
      await computePdfSha256Hex(pptxBytes),
    );
    expect(new Uint8Array(await env.adapter.readBinary("Talk.pptx"))).toEqual(pptxBytes);
  });

  it("allows converting Slide Ink exported (ink).pptx files when opened by hand", async () => {
    const env = createMockVaultEnv();
    const customXml = buildCustomPropsXml();
    expect(hasSlideInkExportMarkerInCustomProps(customXml)).toBe(true);
    const exportedPptx = makeFakePptx("Annotated", { "docProps/custom.xml": customXml });
    const sourceFile = env.seed("Talk (ink).pptx", exportedPptx);

    convertPptxMock.mockImplementation(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => ({
        pdf: makePdfWithComment(comment, "ink-pptx"),
        slides: 1,
        warnings: [],
      }),
    );

    const result = await openConvertedDeck(env.app, sourceFile);
    expect(result.converted).toBe(true);
    expect(result.pdfFile.path).toBe("Talk (ink).pptx.pdf");
    expect(convertPptxMock).toHaveBeenCalledTimes(1);
  });

  it("shares one conversion across two concurrent opens", async () => {
    const env = createMockVaultEnv();
    const pptxBytes = makeFakePptx("Concurrent");
    const sourceFile = env.seed("Shared.pptx", pptxBytes);

    let finishConvert!: () => void;
    convertPptxMock.mockImplementation(
      async (
        _b: Uint8Array,
        _h: unknown,
        onSlide: ((done: number, total: number) => void) | undefined,
        comment: string,
      ) => {
        onSlide?.(1, 2);
        await new Promise<void>((resolve) => {
          finishConvert = resolve;
        });
        onSlide?.(2, 2);
        return { pdf: makePdfWithComment(comment, "shared"), slides: 2, warnings: [] };
      },
    );

    const p1: Array<[number, number]> = [];
    const p2: Array<[number, number]> = [];
    const req1 = openConvertedDeck(env.app, sourceFile, (d, t) => p1.push([d, t]), {
      activityLog: env.activityLog,
    });
    const req2 = openConvertedDeck(env.app, sourceFile, (d, t) => p2.push([d, t]), {
      activityLog: env.activityLog,
    });
    await new Promise((r) => setTimeout(r, 10));
    finishConvert();
    const [res1, res2] = await Promise.all([req1, req2]);

    expect(convertPptxMock).toHaveBeenCalledTimes(1);
    expect(res1.pdfFile.path).toBe("Shared.pptx.pdf");
    expect(res2.pdfFile.path).toBe("Shared.pptx.pdf");
    expect(p1).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(p2).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(env.activityLog.getEvents().filter((e) => e.type === "pptx_converted")).toHaveLength(1);
  });

  it("respects iCloud or Sync PDFs arriving during conversion", async () => {
    const env = createMockVaultEnv();
    const pptx1 = makeFakePptx("SyncIdentical");
    const src1 = env.seed("SyncSame.pptx", pptx1);
    convertPptxMock.mockImplementationOnce(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => {
        const bytes = makePdfWithComment(comment, "identical");
        env.seed("SyncSame.pptx.pdf", bytes);
        return { pdf: bytes, slides: 1, warnings: [] };
      },
    );
    const sameRes = await openConvertedDeck(env.app, src1);
    expect(sameRes.converted).toBe(false);
    expect(env.writes).toHaveLength(0);

    const pptx2 = makeFakePptx("SyncForeign");
    const src2 = env.seed("SyncForeign.pptx", pptx2);
    const foreignBytes = makePdfWithComment(null, "foreign-sync");
    convertPptxMock.mockImplementationOnce(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => {
        env.seed("SyncForeign.pptx.pdf", foreignBytes);
        return { pdf: makePdfWithComment(comment, "ours"), slides: 1, warnings: [] };
      },
    );
    const foreignRes = await openConvertedDeck(env.app, src2);
    expect(foreignRes.converted).toBe(false);
    expect(new Uint8Array(await env.adapter.readBinary("SyncForeign.pptx.pdf"))).toEqual(foreignBytes);

    const pptx3 = makeFakePptx("SyncStaleOurs");
    const src3 = env.seed("SyncStale.pptx", pptx3);
    const olderHash = "0".repeat(64);
    convertPptxMock.mockImplementationOnce(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => {
        env.seed("SyncStale.pptx.pdf", makePdfWithComment(formatSlideInkSourceComment(olderHash), "old"));
        return { pdf: makePdfWithComment(comment, "fresh"), slides: 1, warnings: [] };
      },
    );
    const staleRes = await openConvertedDeck(env.app, src3);
    expect(staleRes.converted).toBe(true);
    expect(strFromU8(new Uint8Array(await env.adapter.readBinary("SyncStale.pptx.pdf")))).toContain("fresh");
  });

  it("reports password-protected and damaged files with error codes and no file names in logs", async () => {
    const env = createMockVaultEnv();
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Uint8Array(40)]);
    const locked = env.seed("TopSecret.pptx", ole2);
    await expect(
      openConvertedDeck(env.app, locked, undefined, { activityLog: env.activityLog }),
    ).rejects.toMatchObject({ name: "ConvertSourceError", code: "password" });

    const broken = env.seed("BrokenDeck.pptx", new TextEncoder().encode("short"));
    await expect(
      openConvertedDeck(env.app, broken, undefined, { activityLog: env.activityLog }),
    ).rejects.toMatchObject({ name: "ConvertSourceError", code: "damaged" });

    const events = env.activityLog.getEvents().filter((e) => e.type === "pptx_converted");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ ok: false, errorCode: "password" });
    expect(events[1]).toMatchObject({ ok: false, errorCode: "damaged" });
    expect(JSON.stringify(events)).not.toMatch(/TopSecret|BrokenDeck/);
    expect(new ConvertSourceError("damaged", "msg").code).toBe("damaged");
  });

  it("resolves .pptx and .pptx.pdf sources and inspects ownership and ink", async () => {
    const env = createMockVaultEnv();
    const pptxBytes = makeFakePptx("Inspect");
    const source = env.seed("Deck.pptx", pptxBytes);
    const hash = await computePdfSha256Hex(pptxBytes);
    const pdfBytes = makePdfWithComment(formatSlideInkSourceComment(hash), "clean");
    const pdfFile = env.seed("Deck.pptx.pdf", pdfBytes);

    expect(resolvePptxSourceFile(env.app, source)?.path).toBe("Deck.pptx");
    expect(resolvePptxSourceFile(env.app, pdfFile)?.path).toBe("Deck.pptx");
    expect(resolvePptxSourceFile(env.app, env.seed("Other.pdf", makePdfWithComment(null)))).toBeNull();

    const cleanInfo = await inspectExistingConvertedPdf(env.app, source, env.storage, env.saveCoordinator);
    expect(cleanInfo).toMatchObject({ madeByBuiltIn: true, hasInk: false });

    const deckId = await computeDeckId(pdfBytes);
    await env.storage.saveSlideInk(deckId, "Deck.pptx.pdf", makeSlideInk(1, [makeStroke({ id: "s1" })]));
    const inkedInfo = await inspectExistingConvertedPdf(env.app, source, env.storage, env.saveCoordinator);
    expect(inkedInfo).toMatchObject({ madeByBuiltIn: true, hasInk: true });
  });

  it("moves a Slide Ink PDF on rename only when owned and target does not exist", async () => {
    const env = createMockVaultEnv();
    const renamed: Array<[string, string]> = [];
    (env.app as unknown as Record<string, unknown>).fileManager = {
      renameFile: async (f: TFile, nextPath: string) => {
        renamed.push([f.path, nextPath]);
        const bytes = new Uint8Array(await env.adapter.readBinary(f.path));
        env.files.delete(f.path);
        await env.adapter.remove(f.path);
        env.seed(nextPath, bytes);
      },
    };

    const pptxBytes = makeFakePptx("Movable");
    const hash = await computePdfSha256Hex(pptxBytes);
    const ownedPdf = makePdfWithComment(formatSlideInkSourceComment(hash), "owned");
    env.seed("Old.pptx.pdf", ownedPdf);
    const deckId = await computeDeckId(ownedPdf);
    await env.storage.writeDeckMeta(deckId, "Old.pptx.pdf", "Old.pptx");
    const movedSource = env.seed("Sub/New.pptx", pptxBytes);

    expect(await moveConvertedPdfOnRename(env.app, movedSource, "Old.pptx", env.storage)).toBe(true);
    expect(renamed).toEqual([["Old.pptx.pdf", "Sub/New.pptx.pdf"]]);
    expect((await env.storage.readDeckMeta(deckId))?.deckPath).toBe("Sub/New.pptx.pdf");

    env.seed("ForeignOld.pptx.pdf", makePdfWithComment(null, "foreign"));
    const foreignMoved = env.seed("ForeignNew.pptx", pptxBytes);
    expect(await moveConvertedPdfOnRename(env.app, foreignMoved, "ForeignOld.pptx", env.storage)).toBe(false);

    env.seed("ClashOld.pptx.pdf", ownedPdf);
    env.seed("ClashNew.pptx.pdf", makePdfWithComment(null, "existing-target"));
    const clashMoved = env.seed("ClashNew.pptx", pptxBytes);
    expect(await moveConvertedPdfOnRename(env.app, clashMoved, "ClashOld.pptx", env.storage)).toBe(false);
  });
});

describe("openConvertedDeck keeps files safe", () => {
  const makeEnv = (convertedTag = "fresh") => {
    const env = createMockVaultEnv();
    convertPptxMock.mockImplementation(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => ({
        pdf: makePdfWithComment(comment, convertedTag),
        slides: 1,
        warnings: [],
      }),
    );
    (env.app as unknown as Record<string, unknown>).fileManager = {
      renameFile: async (f: TFile, nextPath: string) => moveInVault(env, f, nextPath),
    };
    const options = {
      pdfInkCoordinator: env.pdfInkCoordinator,
      storage: env.storage,
      saveCoordinator: env.saveCoordinator,
      activityLog: env.activityLog,
    };
    const disk = async (p: string) => new Uint8Array(await env.adapter.readBinary(p));
    return { ...env, options, disk };
  };

  function moveInVault(env: ReturnType<typeof createMockVaultEnv>, file: TFile, nextPath: string): void {
    const bytes = env.adapter.binaries.get(file.path)!;
    env.files.delete(file.path);
    env.adapter.removeBinary(file.path);
    file.path = nextPath;
    file.name = nextPath.split("/").pop()!;
    env.files.set(nextPath, file);
    env.adapter.seedBinary(nextPath, bytes, file.stat.mtime);
  }

  async function stamped(pptx: Uint8Array, tag: string): Promise<Uint8Array> {
    return makePdfWithComment(formatSlideInkSourceComment(await computePdfSha256Hex(pptx)), tag);
  }

  it("converts again when the PDF from an interrupted write is cut off or empty", async () => {
    const env = makeEnv();
    const pptx = makeFakePptx("Cut");
    const source = env.seed("Cut.pptx", pptx);
    const whole = await stamped(pptx, "fresh");
    for (const length of [whole.byteLength - 40, 120, 0]) {
      env.seed("Cut.pptx.pdf", whole.slice(0, length));
      const result = await openConvertedDeck(env.app, source, undefined, env.options);
      expect(result.converted).toBe(true);
      expect(await env.disk("Cut.pptx.pdf")).toEqual(whole);
    }
  });

  it("reports a full disk instead of opening the partial PDF it left behind", async () => {
    const env = makeEnv();
    const source = env.seed("Full.pptx", makeFakePptx("Full"));
    const noSpace = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    env.app.vault.createBinary = async (p: string, data: ArrayBuffer) => {
      env.seed(p, new Uint8Array(data).slice(0, 100));
      throw noSpace();
    };
    env.adapter.onBeforeWriteBinary = () => {
      throw noSpace();
    };
    const coordinatorFails = vi
      .spyOn(env.pdfInkCoordinator, "replaceConvertedPdf")
      .mockResolvedValue({ status: "failed", error: noSpace() });
    await expect(openConvertedDeck(env.app, source, undefined, env.options)).rejects.toMatchObject({
      code: "write_failed",
    });
    coordinatorFails.mockRestore();
    const retry = await openConvertedDeck(env.app, source, undefined, env.options);
    expect(retry.converted).toBe(true);
    expect(strFromU8(await env.disk("Full.pptx.pdf"))).toContain("%%EOF");
  });

  it("writes beside the new name when the source is renamed while converting", async () => {
    const env = makeEnv();
    const source = env.seed("Before.pptx", makeFakePptx("Rename"));
    convertPptxMock.mockImplementationOnce(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => {
        moveInVault(env, source, "Folder/After.pptx");
        return { pdf: makePdfWithComment(comment, "renamed"), slides: 1, warnings: [] };
      },
    );
    const result = await openConvertedDeck(env.app, source, undefined, env.options);
    expect(result.pdfFile.path).toBe("Folder/After.pptx.pdf");
    expect(env.files.has("Before.pptx.pdf")).toBe(false);
  });

  it("moves the earlier PDF along when the source is renamed while converting again", async () => {
    const env = makeEnv();
    const oldPdf = await stamped(makeFakePptx("V1"), "old");
    env.seed("Before.pptx.pdf", oldPdf);
    const oldDeckId = await computeDeckId(oldPdf);
    await env.storage.saveSlideInk(
      oldDeckId,
      "Before.pptx.pdf",
      makeSlideInk(1, [makeStroke({ id: "s1" })]),
      "Before.pptx",
    );
    const source = env.seed("Before.pptx", makeFakePptx("V2"));
    let eventMove: Promise<boolean> | null = null;
    convertPptxMock.mockImplementationOnce(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => {
        moveInVault(env, source, "After.pptx");
        eventMove = moveConvertedPdfOnRename(env.app, source, "Before.pptx", env.storage);
        return { pdf: makePdfWithComment(comment, "v2"), slides: 1, warnings: [] };
      },
    );
    const result = await openConvertedDeck(env.app, source, undefined, env.options);
    await eventMove;
    expect(result.pdfFile.path).toBe("After.pptx.pdf");
    expect(env.files.has("Before.pptx.pdf")).toBe(false);
    const resolution = await env.storage.resolveDeck(
      "After.pptx.pdf",
      await env.disk("After.pptx.pdf"),
      "After.pptx",
    );
    expect(resolution).toMatchObject({ matchedBy: "path", previousDeckId: oldDeckId });
  });

  it("keeps a copy of the earlier PDF when another app added notes to it", async () => {
    const env = makeEnv();
    const oldPdf = await stamped(makeFakePptx("V1"), "old");
    const markedUp = new Uint8Array([
      ...oldPdf,
      ...strToU8(`9 0 obj\n<< /Subtype /Highlight >>\nendobj\nxref\n0 0\ntrailer\n<< /Size 10 /Prev 9 >>\nstartxref\n${oldPdf.byteLength + 41}\n%%EOF\n`),
    ]);
    env.seed("Notes.pptx.pdf", markedUp);
    env.seed("Notes.pptx (earlier copy).pdf", strToU8("taken"));
    const source = env.seed("Notes.pptx", makeFakePptx("V2"));
    const result = await openConvertedDeck(env.app, source, undefined, env.options);
    expect(result.converted).toBe(true);
    expect(result.keptCopyPath).toBe("Notes.pptx (earlier copy 2).pdf");
    expect(await env.disk("Notes.pptx (earlier copy 2).pdf")).toEqual(markedUp);
    expect(strFromU8(await env.disk("Notes.pptx.pdf"))).toContain("fresh");
  });

  it("keeps a copy when the PDF has ink that is missing from the Slide Ink folder", async () => {
    const env = makeEnv();
    const clean = await stamped(makeFakePptx("V1"), "old");
    const deckId = await computeDeckId(clean);
    const inked = writeDeckRecord(new Uint8Array([...clean, ...strToU8("%ink\n%%EOF\n")]), {
      id: deckId,
      original: clean.byteLength,
      ink: "f00d",
    });
    env.seed("Ink.pptx.pdf", inked);
    const source = env.seed("Ink.pptx", makeFakePptx("V2"));
    const lost = await openConvertedDeck(env.app, source, undefined, env.options);
    expect(await env.disk(lost.keptCopyPath!)).toEqual(inked);

    env.seed("Ink.pptx.pdf", inked);
    await env.storage.saveSlideInk(deckId, "Ink.pptx.pdf", makeSlideInk(1, [makeStroke({ id: "s1" })]));
    const stored = await openConvertedDeck(env.app, source, undefined, env.options);
    expect(stored.converted).toBe(true);
    expect(stored.keptCopyPath).toBeUndefined();
  });

  it("leaves the earlier PDF alone when the copy cannot be saved", async () => {
    const env = makeEnv();
    const oldPdf = await stamped(makeFakePptx("V1"), "old");
    const markedUp = new Uint8Array([...oldPdf, ...oldPdf]);
    env.seed("Keep.pptx.pdf", markedUp);
    const source = env.seed("Keep.pptx", makeFakePptx("V2"));
    env.app.vault.createBinary = async () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    await expect(openConvertedDeck(env.app, source, undefined, env.options)).rejects.toMatchObject({
      code: "write_failed",
    });
    expect(await env.disk("Keep.pptx.pdf")).toEqual(markedUp);
  });

  it("refuses a deck without visible slides instead of writing an empty PDF", async () => {
    const env = makeEnv();
    const source = env.seed("Hidden.pptx", makeFakePptx("Hidden"));
    convertPptxMock.mockImplementationOnce(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => ({
        pdf: makePdfWithComment(comment),
        slides: 0,
        warnings: [],
      }),
    );
    await expect(openConvertedDeck(env.app, source, undefined, env.options)).rejects.toThrow(
      '"Hidden.pptx" has no visible slides.',
    );
    expect(env.files.has("Hidden.pptx.pdf")).toBe(false);
  });

  it("names the older format when a .ppt file was renamed to .pptx", async () => {
    const env = makeEnv();
    const ole2 = (stream: string) =>
      new Uint8Array([
        0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
        ...new Uint8Array(600),
        ...Array.from(stream).flatMap((c) => [c.charCodeAt(0), 0]),
        ...new Uint8Array(40),
      ]);
    const old = env.seed("Old.pptx", ole2("PowerPoint Document"));
    await expect(openConvertedDeck(env.app, old, undefined, env.options)).rejects.toMatchObject({
      code: "convert_failed",
      message: expect.stringContaining("older PowerPoint format") as string,
    });
    const locked = env.seed("Locked.pptx", ole2("EncryptedPackage"));
    await expect(openConvertedDeck(env.app, locked, undefined, env.options)).rejects.toMatchObject({
      code: "password",
    });
  });

  it("uses a PDF that a sync client put on disk before Obsidian listed it", async () => {
    const env = makeEnv();
    const pptx = makeFakePptx("Late");
    const source = env.seed("Late.pptx", pptx);
    const synced = await stamped(pptx, "fresh");
    env.app.vault.createBinary = async () => {
      env.adapter.seedBinary("Late.pptx.pdf", synced);
      setTimeout(() => env.seed("Late.pptx.pdf", synced), 60);
      throw new Error("File already exists.");
    };
    const result = await openConvertedDeck(env.app, source, undefined, env.options);
    expect(result.converted).toBe(false);
    expect(result.pdfFile.path).toBe("Late.pptx.pdf");
  });

  it("runs forced conversions of one file one after another", async () => {
    const env = makeEnv();
    const source = env.seed("Queue.pptx", makeFakePptx("Queue"));
    let running = 0;
    let most = 0;
    convertPptxMock.mockImplementation(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return { pdf: makePdfWithComment(comment), slides: 1, warnings: [] };
      },
    );
    const force = { ...env.options, force: true };
    await Promise.all([
      openConvertedDeck(env.app, source, undefined, env.options),
      openConvertedDeck(env.app, source, undefined, force),
      openConvertedDeck(env.app, source, undefined, force),
    ]);
    expect(most).toBe(1);
  });
});
