import type { ToolStyle } from "../contracts";
import type { ToolPreset } from "../deck/types";
import { el } from "../ui/dom";
import { clamp } from "../util/numbers";
import {
  INK_TOOL_SPECS,
  buildStyleControls,
  clampOpacity,
  onClickStop,
  setPressed,
  stopEvent,
} from "../view/toolStyleControls";
import type { PresentState } from "./state";

export type PresentStylePopoverTarget = "pen" | "pencil" | "highlighter";

export interface PresentStyleCallbacks {
  onUpdatePen(penIndex: number, style: ToolStyle): void;
  onUpdatePencil(style: ToolStyle): void;
  onUpdateHighlighter(style: ToolStyle): void;
  onTurnOffTool(): void;
}

export interface PresentStylePopoverOptions extends PresentStyleCallbacks {
  target: PresentStylePopoverTarget;
  variant: "floating" | "header";
  penPresets: [ToolPreset, ToolPreset, ToolPreset];
  selectedPenIndex: number;
  pencil: ToolStyle;
  highlighter: ToolStyle;
  onSelectPenPreset(index: number): void;
  onClose(): void;
}

export interface PresentControlState {
  present: PresentState;
  penPresets: [ToolPreset, ToolPreset, ToolPreset];
  pencil: ToolStyle;
  highlighter: ToolStyle;
  canUndo: boolean;
  canRedo: boolean;
}

export interface PresentControlCallbacks extends PresentStyleCallbacks {
  onPrev(): void;
  onNext(): void;
  onToggleOverview(): void;
  onSelectPen(penIndex?: number): void;
  onSelectPencil(): void;
  onSelectHighlighter(): void;
  onToggleEraser(): void;
  onUndo(): void;
  onRedo(): void;
  onToggleLaser(): void;
  onToggleBlack(): void;
}

type SimpleActionKey = "prev" | "next" | "overview" | "eraser" | "undo" | "redo" | "laser" | "black";
type ButtonKey = SimpleActionKey | "slide" | "pen" | "pencil" | "highlighter";

const SIMPLE_ACTIONS: ReadonlyArray<
  [SimpleActionKey, string, string, keyof PresentControlCallbacks]
> = [
  ["prev", "Previous slide", "chevron-left", "onPrev"],
  ["next", "Next slide", "chevron-right", "onNext"],
  ["overview", "Slide overview", "layout-grid", "onToggleOverview"],
  ["eraser", "Eraser", "eraser", "onToggleEraser"],
  ["undo", "Undo", "undo-2", "onUndo"],
  ["redo", "Redo", "redo-2", "onRedo"],
  ["laser", "Laser pointer (L)", "circle-dot", "onToggleLaser"],
  ["black", "Black screen (B)", "monitor-off", "onToggleBlack"],
];

const TOOL_BUTTON_KEYS = ["pen", "pencil", "highlighter", "eraser", "laser"] as const;

export type PresentToolControls = ReturnType<typeof createPresentControls>;

export function paintPresentSample(sampleEl: HTMLSpanElement, color: string, opacity: number): void {
  sampleEl.style.backgroundColor = color;
  sampleEl.style.opacity = String(clampOpacity(opacity, 1));
}

