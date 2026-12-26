import type { DeckLayer } from "../contracts";
import { getLiveLayers } from "../deck/layers";
import { el } from "../ui/dom";
import { clamp } from "../util/numbers";
import { blockPointerBubble, createPopoverScrim, onClickStop } from "./toolStyleControls";

export interface LayersPanelState {
  layers: readonly DeckLayer[];
  activeLayerId: string;
  itemCountsByLayer: ReadonlyMap<string, number>;
  hasSelection: boolean;
}

export interface LayersPanelCallbacks {
  onSelectActive(layerId: string): void;
  onAddLayer(): void;
  onRenameLayer(layerId: string, name: string): void;
  onToggleHidden(layerId: string, hidden: boolean): void;
  onToggleLocked(layerId: string, locked: boolean): void;
  onReorderLayer(layerId: string, direction: "up" | "down"): void;
  onDeleteLayer(layerId: string): void;
  onMoveSelectionToLayer(layerId: string): void;
  onClose(): void;
}

export class LayersPanel {
  private readonly parent: HTMLElement;
  private readonly callbacks: LayersPanelCallbacks;
  private scrimEl: HTMLDivElement | null = null;
  private openDoc: Document | null = null;
  private panelEl: HTMLDivElement | null = null;
  private renamingLayerId: string | null = null;
  private state: LayersPanelState | null = null;
  private anchorRect: DOMRect | null = null;
  private readonly onKeyDown: (event: KeyboardEvent) => void;

