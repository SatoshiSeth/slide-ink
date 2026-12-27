import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { convertPptx } from "../../src/convert/convert";
import { deck, EMPTY_TREE, shape, text } from "./deckBuilder";

type DeckParts = Parameters<typeof deck>[0];

async function openPage(parts: DeckParts) {
  const { pdf } = await convertPptx(deck(parts));
  const doc = await getDocument({ data: pdf.slice(), verbosity: 0 }).promise;
  const page = await doc.getPage(1);
  const items = (await page.getTextContent()).items.flatMap((item) => ("str" in item ? [item] : []));
  return {
    page,
    lines: items.map((item) => item.str).filter((line) => line.trim() !== ""),
    size: (line: string) => Math.abs(items.find((item) => item.str === line)?.transform[3] ?? 0),
  };
}

const group = (inner: string, width: number, height: number): string =>
  `<p:grpSp>${EMPTY_TREE.replace(
    "<p:grpSpPr/>",
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9144000" cy="5143500"/><a:chOff x="0" y="0"/><a:chExt cx="${width}" cy="${height}"/></a:xfrm></p:grpSpPr>`,
  )}${inner}</p:grpSp>`;

describe("text and links in converted PDFs", () => {
  it("keeps text selectable and in slide order", async () => {
    const { lines } = await openPage({ shapes: text("First & second") + text("Größe fi 5 €") });
    expect(lines).toEqual(["First & second", "Größe fi 5 €", "Still here"]);
  });

  it("keeps links on text and shapes", async () => {
    const { page } = await openPage({
      shapes:
        text("Text", "", '<a:hlinkClick r:id="rId7"/>') + text("Shape", "", "", '<a:hlinkClick r:id="rId8"/>'),
      slideRels: [
        ["rId7", "hyperlink", "https://example.com/a?b=(c)&amp;d=1", true],
        ["rId8", "hyperlink", "mailto:someone@example.com", true],
      ],
    });
    const links = (await page.getAnnotations()).map((annotation) => annotation.url as string);
    expect(links).toEqual(["https://example.com/a?b=(c)&d=1", "mailto:someone@example.com"]);
  });

  it.fails("slide.ts turns a jump to another slide into a link inside the PDF", async () => {
    const { page } = await openPage({
      shapes: text("Next", "", "", '<a:hlinkClick r:id="rId7" action="ppaction://hlinksldjump"/>'),
      slideRels: [["rId7", "slide", "slide1.xml"]],
    });
    expect((await page.getAnnotations()).some((annotation) => annotation.dest)).toBe(true);
  });

  it("text.ts uses the symbol font only for symbol characters", async () => {
    const { lines } = await openPage({ shapes: text("Lorem ipsum", "", '<a:sym typeface="Wingdings"/>') });
    expect(lines).toContain("Lorem ipsum");
  });

  it("text.ts keeps Latin words readable in right-to-left paragraphs", async () => {
    const { lines } = await openPage({ shapes: text("Math 260").replace("<a:r>", '<a:pPr rtl="1"/><a:r>') });
    expect(lines).toContain("Math 260");
  });

  it("text.ts draws text that has only an outline", async () => {
    const { lines } = await openPage({
      shapes: text("Outline", "", '<a:ln w="18000"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln><a:noFill/>'),
    });
    expect(lines).toContain("Outline");
  });

  it("slide.ts keeps the text size inside a scaled group", async () => {
    const { size } = await openPage({ shapes: group(text("Small", 'sz="1800"'), 4_572_000, 2_571_750) });
    expect(size("Small")).toBeCloseTo(18, 1);
  });

  it("slide.ts keeps the line width inside a scaled group", async () => {
    const line = shape('<a:prstGeom prst="rect"/>').replace('w="12700"', 'w="25400"');
    const { page } = await openPage({ shapes: group(line, 4_572_000, 2_571_750) });
    const { fnArray, argsArray } = await page.getOperatorList();
    let scale = 1;
    let width = 0;
    fnArray.forEach((fn, i) => {
      if (fn === OPS.transform) scale *= Math.abs(argsArray[i][0] as number);
      if (fn === OPS.setLineWidth) width = scale * (argsArray[i][0] as number);
    });
    expect(width).toBeCloseTo(2, 1);
  });
});