export function buildPresentStylePopover(options: PresentStylePopoverOptions): HTMLDivElement {
  const { target, variant } = options;
  const spec = INK_TOOL_SPECS[target];
  let activePenIndex = clamp(options.selectedPenIndex, 0, 2);

  const getTargetStyle = (): ToolStyle => {
    if (target === "highlighter") return options.highlighter;
    if (target === "pencil") return options.pencil;
    return options.penPresets[activePenIndex] ?? options.penPresets[0];
  };

  const readStyle = (): ToolStyle => {
    const source = getTargetStyle();
    return { color: source.color, width: source.width, opacity: source.opacity ?? spec.defaultOpacity };
  };

  const presetClass =
    variant === "floating" ? "slide-ink-present-preset-btn" : "slide-ink-presenter-preset-btn";
  const topRow = el("div", { class: "slide-ink-present-popover-top" });
  const presetBtns: HTMLButtonElement[] = [];
  const presetSwatches: HTMLSpanElement[] = [];

  const controls = buildStyleControls({
    tool: target,
    theme: "present",
    initialStyle: readStyle(),
    stopClick: true,
    onChange: (next) => {
      Object.assign(getTargetStyle(), next);
      if (target === "highlighter") {
        options.onUpdateHighlighter({ ...next });
      } else if (target === "pencil") {
        options.onUpdatePencil({ ...next });
      } else {
        const swatch = presetSwatches[activePenIndex];
        if (swatch) paintPresentSample(swatch, next.color, next.opacity ?? 1);
        options.onUpdatePen(activePenIndex, { ...next });
      }
    },
  });

  if (target === "pen") {
    options.penPresets.forEach((preset, index) => {
      const dot = el("span", { class: "slide-ink-present-preset-swatch" });
      paintPresentSample(dot, preset.color, preset.opacity ?? 1);
      const button = el("button", {
        class: index === activePenIndex ? `${presetClass} is-selected` : presetClass,
        label: preset.label || `Pen ${index + 1}`,
        data: { penPreset: String(index) },
        on: {
          click: onClickStop(() => {
            activePenIndex = index;
            options.onSelectPenPreset(index);
            presetBtns.forEach((btn, pos) => btn.classList.toggle("is-selected", pos === index));
            controls.sync(readStyle());
          }),
        },
      }, dot, el("span", { text: String(index + 1) }));
      presetBtns.push(button);
      presetSwatches.push(dot);
      topRow.appendChild(button);
    });
  } else {
    topRow.appendChild(el("span", { class: "slide-ink-present-popover-title", text: spec.label }));
  }

  topRow.appendChild(
    el("button", {
      class: `${presetClass} slide-ink-present-off-btn`,
      label: "Pointer mode",
      text: "Off",
      data: { presentAction: "tool-off" },
      on: {
        click: onClickStop(() => {
          options.onTurnOffTool();
          options.onClose();
        }),
      },
    }),
  );

  const popoverClass =
    variant === "floating"
      ? "slide-ink-present-popover slide-ink-present-style-popover"
      : "slide-ink-presenter-popover slide-ink-present-style-popover";

  return el("div", {
    class: popoverClass,
    label: spec.popoverLabel,
    attrs: { role: "dialog" },
    on: { click: stopEvent, pointerdown: stopEvent },
  }, topRow, ...controls.elements);
}

