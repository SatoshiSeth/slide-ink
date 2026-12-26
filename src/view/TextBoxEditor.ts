import type { SlideSize, SlideTextBox } from "../contracts";
import {
  TEXT_BOX_PAD_X,
  TEXT_BOX_PAD_Y,
  TEXT_BULLET_INDENT_RATIO,
  TEXT_LINE_HEIGHT_RATIO,
  layoutTextBox,
  resolveCssFontFamily,
} from "../ink/textLayout";
import { el } from "../ui/dom";
import { clamp, round2 } from "../util/numbers";
import {
  blockPointerBubble,
  buildSwatchRow,
  onClickStop,
  placeFloatingBar,
  setPressed,
  stopEvent,
} from "./toolStyleControls";

const TEXT_COLOR_SWATCHES = ["#1c1c1e", "#1d4ed8", "#dc2626", "#15803d", "#7c3aed", "#ea580c", "#ffffff"];

const TEXT_BG_SWATCHES: ReadonlyArray<[string, string?]> = [
  ["None"],
  ["White", "#ffffff"],
  ["Cream", "#fef9c3"],
  ["Sky", "#dbeafe"],
  ["Mint", "#dcfce7"],
  ["Slate", "#1e293b"],
];

const FONT_SIZES = [12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 64];

const FONT_DEFS: ReadonlyArray<[SlideTextBox["font"], string, string]> = [
  ["sans", "Sans", "Sans font (Helvetica)"],
  ["serif", "Serif", "Serif font (Times)"],
  ["mono", "Mono", "Monospace font (Courier)"],
];

const ALIGN_DEFS: ReadonlyArray<["left" | "center" | "right", string, string]> = [
  ["left", "align-left", "Align left"],
  ["center", "align-center", "Align center"],
  ["right", "align-right", "Align right"],
];

const STYLE_TOGGLES: ReadonlyArray<["bold" | "italic" | "underline", string, string]> = [
  ["bold", "Bold", "bold"],
  ["italic", "Italic", "italic"],
  ["underline", "Underline", "underline"],
];

function getVisualViewport(): VisualViewport | null {
  return typeof window !== "undefined" ? window.visualViewport : null;
}

export interface TextBoxEditorOptions {
  viewEl: HTMLElement;
  scrollerEl: HTMLElement | null;
  cardEl: HTMLElement;
  slideSize: SlideSize;
  getCssScale: () => number;
  initialBox: SlideTextBox;
  isNew: boolean;
  onFinish: (result: { box: SlideTextBox; empty: boolean }) => void;
}

export class TextBoxEditor {
  readonly slide: number;
  readonly objectId: string;
  private readonly options: TextBoxEditorOptions;
  private readonly doc: Document;
  private draft: SlideTextBox;
  private readonly boxWrapEl: HTMLDivElement;
  private readonly textareaEl: HTMLTextAreaElement;
  private readonly barEl: HTMLDivElement;
  private readonly sizeLabelEl: HTMLSpanElement;
  private readonly colorDotEl: HTMLSpanElement;
  private readonly bgDotEl: HTMLSpanElement;
  private readonly syncButtons: Array<() => void> = [];
  private subPopoverEl: HTMLDivElement | null = null;
  private openSubPopover: "color" | "bg" | null = null;
  private finished = false;
  private readonly onOutsidePointerDown: (event: Event) => void;
  private readonly onViewportResize: () => void;

