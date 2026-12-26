import { el } from "../ui/dom";
import {
  createPresentControls,
  type PresentControlCallbacks,
  type PresentControlState,
  type PresentToolControls,
} from "./toolPopover";

export interface ControlBarRenderState extends PresentControlState {
  canSwitchToPresenter: boolean;
}

export interface ControlBarCallbacks extends PresentControlCallbacks {
  onOpenPresenterWindow(): void;
  onExit(): void;
  onHoverChange(hovering: boolean): void;
}

export class PresentControlBar {
  readonly rootEl: HTMLDivElement;
  private readonly controls: PresentToolControls;
  private readonly presenterBtn: HTMLButtonElement;

  constructor(parent: HTMLElement, callbacks: ControlBarCallbacks) {
    this.controls = createPresentControls({
      buttonClass: "slide-ink-present-bar-btn",
      slidePillClass: "slide-ink-present-slide-pill",
      popoverVariant: "floating",
      callbacks,
      getPopoverParent: () => this.rootEl,
      onPopoverToggle: (open) => callbacks.onHoverChange(open),
    });

    const { buttons, makeButton } = this.controls;
    this.presenterBtn = makeButton("presenter-window", "Presenter view", "columns-2", () => {
      this.closePopover();
      callbacks.onOpenPresenterWindow();
    });
    const exitBtn = makeButton("exit", "Exit presentation (Esc)", "x", () => {
      this.closePopover();
      callbacks.onExit();
    }, "is-exit");

    const group = (...children: HTMLElement[]) =>
      el("div", { class: "slide-ink-present-bar-group" }, ...children);
    const divider = () =>
      el("span", { class: "slide-ink-present-bar-divider", attrs: { "aria-hidden": "true" } });

    this.rootEl = el("div", {
      class: "slide-ink-present-bar",
      label: "Presentation controls",
      attrs: { role: "toolbar" },
      on: {
        pointerenter: () => callbacks.onHoverChange(true),
        pointerleave: () => {
          if (!this.hasOpenPopover()) callbacks.onHoverChange(false);
        },
      },
    },
      group(buttons.prev, buttons.slide, buttons.next),
      divider(),
      group(buttons.pen, buttons.pencil, buttons.highlighter, buttons.eraser, buttons.undo, buttons.redo),
      divider(),
      group(buttons.laser, buttons.black, buttons.overview, this.presenterBtn, exitBtn),
    );
    parent.appendChild(this.rootEl);
  }

  hasOpenPopover(): boolean {
    return this.controls.hasOpenPopover();
  }

  closePopover(): void {
    this.controls.closePopover();
  }

  update(state: ControlBarRenderState): void {
    this.controls.update(state);
    this.rootEl.classList.toggle("is-hidden", !state.present.chromeVisible && !this.hasOpenPopover());
    this.presenterBtn.hidden = !state.canSwitchToPresenter;
  }

  destroy(): void {
    this.closePopover();
    this.rootEl.remove();
  }
}
