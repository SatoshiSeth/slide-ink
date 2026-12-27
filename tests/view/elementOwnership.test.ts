import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("obsidian", () => ({ setIcon: () => undefined }));

import { LaserOverlay } from "../../src/present/laser";
import { createInkSurface } from "../../src/ink";
import { el } from "../../src/ui/dom";
import { createElIn } from "../../src/util/createElIn";
import { addDeckToNewTabPage } from "../../src/view/obsidianNewMenu";
import { createOtherDocument, installMockDom, MockElement, type MockDomEnv } from "../ink/mockDom";

let env: MockDomEnv;
beforeEach(() => {
  env = installMockDom();
});
afterEach(() => env.cleanup());

const popoutHost = () => {
  const popout = createOtherDocument(window);
  const host = new MockElement("div");
  host.ownerDocument = popout;
  return { popout, host };
};

describe("elements belong to the window they are shown in", () => {
  it("adopts a new element into another document and leaves the main one alone", () => {
    const { popout } = popoutHost();
    const moved = createElIn(popout as unknown as Document, "canvas");
    expect(moved.ownerDocument).toBe(popout);
    expect(moved.tagName).toBe("CANVAS");

    const adoptNode = vi.fn();
    Object.assign(document, { adoptNode });
    expect(createElIn(document, "div").ownerDocument).toBe(document);
    expect(adoptNode).not.toHaveBeenCalled();
  });

  it("builds interface elements in the given document, and in the main one without it", () => {
    const { popout } = popoutHost();
    expect(el("div", { doc: popout as unknown as Document, class: "a" }).ownerDocument).toBe(popout);
    expect(el("button", { class: "b" }).ownerDocument).toBe(document);
  });

  it("gives the laser and ink canvases the document of a pop-out window", () => {
    const { popout, host } = popoutHost();
    const laser = new LaserOverlay({ host: host as unknown as HTMLElement });
    expect(host.children.at(-1)?.ownerDocument).toBe(popout);
    laser.destroy();

    const surface = createInkSurface({
      host: host as unknown as HTMLElement,
      size: { width: 960, height: 540 },
      strokes: [],
      onChange: () => undefined,
      onActiveChange: () => undefined,
    });
    expect(host.children.find((child) => child.tagName === "CANVAS")?.ownerDocument).toBe(popout);
    surface.destroy();
  });

  it("adds the New deck button to a new tab page in a pop-out window", () => {
    const { popout, host } = popoutHost();
    const insertBefore = vi.fn();
    Object.assign(host, { querySelector: () => null, insertBefore });
    const onNewDeck = vi.fn();
    addDeckToNewTabPage(host as unknown as HTMLElement, onNewDeck);

    const button = insertBefore.mock.calls[0]![0] as MockElement;
    expect(button.ownerDocument).toBe(popout);
    expect(button.children.map((child) => child.className)).toEqual(["text-button-icon", "text-button-label"]);
    expect([...button.attributes]).toEqual([["aria-label", "New deck"], ["role", "button"], ["tabindex", "0"]]);
    button.dispatch("click", {});
    button.dispatch("keydown", { key: "Enter" });
    button.dispatch("keydown", { key: "a" });
    expect(onNewDeck).toHaveBeenCalledTimes(2);
  });
});
