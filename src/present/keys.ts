import type { PresentState } from "./state";

export interface PresentKeyInput {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export type PresentKeyAction =
  | { type: "next" }
  | { type: "prev" }
  | { type: "home" }
  | { type: "end" }
  | { type: "toggle-black" }
  | { type: "toggle-laser" }
  | { type: "digit"; digit: string }
  | { type: "backspace" }
  | { type: "commit-jump" }
  | { type: "clear-jump" }
  | { type: "close-overview" }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "exit" }
  | { type: "swallow" }
  | { type: "pass" };

type SimpleActionType =
  | "next"
  | "prev"
  | "home"
  | "end"
  | "toggle-black"
  | "toggle-laser";

const SIMPLE_KEYS: Record<string, SimpleActionType> = {
  ArrowRight: "next",
  ArrowDown: "next",
  PageDown: "next",
  " ": "next",
  ArrowLeft: "prev",
  ArrowUp: "prev",
  PageUp: "prev",
  Home: "home",
  End: "end",
  b: "toggle-black",
  B: "toggle-black",
  ".": "toggle-black",
  l: "toggle-laser",
  L: "toggle-laser",
};

export function resolvePresentKey(
  input: PresentKeyInput,
  state: Pick<PresentState, "overviewOpen" | "numberBuffer">,
): PresentKeyAction {
  const { key } = input;
  const ctrl = Boolean(input.ctrlKey);
  const meta = Boolean(input.metaKey);
  const alt = Boolean(input.altKey);
  const shift = Boolean(input.shiftKey);
  const lower = key.toLowerCase();

  if ((meta && lower === "q") || (meta && ctrl && lower === "f")) return { type: "pass" };
  if ((ctrl || meta) && !alt) {
    if (lower === "z") return { type: shift ? "redo" : "undo" };
    if (lower === "y" && !shift) return { type: "redo" };
    return { type: "swallow" };
  }
  if (alt) return { type: "swallow" };

  if (key === "Escape") {
    if (state.overviewOpen) return { type: "close-overview" };
    return { type: state.numberBuffer.length > 0 ? "clear-jump" : "exit" };
  }
  if (key.length === 1 && key >= "0" && key <= "9") return { type: "digit", digit: key };
  if (key === "Enter" || key === "NumpadEnter") {
    return { type: state.numberBuffer.length > 0 ? "commit-jump" : "next" };
  }
  if (key === "Backspace") {
    return { type: state.numberBuffer.length > 0 ? "backspace" : "prev" };
  }

  const mapped = input.code === "Space" ? "next" : SIMPLE_KEYS[key];
  return { type: mapped ?? "swallow" };
}

const handledKeyEvents = new WeakSet<KeyboardEvent>();

export function handlePresentKeyEvent(
  event: KeyboardEvent,
  getState: () => Pick<PresentState, "overviewOpen" | "numberBuffer">,
  onAction: (action: PresentKeyAction) => void,
): boolean {
  if (handledKeyEvents.has(event)) return false;
  const action = resolvePresentKey(event, getState());
  if (action.type === "pass") return true;

  handledKeyEvents.add(event);
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  if (action.type !== "swallow") onAction(action);
  return false;
}

export function attachPresentKeyListener(
  win: Window,
  getState: () => Pick<PresentState, "overviewOpen" | "numberBuffer">,
  onAction: (action: PresentKeyAction) => void,
): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    handlePresentKeyEvent(event, getState, onAction);
  };
  win.addEventListener("keydown", onKeyDown, { capture: true });
  return () => win.removeEventListener("keydown", onKeyDown, { capture: true });
}
