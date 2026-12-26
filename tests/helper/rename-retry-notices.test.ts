import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultExecFile } from "../../helper/src/converters";
import { sha256File } from "../../helper/src/hash";
import {
  FAST_STABILITY,
  buildHelperPdf,
  createHelperService,
  useTempDirs,
  writeLibreOfficeOutput,
} from "../helpers/helperService";

const makeTempDir = useTempDirs("slide-ink-helper-r3-");

describe("renaming and moving sources and folders", () => {
  it("moves helper-owned PDF and record when source is renamed, preserving PDF bytes without reconverting", async () => {
    const vault = await makeTempDir();
    await writeFile(path.join(vault, "Deck.pptx"), "deck-content");
    const { service, movedPairs, counter, getData } = createHelperService(vault);

    expect((await service.enqueue("Deck.pptx", "auto")).status).toBe("converted");
    expect(counter.calls).toBe(1);

    const originalPdfHash = await sha256File(path.join(vault, "Deck.pptx.pdf"));
    await rename(path.join(vault, "Deck.pptx"), path.join(vault, "Week 1.pptx"));

    expect((await service.handleFileRename("Deck.pptx", "Week 1.pptx")).action).toBe("moved-pdf");
    expect((await service.handleFileRename("Deck.pptx.pdf", "Week 1.pptx.pdf")).action).toBe("noop");
    await service.drain();

    expect(movedPairs).toEqual([["Deck.pptx.pdf", "Week 1.pptx.pdf"]]);
    expect(counter.calls).toBe(1);
    expect(await sha256File(path.join(vault, "Week 1.pptx.pdf"))).toBe(originalPdfHash);
    await expect(stat(path.join(vault, "Deck.pptx.pdf"))).rejects.toThrow();

    const records = getData()?.records ?? {};
    expect(records["Deck.pptx.pdf"]).toBeUndefined();
    expect(records["Week 1.pptx.pdf"]).toMatchObject({ sourcePath: "Week 1.pptx", pdfHash: originalPdfHash });
    expect((await service.enqueue("Week 1.pptx", "auto")).status).toBe("skipped");
    expect(counter.calls).toBe(1);
  });

  it("does not overwrite an existing target PDF when renaming a source", async () => {
    const vault = await makeTempDir();
    await writeFile(path.join(vault, "Deck.pptx"), "deck-content");
    const existingTarget = await buildHelperPdf("user-existing-target");
    await writeFile(path.join(vault, "Week 1.pptx.pdf"), existingTarget);
    const { service, movedPairs, counter } = createHelperService(vault);

    await service.enqueue("Deck.pptx", "auto");
    const oldPdfHash = await sha256File(path.join(vault, "Deck.pptx.pdf"));
    await rename(path.join(vault, "Deck.pptx"), path.join(vault, "Week 1.pptx"));

    expect((await service.handleFileRename("Deck.pptx", "Week 1.pptx")).action).toBe("skipped-target-exists");
    await service.drain();
    expect([movedPairs, counter.calls]).toEqual([[], 1]);
    expect(Buffer.compare(await readFile(path.join(vault, "Week 1.pptx.pdf")), Buffer.from(existingTarget))).toBe(0);
    expect(await sha256File(path.join(vault, "Deck.pptx.pdf"))).toBe(oldPdfHash);
  });

  it.each([true, false])(
    "handles user renaming both source and PDF without overwriting or reconverting (pdfFirst=%s)",
    async (pdfFirst) => {
      const vault = await makeTempDir();
      await writeFile(path.join(vault, "Deck.pptx"), "same-bytes");
      const { service, movedPairs, counter, getData } = createHelperService(vault);

      await service.enqueue("Deck.pptx", "auto");
      const pdfHash = await sha256File(path.join(vault, "Deck.pptx.pdf"));
      await rename(path.join(vault, "Deck.pptx"), path.join(vault, "Week 2.pptx"));
      await rename(path.join(vault, "Deck.pptx.pdf"), path.join(vault, "Week 2.pptx.pdf"));

      const pair: Array<[string, string]> = [
        ["Deck.pptx", "Week 2.pptx"],
        ["Deck.pptx.pdf", "Week 2.pptx.pdf"],
      ];
      if (pdfFirst) pair.reverse();
      await Promise.all(pair.map(([a, b]) => service.handleFileRename(a, b)));
      await service.drain();

      expect([movedPairs, counter.calls]).toEqual([[], 1]);
      expect(await sha256File(path.join(vault, "Week 2.pptx.pdf"))).toBe(pdfHash);
      expect(getData()?.records["Week 2.pptx.pdf"]?.sourcePath).toBe("Week 2.pptx");
      expect(getData()?.records["Deck.pptx.pdf"]).toBeUndefined();
    },
  );

  it.each<[Array<"folder" | "source" | "pdf">]>([
    [["folder", "source", "pdf"]],
    [["source", "pdf", "folder"]],
    [["pdf", "source", "folder"]],
  ])("handles parent folder renames in order %j without moving files or reconverting", async (order) => {
    const vault = await makeTempDir();
    await mkdir(path.join(vault, "CourseA"), { recursive: true });
    await writeFile(path.join(vault, "CourseA", "Deck.pptx"), "folder-deck");
    const { service, movedPairs, counter, getData } = createHelperService(vault);

    await service.enqueue("CourseA/Deck.pptx", "auto");
    const pdfHash = await sha256File(path.join(vault, "CourseA", "Deck.pptx.pdf"));
    await rename(path.join(vault, "CourseA"), path.join(vault, "CourseB"));

    await Promise.all(
      order.map((ev) =>
        ev === "folder"
          ? service.handleFolderRename("CourseA", "CourseB")
          : ev === "source"
            ? service.handleFileRename("CourseA/Deck.pptx", "CourseB/Deck.pptx")
            : service.handleFileRename("CourseA/Deck.pptx.pdf", "CourseB/Deck.pptx.pdf"),
      ),
    );
    await service.drain();

    expect([movedPairs, counter.calls]).toEqual([[], 1]);
    expect(await sha256File(path.join(vault, "CourseB", "Deck.pptx.pdf"))).toBe(pdfHash);
    expect(getData()?.records["CourseB/Deck.pptx.pdf"]?.sourcePath).toBe("CourseB/Deck.pptx");
    expect(getData()?.records["CourseA/Deck.pptx.pdf"]).toBeUndefined();
  });
});

