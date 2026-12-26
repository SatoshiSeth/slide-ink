import { describe, expect, it } from "vitest";
import { formatSlideFilename, parseSlideFilename } from "../../src/deck/id";
import {
  createEmptyDeckPages,
  generatePageKey,
  insertPage,
  isInsertedPageKey,
  mergeDeckPages,
  orderPageKeys,
  parseDeckPages,
  serializeDeckPages,
  setPageRemoved,
  type DeckPagesFile,
} from "../../src/deck/pages";

const none = (): boolean => false;
const size = { width: 960, height: 540, style: "blank" as const };

function insertAt(file: DeckPagesFile, base: number, position: number, nowMs = 1000) {
  return insertPage(file, orderPageKeys(base, file, none), { ...size, position, nowMs });
}

describe("deck pages", () => {
  it("keeps the original order and names when nothing is inserted", () => {
    expect(orderPageKeys(3, createEmptyDeckPages(), none)).toEqual([1, 2, 3]);
  });

  it("inserts at the start, middle and end without changing other keys", () => {
    const start = insertAt(createEmptyDeckPages(), 3, 1);
    const middle = insertAt(start.file, 3, 3);
    const end = insertAt(middle.file, 3, 6);
    expect(orderPageKeys(3, end.file, none)).toEqual([start.key, 1, middle.key, 2, 3, end.key]);
  });

  it("places every insert exactly where it was asked for, also with a clock that runs backwards", () => {
    let file = createEmptyDeckPages();
    let expected = [1, 2, 3, 4];
    for (let i = 0; i < 200; i++) {
      const position = ((i * 7919) % (expected.length + 1)) + 1;
      const next = insertPage(file, orderPageKeys(4, file, none), {
        ...size,
        position,
        nowMs: 5000 - i * 10,
      });
      file = next.file;
      expected = [...expected.slice(0, position - 1), next.key, ...expected.slice(position - 1)];
      expect(orderPageKeys(4, file, none)).toEqual(expected);
    }
  });

  it("merges offline inserts to the same order on both devices and loses none", () => {
    const shared = insertAt(createEmptyDeckPages(), 3, 2);
    let a = shared.file;
    let b = shared.file;
    for (let i = 0; i < 10; i++) {
      a = insertAt(a, 3, (i % 5) + 1, 2000 + i).file;
      b = insertAt(b, 3, (i % 4) + 2, 1500 + i * 90).file;
    }
    const ab = orderPageKeys(3, mergeDeckPages(a, b), none);
    expect(orderPageKeys(3, mergeDeckPages(b, a), none)).toEqual(ab);
    expect(orderPageKeys(3, mergeDeckPages(mergeDeckPages(a, b), a), none)).toEqual(ab);
    expect(new Set(ab).size).toBe(3 + 21);
    expect(ab.filter((key) => key <= 3)).toEqual([1, 2, 3]);
    for (const own of [a, b]) {
      const keys = new Set(orderPageKeys(3, own, none));
      expect(ab.filter((key) => keys.has(key))).toEqual(orderPageKeys(3, own, none));
    }
  });

  it("undoes and redoes an insert, keeps slides that follow it, and never hides ink", () => {
    const first = insertAt(createEmptyDeckPages(), 2, 2);
    const second = insertAt(first.file, 2, 3);
    const undone = setPageRemoved(second.file, first.key, true);
    expect(orderPageKeys(2, undone, none)).toEqual([1, second.key, 2]);
    expect(orderPageKeys(2, undone, (key) => key === first.key)).toEqual([1, first.key, second.key, 2]);
    expect(orderPageKeys(2, mergeDeckPages(undone, second.file), none)).toEqual([1, second.key, 2]);
    const redone = setPageRemoved(undone, first.key, false);
    expect(orderPageKeys(2, mergeDeckPages(undone, redone), none)).toEqual([1, first.key, second.key, 2]);
  });

  it("moves slides to the end when the slide they followed is gone", () => {
    const early = insertAt(createEmptyDeckPages(), 9, 3);
    const late = insertAt(early.file, 9, 10);
    const later = insertAt(late.file, 9, 11);
    expect(orderPageKeys(4, later.file, none)).toEqual([1, 2, early.key, 3, 4, late.key, later.key]);
  });

  it("shows slides whose anchors form a loop", () => {
    const one = insertAt(createEmptyDeckPages(), 1, 2);
    const two = insertAt(one.file, 1, 3);
    const file = { ...two.file, pages: two.file.pages.map((p) => (p.key === one.key ? { ...p, after: two.key } : p)) };
    expect(new Set(orderPageKeys(1, file, none))).toEqual(new Set([1, one.key, two.key]));
  });

  it("keeps unknown fields and rejects broken files", () => {
    const { file } = insertAt({ ...createEmptyDeckPages(), basePages: 4, future: "x" }, 4, 2);
    const extended = { ...file, pages: file.pages.map((page) => ({ ...page, copyOf: 3 })) };
    const parsed = parseDeckPages(JSON.parse(JSON.stringify(extended)));
    expect(parsed).toEqual(extended);
    expect(mergeDeckPages(parsed!, createEmptyDeckPages()).future).toBe("x");
    expect(parseDeckPages({ version: 1, pages: "x" })).toBeNull();
    expect(parseDeckPages({ version: 2, pages: [] })).toBeNull();
  });

  it("keeps readable slides next to an entry it cannot read, and writes that entry back", () => {
    const { file, key } = insertAt(createEmptyDeckPages(), 3, 2);
    const broken = { key: "later version", after: 1 };
    const newStyle = { ...file.pages[0]!, key: key + 1, style: "dotted" };
    const text = JSON.stringify({ ...file, pages: [broken, ...file.pages, newStyle] });
    const parsed = parseDeckPages(JSON.parse(text))!;
    expect(orderPageKeys(3, parsed, none)).toEqual([1, key + 1, key, 2, 3]);
    const merged = mergeDeckPages(parsed, insertAt(parsed, 3, 1).file);
    const saved = JSON.parse(serializeDeckPages(merged)) as { pages: unknown[]; unreadable?: unknown };
    expect(saved.pages).toHaveLength(4);
    expect(saved.pages).toContainEqual(broken);
    expect(saved.unreadable).toBeUndefined();
    expect(parseDeckPages(saved)).toEqual(merged);
  });

  it("uses keys that fit the ink file names older versions read", () => {
    for (let i = 0; i < 2000; i++) {
      const key = generatePageKey();
      expect(isInsertedPageKey(key)).toBe(true);
      expect(parseSlideFilename(formatSlideFilename(key))).toEqual({ slide: key, isConflict: false });
    }
  });
});
