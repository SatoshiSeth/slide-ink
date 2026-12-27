import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { openPackage, resolveRelTarget } from "../../src/convert/package";
import { PptxExportError } from "../../src/deck/exportPptxPackage";

function makeZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) {
    input[k] = typeof v === "string" ? strToU8(v) : v;
  }
  return zipSync(input);
}

describe("package", () => {
  it("resolves relative, absolute, external, transitional and strict relationships", () => {
    const bytes = makeZip({
      "_rels/.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument" Target="/ppt/presentation.xml"/>' +
        "</Relationships>",
      "ppt/presentation.xml": "<p:presentation/>",
      "ppt/slides/slide1.xml": "<p:sld/>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/a?b=1" TargetMode="External"/>' +
        '<Relationship Id="rId3" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/themeOverride" Target="../theme/themeOverride1.xml"/>' +
        "</Relationships>",
    });

    const pack = openPackage(bytes);
    expect(pack.part("")?.targetOfType("officeDocument")).toBe("ppt/presentation.xml");
    const slide = pack.part("ppt/slides/slide1.xml");
    expect(slide).not.toBeNull();
    expect(pack.part("PPT/Slides/Slide1.xml")).toBe(slide);
    expect(slide?.target("rId1")).toBe("ppt/slideLayouts/slideLayout1.xml");
    expect(slide?.target("rId2")).toBe("https://example.com/a?b=1");
    expect(slide?.targetOfType("slideLayout")).toBe("ppt/slideLayouts/slideLayout1.xml");
    expect(slide?.targetOfType("http://purl.oclc.org/ooxml/officeDocument/relationships/slideLayout")).toBe(
      "ppt/slideLayouts/slideLayout1.xml",
    );
    expect(slide?.targetOfType("themeOverride")).toBe("ppt/theme/themeOverride1.xml");
  });

  it("inflates parts lazily on demand", () => {
    const bytes = makeZip({
      "ppt/slides/slide1.xml": "<p:sld/>",
      "ppt/media/unused.bin": new Uint8Array(1024).fill(7),
    });
    const corrupted = new Uint8Array(bytes);
    const marker = strToU8("unused.bin");
    let idx = -1;
    for (let i = 0; i < corrupted.length - marker.length; i++) {
      if (marker.every((b, j) => corrupted[i + j] === b)) {
        idx = i;
        break;
      }
    }
    expect(idx).toBeGreaterThan(0);
    corrupted[idx + marker.length + 2] = (corrupted[idx + marker.length + 2] ?? 0) ^ 0xff;
    const pack = openPackage(corrupted);
    expect(pack.part("ppt/slides/slide1.xml")?.root.name).toBe("sld");
  });

  it("rejects OLE2 encrypted, ZIP encrypted, damaged and zip-bomb archives", () => {
    const ole2 = new Uint8Array(64);
    ole2.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    try {
      openPackage(ole2);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PptxExportError);
      expect((err as PptxExportError).code).toBe("encrypted");
    }

    try {
      openPackage(new Uint8Array([1, 2, 3, 4]));
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PptxExportError);
      expect((err as PptxExportError).code).toBe("corrupt");
    }

    const zipBytes = makeZip({ "ppt/presentation.xml": "<p:presentation/>" });
    const encZip = new Uint8Array(zipBytes);
    const view = new DataView(encZip.buffer);
    for (let i = 0; i + 46 <= encZip.length; i++) {
      if (view.getUint32(i, true) === 0x02014b50) {
        view.setUint16(i + 8, view.getUint16(i + 8, true) | 1, true);
        break;
      }
    }
    try {
      openPackage(encZip);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PptxExportError);
      expect((err as PptxExportError).code).toBe("encrypted");
    }

    const bombZip = new Uint8Array(zipBytes);
    const bombView = new DataView(bombZip.buffer);
    for (let i = 0; i + 46 <= bombZip.length; i++) {
      if (bombView.getUint32(i, true) === 0x02014b50) {
        bombView.setUint32(i + 24, 100 * 1024 * 1024, true);
        break;
      }
    }
    const bombPack = openPackage(bombZip);
    try {
      bombPack.part("ppt/presentation.xml");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PptxExportError);
      expect((err as PptxExportError).code).toBe("corrupt");
    }
  });

  it("normalizes nested relative target paths", () => {
    expect(resolveRelTarget("ppt/slides/slide1.xml", "../media/image1.png")).toBe("ppt/media/image1.png");
    expect(resolveRelTarget("ppt/slides/slide1.xml", "/ppt/theme/theme1.xml")).toBe("ppt/theme/theme1.xml");
  });
});
