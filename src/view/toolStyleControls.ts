import type { InkTool, ToolStyle } from "../contracts";
import { el } from "../ui/dom";
import { clamp, finiteOr, isFiniteNumber } from "../util/numbers";

export const INK_TOOL_SPECS: Record<
  InkTool,
  {
    label: string;
    popoverLabel: string;
    icon: string;
    defaultOpacity: number;
    swatches: readonly string[];
    width: { min: string; max: string; step: string };
  }
> = {
  pen: {
    label: "Pen",
    popoverLabel: "Pen style",
    icon: "pen-line",
    defaultOpacity: 1,
    swatches: ["#1c1c1e", "#1d4ed8", "#dc2626", "#15803d", "#7c3aed", "#ea580c", "#0f766e", "#ffffff"],
    width: { min: "0.8", max: "10", step: "0.2" },
  },
  pencil: {
    label: "Pencil",
    popoverLabel: "Pencil style",
    icon: "pencil",
    defaultOpacity: 1,
    swatches: ["#2c2c2e", "#475569", "#1d4ed8", "#dc2626", "#15803d", "#7c3aed", "#9a3412", "#f8fafc"],
    width: { min: "1", max: "12", step: "0.2" },
  },
  highlighter: {
    label: "Highlighter",
    popoverLabel: "Highlighter style",
    icon: "highlighter",
    defaultOpacity: 0.34,
    swatches: ["#facc15", "#4ade80", "#60a5fa", "#f472b6", "#fb923c", "#c084fc"],
    width: { min: "8", max: "32", step: "1" },
  },
};

export type StyleTheme = "deck" | "present";

export function stopEvent(event: Event): void {
  event.stopPropagation();
}

export function onClickStop(action: () => void): (event: MouseEvent) => void {
  return (event) => {
    event.stopPropagation();
    action();
  };
}

export function blockPointerBubble(node: HTMLElement, includeMouseDown = false): void {
  node.addEventListener("pointerdown", stopEvent);
  node.addEventListener("touchstart", stopEvent, { passive: true });
  if (includeMouseDown) node.addEventListener("mousedown", stopEvent);
}

export function setPressed(button: HTMLButtonElement, active: boolean): void {
  button.classList.toggle("is-active", active);
  button.setAttribute("aria-pressed", String(active));
}

export function normalizeHexColor(color: string | null | undefined): string {
  return color && /^#[0-9a-f]{6}$/i.test(color) ? color : "#1c1c1e";
}

export function clampOpacity(opacity: number | undefined, fallback = 1): number {
  return clamp(finiteOr(opacity, fallback), 0.05, 1);
}

