import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256File } from "../../helper/src/hash";
import {
  buildHelperPdf,
  createFakeLibreOffice,
  createHelperService,
  useTempDirs,
  writeLibreOfficeOutput,
} from "../helpers/helperService";

const makeTempDir = useTempDirs("slide-ink-helper-svc-");

describe("SlideConversionService queueing and skipping", () => {
  it("runs only one conversion at a time and deduplicates queued paths", async () => {
    const vault = await makeTempDir();
    for (const [f, c] of [
      ["A.pptx", "deck-a"],
      ["B.pptx", "deck-b"],
      ["C.odp", "deck-c"],
    ]) {
      await writeFile(path.join(vault, f!), c!);
    }

    const counter = { current: 0, maxConcurrent: 0, calls: 0 };
    const startedOrder: string[] = [];
    const { service } = createHelperService(vault, {
      execFile: createFakeLibreOffice({
        delayMs: 35,
        counter,
        onStart: (src) => startedOrder.push(path.basename(src)),
      }),
    });

    const results = await Promise.all([
      service.enqueue("A.pptx", "auto"),
      service.enqueue("B.pptx", "auto"),
      service.enqueue("B.pptx", "auto"),
      service.enqueue("C.odp", "auto"),
    ]);
    expect(results.map((r) => r.status)).toEqual(["converted", "converted", "converted", "converted"]);
    expect([counter.maxConcurrent, counter.calls]).toEqual([1, 3]);
    expect(startedOrder).toEqual(["A.pptx", "B.pptx", "C.odp"]);
  });

  it("skips when source hash is unchanged even after mtime update, and reconverts when content changes", async () => {
    const vault = await makeTempDir();
    const [deckPath, pdfPath] = [path.join(vault, "Deck.pptx"), path.join(vault, "Deck.pptx.pdf")];
    await writeFile(deckPath, "version-1-content");
    const { service, counter } = createHelperService(vault);

    const sourceHashBefore = await sha256File(deckPath);
    const sourceMtimeBefore = (await stat(deckPath)).mtimeMs;

    expect((await service.enqueue("Deck.pptx", "auto")).status).toBe("converted");
    expect(counter.calls).toBe(1);
    expect(await sha256File(deckPath)).toBe(sourceHashBefore);
    expect((await stat(deckPath)).mtimeMs).toBe(sourceMtimeBefore);

    const firstPdfBytes = await readFile(pdfPath);
    const future = new Date(Date.now() + 60_000);
    await utimes(deckPath, future, future);
    expect(await service.enqueue("Deck.pptx", "auto")).toMatchObject({ status: "skipped", reason: "unchanged-hash" });
    expect(counter.calls).toBe(1);
    expect(Buffer.compare(await readFile(pdfPath), firstPdfBytes)).toBe(0);

    await writeFile(deckPath, "version-2-content-changed");
    expect((await service.enqueue("Deck.pptx", "auto")).status).toBe("converted");
    expect(counter.calls).toBe(2);
    expect(Buffer.compare(await readFile(pdfPath), firstPdfBytes)).not.toBe(0);

    expect((await service.enqueue("Deck.pptx", "force")).status).toBe("converted");
    expect(counter.calls).toBe(3);
  });

  it("skips when helper-owned PDF is newer than an older source mtime", async () => {
    const vault = await makeTempDir();
    const [deckPath, pdfPath] = [path.join(vault, "Deck.pptx"), path.join(vault, "Deck.pptx.pdf")];
    await writeFile(deckPath, "initial-content");
    await writeFile(pdfPath, await buildHelperPdf("existing-helper-pdf"));

    const [past, newer] = [new Date(Date.now() - 120_000), new Date(Date.now() - 10_000)];
    await utimes(deckPath, past, past);
    await utimes(pdfPath, newer, newer);

    const { service, counter } = createHelperService(vault, {
      initialData: {
        version: 1,
        records: {
          "Deck.pptx.pdf": {
            sourcePath: "Deck.pptx",
            pdfPath: "Deck.pptx.pdf",
            sourceHash: "different-older-hash",
            pdfHash: await sha256File(pdfPath),
            sourceMtimeMs: past.getTime() + 1_000,
            pdfMtimeMs: newer.getTime(),
            convertedAt: newer.getTime(),
          },
        },
      },
    });

    expect(await service.enqueue("Deck.pptx", "auto")).toMatchObject({ status: "skipped", reason: "pdf-newer" });
    expect(counter.calls).toBe(0);
  });

  it("never overwrites a PDF not created by the helper, even in force mode or after external edit", async () => {
    const vault = await makeTempDir();
    const [deckPath, pdfPath] = [path.join(vault, "UserDeck.pptx"), path.join(vault, "UserDeck.pptx.pdf")];
    await writeFile(deckPath, "slide-data");
    const userPdf = await buildHelperPdf("user-authored-pdf", 2);
    await writeFile(pdfPath, userPdf);
    const { service, notices, counter } = createHelperService(vault);

    expect(await service.enqueue("UserDeck.pptx", "auto")).toMatchObject({ status: "skipped", reason: "not-owned" });
    expect(await service.enqueue("UserDeck.pptx", "force")).toMatchObject({ status: "skipped", reason: "not-owned" });
    expect(notices.some((n) => n.includes("UserDeck.pptx.pdf"))).toBe(true);
    expect(counter.calls).toBe(0);
    expect(Buffer.compare(await readFile(pdfPath), Buffer.from(userPdf))).toBe(0);

    const [ownedDeck, ownedPdf] = [path.join(vault, "Owned.pptx"), path.join(vault, "Owned.pptx.pdf")];
    await writeFile(ownedDeck, "owned-v1");
    expect((await service.enqueue("Owned.pptx", "auto")).status).toBe("converted");

    const externalOverride = await buildHelperPdf("manual-replacement");
    await writeFile(ownedPdf, externalOverride);
    await writeFile(ownedDeck, "owned-v2");
    expect(await service.enqueue("Owned.pptx", "force")).toMatchObject({ status: "skipped", reason: "not-owned" });
    expect(Buffer.compare(await readFile(ownedPdf), Buffer.from(externalOverride))).toBe(0);
  });

  it("re-runs cleanly when source changes while a conversion is already in progress", async () => {
    const vault = await makeTempDir();
    const deckPath = path.join(vault, "Live.pptx");
    await writeFile(deckPath, "live-v1");

    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((r) => (releaseFirst = r));
    let allowFinish!: () => void;
    const gate = new Promise<void>((r) => (allowFinish = r));

    let calls = 0;
    const { service, getData } = createHelperService(vault, {
      execFile: async (_file, args) => {
        calls += 1;
        if (calls === 1) {
          releaseFirst();
          await gate;
        }
        await writeLibreOfficeOutput(args, await buildHelperPdf(`live-${calls}`));
        return { stdout: "", stderr: "" };
      },
    });

    const firstPromise = service.enqueue("Live.pptx", "auto");
    await firstStarted;
    await new Promise((r) => setTimeout(r, 15));
    await writeFile(deckPath, "live-v2-updated-mid-flight");
    const secondPromise = service.enqueue("Live.pptx", "auto");
    allowFinish();

    const [r1, r2] = await Promise.all([firstPromise, secondPromise]);
    expect([r1.status, r2.status]).toEqual(["converted", "converted"]);
    expect(calls).toBe(2);
    expect(getData()?.records["Live.pptx.pdf"]?.sourceHash).toBe(await sha256File(deckPath));
  });
});
