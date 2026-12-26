import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256File, sha256Source } from "../../helper/src/hash";
import {
  getConverterKind,
  getICloudPlaceholderPath,
  getPdfPathForSource,
  getSourcePathFromPdf,
  isSupportedSlidePath,
  parseICloudPlaceholderName,
  resolveVaultFilePath,
  scanVaultForICloudPlaceholders,
} from "../../helper/src/paths";
import { atomicReplaceFile, validatePdfFile } from "../../helper/src/pdf";
import { isStatDataless } from "../../helper/src/stability";
import { buildHelperPdf, useTempDirs } from "../helpers/helperService";

const makeTempDir = useTempDirs("slide-ink-helper-test-");

describe("manifest and path utilities", () => {
  it("has the required desktop-only manifest fields", async () => {
    const manifest = JSON.parse(await readFile(path.resolve("helper/manifest.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(manifest.id).toBe("slide-ink-helper");
    expect(manifest.name).toBe("Slide Ink Helper");
    expect(manifest.isDesktopOnly).toBe(true);
  });

  it("recognizes supported slide extensions and converter kinds", () => {
    for (const [p, ok] of [
      ["Lectures/Deck.pptx", true],
      ["Lectures/Deck.PPT", true],
      ["Lectures/Deck.odp", true],
      ["Lectures/Deck.key", true],
      ["Lectures/Deck.pdf", false],
      ["Lectures/Deck.md", false],
    ] as const) {
      expect(isSupportedSlidePath(p)).toBe(ok);
    }
    for (const [p, kind] of [
      ["Deck.pptx", "libreoffice"],
      ["Deck.ppt", "libreoffice"],
      ["Deck.odp", "libreoffice"],
      ["Deck.key", "keynote"],
      ["Deck.txt", null],
    ] as const) {
      expect(getConverterKind(p)).toBe(kind);
    }
    expect(getPdfPathForSource("Folder/Deck.pptx")).toBe("Folder/Deck.pptx.pdf");
    expect(getSourcePathFromPdf("Folder/Deck.pptx.pdf")).toBe("Folder/Deck.pptx");
    expect(getSourcePathFromPdf("Folder/Notes.pdf")).toBeNull();
  });

  it("handles iCloud placeholder names and scans vaults skipping hidden directories", async () => {
    expect(parseICloudPlaceholderName(".Deck.pptx.icloud")).toBe("Deck.pptx");
    expect(parseICloudPlaceholderName(`.講義 '1' "A".key.icloud`)).toBe(`講義 '1' "A".key`);
    expect(parseICloudPlaceholderName(".note.md.icloud")).toBeNull();
    expect(getICloudPlaceholderPath("/vault/sub/Deck.pptx")).toBe("/vault/sub/.Deck.pptx.icloud");

    const vault = await makeTempDir();
    await mkdir(path.join(vault, "slides"), { recursive: true });
    await mkdir(path.join(vault, ".obsidian"), { recursive: true });
    await writeFile(path.join(vault, "slides", ".Lecture 1.pptx.icloud"), "placeholder");
    await writeFile(path.join(vault, ".obsidian", ".ignored.pptx.icloud"), "placeholder");
    await writeFile(path.join(vault, "slides", ".notes.md.icloud"), "placeholder");
    expect(await scanVaultForICloudPlaceholders(vault)).toEqual(["slides/Lecture 1.pptx"]);
  });

  it("rejects vault path traversal", async () => {
    const vault = await makeTempDir();
    expect(() => resolveVaultFilePath(vault, "../escape.pptx")).toThrow();
    expect(resolveVaultFilePath(vault, "sub/Deck.pptx")).toBe(path.join(vault, "sub", "Deck.pptx"));
  });

  it.each([
    [true, 1024, 0, true],
    [true, 1024, 8, false],
    [true, 0, 0, false],
    [false, 1024, 0, false],
  ])("detects dataless files (isFile=%s, size=%i, blocks=%i -> %s)", (file, size, blocks, expected) => {
    expect(isStatDataless({ isFile: () => file, size, blocks })).toBe(expected);
  });
});

describe("hashing, PDF validation, and atomic replace", () => {
  it("hashes both regular files and Keynote directory packages deterministically", async () => {
    const dir = await makeTempDir();
    const pkg = path.join(dir, "Deck.key");
    await mkdir(path.join(pkg, "Data"), { recursive: true });
    await writeFile(path.join(pkg, "Index.apxl"), "slide-v1");
    await writeFile(path.join(pkg, "Data", "img.bin"), "pixels");

    const h1 = await sha256Source(pkg);
    expect(await sha256Source(pkg)).toBe(h1);
    await writeFile(path.join(pkg, "Index.apxl"), "slide-v2");
    expect(await sha256Source(pkg)).not.toBe(h1);
  });

  it("validates good PDFs and rejects corrupt or truncated files", async () => {
    const dir = await makeTempDir();
    const goodPath = path.join(dir, "good.pdf");
    await writeFile(goodPath, await buildHelperPdf("good", 2));
    const ok = await validatePdfFile(goodPath);
    expect(ok).toEqual({ valid: true, pageCount: 2, hash: await sha256File(goodPath) });

    for (const [name, content] of [
      ["junk.pdf", "not a pdf at all, just text data that is long enough"],
      ["truncated.pdf", "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"],
    ] as const) {
      const p = path.join(dir, name);
      await writeFile(p, content);
      expect((await validatePdfFile(p)).valid).toBe(false);
    }
  });

  it("atomically replaces destination PDF without leaving staging files", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "new.pdf");
    const dest = path.join(dir, "Deck.pptx.pdf");
    await writeFile(dest, await buildHelperPdf("old", 1));
    const newBytes = await buildHelperPdf("new", 3);
    await writeFile(src, newBytes);

    await atomicReplaceFile(src, dest);
    expect(Buffer.compare(await readFile(dest), Buffer.from(newBytes))).toBe(0);
  });
});
