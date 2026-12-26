import { setIcon } from "obsidian";
import type { DeckLayer } from "../contracts";
import { el } from "../ui/dom";
import { clamp } from "../util/numbers";
import { blockPointerBubble, buildSwatchRow, onClickStop, placeFloatingBar } from "./toolStyleControls";

const SELECTION_SWATCHES = [
  "#1c1c1e",
  "#1d4ed8",
  "#dc2626",
  "#15803d",
  "#7c3aed",
  "#ea580c",
  "#0f766e",
  "#facc15",
  "#ffffff",
];

export interface SelectionBarState {
  count: number;
  isGrouped: boolean;
  canRecolor: boolean;
  currentColor: string | null;
  layers?: readonly DeckLayer[];
  currentLayerId?: string | null;
  handleClearancePx?: number;
}

export interface SelectionBarCallbacks {
  onGroup(): void;
  onUngroup(): void;
  onDuplicate(): void;
  onRecolor(color: string): void;
  onBringToFront(): void;
  onSendToBack(): void;
  onMoveToLayer(layerId: string): void;
  onDelete(): void;
}

export interface ClientRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export class SelectionBar {
  readonly rootEl: HTMLDivElement;
  private readonly callbacks: SelectionBarCallbacks;
  private readonly groupBtn: HTMLButtonElement;
  private readonly groupIconEl: HTMLSpanElement;
  private readonly groupLabelEl: HTMLSpanElement;
  private readonly colorBtn: HTMLButtonElement;
  private readonly colorDotEl: HTMLSpanElement;
  private readonly layerBtn: HTMLButtonElement;
  private readonly selectionButtons: HTMLButtonElement[];
  private popoverEl: HTMLDivElement | null = null;
  private openPopoverKind: "color" | "layer" | null = null;
  private state: SelectionBarState = { count: 0, isGrouped: false, canRecolor: true, currentColor: null };
  private visible = false;
  private hiddenForGesture = false;
  private lastViewportRect: ClientRectLike | null = null;

  constructor(parent: HTMLElement, callbacks: SelectionBarCallbacks) {
    this.callbacks = callbacks;

    const makeBtn = (
      action: string,
      icon: string,
      text: string,
      title: string,
      onClick: () => void,
      extraClass?: string,
    ): HTMLButtonElement =>
      el(
        "button",
        {
          class: extraClass ? `slide-ink-selection-btn ${extraClass}` : "slide-ink-selection-btn",
          title,
          label: title,
          data: { action },
          on: { click: onClickStop(onClick) },
        },
        el("span", { class: "slide-ink-selection-icon", icon }),
        el("span", { class: "slide-ink-selection-label", text }),
      );

    this.groupIconEl = el("span", { class: "slide-ink-selection-icon" });
    this.groupLabelEl = el("span", { class: "slide-ink-selection-label" });
    this.groupBtn = el("button", {
      class: "slide-ink-selection-btn",
      data: { action: "group" },
      on: {
        click: onClickStop(() => {
          this.closePopover();
          if (this.state.isGrouped) callbacks.onUngroup();
          else callbacks.onGroup();
        }),
      },
    }, this.groupIconEl, this.groupLabelEl);

    const actionRows: Array<[string, string, string, string, () => void, string?]> = [
      ["duplicate", "copy", "Duplicate", "Duplicate (Cmd+D)", () => callbacks.onDuplicate()],
      ["bring-to-front", "arrow-up-to-line", "Front", "Bring to front", () => callbacks.onBringToFront()],
      ["send-to-back", "arrow-down-to-line", "Back", "Send to back", () => callbacks.onSendToBack()],
      ["delete", "trash-2", "Delete", "Delete (Delete)", () => callbacks.onDelete(), "is-danger"],
    ];
    const [duplicateBtn, frontBtn, backBtn, deleteBtn] = actionRows.map(
      ([action, icon, text, title, run, extra]) =>
        makeBtn(action, icon, text, title, () => {
          this.closePopover();
          run();
        }, extra),
    );
    const dup = duplicateBtn!;
    const front = frontBtn!;
    const back = backBtn!;
    const del = deleteBtn!;
    this.selectionButtons = [dup, front, back, del];

    this.colorDotEl = el("span", { class: "slide-ink-selection-color-dot" });
    const colorIcon = el(
      "span",
      { class: "slide-ink-selection-icon slide-ink-selection-color-icon" },
      this.colorDotEl,
    );
    this.colorBtn = el("button", {
      class: "slide-ink-selection-btn",
      title: "Colour",
      label: "Colour",
      data: { action: "color" },
      on: {
        click: onClickStop(() => {
          if (this.openPopoverKind === "color") this.closePopover();
          else this.openColorPopover();
        }),
      },
    }, colorIcon, el("span", { class: "slide-ink-selection-label", text: "Colour" }));

    this.layerBtn = makeBtn("move-layer", "layers", "Layer", "Move selection to layer", () => {
      if (this.openPopoverKind === "layer") this.closePopover();
      else this.openLayerPopover();
    });

    const divider = el("span", { class: "slide-ink-selection-divider", attrs: { "aria-hidden": "true" } });
    this.rootEl = el(
      "div",
      {
        class: "slide-ink-selection-bar",
        label: "Selection actions",
        hidden: true,
        data: { testid: "selection-action-bar" },
        attrs: { role: "toolbar" },
      },
      this.groupBtn,
      dup,
      this.colorBtn,
      front,
      back,
      this.layerBtn,
      divider,
      del,
    );
    blockPointerBubble(this.rootEl, true);
    parent.appendChild(this.rootEl);
  }