  constructor(slide: number, options: TextBoxEditorOptions) {
    this.slide = slide;
    this.objectId = options.initialBox.id;
    this.options = options;
    this.doc = options.viewEl.ownerDocument;
    this.draft = { ...options.initialBox };

    const textarea = Object.assign(
      el("textarea", {
        class: "slide-ink-text-editor-input",
        data: { testid: "text-box-textarea" },
        on: {
          input: () => {
            this.draft = { ...this.draft, text: textarea.value };
            this.syncBoxGeometry();
            this.keepVisibleAboveKeyboard();
          },
          keydown: (event: KeyboardEvent) => {
            event.stopPropagation();
            if (event.key === "Escape" || ((event.metaKey || event.ctrlKey) && event.key === "Enter")) {
              event.preventDefault();
              this.finish();
            }
          },
        },
      }),
      { value: this.draft.text, placeholder: "Type text...", spellcheck: true },
    );
    this.textareaEl = textarea;

    this.boxWrapEl = el(
      "div",
      { class: "slide-ink-text-editor-wrap", data: { testid: "text-box-editor" } },
      textarea,
    );
    blockPointerBubble(this.boxWrapEl, true);
    options.cardEl.appendChild(this.boxWrapEl);

    const keepFocus = (event: Event): void => {
      event.stopPropagation();
      const target = event.target as HTMLElement | null;
      if (!target || target.tagName !== "INPUT") event.preventDefault();
    };
    this.barEl = el("div", {
      class: "slide-ink-text-format-bar",
      label: "Text formatting",
      data: { testid: "text-format-bar" },
      attrs: { role: "toolbar" },
      on: { pointerdown: keepFocus, mousedown: keepFocus },
    });
    this.barEl.addEventListener("touchstart", stopEvent, { passive: true });

    this.sizeLabelEl = el("span", {
      class: "slide-ink-text-size-label",
      data: { role: "text-size-value" },
    });
    this.colorDotEl = el("span", { class: "slide-ink-selection-color-dot" });
    this.bgDotEl = el("span", { class: "slide-ink-text-bg-dot" });

    const swatchToggles: Array<[string, string, HTMLSpanElement, "color" | "bg"]> = [
      ["color", "Text colour", this.colorDotEl, "color"],
      ["background", "Background colour", this.bgDotEl, "bg"],
    ];

    this.barEl.append(
      ...FONT_DEFS.map(([key, shortLabel, title]) =>
        this.makeBtn(`font-${key}`, title, shortLabel, () => this.applyFormat({ font: key }), {
          extra: "is-text-pill",
          isActive: () => this.draft.font === key,
        }),
      ),
      this.makeBtn("size-dec", "Smaller text", { icon: "minus" }, () => this.stepFontSize(-1)),
      this.sizeLabelEl,
      this.makeBtn("size-inc", "Larger text", { icon: "plus" }, () => this.stepFontSize(1)),
      ...STYLE_TOGGLES.map(([key, title, icon]) =>
        this.makeBtn(key, title, { icon }, () => this.applyFormat({ [key]: !this.draft[key] }), {
          isActive: () => Boolean(this.draft[key]),
        }),
      ),
      ...ALIGN_DEFS.map(([key, icon, title]) =>
        this.makeBtn(`align-${key}`, title, { icon }, () => this.applyFormat({ align: key }), {
          isActive: () => (this.draft.align ?? "left") === key,
        }),
      ),
      this.makeBtn(
        "bullets",
        "Bullets",
        { icon: "list" },
        () => this.applyFormat({ bullets: !this.draft.bullets }),
        { isActive: () => Boolean(this.draft.bullets) },
      ),
      ...swatchToggles.map(([action, title, dot, kind]) =>
        el("button", {
          class: "slide-ink-text-fmt-btn",
          title,
          label: title,
          data: { formatAction: action },
          on: {
            click: onClickStop(() => {
              if (this.openSubPopover === kind) this.closeSubPopover();
              else this.openSwatchPopover(kind);
            }),
          },
        }, dot),
      ),
      this.makeBtn("done", "Done editing", { icon: "check" }, () => this.finish(), {
        extra: "is-primary",
      }),
    );
    options.viewEl.appendChild(this.barEl);

    this.onOutsidePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (!target || this.boxWrapEl.contains(target) || this.barEl.contains(target)) return;
      this.finish();
    };
    this.doc.addEventListener("pointerdown", this.onOutsidePointerDown, true);

    this.onViewportResize = () => {
      this.syncBoxGeometry();
      this.keepVisibleAboveKeyboard();
    };
    const viewport = getVisualViewport();
    viewport?.addEventListener("resize", this.onViewportResize);
    viewport?.addEventListener("scroll", this.onViewportResize);

