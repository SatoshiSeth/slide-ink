import type { ActiveTool, InkTool, ToolStyle } from "../contracts";
import type { ToolPreset } from "../deck/types";
import { el } from "../ui/dom";
import { clamp } from "../util/numbers";
import {
  INK_TOOL_SPECS,
  buildStyleControls,
  clampOpacity,
  createPopoverScrim,
  onClickStop,
  setPressed,
} from "./toolStyleControls";

const WIDE_THRESHOLD_PX = 740;
const PHONE_THRESHOLD_PX = 476;

type LayoutTier = "wide" | "medium" | "phone";
type InsertMode = "image" | "insert" | "add-slide";
type PopoverTarget = "pen-0" | "pen-1" | "pen-2" | "pencil" | "highlighter" | InsertMode;
type SimpleKey =
  | "eraser"
  | "select"
  | "image"
  | "text"
  | "addSlide"
  | "insert"
  | "layers"
  | "undo"
  | "redo";

const INSERT_META: Record<InsertMode, { testid: string; label: string }> = {
  image: { testid: "image-insert-popover", label: "Add image" },
  "add-slide": { testid: "add-slide-popover", label: "Add slide" },
  insert: { testid: "insert-popover", label: "Insert" },
};

export interface ToolbarState {
  penPresets: [ToolPreset, ToolPreset, ToolPreset];
  selectedPenIndex: number;
  pencil: ToolStyle;
  highlighter: ToolStyle;
  activeTool: ActiveTool;
  canUndo: boolean;
  canRedo: boolean;
  currentSlide: number;
  totalSlides: number;
  layersOpen?: boolean;
  activeLayerBlocked?: boolean;
}

export interface ToolbarCallbacks {
  onSelectPen(index: number): void;
  onUpdatePen(index: number, style: ToolStyle): void;
  onSelectPencil(): void;
  onUpdatePencil(style: ToolStyle): void;
  onSelectHighlighter(): void;
  onUpdateHighlighter(style: ToolStyle): void;
  onSelectEraser(): void;
  onSelectSelect(): void;
  onSelectText(): void;
  onInsertSystemImage(): void;
  onInsertVaultImage(): void;
  onInsertSlideBefore(): void;
  onInsertSlideAfter(): void;
  onToggleLayers(anchorEl?: HTMLElement | null): void;
  onUndo(): void;
  onRedo(): void;
}

function createSampleEl(isPencil: boolean): HTMLSpanElement {
  const sampleClass = isPencil
    ? "slide-ink-stroke-sample slide-ink-stroke-sample-pencil"
    : "slide-ink-stroke-sample";
  return el(
    "span",
    { class: sampleClass, attrs: { "aria-hidden": "true" } },
    el("span", { class: "slide-ink-stroke-sample-fill" }),
  );
}

function paintSample(
  sampleEl: HTMLSpanElement,
  color: string,
  width: number,
  opacity: number,
  highlighter: boolean,
): void {
  const px = highlighter ? clamp(4 + ((width - 8) / 24) * 6, 4, 10) : clamp(1.5 + width * 0.65, 2, 8);
  const clamped = clampOpacity(opacity, 1);
  sampleEl.style.height = `${Math.round(px * 2) / 2}px`;
  sampleEl.dataset.opacity = String(Math.round(clamped * 100));
  const fill = (sampleEl.firstElementChild as HTMLElement | null) ?? sampleEl;
  fill.style.backgroundColor = color;
  fill.style.opacity = String(clamped);
}

function renderStrokeBtn(
  button: HTMLButtonElement,
  sample: HTMLSpanElement,
  active: boolean,
  name: string,
  style: ToolStyle,
  shortcut: string,
  highlighter = false,
): void {
  const opacity = style.opacity ?? (highlighter ? 0.34 : 1);
  setPressed(button, active);
  paintSample(sample, style.color, style.width, opacity, highlighter);
  const pct = Math.round(opacity * 100);
  button.setAttribute(
    "aria-label",
    `${name}, width ${style.width.toFixed(1)}, opacity ${pct}% (shortcut ${shortcut})`,
  );
}

