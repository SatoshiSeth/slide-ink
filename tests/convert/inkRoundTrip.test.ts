import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it, vi } from "vitest";
import { convertPptx } from "../../src/convert/convert";
import { formatSlideInkSourceComment, readSlideInkSourceHash } from "../../src/deck/sourceComment";
import { computeDeckId } from "../../src/deck/id";
import { extractOriginalPdfBytes, removeInkFromPdfBytes, writeInkToPdfBytes } from "../../src/deck/pdfInk";
import { inkModule } from "../../src/view/inkModule";
import { bytesEqual, makeSlideInk, makeStroke } from "../helpers/builders";
import { deck, shape, text } from "./deckBuilder";

vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

const SOURCE_HASH = "a1b2c3d4".repeat(8);

const inkOn = (slide: number, ...ids: string[]) =>
  new Map([[slide, makeSlideInk(slide, ids.map((id, i) => makeStroke({ id, points: [10, 10 + i * 9, 0.5, 0, 90, 40, 0.5, 9] })))]]);

async function writeInk(bytes: Uint8Array, ink: ReturnType<typeof inkOn>): Promise<Uint8Array> {
  const result = await writeInkToPdfBytes(bytes, ink, inkModule.strokeOutline);
  if (result.status !== "written") throw new Error(`Ink was ${result.status}`);
  return result.bytes;
}

async function annotationKinds(bytes: Uint8Array, slide: number): Promise<string[]> {
  const doc = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
  const annotations = await (await doc.getPage(slide)).getAnnotations();
  return annotations.map((annotation) => annotation.subtype as string).sort();
}

async function checkRoundTrip(original: Uint8Array, slide: number): Promise<void> {
  const deckId = await computeDeckId(original);
  const linksBefore = (await annotationKinds(original, slide)).filter((kind) => kind === "Link");
  let current = original;
  for (const ids of [["s1"], ["s1", "s2"], ["s2"]]) {
    current = await writeInk(current, inkOn(slide, ...ids));
    expect(bytesEqual(current.subarray(0, original.byteLength), original)).toBe(true);
    expect(bytesEqual(extractOriginalPdfBytes(current).originalBytes, original)).toBe(true);
    expect(readSlideInkSourceHash(current)).toBe(SOURCE_HASH);
    expect(await computeDeckId(current)).toBe(deckId);
    const kinds = await annotationKinds(current, slide);
    expect(kinds.filter((kind) => kind === "Link")).toEqual(linksBefore);
    expect(kinds.length).toBeGreaterThan(linksBefore.length);
  }
  const removed = await removeInkFromPdfBytes(current);
  expect(removed.status).toBe("removed");
  if (removed.status === "removed") expect(bytesEqual(removed.bytes, original)).toBe(true);
}

describe("ink on decks from the PowerPoint converter", () => {
  it("adds, changes and removes ink without touching the converted bytes", async () => {
    const bytes = deck({
      shapes: shape('<a:prstGeom prst="ellipse"/>') + text("Link", "", "", '<a:hlinkClick r:id="rId7"/>'),
      slideRels: [["rId7", "hyperlink", "https://example.com/", true]],
    });
    const { pdf } = await convertPptx(bytes, undefined, undefined, formatSlideInkSourceComment(SOURCE_HASH));
    expect(readSlideInkSourceHash(pdf)).toBe(SOURCE_HASH);
    await checkRoundTrip(pdf, 1);
  });
});