    this.syncToolbarState();
    this.syncBoxGeometry();
    window.requestAnimationFrame(() => {
      if (this.finished) return;
      this.textareaEl.focus();
      const length = this.textareaEl.value.length;
      try {
        this.textareaEl.setSelectionRange(length, length);
      } catch {
        void 0;
      }
      this.keepVisibleAboveKeyboard();
      this.positionFormatBar();
    });
  }

  getDraft(): SlideTextBox {
    return { ...this.draft };
  }

  syncLayout(): void {
    if (this.finished) return;
    this.syncBoxGeometry();
    this.positionFormatBar();
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    const text = this.textareaEl.value;
    const layout = layoutTextBox({ ...this.draft, text });
    const finalBox: SlideTextBox = { ...this.draft, text, height: round2(layout.boxHeight) };
    this.cleanupDom();
    this.options.onFinish({ box: finalBox, empty: text.trim().length === 0 });
  }

  destroy(): void {
    if (this.finished) return;
    this.finished = true;
    this.cleanupDom();
  }

  private makeBtn(
    action: string,
    title: string,
    content: string | { icon: string },
    onClick: () => void,
    opts: { extra?: string; isActive?: () => boolean } = {},
  ): HTMLButtonElement {
    const iconChild =
      typeof content === "string"
        ? null
        : el("span", { class: "slide-ink-selection-icon", icon: content.icon });
    const button = el("button", {
      class: opts.extra ? `slide-ink-text-fmt-btn ${opts.extra}` : "slide-ink-text-fmt-btn",
      title,
      label: title,
      text: typeof content === "string" ? content : undefined,
      data: { formatAction: action },
      on: {
        click: onClickStop(() => {
          onClick();
          this.textareaEl.focus();
        }),
      },
    }, iconChild);
    if (opts.isActive) this.syncButtons.push(() => setPressed(button, opts.isActive!()));
    return button;
  }

  private applyFormat(patch: Partial<SlideTextBox>): void {
    this.closeSubPopover();
    this.updateDraft(patch);
  }

  private cleanupDom(): void {
    this.closeSubPopover();
    this.doc.removeEventListener("pointerdown", this.onOutsidePointerDown, true);
    const viewport = getVisualViewport();
    viewport?.removeEventListener("resize", this.onViewportResize);
    viewport?.removeEventListener("scroll", this.onViewportResize);
    this.boxWrapEl.remove();
    this.barEl.remove();
  }

  private updateDraft(patch: Partial<SlideTextBox>): void {
    this.draft = { ...this.draft, ...patch };
    if (patch.background === undefined && "background" in patch) delete this.draft.background;
    this.syncToolbarState();
    this.syncBoxGeometry();
  }

  private stepFontSize(delta: number): void {
    this.closeSubPopover();
    const current = this.draft.size;
    const found = FONT_SIZES.findIndex((size) => size >= current);
    const index = found < 0 ? FONT_SIZES.length - 1 : found;
    this.updateDraft({ size: FONT_SIZES[clamp(index + delta, 0, FONT_SIZES.length - 1)] ?? current });
  }

  private syncToolbarState(): void {
    for (const sync of this.syncButtons) sync();
    this.sizeLabelEl.textContent = `${Math.round(this.draft.size)}`;
    this.colorDotEl.style.backgroundColor = this.draft.color;
    this.bgDotEl.style.backgroundColor = this.draft.background ?? "transparent";
    this.bgDotEl.classList.toggle("is-none", !this.draft.background);
  }

  private syncBoxGeometry(): void {
    const draft = this.draft;
    const cssScale = Math.max(0.2, this.options.getCssScale());
    const layout = layoutTextBox(draft);
    const minHeight = draft.size * TEXT_LINE_HEIGHT_RATIO + TEXT_BOX_PAD_Y * 2;
    const boxHeight = Math.max(layout.boxHeight, minHeight);
    this.draft = { ...draft, height: round2(boxHeight) };

    const widthPx = Math.max(32, draft.width * cssScale);
    const heightPx = Math.max(28, boxHeight * cssScale);
    Object.assign(this.boxWrapEl.style, {
      left: `${draft.x * cssScale}px`,
      top: `${draft.y * cssScale}px`,
      width: `${widthPx}px`,
      height: `${heightPx}px`,
      transform: draft.rotation ? `rotate(${draft.rotation}deg)` : "",
      backgroundColor: draft.background ?? "transparent",
    });

    const desiredFontPx = draft.size * cssScale;
    const effectiveFontPx = Math.max(16, desiredFontPx);
    const shrink = desiredFontPx < 16 ? desiredFontPx / 16 : 1;
    const invShrink = 1 / shrink;
    const padScale = cssScale * invShrink;
    const padLeftPt = TEXT_BOX_PAD_X + (draft.bullets ? draft.size * TEXT_BULLET_INDENT_RATIO : 0);
    const padY = TEXT_BOX_PAD_Y * padScale;
    const padRight = TEXT_BOX_PAD_X * padScale;
    const padLeft = padLeftPt * padScale;

    Object.assign(this.textareaEl.style, {
      fontFamily: resolveCssFontFamily(draft.font),
      fontSize: `${effectiveFontPx}px`,
      lineHeight: String(TEXT_LINE_HEIGHT_RATIO),
      fontWeight: draft.bold ? "700" : "400",
      fontStyle: draft.italic ? "italic" : "normal",
      textDecoration: draft.underline ? "underline" : "none",
      textAlign: draft.align ?? "left",
      color: draft.color,
      padding: `${padY}px ${padRight}px ${padY}px ${padLeft}px`,
      width: `${widthPx * invShrink}px`,
      height: `${heightPx * invShrink}px`,
      transformOrigin: "top left",
      transform: shrink < 0.999 ? `scale(${shrink})` : "",
    });
    this.positionFormatBar();
  }

  private positionFormatBar(): void {
    const hostRect = this.options.viewEl.getBoundingClientRect();
    const boxRect = this.boxWrapEl.getBoundingClientRect();
    const viewport = getVisualViewport();
    const visibleTop = Math.max(hostRect.top + 56, viewport ? viewport.offsetTop + 8 : 8);
    const visibleBottom = Math.min(
      hostRect.bottom - 8,
      viewport ? viewport.offsetTop + viewport.height - 8 : hostRect.bottom - 8,
    );
    const barWidth = this.barEl.offsetWidth || Math.min(hostRect.width - 16, 460);
    const barHeight = this.barEl.offsetHeight || 54;
    placeFloatingBar(
      this.barEl,
      boxRect,
      { left: hostRect.left, right: hostRect.right, top: visibleTop - 8, bottom: visibleBottom + 8 },
      hostRect,
      barWidth,
      barHeight,
      10,
    );
  }

  private keepVisibleAboveKeyboard(): void {
    const viewport = getVisualViewport();
    const scroller = this.options.scrollerEl;
    if (!scroller || !viewport) return;
    const boxRect = this.boxWrapEl.getBoundingClientRect();
    const safeBottom = viewport.offsetTop + viewport.height - 20;
    const safeTop = viewport.offsetTop + 72;
    if (boxRect.bottom > safeBottom) scroller.scrollTop += boxRect.bottom - safeBottom;
    else if (boxRect.top < safeTop) scroller.scrollTop -= safeTop - boxRect.top;
    this.positionFormatBar();
  }

  private closeSubPopover(): void {
    this.subPopoverEl?.remove();
    this.subPopoverEl = null;
    this.openSubPopover = null;
  }

  private openSwatchPopover(kind: "color" | "bg"): void {
    this.closeSubPopover();
    this.openSubPopover = kind;

    const applyPatch = (patch: Partial<SlideTextBox>): void => {
      this.updateDraft(patch);
      this.closeSubPopover();
      this.textareaEl.focus();
    };

    let row: HTMLDivElement;
    if (kind === "color") {
      row = buildSwatchRow({
        swatches: TEXT_COLOR_SWATCHES,
        theme: "deck",
        initialColor: this.draft.color,
        customLabel: "Custom text colour",
        inputEvent: "change",
        stopClick: true,
        onSelect: (color) => applyPatch({ color }),
      }).rowEl;
    } else {
      const bgButtons = TEXT_BG_SWATCHES.map(([label, value]) => {
        const selected = (this.draft.background ?? "") === (value ?? "");
        const fill = el("span", {
          class: value ? "slide-ink-swatch-fill" : "slide-ink-swatch-fill slide-ink-swatch-none",
          style: value ? { backgroundColor: value } : undefined,
        });
        return el("button", {
          class: selected ? "slide-ink-swatch-btn is-selected" : "slide-ink-swatch-btn",
          label: `Background ${label}`,
          data: { bg: value ?? "none" },
          on: { click: onClickStop(() => applyPatch({ background: value })) },
        }, fill);
      });
      row = el("div", { class: "slide-ink-swatch-row" }, ...bgButtons);
    }

    const popover = el("div", {
      class: "slide-ink-selection-color-popover",
      label: kind === "color" ? "Text colour" : "Background colour",
      data: { testid: kind === "color" ? "text-color-popover" : "text-bg-popover" },
      attrs: { role: "dialog" },
      style: { top: `${(this.barEl.offsetHeight || 52) + 6}px`, left: "8px" },
      on: { pointerdown: stopEvent },
    }, row);
    this.barEl.appendChild(popover);
    this.subPopoverEl = popover;
  }
}