  constructor(parent: HTMLElement, callbacks: LayersPanelCallbacks) {
    this.parent = parent;
    this.callbacks = callbacks;
    this.onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !this.isOpen()) return;
      if (this.renamingLayerId) {
        this.renamingLayerId = null;
        this.renderContent();
        return;
      }
      this.close();
    };
  }

  isOpen(): boolean {
    return this.panelEl !== null;
  }

  open(state: LayersPanelState, anchorEl?: HTMLElement | null): void {
    this.state = state;
    this.anchorRect = anchorEl ? anchorEl.getBoundingClientRect() : null;
    if (!this.panelEl) {
      this.scrimEl = createPopoverScrim(this.parent, () => this.close());
      const panel = el("div", {
        class: "slide-ink-layers-panel",
        label: "Layers",
        data: { testid: "layers-panel" },
        attrs: { role: "dialog" },
      });
      blockPointerBubble(panel);
      this.parent.appendChild(panel);
      this.panelEl = panel;
      this.openDoc = this.parent.ownerDocument;
      this.openDoc.addEventListener("keydown", this.onKeyDown);
    }
    this.refresh();
  }

  update(state: LayersPanelState): void {
    this.state = state;
    if (this.panelEl) this.refresh();
  }

  close(): void {
    this.destroy();
    this.callbacks.onClose();
  }

  destroy(): void {
    this.renamingLayerId = null;
    this.panelEl?.remove();
    this.panelEl = null;
    this.scrimEl?.remove();
    this.scrimEl = null;
    this.openDoc?.removeEventListener("keydown", this.onKeyDown);
    this.openDoc = null;
  }

  private refresh(): void {
    this.renderContent();
    const panel = this.panelEl;
    if (!panel) return;
    const parentRect = this.parent.getBoundingClientRect();
    const panelWidth = panel.offsetWidth || 304;
    const margin = 8;
    const topPx = this.anchorRect
      ? Math.max(52, Math.round(this.anchorRect.bottom - parentRect.top + 4))
      : 56;
    const maxLeft = Math.max(margin, parentRect.width - panelWidth - margin);
    const preferredLeft = this.anchorRect ? Math.round(this.anchorRect.left - parentRect.left) : maxLeft;
    panel.style.top = `${topPx}px`;
    panel.style.left = `${clamp(preferredLeft, margin, maxLeft)}px`;
  }

  private renderContent(): void {
    const panel = this.panelEl;
    const state = this.state;
    if (!panel || !state) return;
    panel.replaceChildren();

    const addBtn = el("button", {
      class: "slide-ink-layers-add-btn",
      label: "Add layer",
      data: { layerAction: "add" },
      on: { click: onClickStop(() => this.callbacks.onAddLayer()) },
    }, el("span", { class: "slide-ink-selection-icon", icon: "plus" }), el("span", { text: "Add" }));
    const header = el(
      "div",
      { class: "slide-ink-layers-header" },
      el("span", { class: "slide-ink-layers-title", text: "Layers" }),
      addBtn,
    );

    const liveAsc = getLiveLayers(state.layers);
    const visualOrder = liveAsc.slice().reverse();
    const canDelete = liveAsc.length > 1;
    const rows = visualOrder.map((layer, index) =>
      this.buildLayerRow(layer, index, visualOrder.length, canDelete, state),
    );
    panel.append(header, el("div", { class: "slide-ink-layers-list", attrs: { role: "list" } }, ...rows));

    if (state.hasSelection && liveAsc.length > 0) {
      const active = liveAsc.find((layer) => layer.id === state.activeLayerId) ?? liveAsc[0]!;
      const moveBtn = el("button", {
        class: "slide-ink-layers-move-btn",
        text: `Move selection to "${active.name}"`,
        disabled: active.hidden || active.locked,
        data: { layerAction: "move-selection" },
        on: { click: onClickStop(() => this.callbacks.onMoveSelectionToLayer(active.id)) },
      });
      panel.appendChild(el("div", { class: "slide-ink-layers-footer" }, moveBtn));
    }
  }

  private buildLayerRow(
    layer: DeckLayer,
    index: number,
    total: number,
    canDelete: boolean,
    state: LayersPanelState,
  ): HTMLDivElement {
    const { id, name, hidden, locked } = layer;
    const cb = this.callbacks;
    const rowClasses = ["slide-ink-layer-row"];
    if (id === state.activeLayerId) rowClasses.push("is-active");
    if (hidden) rowClasses.push("is-hidden");
    if (locked) rowClasses.push("is-locked");

    const startRename = (): void => {
      this.renamingLayerId = id;
      this.renderContent();
    };

    const mainBtn = el("div", {
      class: "slide-ink-layer-main",
      on: {
        click: onClickStop(() => {
          if (this.renamingLayerId !== id) cb.onSelectActive(id);
        }),
      },
    });

    if (this.renamingLayerId === id) {
      const input = Object.assign(
        el("input", {
          class: "slide-ink-layer-rename-input",
          label: "Layer name",
          data: { layerRename: id },
        }),
        { type: "text", value: name },
      );
      const commitRename = (): void => {
        const nextName = input.value.trim();
        this.renamingLayerId = null;
        if (nextName && nextName !== name) cb.onRenameLayer(id, nextName);
        else this.renderContent();
      };
      input.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          commitRename();
        } else if (event.key === "Escape") {
          event.preventDefault();
          this.renamingLayerId = null;
          this.renderContent();
        }
      });
      input.addEventListener("blur", commitRename);
      mainBtn.appendChild(input);
      window.requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
    } else {
      const count = state.itemCountsByLayer.get(id) ?? 0;
      const nameEl = el("span", {
        class: "slide-ink-layer-name",
        text: name,
        on: { dblclick: onClickStop(startRename) },
      });
      mainBtn.append(nameEl, el("span", { class: "slide-ink-layer-count", text: String(count) }));
    }

    const iconBtn = (
      action: string,
      icon: string,
      label: string,
      onClick: () => void,
      opts: { active?: boolean; disabled?: boolean; extra?: string } = {},
    ): HTMLButtonElement => {
      const classes = ["slide-ink-layer-icon-btn"];
      if (opts.active) classes.push("is-active");
      if (opts.extra) classes.push(opts.extra);
      return el("button", {
        class: classes.join(" "),
        title: label,
        label,
        disabled: opts.disabled,
        data: { layerAction: action, layerId: id },
        on: { click: onClickStop(onClick) },
      }, el("span", { class: "slide-ink-selection-icon", icon }));
    };

    const controls = el(
      "div",
      { class: "slide-ink-layer-controls" },
      iconBtn("rename", "pencil", `Rename ${name}`, startRename),
      iconBtn("toggle-hide", hidden ? "eye-off" : "eye", `${hidden ? "Show" : "Hide"} ${name}`, () => {
        cb.onToggleHidden(id, !hidden);
      }, { active: hidden }),
      iconBtn("toggle-lock", locked ? "lock" : "unlock", `${locked ? "Unlock" : "Lock"} ${name}`, () => {
        cb.onToggleLocked(id, !locked);
      }, { active: locked }),
      iconBtn("move-up", "chevron-up", `Move ${name} up`, () => cb.onReorderLayer(id, "up"), {
        disabled: index === 0,
      }),
      iconBtn("move-down", "chevron-down", `Move ${name} down`, () => cb.onReorderLayer(id, "down"), {
        disabled: index === total - 1,
      }),
      iconBtn("delete", "trash-2", `Delete ${name}`, () => cb.onDeleteLayer(id), {
        disabled: !canDelete,
        extra: "is-danger",
      }),
    );

    return el(
      "div",
      { class: rowClasses.join(" "), data: { layerId: id }, attrs: { role: "listitem" } },
      mainBtn,
      controls,
    );
  }
}
