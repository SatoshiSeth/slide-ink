import { isPencilBusy } from "../view/inkModule";

export type PresentGestureResult = "next" | "prev" | "toggle-chrome" | "none";

const SWIPE_MIN_DX = 48;
const SWIPE_RATIO = 1.2;
const TAP_MAX_MOVE = 14;
const TAP_MAX_MS = 450;
const EDGE_ZONE_RATIO = 0.16;
const CHROME_SELECTOR =
  ".slide-ink-present-bar, .slide-ink-present-popover, .slide-ink-overview, button, input, a";

export function classifyPresentGesture(params: {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  durationMs: number;
  containerLeft: number;
  containerWidth: number;
}): PresentGestureResult {
  const dx = params.endX - params.startX;
  const absX = Math.abs(dx);
  const absY = Math.abs(params.endY - params.startY);

  if (absX >= SWIPE_MIN_DX && absX > absY * SWIPE_RATIO) {
    return dx < 0 ? "next" : "prev";
  }
  if (absX <= TAP_MAX_MOVE && absY <= TAP_MAX_MOVE && params.durationMs <= TAP_MAX_MS) {
    const relX = (params.endX - params.containerLeft) / Math.max(1, params.containerWidth);
    if (relX < EDGE_ZONE_RATIO) return "prev";
    if (relX > 1 - EDGE_ZONE_RATIO) return "next";
    return "toggle-chrome";
  }
  return "none";
}

function isInteractiveChromeTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(CHROME_SELECTOR));
}

function hasStylusTouch(touches: TouchList): boolean {
  for (let i = 0; i < touches.length; i++) {
    const touch = touches[i];
    if (touch && "touchType" in touch && (touch as Touch & { touchType?: string }).touchType === "stylus") {
      return true;
    }
  }
  return false;
}

export interface PresentGestureCallbacks {
  isBlocked: () => boolean;
  canMouseNavigate: () => boolean;
  onNext: () => void;
  onPrev: () => void;
  onToggleChrome: () => void;
  onActivity: () => void;
}

export function attachPresentGestures(
  element: HTMLElement,
  callbacks: PresentGestureCallbacks,
): () => void {
  let touchId: number | null = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartAt = 0;
  let touchCancelled = false;

  let mouseDown = false;
  let mouseStartX = 0;
  let mouseStartY = 0;
  let mouseStartAt = 0;

  const actions: Record<Exclude<PresentGestureResult, "none">, () => void> = {
    next: callbacks.onNext,
    prev: callbacks.onPrev,
    "toggle-chrome": callbacks.onToggleChrome,
  };

  const completeGesture = (
    startX: number,
    startY: number,
    startAt: number,
    endX: number,
    endY: number,
  ): void => {
    const rect = element.getBoundingClientRect();
    const result = classifyPresentGesture({
      startX,
      startY,
      endX,
      endY,
      durationMs: performance.now() - startAt,
      containerLeft: rect.left,
      containerWidth: rect.width,
    });
    if (result !== "none") actions[result]();
  };

  const onTouchStart = (event: TouchEvent): void => {
    if (isInteractiveChromeTarget(event.target)) return;
    if (
      callbacks.isBlocked() ||
      isPencilBusy() ||
      hasStylusTouch(event.touches) ||
      event.touches.length !== 1
    ) {
      touchCancelled = true;
      touchId = null;
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    touchId = touch.identifier;
    touchStartX = touch.clientX;
    touchStartY = touch.clientY;
    touchStartAt = performance.now();
    touchCancelled = false;
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (touchId === null || touchCancelled) return;
    if (callbacks.isBlocked() || isPencilBusy() || event.touches.length !== 1) {
      touchCancelled = true;
      touchId = null;
    }
  };

  const onTouchEnd = (event: TouchEvent): void => {
    if (touchId === null || touchCancelled) {
      touchId = null;
      touchCancelled = false;
      return;
    }
    let ended: Touch | null = null;
    for (let i = 0; i < event.changedTouches.length; i++) {
      if (event.changedTouches[i]?.identifier === touchId) {
        ended = event.changedTouches[i] ?? null;
        break;
      }
    }
    touchId = null;
    if (!ended || callbacks.isBlocked() || isPencilBusy()) return;
    completeGesture(touchStartX, touchStartY, touchStartAt, ended.clientX, ended.clientY);
  };

  const onTouchCancel = (): void => {
    touchId = null;
    touchCancelled = true;
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "pen") {
      mouseDown = false;
      return;
    }
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    if (isInteractiveChromeTarget(event.target) || callbacks.isBlocked() || !callbacks.canMouseNavigate()) {
      return;
    }
    mouseDown = true;
    mouseStartX = event.clientX;
    mouseStartY = event.clientY;
    mouseStartAt = performance.now();
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (!mouseDown || event.pointerType !== "mouse") return;
    mouseDown = false;
    if (callbacks.isBlocked() || !callbacks.canMouseNavigate()) return;
    completeGesture(mouseStartX, mouseStartY, mouseStartAt, event.clientX, event.clientY);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === "mouse") callbacks.onActivity();
  };

  const bindings: Array<[string, EventListener, AddEventListenerOptions]> = [
    ["touchstart", onTouchStart as EventListener, { passive: true }],
    ["touchmove", onTouchMove as EventListener, { passive: true }],
    ["touchend", onTouchEnd as EventListener, { passive: true }],
    ["touchcancel", onTouchCancel, { passive: true }],
    ["pointerdown", onPointerDown as EventListener, { capture: true }],
    ["pointerup", onPointerUp as EventListener, { capture: true }],
    ["pointermove", onPointerMove as EventListener, { passive: true }],
  ];
  for (const [type, fn, opts] of bindings) element.addEventListener(type, fn, opts);
  return () => {
    for (const [type, fn, opts] of bindings) element.removeEventListener(type, fn, Boolean(opts.capture));
  };
}
