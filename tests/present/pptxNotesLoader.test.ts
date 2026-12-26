import { describe, expect, it, vi } from "vitest";
import { computePdfSha256Hex } from "../../src/deck/id";
import { toArrayBuffer } from "../../src/deck/newDeck";
import { installXmldom, makePptx } from "../helpers/pptxFixture";

vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

import { TFile } from "obsidian";
import { loadVaultPptxSpeakerNotes } from "../../src/present/pptxNotesLoader";

installXmldom(false);

describe("loadVaultPptxSpeakerNotes", () => {
  it("loads notes for an unchanged .pptx and returns null for changed sources or non-pptx formats", async () => {
    const { bytes: pptxBytes } = makePptx({ slides: [{ notes: "Vault note 1" }] });
    const hash = await computePdfSha256Hex(pptxBytes);
    const FileCtor = TFile as unknown as new (p: string, ext: string, mtime: number, size: number) => TFile;

    const runCase = async (opts: {
      pdfPath: string;
      sourcePath?: string;
      sourceExt?: string;
      sourceMtime?: number;
      deckMeta?: { sourcePath?: string; sourceHash?: string; originalPdfMtimeMs?: number } | null;
    }) => {
      const pdfFile = new FileCtor(opts.pdfPath, "pdf", 2000, 100);
      const files = new Map<string, TFile>([[opts.pdfPath, pdfFile]]);
      const readCalls: string[] = [];
      if (opts.sourcePath) {
        files.set(
          opts.sourcePath,
          new FileCtor(opts.sourcePath, opts.sourceExt ?? "pptx", opts.sourceMtime ?? 1000, pptxBytes.byteLength),
        );
      }
      const app = {
        vault: {
          getAbstractFileByPath: (p: string) => files.get(p) ?? null,
          readBinary: async (file: { path: string }) => {
            readCalls.push(file.path);
            return toArrayBuffer(pptxBytes);
          },
          adapter: {
            exists: async () => Boolean(opts.deckMeta),
            read: async () => JSON.stringify(opts.deckMeta ?? {}),
          },
        },
      };
      const storage = {
        deckMetaPath: (id: string) => `Slide Ink/${id}/deck.json`,
        readDeckMeta: async () => opts.deckMeta ?? null,
      };
      const notes = await loadVaultPptxSpeakerNotes({
        app: app as never,
        storage: storage as never,
        deckId: "abcd1234abcd1234",
        deckFile: pdfFile,
        sourceFilePath: opts.sourcePath,
        slideCount: 1,
      });
      return { notes, readCalls };
    };

    const unchanged = await runCase({
      pdfPath: "Talk.pptx.pdf",
      sourcePath: "Talk.pptx",
      deckMeta: { sourcePath: "Talk.pptx", sourceHash: hash, originalPdfMtimeMs: 2000 },
    });
    expect(unchanged.notes?.get(1)).toBe("Vault note 1");
    expect(unchanged.readCalls).toEqual(["Talk.pptx"]);

    const changedByMtime = await runCase({
      pdfPath: "Talk.pptx.pdf",
      sourcePath: "Talk.pptx",
      sourceMtime: 3000,
      deckMeta: null,
    });
    expect(changedByMtime).toEqual({ notes: null, readCalls: [] });

    const changedByHash = await runCase({
      pdfPath: "Talk.pptx.pdf",
      sourcePath: "Talk.pptx",
      deckMeta: { sourcePath: "Talk.pptx", sourceHash: "0".repeat(64), originalPdfMtimeMs: 2000 },
    });
    expect(changedByHash.notes).toBeNull();

    for (const ext of ["ppt", "odp", "key"]) {
      const nonPptx = await runCase({ pdfPath: `Talk.${ext}.pdf`, sourcePath: `Talk.${ext}`, sourceExt: ext });
      expect(nonPptx).toEqual({ notes: null, readCalls: [] });
    }
    expect((await runCase({ pdfPath: "Plain.pdf" })).notes).toBeNull();
  });
});
