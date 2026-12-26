import { describe, expect, it, vi } from "vitest";
vi.mock("obsidian", () => ({ setIcon: () => undefined }));

import { addDeckToPlusMenu } from "../../src/view/obsidianNewMenu";

class FakeMenu {
  readonly items: Array<{ title: string; click: () => void }> = [];

  addItem(build: (item: unknown) => void): this {
    const entry = { title: "", click: () => undefined as void };
    const item = {
      setTitle: (title: string) => ((entry.title = title), item),
      setIcon: () => item,
      onClick: (click: () => void) => ((entry.click = click), item),
    };
    build(item);
    this.items.push(entry);
    return this;
  }
}

class FakeNavbar {
  readonly first = "Note";

  createNewMenu(): FakeMenu {
    return new FakeMenu().addItem((item) => {
      (item as { setTitle(title: string): void }).setTitle(this.first);
    });
  }
}

const titles = (bar: FakeNavbar) => bar.createNewMenu().items.map((item) => item.title);

describe("Deck in Obsidian's plus menu", () => {
  it("adds one entry after Obsidian's own and opens the new deck window", () => {
    const bar = new FakeNavbar();
    const onNewDeck = vi.fn();
    const restore = addDeckToPlusMenu(bar, onNewDeck);
    expect(titles(bar)).toEqual(["Note", "Deck"]);
    expect(titles(bar)).toEqual(["Note", "Deck"]);
    bar.createNewMenu().items[1]!.click();
    expect(onNewDeck).toHaveBeenCalledTimes(1);

    restore();
    expect(titles(bar)).toEqual(["Note"]);
    expect(Object.keys(bar)).toEqual(["first"]);
  });

  it("stays out of the way when another plugin wrapped the menu later", () => {
    const bar = new FakeNavbar();
    const restore = addDeckToPlusMenu(bar, () => undefined);
    const inner = bar.createNewMenu;
    bar.createNewMenu = () =>
      inner.call(bar).addItem((item) => {
        (item as { setTitle(title: string): void }).setTitle("Other");
      });
    restore();
    expect(titles(bar)).toEqual(["Note", "Other"]);
  });

  it("does nothing when Obsidian has no such menu", () => {
    for (const bar of [undefined, null, {}, { createNewMenu: 3 }]) {
      expect(() => addDeckToPlusMenu(bar, () => undefined)()).not.toThrow();
    }
  });
});
