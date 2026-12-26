import { writeFile } from "node:fs/promises";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { isSlideInkExportPackage } from "../../helper/src/exportMarker";
import { isExportedInkSlidePath } from "../../helper/src/paths";
import { createHelperService, useTempDirs } from "../helpers/helperService";

const makeTempDir = useTempDirs("slide-ink-helper-exp-");

function makeMarkedPptxBytes(): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8(
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    ),
    "docProps/custom.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">` +
        `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="SlideInkExport"><vt:bool>true</vt:bool></property>` +
        `</Properties>`,
    ),
  });
}

describe("Helper skips Slide Ink exported PowerPoint files automatically", () => {
  it.each([
    ["Deck (ink).pptx", true],
    ["Sub/Deck (ink) 2.pptx", true],
    [`Lecture '1' "Q" (ink).PPTX`, true],
    ["講義 (ink) 12.pptx", true],
    ["Deck.pptx", false],
    ["Deck (ink) notes.pptx", false],
  ])("recognises exported ink name %s -> %s", (name, expected) => {
    expect(isExportedInkSlidePath(name)).toBe(expected);
  });

  it("skips (ink) names and package-marked renamed exports in auto and retry modes, while allowing manual force convert", async () => {
    const vault = await makeTempDir();
    const renamedExport = path.join(vault, "SharedDeck.pptx");
    const normalDeck = path.join(vault, "Normal.pptx");
    await writeFile(path.join(vault, "Lecture (ink).pptx"), "even-without-marker");
    await writeFile(renamedExport, makeMarkedPptxBytes());
    await writeFile(normalDeck, zipSync({ "ppt/presentation.xml": strToU8("<p:presentation/>") }));

    expect(await isSlideInkExportPackage(renamedExport)).toBe(true);
    expect(await isSlideInkExportPackage(normalDeck)).toBe(false);

    const { service, counter } = createHelperService(vault);
    for (const [file, mode] of [
      ["Lecture (ink).pptx", "auto"],
      ["Lecture (ink).pptx", "retry"],
      ["SharedDeck.pptx", "auto"],
      ["SharedDeck.pptx", "retry"],
    ] as const) {
      expect(await service.enqueue(file, mode)).toMatchObject({
        status: "skipped",
        reason: "exported-ink",
      });
    }
    expect(counter.calls).toBe(0);

    expect((await service.enqueue("Normal.pptx", "auto")).status).toBe("converted");
    expect(counter.calls).toBe(1);
    expect((await service.enqueue("SharedDeck.pptx", "force")).status).toBe("converted");
    expect(counter.calls).toBe(2);
  });
});