describe("convertAll retry mode and current-file confirmation", () => {
  it("convertAll in retry mode converts only missing, changed, or previously failed sources", async () => {
    const vault = await makeTempDir();
    await writeFile(path.join(vault, "UpToDate.pptx"), "stable-v1");
    await writeFile(path.join(vault, "Changed.pptx"), "changed-v1");
    await writeFile(path.join(vault, "Flaky.pptx"), "flaky-v1");

    let failFlaky = true;
    const convertedNames: string[] = [];
    const { service } = createHelperService(vault, {
      execFile: async (_file, args) => {
        const base = path.basename(args[args.length - 1]!);
        if (base === "Flaky.pptx" && failFlaky) throw new Error("transient LibreOffice error");
        convertedNames.push(base);
        await writeLibreOfficeOutput(args, await buildHelperPdf(`${base}-${convertedNames.length}`));
        return { stdout: "", stderr: "" };
      },
    });

    await service.convertAll(["UpToDate.pptx", "Changed.pptx", "Flaky.pptx"], "auto");
    const upToDateHashBefore = await sha256File(path.join(vault, "UpToDate.pptx.pdf"));

    await writeFile(path.join(vault, "Changed.pptx"), "changed-v2");
    await writeFile(path.join(vault, "Missing.pptx"), "missing-v1");
    failFlaky = false;
    convertedNames.length = 0;

    const outcomes = await service.convertAll(
      ["UpToDate.pptx", "Changed.pptx", "Flaky.pptx", "Missing.pptx"],
      "retry",
    );
    expect(Object.fromEntries(outcomes.map((o) => [o.sourcePath, o.status]))).toEqual({
      "UpToDate.pptx": "skipped",
      "Changed.pptx": "converted",
      "Flaky.pptx": "converted",
      "Missing.pptx": "converted",
    });
    expect(convertedNames.sort()).toEqual(["Changed.pptx", "Flaky.pptx", "Missing.pptx"]);
    expect(await sha256File(path.join(vault, "UpToDate.pptx.pdf"))).toBe(upToDateHashBefore);
  });

  it("asks confirmation only when an up-to-date helper PDF exists for the current file", async () => {
    const vault = await makeTempDir();
    await writeFile(path.join(vault, "Current.pptx"), "current-v1");
    await writeFile(path.join(vault, "External.pptx"), "ext-v1");
    await writeFile(path.join(vault, "External.pptx.pdf"), await buildHelperPdf("user-pdf"));
    const { service, notices } = createHelperService(vault);

    let prompts = 0;
    const ask = (answer: boolean) => async (pdf: string) => {
      prompts += 1;
      if (!answer && prompts === 1) expect(pdf).toBe("Current.pptx.pdf");
      return answer;
    };

    expect((await service.convertCurrentWithConfirmation("Current.pptx", ask(true))).status).toBe("converted");
    expect(prompts).toBe(0);
    const pdfHash1 = await sha256File(path.join(vault, "Current.pptx.pdf"));

    expect(await service.convertCurrentWithConfirmation("Current.pptx", ask(false))).toMatchObject({
      status: "skipped",
      reason: "cancelled",
    });
    expect(prompts).toBe(1);
    expect(await sha256File(path.join(vault, "Current.pptx.pdf"))).toBe(pdfHash1);

    expect((await service.convertCurrentWithConfirmation("Current.pptx", ask(true))).status).toBe("converted");
    expect(prompts).toBe(2);
    expect(await sha256File(path.join(vault, "Current.pptx.pdf"))).not.toBe(pdfHash1);

    await writeFile(path.join(vault, "Current.pptx"), "current-v2-changed");
    expect((await service.convertCurrentWithConfirmation("Current.pptx", ask(false))).status).toBe("converted");
    expect(prompts).toBe(2);

    expect(await service.convertCurrentWithConfirmation("External.pptx", ask(true))).toMatchObject({
      status: "skipped",
      reason: "not-owned",
    });
    expect(prompts).toBe(2);
    expect(notices.some((n) => n.includes("External.pptx.pdf"))).toBe(true);
  });
});