export function clearCanvases(...canvases: HTMLCanvasElement[]): void {
  for (const canvas of canvases) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function safeCall(fn?: () => void): void {
  try {
    fn?.();
  } catch {
    void 0;
  }
}

export function createPopoverScrim(parent: HTMLElement, onClose: () => void): HTMLDivElement {
  const swallow = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  const scrim = el("div", {
    class: "slide-ink-popover-scrim",
    attrs: { "aria-hidden": "true" },
    on: {
      pointerdown: swallow,
      pointermove: swallow,
      pointerup: (event) => {
        swallow(event);
        onClose();
      },
    },
  });
  scrim.addEventListener("touchstart", swallow, { passive: false });
  parent.appendChild(scrim);
  return scrim;
}

type Bounds = { left: number; top: number; right: number; bottom: number };

export function placeFloatingBar(
  barEl: HTMLElement,
  anchor: Bounds,
  bounds: Bounds,
  host: Bounds,
  width: number,
  height: number,
  gap: number,
  margin = 8,
): void {
  const minLeft = bounds.left + margin;
  const maxLeft = Math.max(minLeft, bounds.right - width - margin);
  const clientLeft = clamp((anchor.left + anchor.right) * 0.5 - width * 0.5, minLeft, maxLeft);

  const minTop = bounds.top + margin;
  const maxTop = Math.max(minTop, bounds.bottom - height - margin);
  const aboveTop = anchor.top - height - gap;
  const belowTop = anchor.bottom + gap;
  let clientTop = minTop;
  if (aboveTop >= minTop && aboveTop <= maxTop) clientTop = aboveTop;
  else if (belowTop >= minTop && belowTop <= maxTop) clientTop = belowTop;

  barEl.style.left = `${Math.round(clientLeft - host.left)}px`;
  barEl.style.top = `${Math.round(clientTop - host.top)}px`;
}

export function buildSwatchRow(options: {
  swatches: readonly string[];
  theme: StyleTheme;
  initialColor: string | null | undefined;
  ariaPrefix?: string;
  customLabel: string;
  inputEvent: "input" | "change";
  stopClick?: boolean;
  onSelect(color: string): void;
}) {
  const prefix = options.theme === "present" ? "slide-ink-present-" : "slide-ink-";
  const buttons: HTMLButtonElement[] = [];

  const syncSelected = (color: string | null | undefined): void => {
    const target = (color ?? "").toLowerCase();
    for (const button of buttons) {
      button.classList.toggle("is-selected", (button.dataset.color ?? "").toLowerCase() === target);
    }
  };

  const colorInput = Object.assign(
    el("input", { class: `${prefix}color-input`, label: options.customLabel }),
    { type: "color", value: normalizeHexColor(options.initialColor) },
  );
  colorInput.addEventListener(options.inputEvent, (event) => {
    if (options.inputEvent === "change") event.stopPropagation();
    syncSelected(colorInput.value);
    options.onSelect(colorInput.value);
  });

  const rowEl = el("div", { class: `${prefix}swatch-row` });
  for (const color of options.swatches) {
    const label = options.ariaPrefix ? `${options.ariaPrefix}${color}` : undefined;
    const fill = el("span", { class: `${prefix}swatch-fill`, style: { backgroundColor: color } });
    const button = el("button", {
      class: `${prefix}swatch-btn`,
      label,
      data: { color },
      on: {
        click: (event) => {
          if (options.stopClick) event.stopPropagation();
          colorInput.value = color;
          syncSelected(color);
          options.onSelect(color);
        },
      },
    }, fill);
    buttons.push(button);
    rowEl.appendChild(button);
  }
  rowEl.appendChild(colorInput);
  syncSelected(options.initialColor);

  return {
    rowEl,
    sync(color: string | null | undefined): void {
      colorInput.value = normalizeHexColor(color);
      syncSelected(color);
    },
  };
}

export function buildStyleControls(options: {
  tool: InkTool;
  theme: StyleTheme;
  initialStyle: ToolStyle;
  stopClick?: boolean;
  onChange(style: ToolStyle): void;
}) {
  const spec = INK_TOOL_SPECS[options.tool];
  const isPresent = options.theme === "present";
  const [rowClass, labelClass, inputClass, valueClass] = isPresent
    ? [
        "slide-ink-present-slider-row",
        "slide-ink-present-slider-label",
        "slide-ink-present-slider",
        "slide-ink-present-slider-value",
      ]
    : ["slide-ink-width-row", "slide-ink-width-label", "slide-ink-width-range", "slide-ink-width-value"];

  let current: ToolStyle = {
    color: options.initialStyle.color,
    width: options.initialStyle.width,
    opacity: options.initialStyle.opacity ?? spec.defaultOpacity,
  };
  const emit = (patch: Partial<ToolStyle>): void => {
    current = { ...current, ...patch };
    options.onChange({ ...current });
  };

  const swatches = buildSwatchRow({
    swatches: spec.swatches,
    theme: options.theme,
    initialColor: current.color,
    ariaPrefix: "Color ",
    customLabel: "Custom color",
    inputEvent: "input",
    stopClick: options.stopClick,
    onSelect: (color) => emit({ color }),
  });

  const makeSlider = (
    title: string,
    control: string,
    rangeProps: { min: string; max: string; step: string },
    valueData: Record<string, string> | undefined,
    onInput: (range: HTMLInputElement, readout: HTMLSpanElement) => void,
  ) => {
    const range = Object.assign(el("input", { class: inputClass, data: { control } }), {
      type: "range",
      ...rangeProps,
    });
    const readout = el("span", { class: valueClass, data: valueData });
    range.addEventListener("input", () => onInput(range, readout));
    const titleEl = el("span", { class: labelClass, text: title });
    return { row: el("label", { class: rowClass }, titleEl, range, readout), range, readout };
  };

  const width = makeSlider("Width", "width", spec.width, undefined, (range, readout) => {
    const nextWidth = Number.parseFloat(range.value);
    if (!isFiniteNumber(nextWidth) || nextWidth <= 0) return;
    readout.textContent = `${nextWidth.toFixed(1)} pt`;
    emit({ width: nextWidth });
  });

  const opacity = makeSlider(
    "Opacity",
    "opacity",
    { min: "5", max: "100", step: "1" },
    { role: "opacity-value" },
    (range, readout) => {
      const percent = Number.parseInt(range.value, 10);
      if (!isFiniteNumber(percent) || percent < 5 || percent > 100) return;
      readout.textContent = `${percent}%`;
      emit({ opacity: Math.round(percent) / 100 });
    },
  );

  const sync = (style: ToolStyle): void => {
    const percent = Math.round(clampOpacity(style.opacity, spec.defaultOpacity) * 100);
    current = { color: style.color, width: style.width, opacity: style.opacity ?? spec.defaultOpacity };
    swatches.sync(style.color);
    width.range.value = String(style.width);
    width.readout.textContent = `${style.width.toFixed(1)} pt`;
    opacity.range.value = String(percent);
    opacity.readout.textContent = `${percent}%`;
  };

  sync(current);
  return { elements: [swatches.rowEl, width.row, opacity.row], sync };
}
