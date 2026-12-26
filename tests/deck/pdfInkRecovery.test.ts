import { PDFDocument } from "pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";
import type { SlideInk } from "../../src/contracts";
import { readDeckRecord } from "../../src/deck/deckRecord";
import { computeDeckId, computePdfSha256Hex } from "../../src/deck/id";
import { createEmptyDeckPages, insertPage, setPageRemoved } from "../../src/deck/pages";
import { writeInkToPdfBytes } from "../../src/deck/pdfInk";
import { readPhysicalPageKeys } from "../../src/deck/pdfPages";
import {
  PdfInkCoordinator,
  STALE_UNWRITTEN_INK_MS,
  isTemporarySyncOutcome,
  shouldWritePdfInkForSession,
} from "../../src/deck/pdfInkCoordinator";
import {
  MemoryPdfWriteJournalStore,
  SharedMemoryJournalOrigin,
  bytesEqual,
  getOrCreateVaultJournalId,
  recoverPendingPdfWrite,
  safeJournaledPdfWrite,
  type PdfWriteJournalStore,
} from "../../src/deck/pdfInkRecovery";
import { InkSaveCoordinator } from "../../src/deck/saveCoordinator";
import { InkStorage } from "../../src/deck/storage";
import { DEFAULT_SETTINGS, type SlideInkSettings } from "../../src/deck/types";
import { inkModule } from "../../src/view/inkModule";
import { makeLineStroke, makePdf as buildPdf, makeSlideInk } from "../helpers/builders";
import { MemoryLocalStorage, MemoryStorageAdapter } from "../helpers/memoryAdapter";
import { ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);

class TestVault extends MemoryStorageAdapter {
  constructor() {
    super();
    this.clock = 10_000;
    this.clockStep = 100;
  }
}

const makeMemoryLocalStorage = () => new MemoryLocalStorage();

const makeInk = (slide: number, ids: string[]): SlideInk =>
  makeSlideInk(
    slide,
    ids.map((id) => makeLineStroke(id, 30, 30, 220, 120, { color: "#dc2626", width: 4 })),
    { size: { width: 720, height: 450 } },
  );

const makePdf = (pages = 1, blobBytes = 0): Promise<Uint8Array> =>
  buildPdf(
    Array.from({ length: pages }, () => ({ width: 720, height: 450 })),
    { blobBytes },
  );

