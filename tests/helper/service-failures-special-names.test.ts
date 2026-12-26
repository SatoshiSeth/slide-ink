import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ExecTimeoutError, defaultExecFile } from "../../helper/src/converters";
import {
  buildHelperPdf,
  createHelperService,
  useTempDirs,
  writeLibreOfficeOutput,
} from "../helpers/helperService";

const makeTempDir = useTempDirs("slide-ink-helper-fail-");

describe("SlideConversionService filenames, tools, failures, timeouts, and iCloud", () => {
  it("passes paths with spaces, quotes, and Japanese characters safely as argv for LibreOffice and Keynote", async () => {
    const vault = await makeTempDir();
    await mkdir(path.join(vault, `講義 "2026" '春'`), { recursive: true });
    const pptxRel = `講義 "2026" '春'/My 'Deck' "1" スライド.pptx`;
    const keyRel = `講義 "2026" '春'/発表 "最終" '版' テスト.key`;
    await writeFile(path.join(vault, pptxRel), "pptx-bytes");
    await writeFile(path.join(vault, keyRel), "key-bytes");

    const captured: Array<{ file: string; args: readonly string[] }> = [];
    const { service } = createHelperService(vault, {
      execFile: async (file, args) => {
        captured.push({ file, args });
        if (file.endsWith("soffice")) await writeLibreOfficeOutput(args, await buildHelperPdf("lo-ok"));
        else if (file === "/usr/bin/osascript") {
          await writeFile(args[args.indexOf("--") + 2]!, await buildHelperPdf("keynote-ok"));
        }
        return { stdout: "", stderr: "" };
      },
      toolLocator: {
        findLibreOffice: async () => "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        findKeynote: async () => "/Applications/Keynote.app",
      },
    });

    expect((await service.enqueue(pptxRel, "auto")).status).toBe("converted");
    expect((await service.enqueue(keyRel, "auto")).status).toBe("converted");

    const loCall = captured.find((c) => c.file.endsWith("soffice"));
    expect(loCall?.args).toContain("--headless");
    expect(loCall?.args.some((a) => a.startsWith("-env:UserInstallation=file://"))).toBe(true);
    expect(loCall?.args[loCall.args.length - 1]).toBe(path.join(vault, pptxRel));

    const osaCall = captured.find((c) => c.file === "/usr/bin/osascript")!;
    const sep = osaCall.args.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    expect(osaCall.args[sep + 1]).toBe(path.join(vault, keyRel));
    expect(osaCall.args[sep + 2]?.endsWith(".pdf")).toBe(true);
    expect(osaCall.args[1]).not.toContain(path.join(vault, keyRel));
  });

  it("shows one clear notice per missing program and never installs anything", async () => {
    const vault = await makeTempDir();
    for (const [name, body] of [
      ["One.pptx", "a"],
      ["Two.odp", "b"],
      ["Three.key", "c"],
      ["Four.key", "d"],
    ]) {
      await writeFile(path.join(vault, name!), body!);
    }

    const execCalls: string[] = [];
    const { service, notices } = createHelperService(vault, {
      execFile: async (file) => {
        execCalls.push(file);
        return { stdout: "", stderr: "" };
      },
      toolLocator: { findLibreOffice: async () => null, findKeynote: async () => null },
    });

    const outcomes = await service.convertAll(["One.pptx", "Two.odp", "Three.key", "Four.key"], "auto");
    expect(outcomes.every((o) => o.status === "missing-tool")).toBe(true);
    expect(execCalls).toEqual([]);
    expect(notices).toHaveLength(2);
    expect(notices.filter((n) => n.includes("LibreOffice"))).toHaveLength(1);
    expect(notices.filter((n) => n.includes("Keynote"))).toHaveLength(1);
  });

  it("times out hung conversions using real execFile without replacing good PDF or looping", async () => {
    const vault = await makeTempDir();
    const [deckPath, pdfPath] = [path.join(vault, "Hang.pptx"), path.join(vault, "Hang.pptx.pdf")];
    await writeFile(deckPath, "good-v1");

    let [mode, calls]: ["ok" | "hang", number] = ["ok", 0];
    const { service } = createHelperService(vault, {
      execFile: async (_file, args, options) => {
        calls += 1;
        if (mode === "ok") {
          await writeLibreOfficeOutput(args, await buildHelperPdf("good-pdf-v1"));
          return { stdout: "", stderr: "" };
        }
        return defaultExecFile(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], options);
      },
      conversionTimeoutMs: 120,
    });

    expect((await service.enqueue("Hang.pptx", "auto")).status).toBe("converted");
    const goodPdfBytes = await readFile(pdfPath);

    mode = "hang";
    await writeFile(deckPath, "bad-v2-causes-hang");
    expect(await service.enqueue("Hang.pptx", "auto")).toMatchObject({ status: "failed", timedOut: true });
    expect(Buffer.compare(await readFile(pdfPath), goodPdfBytes)).toBe(0);
    expect(await service.enqueue("Hang.pptx", "auto")).toMatchObject({ status: "skipped", reason: "previous-failure" });
    expect(calls).toBe(2);
  });

  it("rejects invalid PDF output without touching existing good PDF and retries only after content change", async () => {
    const vault = await makeTempDir();
    const [deckPath, pdfPath] = [path.join(vault, "Flaky.pptx"), path.join(vault, "Flaky.pptx.pdf")];
    await writeFile(deckPath, "good-v1");

    let [emitBad, calls] = [false, 0];
    const { service } = createHelperService(vault, {
      execFile: async (_file, args) => {
        calls += 1;
        await writeLibreOfficeOutput(
          args,
          emitBad ? "corrupted output that is not a PDF" : await buildHelperPdf(`valid-${calls}`),
        );
        return { stdout: "", stderr: "" };
      },
    });

    expect((await service.enqueue("Flaky.pptx", "auto")).status).toBe("converted");
    const goodPdf = await readFile(pdfPath);

    emitBad = true;
    await writeFile(deckPath, "corrupt-v2");
    expect((await service.enqueue("Flaky.pptx", "auto")).status).toBe("failed");
    expect(Buffer.compare(await readFile(pdfPath), goodPdf)).toBe(0);
    expect(await service.enqueue("Flaky.pptx", "auto")).toMatchObject({ status: "skipped", reason: "previous-failure" });
    expect(calls).toBe(2);

    emitBad = false;
    await writeFile(deckPath, "fixed-v3");
    expect((await service.enqueue("Flaky.pptx", "auto")).status).toBe("converted");
    expect(calls).toBe(3);
  });

  it("waits until a file stops changing and handles undownloaded iCloud placeholders", async () => {
    const vault = await makeTempDir();
    const growingPath = path.join(vault, "Growing.pptx");
    const placeholderPath = path.join(vault, ".CloudDeck.pptx.icloud");
    const cloudDeckPath = path.join(vault, "CloudDeck.pptx");
    await writeFile(growingPath, "chunk-1");
    await writeFile(placeholderPath, "icloud-stub");

    const seenSizes: Record<string, number> = {};
    const downloadCalls: string[] = [];
    const { service } = createHelperService(vault, {
      execFile: async (_file, args) => {
        const src = args[args.length - 1]!;
        seenSizes[path.basename(src)] = (await readFile(src)).length;
        await writeLibreOfficeOutput(args, await buildHelperPdf(path.basename(src)));
        return { stdout: "", stderr: "" };
      },
      stability: {
        stabilityIntervalMs: 25,
        stabilityWindowMs: 80,
        stabilityTimeoutMs: 3_000,
        icloudTimeoutMs: 3_000,
        requestICloudDownload: async (target) => {
          downloadCalls.push(target);
          setTimeout(() => {
            void writeFile(cloudDeckPath, "materialized-icloud-pptx").then(() => rm(placeholderPath, { force: true }));
          }, 60);
        },
      },
    });

    const growPromise = service.enqueue("Growing.pptx", "auto");
    setTimeout(() => void writeFile(growingPath, "chunk-1-chunk-2-final-complete-payload"), 45);
    const [growRes, cloudRes] = await Promise.all([growPromise, service.enqueue("CloudDeck.pptx", "auto")]);

    expect([growRes.status, cloudRes.status]).toEqual(["converted", "converted"]);
    expect(seenSizes["Growing.pptx"]).toBe("chunk-1-chunk-2-final-complete-payload".length);
    expect(seenSizes["CloudDeck.pptx"]).toBe("materialized-icloud-pptx".length);
    expect(downloadCalls).toEqual([placeholderPath]);
  });

  it("throws ExecTimeoutError directly from defaultExecFile when a subprocess exceeds timeout", async () => {
    await expect(
      defaultExecFile(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 80 }),
    ).rejects.toBeInstanceOf(ExecTimeoutError);
  });
});
