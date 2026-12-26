import { strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { extractPptxSpeakerNotes } from "../../src/deck/pptxNotes";
import { installXmldom, makePptx } from "../helpers/pptxFixture";

installXmldom(false);

describe("extractPptxSpeakerNotes", () => {
  it("follows presentation.xml order, skips hidden slides, handles slides without notes, and excludes non-body placeholders", () => {
    const { bytes } = makePptx({
      slides: [
        {
          fileName: "slide3.xml",
          rId: "rId10",
          sldId: 256,
          notes: {
            fileName: "notesSlide9.xml",
            includePlaceholders: true,
            includeFreeTextBox: true,
            text: "Opening note from slide3",
          },
        },
        { fileName: "slide1.xml", rId: "rId11", sldId: 257, hidden: true, notes: { fileName: "notesSlide1.xml", text: "Hidden slide note should be skipped" } },
        { fileName: "slide4.xml", rId: "rId12", sldId: 258 },
        { fileName: "slide5.xml", rId: "rId13", sldId: 259, hidden: "false", notes: { fileName: "notesSlide5.xml", text: "Second hidden slide note" } },
        { fileName: "slide2.xml", rId: "rId14", sldId: 260, notes: { fileName: "notesSlide2.xml", includePlaceholders: true, text: "Closing note from slide2" } },
      ],
    });

    const result = extractPptxSpeakerNotes(bytes, { expectedPageCount: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.visibleSlideCount).toBe(3);
    expect([1, 2, 3].map((n) => result.notesBySlide.get(n))).toEqual([
      "Opening note from slide3",
      undefined,
      "Closing note from slide2",
    ]);
    expect(result.notesBySlide.size).toBe(2);

    const allValues = Array.from(result.notesBySlide.values()).join("\n");
    for (const excluded of [
      "SLIDE_IMAGE_TEXT",
      "99",
      "2026-12-25",
      "CONFIDENTIAL HEADER",
      "DECK FOOTER",
      "UNRELATED FLOATING TEXT",
      "Hidden slide note",
    ]) {
      expect(allValues).not.toContain(excluded);
    }
  });

  it("preserves multiple paragraphs, blank paragraphs, line breaks, and special characters", () => {
    const { bytes } = makePptx({
      slides: [
        {
          notes: {
            bodyParagraphsXml:
              `<a:p><a:r><a:t>Paragraph one: </a:t></a:r><a:r><a:t>A &amp; B &lt; C &gt; D</a:t></a:r></a:p>` +
              `<a:p><a:r><a:t>Line 1 with &quot;quotes&quot; &amp; &apos;apostrophe&apos;</a:t></a:r><a:br/><a:r><a:t>Line 2 after break</a:t></a:r></a:p>` +
              `<a:p><a:endParaRPr/></a:p>` +
              `<a:p><a:r><a:t>Unicode: café, 講義ノート, π ≈ 3.14</a:t></a:r></a:p>`,
          },
        },
        { notes: { bodyParagraphsXml: `<a:p><a:endParaRPr/></a:p>` } },
      ],
    });

    const result = extractPptxSpeakerNotes(bytes, { expectedPageCount: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.notesBySlide.get(1)).toBe(
      `Paragraph one: A & B < C > D\nLine 1 with "quotes" & 'apostrophe'\nLine 2 after break\n\nUnicode: café, 講義ノート, π ≈ 3.14`,
    );
    expect(result.notesBySlide.get(2)).toBeUndefined();
  });

  it("supports Strict OOXML namespaces", () => {
    const { bytes } = makePptx({ strict: true, slides: [{ notes: "Strict OOXML note" }] });
    const result = extractPptxSpeakerNotes(bytes, { expectedPageCount: 1 });
    expect(result.ok && result.notesBySlide.get(1)).toBe("Strict OOXML note");
  });

  it("returns slide-count-mismatch when expected PDF page count does not match visible slides, and keys by original visible slide", () => {
    const { bytes } = makePptx({
      slides: [{ notes: "Original slide 1 note" }, { hidden: true }, { notes: "Original slide 2 note" }],
    });
    for (const expectedPageCount of [3, 4]) {
      expect(extractPptxSpeakerNotes(bytes, { expectedPageCount })).toEqual({
        ok: false,
        reason: "slide-count-mismatch",
        visibleSlideCount: 2,
        expectedPageCount,
      });
    }
    const ok = extractPptxSpeakerNotes(bytes, { expectedPageCount: 2 });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect([ok.notesBySlide.get(1), ok.notesBySlide.get(2), ok.notesBySlide.get(1_000_000_001)]).toEqual([
      "Original slide 1 note",
      "Original slide 2 note",
      undefined,
    ]);
  });

  it("returns corrupt on broken zip bytes and encrypted on OLE2 encrypted files", () => {
    expect(extractPptxSpeakerNotes(new Uint8Array([1, 2, 3, 4]))).toEqual({ ok: false, reason: "corrupt" });
    expect(extractPptxSpeakerNotes(new Uint8Array(256).fill(0x55))).toEqual({ ok: false, reason: "corrupt" });
    const ole2 = new Uint8Array(64);
    ole2.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
    expect(extractPptxSpeakerNotes(ole2)).toEqual({ ok: false, reason: "encrypted" });
  });

  it("skips media entries completely without decompressing them", () => {
    const { bytes } = makePptx({
      slides: [{ notes: "Cheap selective unzip" }],
      extraEntries: { "ppt/media/image1.png": new Uint8Array(4096).fill(0xab) },
    });
    const copy = new Uint8Array(bytes);
    const marker = strToU8("ppt/media/image1.png");
    const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
    let patched = 0;
    for (let i = 46; i <= copy.length - marker.length; i++) {
      if (marker.every((b, j) => copy[i + j] === b) && view.getUint32(i - 46, true) === 0x02014b50) {
        view.setUint16(i - 36, 99, true);
        patched++;
      }
    }
    expect(patched).toBe(1);
    const result = extractPptxSpeakerNotes(copy, { expectedPageCount: 1 });
    expect(result.ok && result.notesBySlide.get(1)).toBe("Cheap selective unzip");
  });
});
