import { describe, expect, it } from "vitest";
import {
  buildGoogleSlidesExportUrl,
  describeGoogleSlidesError,
  extractFilenameFromDisposition,
  extractGoogleSlidesId,
  isPdfBytes,
  parseGoogleSlidesLink,
  sanitizeVaultFilename,
} from "../../src/deck/googleSlides";

describe("Google Slides link parsing and PDF validation", () => {
  it.each([
    [
      "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOpQrStUvWxYz_12345/edit#slide=id.p",
      "1AbCdEfGhIjKlMnOpQrStUvWxYz_12345",
    ],
    [
      "https://docs.google.com/presentation/u/2/d/1AbCdEfGhIjKlMnOpQrStUvWxYz-99/present?usp=sharing",
      "1AbCdEfGhIjKlMnOpQrStUvWxYz-99",
    ],
    ["https://docs.google.com/presentation/d/1234567890abcd", "1234567890abcd"],
    ["https://docs.google.com/presentation/d/e/2PACX-1vSomePublishedId/pub", null],
    ["https://example.com/presentation/d/1234567890abcd", null],
    ["not a url", null],
    ["", null],
  ])("extracts Google Slides id from %j -> %j", (url, expected) => {
    expect(extractGoogleSlidesId(url)).toBe(expected);
  });

  it("builds the official export PDF URL", () => {
    const url = "https://docs.google.com/presentation/d/1DeckIdExample_001/export/pdf";
    expect(parseGoogleSlidesLink("https://docs.google.com/presentation/d/1DeckIdExample_001/edit")).toEqual({
      id: "1DeckIdExample_001",
      exportUrl: url,
    });
    expect(buildGoogleSlidesExportUrl("1DeckIdExample_001")).toBe(url);
  });

  it("verifies PDF magic header bytes", () => {
    expect(isPdfBytes(new TextEncoder().encode("%PDF-1.7\n1 0 obj"))).toBe(true);
    expect(isPdfBytes(new TextEncoder().encode("<!doctype html><html>Sign in</html>"))).toBe(false);
    expect(isPdfBytes(new Uint8Array([0x25, 0x50]))).toBe(false);
  });

  it("parses Content-Disposition filenames safely", () => {
    expect(
      extractFilenameFromDisposition(
        'inline; filename="Lecture 4: Graphs?.pdf"; filename*=UTF-8\'\'Lecture%204%20Graphs.pdf',
        "1234567890",
      ),
    ).toBe("Lecture 4 Graphs.pdf");
    expect(extractFilenameFromDisposition('attachment; filename="My/Bad:Name*.pdf"', "1234567890")).toBe(
      "My Bad Name.pdf",
    );
    expect(extractFilenameFromDisposition(undefined, "1234567890")).toBe("Google Slides 12345678.pdf");
  });

  it("produces clear errors for private decks", () => {
    expect(describeGoogleSlidesError(403, "")).toContain("private");
    expect(describeGoogleSlidesError(401, "")).toContain("private");
    expect(
      describeGoogleSlidesError(200, "<html><title>Sign in - Google Accounts</title></html>"),
    ).toContain("private");
    expect(describeGoogleSlidesError(404, "")).toContain("not found");
  });

  it("strips ASCII control characters identically to the legacy regex in sanitizeVaultFilename", () => {
    const legacy = (name: string, fallback: string) =>
      name
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
        .replace(/\s+/g, " ")
        .replace(/\s+\.pdf$/i, ".pdf")
        .trim() || fallback;

    const allControls = Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(i)).join("");
    for (const input of [
      "Clean Deck.pdf",
      "Deck\u0000Name\u0007\u001f.pdf",
      `A${allControls}B/C:D .pdf`,
      allControls,
      "\u0001\u0002 / : * \u001f",
    ]) {
      expect(sanitizeVaultFilename(input, "Fallback.pdf")).toBe(legacy(input, "Fallback.pdf"));
    }
  });
});
