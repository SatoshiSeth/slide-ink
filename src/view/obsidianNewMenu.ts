import type { App, Component, Menu } from "obsidian";
import { el } from "../ui/dom";

const DECK_ICON = "presentation";
const NEW_TAB_BUTTON_CLASS = "slide-ink-new-tab-deck";

export function addDeckToPlusMenu(bar: unknown, onNewDeck: () => void): () => void {
  const target = bar as { createNewMenu?: () => Menu } | null | undefined;
  const original = target?.createNewMenu;
  if (!target || typeof original !== "function") return () => undefined;

  const wasOwn = Object.prototype.hasOwnProperty.call(target, "createNewMenu");
  let active = true;
  const withDeck = (): Menu => {
    const menu = original.call(target);
    if (active) {
      menu.addItem((item) => item.setTitle("Deck").setIcon(DECK_ICON).onClick(onNewDeck));
    }
    return menu;
  };
  target.createNewMenu = withDeck;

  return () => {
    active = false;
    if (target.createNewMenu !== withDeck) return;
    if (wasOwn) target.createNewMenu = original;
    else delete target.createNewMenu;
  };
}

export function addDeckToNewTabPage(listEl: HTMLElement, onNewDeck: () => void): void {
  if (listEl.querySelector(`.${NEW_TAB_BUTTON_CLASS}`)) return;
  const button = el(
    "div",
    {
      doc: listEl.ownerDocument,
      class: `text-icon-button tappable mod-pill empty-state-action ${NEW_TAB_BUTTON_CLASS}`,
      label: "New deck",
      attrs: { role: "button", tabindex: "0" },
      on: {
        click: onNewDeck,
        keydown: (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onNewDeck();
        },
      },
    },
    el("span", { class: "text-button-icon", icon: DECK_ICON }),
    el("span", { class: "text-button-label", text: "New deck" }),
  );
  const goToFile = listEl.querySelector(".lucide-search")?.closest(".empty-state-action");
  listEl.insertBefore(button, goToFile ?? null);
}

export function registerDeckInObsidianNewMenus(
  app: App,
  owner: Component,
  onNewDeck: () => void,
): void {
  const newTabLists = (): HTMLElement[] =>
    app.workspace
      .getLeavesOfType("empty")
      .map((leaf) =>
        leaf.view?.containerEl?.querySelector<HTMLElement>(".empty-state-action-list"),
      )
      .filter((node): node is HTMLElement => Boolean(node));
  const refresh = (): void => {
    for (const listEl of newTabLists()) addDeckToNewTabPage(listEl, onNewDeck);
  };

  app.workspace.onLayoutReady(() => {
    const bar = (app as unknown as { mobileNavbar?: unknown }).mobileNavbar;
    owner.register(addDeckToPlusMenu(bar, onNewDeck));
    refresh();
  });
  owner.registerEvent(app.workspace.on("layout-change", refresh));
  owner.registerEvent(app.workspace.on("active-leaf-change", refresh));
  owner.register(() => {
    for (const listEl of newTabLists()) {
      listEl.querySelector(`.${NEW_TAB_BUTTON_CLASS}`)?.remove();
    }
  });
}