export function createPresentControls(options: {
  buttonClass: string;
  slidePillClass: string;
  popoverVariant: "floating" | "header";
  callbacks: PresentControlCallbacks;
  getPopoverParent: () => HTMLElement | null;
  onPopoverToggle?: (open: boolean) => void;
}) {
  const { buttonClass, slidePillClass, popoverVariant, callbacks } = options;
  let popoverEl: HTMLDivElement | null = null;
  let openPopoverTarget: PresentStylePopoverTarget | null = null;
  let lastState: PresentControlState | null = null;

  const closePopover = (): void => {
    if (!popoverEl) return;
    popoverEl.remove();
    popoverEl = null;
    openPopoverTarget = null;
    options.onPopoverToggle?.(false);
  };

  const openStylePopover = (target: PresentStylePopoverTarget): void => {
    if (!lastState) return;
    closePopover();
    openPopoverTarget = target;
    options.onPopoverToggle?.(true);

    const popover = buildPresentStylePopover({
      target,
      variant: popoverVariant,
      penPresets: lastState.penPresets,
      selectedPenIndex: lastState.present.selectedPenIndex,
      pencil: lastState.pencil,
      highlighter: lastState.highlighter,
      onSelectPenPreset: (index) => callbacks.onSelectPen(index),
      onUpdatePen: (index, style) => callbacks.onUpdatePen(index, style),
      onUpdatePencil: (style) => callbacks.onUpdatePencil(style),
      onUpdateHighlighter: (style) => callbacks.onUpdateHighlighter(style),
      onTurnOffTool: () => callbacks.onTurnOffTool(),
      onClose: closePopover,
    });
    options.getPopoverParent()?.appendChild(popover);
    popoverEl = popover;
  };

  const makeButton = (
    action: string,
    label: string,
    icon: string,
    onClick: () => void,
    extraClass?: string,
  ): HTMLButtonElement =>
    el("button", {
      class: extraClass ? `${buttonClass} ${extraClass}` : buttonClass,
      title: label,
      label,
      data: { presentAction: action },
      on: { click: onClickStop(onClick) },
    }, el("span", { class: "slide-ink-present-btn-icon", icon }));

  const buttons = {} as Record<ButtonKey, HTMLButtonElement>;
  for (const [action, label, icon, callbackKey] of SIMPLE_ACTIONS) {
    buttons[action] = makeButton(action, label, icon, () => {
      closePopover();
      (callbacks[callbackKey] as () => void)();
    });
  }

  buttons.slide = el("button", {
    class: `${buttonClass} ${slidePillClass}`,
    label: "Slide overview",
    data: { presentAction: "slide-counter" },
    on: {
      click: onClickStop(() => {
        closePopover();
        callbacks.onToggleOverview();
      }),
    },
  });

  const makeStrokeButton = (
    target: PresentStylePopoverTarget,
    onSelect: () => void,
    ...extraChildren: HTMLElement[]
  ): HTMLSpanElement => {
    const spec = INK_TOOL_SPECS[target];
    const sample = el("span", { class: "slide-ink-present-color-dot", attrs: { "aria-hidden": "true" } });
    const button = makeButton(target, spec.label, spec.icon, () => {
      if (lastState?.present.tool === target) {
        if (openPopoverTarget === target) closePopover();
        else openStylePopover(target);
        return;
      }
      closePopover();
      onSelect();
    });
    button.append(...extraChildren, sample);
    buttons[target] = button;
    return sample;
  };

  const penNumEl = el("span", {
    class: "slide-ink-present-pen-num",
    text: "1",
    attrs: { "aria-hidden": "true" },
  });
  const penSample = makeStrokeButton("pen", () => callbacks.onSelectPen(), penNumEl);
  const pencilSample = makeStrokeButton("pencil", () => callbacks.onSelectPencil());
  const highlighterSample = makeStrokeButton("highlighter", () => callbacks.onSelectHighlighter());

  return {
    buttons,
    makeButton,
    hasOpenPopover: () => popoverEl !== null,
    closePopover,
    update(state: PresentControlState): void {
      lastState = state;
      const { present, penPresets, pencil, highlighter } = state;

      buttons.prev.disabled = present.currentSlide <= 1;
      buttons.next.disabled = present.currentSlide >= present.totalSlides;
      buttons.slide.textContent = `${present.currentSlide} / ${present.totalSlides}`;

      const activePreset = penPresets[present.selectedPenIndex] ?? penPresets[0];
      penNumEl.textContent = String(present.selectedPenIndex + 1);
      paintPresentSample(penSample, activePreset.color, activePreset.opacity ?? 1);
      paintPresentSample(pencilSample, pencil.color, pencil.opacity ?? 1);
      paintPresentSample(highlighterSample, highlighter.color, highlighter.opacity ?? 0.34);

      for (const tool of TOOL_BUTTON_KEYS) setPressed(buttons[tool], present.tool === tool);
      setPressed(buttons.black, present.blackScreen);
      setPressed(buttons.overview, present.overviewOpen);

      buttons.undo.disabled = !state.canUndo;
      buttons.redo.disabled = !state.canRedo;
      if (openPopoverTarget && present.tool !== openPopoverTarget) closePopover();
    },
  };
}