describe("automatic failure notices", () => {
  it("shows one notice per source and content hash for converter errors, timeouts, and iCloud timeouts", async () => {
    const vault = await makeTempDir();
    await writeFile(path.join(vault, "Broken.pptx"), "broken-v1");
    await writeFile(path.join(vault, "Slow.pptx"), "slow-v1");
    await writeFile(path.join(vault, ".CloudOnly.pptx.icloud"), "stub");

    const { service, notices } = createHelperService(vault, {
      execFile: async (_file, args, options) => {
        if (args[args.length - 1]!.endsWith("Broken.pptx")) throw new Error("corrupt archive payload");
        return defaultExecFile(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], options);
      },
      conversionTimeoutMs: 100,
      stability: { ...FAST_STABILITY, icloudTimeoutMs: 60, requestICloudDownload: async () => {} },
    });

    await service.enqueue("Broken.pptx", "auto");
    await service.enqueue("Broken.pptx", "auto");
    expect(notices.filter((n) => n.includes("Broken.pptx"))).toHaveLength(1);
    expect(notices.find((n) => n.includes("Broken.pptx"))).toContain("corrupt archive payload");

    await writeFile(path.join(vault, "Broken.pptx"), "broken-v2-new-hash");
    await service.enqueue("Broken.pptx", "auto");
    await service.enqueue("Broken.pptx", "auto");
    expect(notices.filter((n) => n.includes("Broken.pptx"))).toHaveLength(2);

    for (const [name, expectedText] of [
      ["Slow.pptx", "timed out"],
      ["CloudOnly.pptx", "iCloud download timed out"],
    ] as const) {
      await service.enqueue(name, "auto");
      await service.enqueue(name, "auto");
      const matched = notices.filter((n) => n.includes(name));
      expect(matched).toHaveLength(1);
      expect(matched[0]).toContain(expectedText);
    }
  });
});
