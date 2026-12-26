import { describe, expect, it } from "vitest";
import {
  isSlideInkError,
  sanitizeEngineErrorMessage,
  sanitizeError,
  sanitizePluginStack,
} from "../../src/report/sanitize";

describe("sanitizeError allowlist", () => {
  it("drops free-text messages for Error, including spaced, non-Latin, and extensionless names", () => {
    const err1 = Object.assign(new Error("Could not find My Secret Deck"), {
      stack: "Error: Could not find My Secret Deck\n    at loadPdfDeck (plugin:slide-ink:88:12)",
    });
    const s1 = sanitizeError(err1);
    expect(s1).toMatchObject({ name: "Error", message: "" });
    expect(s1.code).toBeUndefined();
    expect(s1.stack).toContain("at loadPdfDeck (plugin:slide-ink:88:12)");

    const s2 = sanitizeError(new Error("Failed to open 経済学入門 第3回 in 大学の講義"));
    expect(s2).toMatchObject({ name: "Error", message: "" });
  });

  it("extracts errno-style codes while dropping the free-text message and paths", () => {
    const err = new Error(
      "ENOENT: no such file or directory, open /Users/alice/Library/Mobile Documents/iCloud~md~obsidian/Documents/My Secret Vault/CS 101/Lecture 4.pdf",
    );
    expect(sanitizeError(err)).toMatchObject({ name: "Error", code: "ENOENT", message: "" });

    const coded = Object.assign(new Error("Permission denied for 秘密のノート"), { code: "EACCES" });
    expect(sanitizeError(coded)).toMatchObject({ name: "Error", code: "EACCES", message: "" });
  });

  it("never keeps SyntaxError messages such as JSON.parse quoting note text", () => {
    let caught: unknown;
    try {
      JSON.parse("Confidential lecture notes about Project Orion");
    } catch (err) {
      caught = err;
    }
    const s = sanitizeError(caught);
    expect(s).toMatchObject({ name: "SyntaxError", message: "" });
    expect(JSON.stringify(s)).not.toMatch(/Confidential|Project Orion/);
  });

  it("keeps cleaned messages only for TypeError, ReferenceError, and RangeError", () => {
    const st = sanitizeError(
      new TypeError(
        "Cannot read properties of null (reading 'secretProp') from https://docs.google.com/presentation/d/1AbCd/edit at /Users/alice/Library/Mobile Documents/iCloud~md~obsidian/Documents/My Vault/講義.pdf",
      ),
    );
    expect(st.name).toBe("TypeError");
    expect(st.message).toContain("Cannot read properties of null");
    expect(st.message).not.toMatch(/secretProp|docs\.google\.com|alice|My Vault|講義/);

    const sr = sanitizeError(new ReferenceError('Identifier "秘密" is not defined'));
    expect(sr.name).toBe("ReferenceError");
    expect(sr.message).not.toContain("秘密");
    expect(sr.message).toContain("is not defined");

    expect(sanitizeError(new RangeError("Invalid array length")).message).toBe("Invalid array length");
    expect(sanitizeError(new URIError("URI malformed: https://docs.google.com/presentation/d/secret")).message).toBe(
      "",
    );
  });

  it("caps long engine error messages and strips all quote styles, URLs, and paths", () => {
    const clean = sanitizeEngineErrorMessage(
      'Type mismatch 「秘密」 "Secret" `backtick` ‘curly’ C:\\Users\\Bob\\Deck.pdf https://example.com/a ' +
        "x".repeat(250),
    );
    expect(clean).not.toMatch(/秘密|Secret|backtick|curly|Bob|example\.com/);
    expect(clean.length).toBeLessThanOrEqual(160);
    expect(clean.endsWith("...")).toBe(true);
  });
});

describe("sanitizePluginStack and isSlideInkError", () => {
  it("keeps only Slide Ink frames and strips local user paths from them", () => {
    const cleaned = sanitizePluginStack(
      [
        "TypeError: Cannot read properties of null",
        "    at renderPdfBaseSlide (plugin:slide-ink:412:18)",
        "    at DeckView.loadPdfDeck (/Users/alice/Vault/Secret/.obsidian/plugins/slide-ink/main.js:1204:9)",
        "    at DataviewApi.query (plugin:dataview:99:12)",
        "    at app.js:1:23456",
        "    at Object.saveSlideInk (plugin:slide-ink:88:4)",
      ].join("\n"),
    );
    expect(cleaned).toContain("at renderPdfBaseSlide (plugin:slide-ink:412:18)");
    expect(cleaned).toContain("at DeckView.loadPdfDeck (plugin:slide-ink:1204:9)");
    expect(cleaned).toContain("at Object.saveSlideInk (plugin:slide-ink:88:4)");
    expect(cleaned).not.toMatch(/alice|Secret|dataview|app\.js/);
  });

  it.each([
    ["Error: Boom\n    at onOpen (plugin:slide-ink:42:10)\n    at app.js:1:100", undefined, true],
    ["Error: Other\n    at run (plugin:dataview:12:5)\n    at app.js:1:100", undefined, false],
    ["Error: fail\n    at broken (plugin:templater:10:2)\n    at wrapper (plugin:slide-ink:50:3)", undefined, false],
    ["Error: Core\n    at e.onload (app://obsidian.md/app.js:1:999)", undefined, false],
    [undefined, "plugin:slide-ink", true],
    [undefined, "plugin:calendar", false],
  ] as const)("attributes error stack %# -> %s", (stack, filename, expected) => {
    const err = new Error("msg");
    if (stack) err.stack = stack;
    expect(isSlideInkError(err, filename)).toBe(expected);
  });

  it("caps stack frames at 5", () => {
    const err = new TypeError("Bad value");
    err.stack = [
      err.message,
      ...Array.from({ length: 7 }, (_, i) => `    at f${i + 1} (plugin:slide-ink:${i + 1}:${i + 1})`),
    ].join("\n");
    const sanitized = sanitizeError(err);
    expect(sanitized.stack.split("\n")).toHaveLength(5);
    expect(sanitized.stack).not.toContain("f6");
  });
});