  show(state: SelectionBarState): void {
    this.state = { ...state };
    this.visible = state.count > 0;
    this.renderState();
    this.syncVisibility();
  }

  hide(): void {
    this.visible = false;
    this.closePopover();
    this.syncVisibility();
  }

  setHiddenForGesture(hidden: boolean): void {
    if (this.hiddenForGesture === hidden) return;
    this.hiddenForGesture = hidden;
    if (hidden) this.closePopover();
    this.syncVisibility();
  }

  position(selectionRect: ClientRectLike, viewportRect: ClientRectLike, hostRect: ClientRectLike): void {
    this.lastViewportRect = viewportRect;
    if (!this.visible || this.hiddenForGesture) return;
    placeFloatingBar(
      this.rootEl,
      selectionRect,
      viewportRect,
      hostRect,
      this.rootEl.offsetWidth || 320,
      this.rootEl.offsetHeight || 54,
      this.state.handleClearancePx ?? 14,
    );
    if (this.popoverEl) this.positionPopover();
  }

  closeColorPopover(): void {
    this.closePopover();
  }

  closePopover(): void {
    this.popoverEl?.remove();
    this.popoverEl = null;
    this.openPopoverKind = null;
    for (const button of [this.colorBtn, this.layerBtn]) {
      button.classList.remove("is-active");
      button.setAttribute("aria-expanded", "false");
    }
  }

  destroy(): void {
    this.closePopover();
    this.rootEl.remove();
  }

  private syncVisibility(): void {
    this.rootEl.hidden = !this.visible || this.hiddenForGesture;
  }