describe("pdfInkRecovery and PdfInkCoordinator", () => {
  it("scopes the journal per vault so starting vault B never deletes or overwrites vault A's Deck.pdf", async () => {
    const sharedOrigin = new SharedMemoryJournalOrigin();
    const lsA = makeMemoryLocalStorage();
    const lsB = makeMemoryLocalStorage();
    const idA = getOrCreateVaultJournalId(lsA);
    const idB = getOrCreateVaultJournalId(lsB);
    expect(idA).not.toBe(idB);
    expect(getOrCreateVaultJournalId(lsA)).toBe(idA);

    const journalA = sharedOrigin.forVault(idA);
    const journalB = sharedOrigin.forVault(idB);

    const origA = await makePdf(1);
    const origB = await makePdf(2);
    const writtenA = await writeInkToPdfBytes(
      origA,
      new Map([[1, makeInk(1, ["000000001-va001"])]]),
      inkModule.strokeOutline,
    );
    expect(writtenA.status).toBe("written");
    if (writtenA.status !== "written") return;

    const vaultA = new TestVault();
    vaultA.seedBinary("Deck.pdf", origA, 5000);
    vaultA.cutNextWriteAt = 200;
    await safeJournaledPdfWrite({
      journal: journalA,
      vault: vaultA,
      pdfPath: "Deck.pdf",
      newBytes: writtenA.bytes,
      baseHash: await computePdfSha256Hex(origA),
      originalLength: origA.byteLength,
      originalHash: await computePdfSha256Hex(origA),
      baseMtimeMs: 5000,
    });
    expect(await journalA.get("Deck.pdf")).not.toBeNull();

    const vaultB = new TestVault();
    vaultB.seedBinary("Deck.pdf", origB, 4000);
    const storageB = new InkStorage({ adapter: vaultB });
    const coordB = new PdfInkCoordinator({
      vault: vaultB,
      journal: journalB,
      storage: storageB,
      saveCoordinator: new InkSaveCoordinator({ storage: storageB }),
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      updateSettings: async () => {},
    });
    const resB = await coordB.recoverAll();
    expect(resB).toEqual([]);
    expect(bytesEqual(vaultB.binaries.get("Deck.pdf")!, origB)).toBe(true);
    expect(await journalA.get("Deck.pdf")).not.toBeNull();

    vaultA.cutNextWriteAt = null;
    const storageA = new InkStorage({ adapter: vaultA });
    const coordA = new PdfInkCoordinator({
      vault: vaultA,
      journal: journalA,
      storage: storageA,
      saveCoordinator: new InkSaveCoordinator({ storage: storageA }),
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      updateSettings: async () => {},
    });
    const resA = await coordA.recoverAll();
    expect(resA[0]?.outcome.status).toBe("restored");
    expect(bytesEqual(vaultA.binaries.get("Deck.pdf")!, writtenA.bytes)).toBe(true);
    expect(coordA.isOwnWriteStat("Deck.pdf", await vaultA.stat("Deck.pdf"))).toBe(true);
  });

  it("recovers cleanly when a binary write is cut at any byte offset including inside the original part", async () => {
    const original = await makePdf(1);
    const originalHash = await computePdfSha256Hex(original);
    const written = await writeInkToPdfBytes(
      original,
      new Map([[1, makeInk(1, ["000000001-cut00001"])]]),
      inkModule.strokeOutline,
    );
    expect(written.status).toBe("written");
    if (written.status !== "written") return;

    const cutPoints = [
      0,
      10,
      Math.floor(original.byteLength / 2),
      original.byteLength - 5,
      original.byteLength,
      original.byteLength + 40,
      written.bytes.byteLength - 12,
    ];

    for (const cutAt of cutPoints) {
      const vault = new TestVault();
      const journal = new MemoryPdfWriteJournalStore();
      vault.seedBinary("Deck.pdf", original, 5000);
      vault.cutNextWriteAt = cutAt;

      const writeRes = await safeJournaledPdfWrite({
        journal,
        vault,
        pdfPath: "Deck.pdf",
        newBytes: written.bytes,
        baseHash: originalHash,
        originalLength: original.byteLength,
        originalHash,
        baseMtimeMs: 5000,
        now: () => 6000,
      });
      expect(writeRes.ok, `cutAt=${cutAt}`).toBe(false);
      expect(vault.binaries.get("Deck.pdf")!.byteLength, `cutAt=${cutAt}`).toBe(cutAt);

      vault.cutNextWriteAt = null;
      const recovered = await recoverPendingPdfWrite({
        journal,
        vault,
        pdfPath: "Deck.pdf",
      });
      expect(recovered.status, `cutAt=${cutAt}`).toBe("restored");
      expect(bytesEqual(vault.binaries.get("Deck.pdf")!, written.bytes), `cutAt=${cutAt}`).toBe(true);
      expect(await journal.get("Deck.pdf"), `cutAt=${cutAt}`).toBeNull();
    }
  });

  it("never overwrites a valid file that does not match baseHash (even shorter with older mtime) and leaves unrecognized corrupt files with backup kept and one notice", async () => {
    const orig = await makePdf(2);
    const otherValidShorterOlder = await makePdf(1);
    expect(otherValidShorterOlder.byteLength).toBeLessThan(orig.byteLength);

    const written = await writeInkToPdfBytes(
      orig,
      new Map([[1, makeInk(1, ["000000001-bhash1"])]]),
      inkModule.strokeOutline,
    );
    expect(written.status).toBe("written");
    if (written.status !== "written") return;

    const vault1 = new TestVault();
    const journal1 = new MemoryPdfWriteJournalStore();
    await journal1.put({
      pdfPath: "Deck.pdf",
      bytes: written.bytes,
      expectedLength: written.bytes.byteLength,
      expectedHash: await computePdfSha256Hex(written.bytes),
      baseHash: await computePdfSha256Hex(orig),
      originalLength: orig.byteLength,
      originalHash: await computePdfSha256Hex(orig),
      baseMtimeMs: 5000,
      createdAt: 6000,
    });
    vault1.seedBinary("Deck.pdf", otherValidShorterOlder, 2000);
    const out1 = await recoverPendingPdfWrite({ journal: journal1, vault: vault1, pdfPath: "Deck.pdf" });
    expect(out1).toEqual({ status: "skipped-other-valid" });
    expect(bytesEqual(vault1.binaries.get("Deck.pdf")!, otherValidShorterOlder)).toBe(true);
    expect(await journal1.get("Deck.pdf")).toBeNull();

    const vault2 = new TestVault();
    const journal2 = new MemoryPdfWriteJournalStore();
    const garbage = new TextEncoder().encode("NOT-A-PDF-COMPLETELY-UNRELATED-CORRUPT-BYTES");
    vault2.seedBinary("Corrupt.pdf", garbage, 5500);
    await journal2.put({
      pdfPath: "Corrupt.pdf",
      bytes: written.bytes,
      expectedLength: written.bytes.byteLength,
      expectedHash: await computePdfSha256Hex(written.bytes),
      baseHash: await computePdfSha256Hex(orig),
      originalLength: orig.byteLength,
      originalHash: await computePdfSha256Hex(orig),
      baseMtimeMs: 5000,
      createdAt: 6000,
    });
    const notices: string[] = [];
    const storage2 = new InkStorage({ adapter: vault2 });
    const coord2 = new PdfInkCoordinator({
      vault: vault2,
      journal: journal2,
      storage: storage2,
      saveCoordinator: new InkSaveCoordinator({ storage: storage2 }),
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      updateSettings: async () => {},
      notify: (m) => notices.push(m),
    });

    const rec1 = await coord2.recoverPath("Corrupt.pdf");
    const rec2 = await coord2.recoverPath("Corrupt.pdf");
    expect(rec1).toEqual({ status: "unrecognized-invalid" });
    expect(rec2).toEqual({ status: "unrecognized-invalid" });
    expect(bytesEqual(vault2.binaries.get("Corrupt.pdf")!, garbage)).toBe(true);
    expect(await journal2.get("Corrupt.pdf")).not.toBeNull();
    expect(notices.length).toBe(1);
  });

  it("checks file size and mtime before write, retries at most twice, keeps backup when read-only follows damage, and never writes when backup fails", async () => {
    const orig = await makePdf(1);
    const deckId = await computeDeckId(orig);

    const vault = new TestVault();
    const journal = new MemoryPdfWriteJournalStore();
    vault.seedBinary("Race.pdf", orig, 5000);
    const storage = new InkStorage({ adapter: vault });
    const saveCoord = new InkSaveCoordinator({ storage });
    await storage.saveSlideInk(deckId, "Race.pdf", makeInk(1, ["000000001-race1"]));

    let statCalls = 0;
    const origStat = vault.stat.bind(vault);
    vault.stat = async (p: string) => {
      if (p === "Race.pdf") {
        statCalls++;
        if (statCalls >= 2) {
          vault.mtimes.set("Race.pdf", 5000 + statCalls * 10);
        }
      }
      return origStat(p);
    };

    const coord = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      updateSettings: async () => {},
    });
    const raceRes = await coord.syncDeckInkToPdf({
      pdfPath: "Race.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(raceRes).toEqual({ status: "skipped", reason: "changed-during-write" });
    expect(vault.writeBinaryCalls).toBe(0);

    const vaultRo = new TestVault();
    const journalRo = new MemoryPdfWriteJournalStore();
    vaultRo.seedBinary("DamagedThenRo.pdf", orig, 5000);
    const written = await writeInkToPdfBytes(
      orig,
      new Map([[1, makeInk(1, ["000000001-ro2"])]]),
      inkModule.strokeOutline,
    );
    expect(written.status).toBe("written");
    if (written.status !== "written") return;

    vaultRo.onBeforeWriteBinary = (_p, callNum) => {
      if (callNum === 1) {
        vaultRo.cutNextWriteAt = 50;
      } else {
        vaultRo.cutNextWriteAt = null;
        vaultRo.readOnlyPaths.add("DamagedThenRo.pdf");
      }
    };
    const roDamagedRes = await safeJournaledPdfWrite({
      journal: journalRo,
      vault: vaultRo,
      pdfPath: "DamagedThenRo.pdf",
      newBytes: written.bytes,
      baseHash: await computePdfSha256Hex(orig),
      originalLength: orig.byteLength,
      originalHash: await computePdfSha256Hex(orig),
      baseMtimeMs: 5000,
    });
    expect(roDamagedRes.ok).toBe(false);
    expect(await journalRo.get("DamagedThenRo.pdf")).not.toBeNull();

    const failingJournal: PdfWriteJournalStore = {
      put: async () => {
        throw new Error("QuotaExceededError");
      },
      get: async () => null,
      getAll: async () => [],
      delete: async () => {},
    };
    const vaultNoBackup = new TestVault();
    vaultNoBackup.seedBinary("NoBackup.pdf", orig, 5000);
    const storageNb = new InkStorage({ adapter: vaultNoBackup });
    await storageNb.saveSlideInk(deckId, "NoBackup.pdf", makeInk(1, ["000000001-nb1"]));
    const coordNb = new PdfInkCoordinator({
      vault: vaultNoBackup,
      journal: failingJournal,
      storage: storageNb,
      saveCoordinator: new InkSaveCoordinator({ storage: storageNb }),
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      updateSettings: async () => {},
    });
    const nbRes = await coordNb.scheduleSync({
      pdfPath: "NoBackup.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(nbRes.status).toBe("failed");
    expect(vaultNoBackup.writeBinaryCalls).toBe(0);
    expect(bytesEqual(vaultNoBackup.binaries.get("NoBackup.pdf")!, orig)).toBe(true);
  });

  it("applies multi-device write policy, 10 MB idle gate, presenter busy guard, remove freshness check, and large PDF confirmation", async () => {
    const now = 1_000_000;
    expect(
      shouldWritePdfInkForSession({
        hadLocalInkChange: true,
        newestInkMtimeMs: null,
        pdfMtimeMs: now,
        nowMs: now,
      }),
    ).toBe(true);
    expect(
      shouldWritePdfInkForSession({
        hadLocalInkChange: false,
        newestInkMtimeMs: now - 10_000,
        pdfMtimeMs: now - 20_000,
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      shouldWritePdfInkForSession({
        hadLocalInkChange: false,
        newestInkMtimeMs: now - STALE_UNWRITTEN_INK_MS - 1,
        pdfMtimeMs: now - STALE_UNWRITTEN_INK_MS - 10_000,
        nowMs: now,
      }),
    ).toBe(true);
    expect(
      shouldWritePdfInkForSession({
        hadLocalInkChange: false,
        newestInkMtimeMs: now - STALE_UNWRITTEN_INK_MS - 10_000,
        pdfMtimeMs: now - 1_000,
        nowMs: now,
      }),
    ).toBe(false);

    expect(isTemporarySyncOutcome({ status: "skipped", reason: "busy" })).toBe(true);
    expect(isTemporarySyncOutcome({ status: "skipped", reason: "changed-during-write" })).toBe(true);
    expect(isTemporarySyncOutcome({ status: "skipped", reason: "idle-large-file" })).toBe(true);
    expect(isTemporarySyncOutcome({ status: "failed", error: new Error("x") })).toBe(true);
    expect(isTemporarySyncOutcome({ status: "written", slides: 1, strokes: 1, inkHash: "abc" })).toBe(false);
    expect(isTemporarySyncOutcome({ status: "skipped", reason: "unchanged" })).toBe(false);

    const bigBytes = await makePdf(1, 60_000);
    const bigId = await computeDeckId(bigBytes);
    const vault = new TestVault();
    const journal = new MemoryPdfWriteJournalStore();
    let fakeNow = 2_000_000;
    vault.clock = 1_990_000;
    vault.seedBinary("Deck.pdf", bigBytes, 1_900_000);
    const storage = new InkStorage({ adapter: vault, now: () => fakeNow });
    const saveCoord = new InkSaveCoordinator({ storage });
    let settings: SlideInkSettings = {
      ...DEFAULT_SETTINGS,
      pdfInkOptOutDecks: [],
      largePdfApprovedDecks: [],
    };
    let presenting = true;
    let confirmCalls = 0;

    const coord = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
      confirmLargePdf: async () => {
        confirmCalls++;
        return true;
      },
      now: () => fakeNow,
      idleMaxBytes: 40_000,
      largeThresholdBytes: 50_000,
    });
    const releasePresenter = coord.addBusyGuard(() => presenting);

    await storage.saveSlideInk(bigId, "Deck.pdf", makeInk(1, ["000000001-pol1"]));

    expect(
      await coord.syncDeckInkToPdf({
        pdfPath: "Deck.pdf",
        deckId: bigId,
        hadLocalInkChange: true,
        trigger: "close",
      }),
    ).toEqual({ status: "skipped", reason: "busy" });

    let closeOutcome: unknown = null;
    const closeSync = coord
      .scheduleSync({
        pdfPath: "Deck.pdf",
        deckId: bigId,
        hadLocalInkChange: false,
        trigger: "close",
      })
      .then((outcome) => {
        closeOutcome = outcome;
      });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(closeOutcome).toBeNull();

    presenting = false;
    releasePresenter();
    await closeSync;
    expect(closeOutcome).toEqual({ status: "skipped", reason: "no-local-change" });

    expect(
      await coord.syncDeckInkToPdf({
        pdfPath: "Deck.pdf",
        deckId: bigId,
        hadLocalInkChange: true,
        trigger: "idle",
      }),
    ).toEqual({ status: "skipped", reason: "idle-large-file" });

    expect(
      await coord.syncDeckInkToPdf({
        pdfPath: "Deck.pdf",
        deckId: bigId,
        hadLocalInkChange: false,
        trigger: "close",
      }),
    ).toEqual({ status: "skipped", reason: "no-local-change" });

    fakeNow += STALE_UNWRITTEN_INK_MS + 60_000;
    const staleWrite = await coord.syncDeckInkToPdf({
      pdfPath: "Deck.pdf",
      deckId: bigId,
      hadLocalInkChange: false,
      trigger: "close",
    });
    expect(staleWrite.status).toBe("written");
    expect(confirmCalls).toBe(1);

    const removed = await coord.removeInkFromPdf({ pdfPath: "Deck.pdf", deckId: bigId });
    expect(removed).toEqual({ status: "removed", deckId: bigId });
    expect(bytesEqual(vault.binaries.get("Deck.pdf")!, bigBytes)).toBe(true);
  });

  it("writes inserted slides when ink writing is disabled or opted out, keeps slides on removeInkFromPdf, and applies the 5-minute rule to pages.json", async () => {
    const orig = await makePdf(2);
    const deckId = await computeDeckId(orig);
    const vault = new TestVault();
    const journal = new MemoryPdfWriteJournalStore();
    let fakeNow = 2_000_000;
    vault.clock = 1_990_000;
    vault.seedBinary("Slides.pdf", orig, 1_900_000);
    const storage = new InkStorage({ adapter: vault, now: () => fakeNow });
    const saveCoord = new InkSaveCoordinator({ storage });
    let settings: SlideInkSettings = {
      ...DEFAULT_SETTINGS,
      writeInkToPdf: false,
      pdfInkOptOutDecks: [],
    };

    const coord = new PdfInkCoordinator({
      vault,
      journal,
      storage,
      saveCoordinator: saveCoord,
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
      now: () => fakeNow,
    });

    await storage.saveSlideInk(deckId, "Slides.pdf", makeInk(1, ["000000001-ink1"]));
    expect(
      await coord.syncDeckInkToPdf({
        pdfPath: "Slides.pdf",
        deckId,
        hadLocalInkChange: true,
        trigger: "close",
      }),
    ).toEqual({ status: "skipped", reason: "disabled" });

    const ins = insertPage({ ...createEmptyDeckPages(), basePages: 2 }, [1, 2], {
      position: 2,
      width: 720,
      height: 450,
      style: "lined",
      nowMs: 1000,
    });
    await storage.saveDeckPages(deckId, "Slides.pdf", ins.file);

    expect(
      await coord.syncDeckInkToPdf({
        pdfPath: "Slides.pdf",
        deckId,
        hadLocalInkChange: false,
        trigger: "close",
      }),
    ).toEqual({ status: "skipped", reason: "no-local-change" });

    fakeNow += STALE_UNWRITTEN_INK_MS + 60_000;
    const slidesOnlyOutcome = await coord.syncDeckInkToPdf({
      pdfPath: "Slides.pdf",
      deckId,
      hadLocalInkChange: false,
      trigger: "close",
    });
    expect(slidesOnlyOutcome.status).toBe("written");
    const afterSlidesOnly = vault.binaries.get("Slides.pdf")!;
    const recSlidesOnly = readDeckRecord(afterSlidesOnly);
    expect(recSlidesOnly?.ink).toBeUndefined();
    expect(recSlidesOnly?.pages).toBeDefined();
    expect(recSlidesOnly?.original).toBe(orig.byteLength);
    expect(readPhysicalPageKeys(await PDFDocument.load(afterSlidesOnly))).toEqual([1, ins.key, 2]);

    settings = { ...DEFAULT_SETTINGS, writeInkToPdf: true, pdfInkOptOutDecks: [] };
    const bothOutcome = await coord.syncDeckInkToPdf({
      pdfPath: "Slides.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(bothOutcome.status).toBe("written");
    const afterBoth = vault.binaries.get("Slides.pdf")!;
    const recBoth = readDeckRecord(afterBoth);
    expect(recBoth?.ink).toBeDefined();
    expect(recBoth?.pages).toBe(recSlidesOnly?.pages);

    const removedInk = await coord.removeInkFromPdf({ pdfPath: "Slides.pdf", deckId });
    expect(removedInk).toEqual({ status: "removed", deckId });
    const afterRemoveInk = vault.binaries.get("Slides.pdf")!;
    expect(readDeckRecord(afterRemoveInk)?.ink).toBeUndefined();
    expect(readDeckRecord(afterRemoveInk)?.pages).toBe(recSlidesOnly?.pages);
    expect(readPhysicalPageKeys(await PDFDocument.load(afterRemoveInk))).toEqual([1, ins.key, 2]);
    expect(settings.pdfInkOptOutDecks).toContain(deckId);

    const ins2 = insertPage(ins.file, [1, ins.key, 2], {
      position: 4,
      width: 720,
      height: 450,
      style: "grid",
      nowMs: 2000,
    });
    await storage.saveDeckPages(deckId, "Slides.pdf", ins2.file);
    const optedOutInsert = await coord.syncDeckInkToPdf({
      pdfPath: "Slides.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(optedOutInsert.status).toBe("written");
    const afterOptedOut = vault.binaries.get("Slides.pdf")!;
    expect(readDeckRecord(afterOptedOut)?.ink).toBeUndefined();
    expect(readPhysicalPageKeys(await PDFDocument.load(afterOptedOut))).toEqual([
      1,
      ins.key,
      2,
      ins2.key,
    ]);

    const undoneAll = setPageRemoved(setPageRemoved(ins2.file, ins.key, true, 3000), ins2.key, true, 4000);
    await storage.saveDeckPages(deckId, "Slides.pdf", undoneAll);
    const undoOutcome = await coord.syncDeckInkToPdf({
      pdfPath: "Slides.pdf",
      deckId,
      hadLocalInkChange: true,
      trigger: "close",
    });
    expect(undoOutcome.status).toBe("removed");
    expect(bytesEqual(vault.binaries.get("Slides.pdf")!, orig)).toBe(true);
  });
});
