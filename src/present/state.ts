import type { DeckLayer, SlideObject, SlideSize, Stroke } from "../contracts";
import { clamp, isFiniteNumber } from "../util/numbers";

export type PresentTool = "none" | "pen" | "pencil" | "highlighter" | "eraser" | "laser";
export type PresentMode = "single" | "dual";

export interface LaserPoint {
  x: number;
  y: number;
  t: number;
}

export interface PresentState {
  currentSlide: number;
  totalSlides: number;
  blackScreen: boolean;
  overviewOpen: boolean;
  tool: PresentTool;
  selectedPenIndex: number;
  chromeVisible: boolean;
  numberBuffer: string;
  mode: PresentMode;
  displayHint: string | null;
}

export interface AudienceStateSnapshot {
  slide: number;
  totalSlides: number;
  blackScreen: boolean;
  strokes: readonly Stroke[];
  objects: readonly SlideObject[];
  layers: readonly DeckLayer[];
  slideSize: SlideSize;
  laserTrail: readonly LaserPoint[];
}

const MAX_NUMBER_DIGITS = 4;

export function clampSlide(slide: number, totalSlides: number): number {
  const safeTotal = Math.max(1, Math.floor(totalSlides));
  return isFiniteNumber(slide) ? clamp(Math.floor(slide), 1, safeTotal) : 1;
}

export function createPresentState(params: {
  startSlide: number;
  totalSlides: number;
  selectedPenIndex?: number;
  mode?: PresentMode;
  displayHint?: string | null;
}): PresentState {
  const totalSlides = Math.max(1, Math.floor(params.totalSlides));
  const pen = params.selectedPenIndex;
  const selectedPenIndex = typeof pen === "number" && pen >= 0 && pen <= 2 ? pen : 0;
  return {
    currentSlide: clampSlide(params.startSlide, totalSlides),
    totalSlides,
    blackScreen: false,
    overviewOpen: false,
    tool: "none",
    selectedPenIndex,
    chromeVisible: true,
    numberBuffer: "",
    mode: params.mode ?? "single",
    displayHint: params.displayHint ?? null,
  };
}

export function goToSlide(state: PresentState, slide: number): PresentState {
  const nextSlide = clampSlide(slide, state.totalSlides);
  if (nextSlide === state.currentSlide && state.numberBuffer === "") return state;
  return { ...state, currentSlide: nextSlide, numberBuffer: "" };
}

export const stepSlide = (state: PresentState, delta: number): PresentState =>
  goToSlide(state, state.currentSlide + delta);

export const goHome = (state: PresentState): PresentState => goToSlide(state, 1);

export const goEnd = (state: PresentState): PresentState => goToSlide(state, state.totalSlides);

export const toggleBlackScreen = (state: PresentState): PresentState => ({
  ...state,
  blackScreen: !state.blackScreen,
});

export function setPresentTool(state: PresentState, tool: PresentTool): PresentState {
  if (state.tool === tool) return tool === "none" ? state : { ...state, tool: "none" };
  return { ...state, tool };
}

export function selectPresentPen(state: PresentState, penIndex: number): PresentState {
  if (penIndex < 0 || penIndex > 2) return state;
  if (state.tool === "pen" && state.selectedPenIndex === penIndex) return state;
  return { ...state, tool: "pen", selectedPenIndex: penIndex };
}

export const toggleLaser = (state: PresentState): PresentState => setPresentTool(state, "laser");

export function setOverviewOpen(state: PresentState, open: boolean): PresentState {
  if (state.overviewOpen === open) return state;
  return {
    ...state,
    overviewOpen: open,
    chromeVisible: open ? true : state.chromeVisible,
    numberBuffer: "",
  };
}

export const toggleOverview = (state: PresentState): PresentState =>
  setOverviewOpen(state, !state.overviewOpen);

export function setChromeVisible(state: PresentState, visible: boolean): PresentState {
  return state.chromeVisible === visible ? state : { ...state, chromeVisible: visible };
}

export function pushNumberDigit(state: PresentState, digit: string): PresentState {
  if (!/^[0-9]$/.test(digit)) return state;
  const base =
    state.numberBuffer.length >= MAX_NUMBER_DIGITS ? state.numberBuffer.slice(1) : state.numberBuffer;
  return { ...state, numberBuffer: (base + digit).replace(/^0+(?=\d)/, "") };
}

export function backspaceNumberDigit(state: PresentState): PresentState {
  return state.numberBuffer.length === 0
    ? state
    : { ...state, numberBuffer: state.numberBuffer.slice(0, -1) };
}

export function clearNumberBuffer(state: PresentState): PresentState {
  return state.numberBuffer.length === 0 ? state : { ...state, numberBuffer: "" };
}

export function commitNumberJump(state: PresentState): PresentState {
  if (state.numberBuffer.length === 0) return state;
  const parsed = Number.parseInt(state.numberBuffer, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return clearNumberBuffer(state);
  return {
    ...state,
    currentSlide: clampSlide(parsed, state.totalSlides),
    numberBuffer: "",
    overviewOpen: false,
  };
}

export function computePrefetchSlides(currentSlide: number, totalSlides: number): number[] {
  const safeTotal = Math.max(1, Math.floor(totalSlides));
  const cur = clampSlide(currentSlide, safeTotal);
  const result = [cur];
  if (cur + 1 <= safeTotal) result.push(cur + 1);
  if (cur - 1 >= 1) result.push(cur - 1);
  return result;
}