  private renderState(): void {
    const { count, isGrouped, canRecolor, currentColor, layers } = this.state;
    let groupTip = "Group (Cmd+G)";
    if (isGrouped) groupTip = "Ungroup (Cmd+Shift+G)";
    else if (count < 2) groupTip = "Select 2 or more items to group";
    this.groupBtn.dataset.action = isGrouped ? "ungroup" : "group";
    this.groupBtn.disabled = !isGrouped && count < 2;
    this.groupBtn.setAttribute("aria-label", groupTip);
    this.groupBtn.title = groupTip;
    this.groupIconEl.replaceChildren();
    setIcon(this.groupIconEl, isGrouped ? "ungroup" : "group");
    this.groupLabelEl.textContent = isGrouped ? "Ungroup" : "Group";

    this.colorDotEl.style.backgroundColor = currentColor ?? "#1c1c1e";
    this.colorBtn.disabled = !canRecolor;
    this.colorBtn.setAttribute("aria-expanded", String(this.openPopoverKind === "color"));

    const hasMultipleLayers = (layers ?? []).filter((layer) => !layer.deleted).length > 1;
    this.layerBtn.hidden = !hasMultipleLayers;
    this.layerBtn.disabled = !hasMultipleLayers;
    this.layerBtn.setAttribute("aria-expanded", String(this.openPopoverKind === "layer"));

    for (const button of this.selectionButtons) button.disabled = count <= 0;
  }

  private mountPopover(popover: HTMLDivElement, kind: "color" | "layer", button: HTMLButtonElement): void {
    blockPointerBubble(popover);
    this.rootEl.appendChild(popover);
    this.popoverEl = popover;
    this.openPopoverKind = kind;
    button.classList.add("is-active");
    button.setAttribute("aria-expanded", "true");
    this.positionPopover();
  }

  private openColorPopover(): void {
    this.closePopover();
    const swatches = buildSwatchRow({
      swatches: SELECTION_SWATCHES,
      theme: "deck",
      initialColor: this.state.currentColor,
      ariaPrefix: "Colour ",
      customLabel: "Custom colour",
      inputEvent: "change",
      stopClick: true,
      onSelect: (color) => {
        this.callbacks.onRecolor(color);
        this.closePopover();
      },
    });
    const popover = el("div", {
      class: "slide-ink-selection-color-popover",
      label: "Selection colour",
      data: { testid: "selection-color-popover" },
      attrs: { role: "dialog" },
    }, swatches.rowEl);
    this.mountPopover(popover, "color", this.colorBtn);
  }

  private openLayerPopover(): void {
    this.closePopover();
    const liveLayers = (this.state.layers ?? []).filter((layer) => !layer.deleted).reverse();
    if (liveLayers.length === 0) return;

    const rows = liveLayers.map((layer) =>
      el("button", {
        class:
          layer.id === this.state.currentLayerId
            ? "slide-ink-menu-row-btn is-active"
            : "slide-ink-menu-row-btn",
        text: layer.locked ? `${layer.name} (locked)` : layer.name,
        disabled: layer.locked,
        data: { targetLayer: layer.id },
        on: {
          click: onClickStop(() => {
            this.callbacks.onMoveToLayer(layer.id);
            this.closePopover();
          }),
        },
      }),
    );
    const popover = el("div", {
      class: "slide-ink-selection-color-popover slide-ink-selection-layer-popover",
      label: "Move to layer",
      data: { testid: "selection-layer-popover" },
      attrs: { role: "menu" },
    }, ...rows);
    this.mountPopover(popover, "layer", this.layerBtn);
  }

  private positionPopover(): void {
    const popover = this.popoverEl;
    if (!popover || !this.lastViewportRect) return;
    const barRect = this.rootEl.getBoundingClientRect();
    const popWidth = popover.offsetWidth || 256;
    const popHeight = popover.offsetHeight || 112;
    const margin = 8;
    const spaceBelow = this.lastViewportRect.bottom - barRect.bottom - margin;
    const placeAbove = spaceBelow < popHeight + 6 && barRect.top - this.lastViewportRect.top >= popHeight + 6;
    popover.style.top = placeAbove ? `${-(popHeight + 6)}px` : `${barRect.height + 6}px`;
    const minLeft = this.lastViewportRect.left + margin;
    const maxLeft = Math.max(minLeft, this.lastViewportRect.right - popWidth - margin);
    const desiredLeft = barRect.left + (barRect.width - popWidth) * 0.5;
    popover.style.left = `${Math.round(clamp(desiredLeft, minLeft, maxLeft) - barRect.left)}px`;
  }
}