export class DeckToolbar {
  readonly rootEl: HTMLDivElement;
  private doc: Document;
  private readonly callbacks: ToolbarCallbacks;
  private readonly toolsGroup: HTMLDivElement;
  private readonly penButtons: HTMLButtonElement[] = [];
  private readonly penSwatches: HTMLSpanElement[] = [];
  private readonly pencilBtn: HTMLButtonElement;
  private readonly pencilSwatch: HTMLSpanElement;
  private readonly highlighterBtn: HTMLButtonElement;
  private readonly highlighterSwatch: HTMLSpanElement;
  private readonly buttons = {} as Record<SimpleKey, HTMLButtonElement>;
  private readonly slideBadgeEl: HTMLSpanElement;
  private lastWritingTool: "pen" | "pencil" = "pen";
  private popoverEl: HTMLDivElement | null = null;
  private scrimEl: HTMLDivElement | null = null;
  private openPopoverTarget: PopoverTarget | null = null;
  private layoutTier: LayoutTier = "wide";
  private resizeObserver: ResizeObserver | null = null;
  private state: ToolbarState;
  private readonly onDocumentKeyDown: (event: KeyboardEvent) => void;

  constructor(parent: HTMLElement, initialState: ToolbarState, callbacks: ToolbarCallbacks) {
    this.doc = parent.ownerDocument;
    this.state = structuredClone(initialState);
    this.callbacks = callbacks;
    this.rootEl = el("div", { class: "slide-ink-toolbar", attrs: { role: "toolbar" } });
    this.toolsGroup = el("div", { class: "slide-ink-toolbar-group" });

    const makeStroke = (
      targetKey: "pen-0" | "pen-1" | "pen-2" | "pencil" | "highlighter",
      icon: string,
      title: string,
      label: string,
      sample: HTMLSpanElement,
      isActive: () => boolean,
      onSelect: () => void,
      penNumber?: string,
    ): HTMLButtonElement => {
      const iconEl = el("span", { class: "slide-ink-tool-icon", icon });
      const head = penNumber
        ? el(
            "span",
            { class: "slide-ink-tool-head" },
            iconEl,
            el("span", { class: "slide-ink-pen-num", text: penNumber, attrs: { "aria-hidden": "true" } }),
          )
        : iconEl;
      const button = el("button", {
        class: "slide-ink-tool-btn slide-ink-pen-btn",
        title,
        label,
        data: { tool: targetKey },
        on: {
          click: onClickStop(() => {
            if (isActive()) {
              if (this.openPopoverTarget === targetKey) this.closePopover();
              else this.openStylePopover(targetKey, button);
              return;
            }
            this.closePopover();
            onSelect();
          }),
        },
      }, head, sample);
      return button;
    };

    for (let index = 0; index < 3; index++) {
      const name = this.state.penPresets[index]?.label ?? `Pen ${index + 1}`;
      const sample = createSampleEl(false);
      const targetKey = `pen-${index}` as "pen-0" | "pen-1" | "pen-2";
      this.penButtons.push(
        makeStroke(
          targetKey,
          "pen-line",
          `${name} (${index + 1})`,
          `${name} (shortcut ${index + 1})`,
          sample,
          () => this.state.activeTool === "pen" && this.state.selectedPenIndex === index,
          () => callbacks.onSelectPen(index),
          String(index + 1),
        ),
      );
      this.penSwatches.push(sample);
    }

    this.pencilSwatch = createSampleEl(true);
    this.pencilBtn = makeStroke(
      "pencil",
      "pencil",
      "Pencil (P)",
      "Pencil (shortcut P)",
      this.pencilSwatch,
      () => this.state.activeTool === "pencil",
      () => callbacks.onSelectPencil(),
    );
    this.highlighterSwatch = createSampleEl(false);
    this.highlighterBtn = makeStroke(
      "highlighter",
      "highlighter",
      "Highlighter (H)",
      "Highlighter (shortcut H)",
      this.highlighterSwatch,
      () => this.state.activeTool === "highlighter",
      () => callbacks.onSelectHighlighter(),
    );

    type Row = [SimpleKey, string, string, string, "tool" | "action", string, InsertMode | (() => void)];
    const simpleRows: Row[] = [
      ["eraser", "eraser", "Eraser (E)", "Eraser (shortcut E)", "tool", "eraser", () => callbacks.onSelectEraser()],
      ["select", "lasso", "Select (S)", "Select (shortcut S)", "tool", "select", () => callbacks.onSelectSelect()],
      ["image", "image-plus", "Add image", "Add image", "action", "insert-image", "image"],
      ["text", "type", "Text box (T)", "Text box (shortcut T)", "tool", "text", () => callbacks.onSelectText()],
      ["addSlide", "file-plus", "Add slide", "Add slide", "action", "add-slide", "add-slide"],
      ["insert", "plus", "Insert", "Insert slide, image, text, or layers", "action", "insert", "insert"],
      [
        "layers",
        "layers",
        "Layers (L)",
        "Layers (shortcut L)",
        "action",
        "layers",
        () => callbacks.onToggleLayers(this.buttons.layers),
      ],
      ["undo", "undo-2", "Undo (Cmd/Ctrl+Z)", "Undo", "action", "undo", () => callbacks.onUndo()],
      ["redo", "redo-2", "Redo (Cmd/Ctrl+Shift+Z)", "Redo", "action", "redo", () => callbacks.onRedo()],
    ];

    for (const [key, icon, title, label, dataKey, dataValue, target] of simpleRows) {
      const isMenu = typeof target === "string";
      const stop = key !== "undo" && key !== "redo";
      const button = el("button", {
        class: "slide-ink-tool-btn",
        title,
        label,
        data: { [dataKey]: dataValue },
        attrs: isMenu ? { "aria-haspopup": "menu" } : undefined,
        on: {
          click: (event) => {
            if (stop) event.stopPropagation();
            if (isMenu) {
              if (this.openPopoverTarget === target) this.closePopover();
              else this.openInsertPopover(target, button);
              return;
            }
            this.closePopover();
            target();
          },
        },
      }, el("span", { class: "slide-ink-tool-icon", icon }));
      this.buttons[key] = button;
    }

    this.slideBadgeEl = el("span", {
      class: "slide-ink-slide-badge",
      data: { role: "slide-indicator" },
      attrs: { "aria-live": "polite" },
    });

    const { eraser, select, image, text, addSlide, layers, undo, redo } = this.buttons;
    this.toolsGroup.append(
      ...this.penButtons,
      this.pencilBtn,
      this.highlighterBtn,
      eraser,
      select,
      image,
      text,
      addSlide,
      layers,
    );
    const divider = el("span", { class: "slide-ink-toolbar-divider", attrs: { "aria-hidden": "true" } });
    const historyGroup = el("div", { class: "slide-ink-toolbar-group" }, undo, redo);
    this.rootEl.append(this.toolsGroup, divider, historyGroup, this.slideBadgeEl);
    parent.appendChild(this.rootEl);

    this.onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && this.popoverEl) this.closePopover();
    };
    this.doc.addEventListener("keydown", this.onDocumentKeyDown);

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver((entries) => {
        this.updateLayoutTier(entries[0]?.contentRect.width ?? this.rootEl.clientWidth);
      });
      this.resizeObserver.observe(this.rootEl);
    }
    this.updateLayoutTier(this.rootEl.clientWidth);
    this.render();
  }

  getLayersAnchorEl(): HTMLElement {
    if (this.buttons.layers.parentElement === this.toolsGroup) return this.buttons.layers;
    if (this.buttons.insert.parentElement === this.toolsGroup) return this.buttons.insert;
    return this.rootEl;
  }

  update(partial: Partial<ToolbarState>): void {
    this.state = structuredClone({ ...this.state, ...partial });
    this.syncMountedButtons();
    this.render();
  }

  closePopover(): void {
    const hadOpen = this.openPopoverTarget !== null;
    this.popoverEl?.remove();
    this.popoverEl = null;
    this.scrimEl?.remove();
    this.scrimEl = null;
    this.openPopoverTarget = null;
    if (hadOpen) this.render();
  }

  followWindow(): void {
    this.closePopover();
    this.doc.removeEventListener("keydown", this.onDocumentKeyDown);
    this.doc = this.rootEl.ownerDocument;
    this.doc.addEventListener("keydown", this.onDocumentKeyDown);
  }

  destroy(): void {
    this.closePopover();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.doc.removeEventListener("keydown", this.onDocumentKeyDown);
    this.rootEl.remove();
  }

  private updateLayoutTier(width: number): void {
    if (width <= 0) return;
    let nextTier: LayoutTier = "wide";
    if (width < PHONE_THRESHOLD_PX) nextTier = "phone";
    else if (width < WIDE_THRESHOLD_PX) nextTier = "medium";
    if (nextTier === this.layoutTier) return;
    this.layoutTier = nextTier;
    this.rootEl.classList.toggle("is-compact", nextTier !== "wide");
    this.rootEl.classList.toggle("is-phone", nextTier === "phone");
    this.syncMountedButtons();
  }

  private syncMountedButtons(): void {
    const { activeTool, selectedPenIndex } = this.state;
    if (activeTool === "pen" || activeTool === "pencil") this.lastWritingTool = activeTool;
    const activePen = this.penButtons[clamp(selectedPenIndex, 0, 2)]!;
    const { eraser, select, image, text, addSlide, insert, layers } = this.buttons;
    const writingBtn = this.lastWritingTool === "pencil" ? this.pencilBtn : activePen;

    const byTier: Record<LayoutTier, HTMLButtonElement[]> = {
      wide: [
        ...this.penButtons,
        this.pencilBtn,
        this.highlighterBtn,
        eraser,
        select,
        image,
        text,
        addSlide,
        layers,
      ],
      medium: [activePen, this.pencilBtn, this.highlighterBtn, eraser, select, insert, layers],
      phone: [writingBtn, this.highlighterBtn, eraser, select, insert],
    };
    const desired = byTier[this.layoutTier];
    const desiredSet = new Set<Element>(desired);
    for (const child of Array.from(this.toolsGroup.children)) {
      if (!desiredSet.has(child)) child.remove();
    }
    desired.forEach((button, index) => {
      if (this.toolsGroup.children[index] !== button) {
        this.toolsGroup.insertBefore(button, this.toolsGroup.children[index] ?? null);
      }
    });
  }

  private render(): void {
    const {
      activeTool,
      selectedPenIndex,
      penPresets,
      pencil,
      highlighter,
      layersOpen,
      activeLayerBlocked,
      canUndo,
      canRedo,
      currentSlide,
      totalSlides,
    } = this.state;
    const { eraser, select, text, insert, image, addSlide, layers, undo, redo } = this.buttons;

    penPresets.forEach((preset, index) => {
      const button = this.penButtons[index];
      const sample = this.penSwatches[index];
      if (!button || !sample) return;
      renderStrokeBtn(
        button,
        sample,
        activeTool === "pen" && selectedPenIndex === index,
        preset.label || `Pen ${index + 1}`,
        preset,
        String(index + 1),
      );
    });
    renderStrokeBtn(this.pencilBtn, this.pencilSwatch, activeTool === "pencil", "Pencil", pencil, "P");
    renderStrokeBtn(
      this.highlighterBtn,
      this.highlighterSwatch,
      activeTool === "highlighter",
      "Highlighter",
      highlighter,
      "H",
      true,
    );

    setPressed(eraser, activeTool === "eraser");
    setPressed(select, activeTool === "select");
    setPressed(text, activeTool === "text");

    const insertOpen = this.openPopoverTarget === "insert";
    const insertHighlighted =
      activeTool === "text" || insertOpen || (this.layoutTier === "phone" && Boolean(layersOpen));
    insert.classList.toggle("is-active", insertHighlighted);
    insert.setAttribute("aria-expanded", String(insertOpen));

    for (const [button, mode] of [
      [image, "image"],
      [addSlide, "add-slide"],
    ] as const) {
      const open = this.openPopoverTarget === mode;
      button.classList.toggle("is-active", open);
      button.setAttribute("aria-expanded", String(open));
    }

    layers.classList.toggle("is-active", Boolean(layersOpen));
    layers.classList.toggle("has-layer-warning", Boolean(activeLayerBlocked));
    layers.setAttribute("aria-expanded", String(Boolean(layersOpen)));

    undo.disabled = !canUndo;
    redo.disabled = !canRedo;
    this.slideBadgeEl.textContent = totalSlides > 0 ? `${currentSlide} / ${totalSlides}` : "0 / 0";
  }

  private mountPopoverWithScrim(popover: HTMLDivElement, anchorBtn: HTMLButtonElement): void {
    this.scrimEl = createPopoverScrim(this.rootEl, () => this.closePopover());
    this.rootEl.appendChild(popover);
    const rootRect = this.rootEl.getBoundingClientRect();
    const anchorRect = anchorBtn.getBoundingClientRect();
    const preferredLeft = Math.max(8, anchorRect.left - rootRect.left);
    const maxLeft = Math.max(8, rootRect.width - popover.offsetWidth - 8);
    popover.style.left = `${Math.min(preferredLeft, maxLeft)}px`;
    this.popoverEl = popover;
  }

  private openInsertPopover(mode: InsertMode, anchorBtn: HTMLButtonElement): void {
    this.closePopover();
    this.openPopoverTarget = mode;
    const meta = INSERT_META[mode];
    const cb = this.callbacks;

    const row = (action: string, icon: string, text: string, onClick: () => void) =>
      el("button", {
        class: "slide-ink-menu-row-btn",
        data: { insertAction: action },
        attrs: { role: "menuitem" },
        on: {
          click: onClickStop(() => {
            this.closePopover();
            onClick();
          }),
        },
      }, el("span", { class: "slide-ink-selection-icon", icon }), el("span", { text }));

    const children: HTMLElement[] = [];
    if (mode !== "image") {
      children.push(
        row("add-slide-before", "arrow-up", `Add slide before ${this.state.currentSlide}`, () => {
          cb.onInsertSlideBefore();
        }),
        row("add-slide-after", "arrow-down", `Add slide after ${this.state.currentSlide}`, () => {
          cb.onInsertSlideAfter();
        }),
      );
    }
    if (mode === "insert") {
      children.push(el("div", { class: "slide-ink-popover-divider", attrs: { role: "separator" } }));
    }
    if (mode !== "add-slide") {
      children.push(
        row("system-image", "image-plus", "Photo or file", () => cb.onInsertSystemImage()),
        row("vault-image", "folder-open", "Image from vault", () => cb.onInsertVaultImage()),
      );
    }
    if (mode === "insert") {
      children.push(row("text-box", "type", "Text box", () => cb.onSelectText()));
      if (this.layoutTier === "phone") {
        children.push(row("layers", "layers", "Layers", () => cb.onToggleLayers(this.buttons.insert)));
      }
    }

    const popover = el("div", {
      class: "slide-ink-popover slide-ink-insert-popover",
      label: meta.label,
      data: { testid: meta.testid },
      attrs: { role: "menu" },
    }, ...children);
    this.mountPopoverWithScrim(popover, anchorBtn);
    this.render();
  }

  private openStylePopover(target: PopoverTarget, anchorBtn: HTMLButtonElement): void {
    this.closePopover();
    this.openPopoverTarget = target;

    const tool: InkTool = target === "highlighter" || target === "pencil" ? target : "pen";
    const penIndex = tool === "pen" ? Number.parseInt(target.slice(4), 10) : -1;
    const spec = INK_TOOL_SPECS[tool];

    let source: ToolStyle;
    if (tool === "highlighter") source = this.state.highlighter;
    else if (tool === "pencil") source = this.state.pencil;
    else source = this.state.penPresets[penIndex] ?? { color: "#1c1c1e", width: 2.2 };

    const showCompact =
      (penIndex >= 0 && this.layoutTier !== "wide") || (tool === "pencil" && this.layoutTier === "phone");
    const controls = buildStyleControls({
      tool,
      theme: "deck",
      initialStyle: {
        color: source.color,
        width: source.width,
        opacity: source.opacity ?? spec.defaultOpacity,
      },
      onChange: (next) => {
        if (tool === "highlighter") this.callbacks.onUpdateHighlighter(next);
        else if (tool === "pencil") this.callbacks.onUpdatePencil(next);
        else this.callbacks.onUpdatePen(penIndex, next);
      },
    });
    const popover = el(
      "div",
      { class: "slide-ink-popover", label: spec.popoverLabel, attrs: { role: "dialog" } },
      showCompact ? this.buildCompactPresetRow(tool, penIndex, anchorBtn) : null,
      ...controls.elements,
    );
    this.mountPopoverWithScrim(popover, anchorBtn);
  }

  private buildCompactPresetRow(
    tool: InkTool,
    penIndex: number,
    anchorBtn: HTMLButtonElement,
  ): HTMLDivElement {
    const makePill = (
      preset: string,
      text: string,
      active: boolean,
      style: ToolStyle,
      isPencil: boolean,
      onClick: () => void,
    ) => {
      const sample = createSampleEl(isPencil);
      paintSample(sample, style.color, style.width, style.opacity ?? 1, false);
      const pillClass = active ? "slide-ink-preset-pill is-active" : "slide-ink-preset-pill";
      const labelEl = el("span", { text });
      return el("button", { class: pillClass, data: { preset }, on: { click: onClick } }, labelEl, sample);
    };

    const pills = this.state.penPresets.map((preset, index) => {
      const active = tool !== "pencil" && index === penIndex;
      return makePill(`pen-${index}`, `Pen ${index + 1}`, active, preset, false, () => {
        this.callbacks.onSelectPen(index);
        this.openStylePopover(`pen-${index}` as PopoverTarget, this.penButtons[index] ?? anchorBtn);
      });
    });
    if (this.layoutTier === "phone") {
      pills.push(
        makePill("pencil", "Pencil", tool === "pencil", this.state.pencil, true, () => {
          this.callbacks.onSelectPencil();
          this.openStylePopover("pencil", this.pencilBtn);
        }),
      );
    }
    const rowClass = this.layoutTier === "phone" ? "slide-ink-preset-row is-four" : "slide-ink-preset-row";
    return el("div", { class: rowClass }, ...pills);
  }
}
