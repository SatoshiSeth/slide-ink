import type { SlideRect, SlideSize } from "../contracts";
import { clamp } from "../util/numbers";

export const MAX_CANVAS_PIXELS = 16_777_216;
export const MAX_SHARP_PDF_PIXELS = 6_000_000;
export const MAX_ZOOMED_BASE_PDF_PIXELS = 2_000_000;
export const MAX_NEIGHBOUR_PDF_PIXELS = 1_500_000;
export const TOTAL_CANVAS_PIXEL_BUDGET = 48_000_000;
const DEFAULT_MAX_MOUNTED_SLIDES = 7;

export interface SlideOffset {
  slide: number;
  top: number;
  height: number;
}

export interface ScrollAnchor {
  slide: number;
  offsetRatio: number;
}

export interface VisibleSlideWindow {
  currentSlide: number;
  visibleSlides: number[];
  neighbourSlides: number[];
  mountedSlides: number[];
}

export function clampCanvasScale(
  slideWidth: number,
  slideHeight: number,
  desiredScale: number,
  maxPixels = MAX_CANVAS_PIXELS,
): number {
  const area = Math.max(1, slideWidth) * Math.max(1, slideHeight);
  const scale = Math.max(0.05, desiredScale);
  return area * scale * scale <= maxPixels ? scale : Math.sqrt(maxPixels / area);
}

function computeFocusLine(
  viewTop: number,
  viewportHeight: number,
  offsets: readonly SlideOffset[],
): number {
  const last = offsets.at(-1);
  const maxScroll = last ? last.top + last.height - viewportHeight : 0;
  if (maxScroll <= 0) return viewTop;
  const toEnd = Math.max(0, maxScroll - viewTop);
  const half = viewportHeight / 2;
  if (maxScroll < viewportHeight) {
    return viewTop + viewportHeight * Math.min(1, viewTop / maxScroll);
  }
  if (viewTop < half) return viewTop * 2;
  if (toEnd < half) return viewTop + viewportHeight - toEnd;
  return viewTop + half;
}

export function isMostlyInView(
  top: number,
  height: number,
  viewTop: number,
  viewportHeight: number,
): boolean {
  const overlap = Math.min(top + height, viewTop + viewportHeight) - Math.max(top, viewTop);
  return overlap > 0 && overlap >= Math.min(height, viewportHeight) / 2;
}

export function computeVisibleSlideWindow(
  scrollTop: number,
  viewportHeight: number,
  offsets: readonly SlideOffset[],
  bufferSlides = 1,
  maxMounted = DEFAULT_MAX_MOUNTED_SLIDES,
): VisibleSlideWindow {
  if (offsets.length === 0) {
    return { currentSlide: 1, visibleSlides: [], neighbourSlides: [], mountedSlides: [] };
  }

  const viewTop = Math.max(0, scrollTop);
  const safeHeight = Math.max(1, viewportHeight);
  const viewBottom = viewTop + safeHeight;
  const focusLine = computeFocusLine(viewTop, safeHeight, offsets);

  let firstVisible = -1;
  let lastVisible = -1;
  let currentIdx = 0;
  let bestDist = Infinity;

  for (let i = 0; i < offsets.length; i++) {
    const item = offsets[i]!;
    if (item.top + item.height >= viewTop && item.top <= viewBottom) {
      if (firstVisible === -1) firstVisible = i;
      lastVisible = i;
    }
    const dist = Math.abs(item.top + item.height * 0.5 - focusLine);
    if (dist < bestDist) {
      bestDist = dist;
      currentIdx = i;
    }
  }

  if (firstVisible === -1) {
    firstVisible = currentIdx;
    lastVisible = currentIdx;
  }

  let startIdx = Math.max(0, firstVisible - bufferSlides);
  let endIdx = Math.min(offsets.length - 1, lastVisible + bufferSlides);

  if (endIdx - startIdx + 1 > maxMounted) {
    startIdx = Math.max(0, currentIdx - Math.floor((maxMounted - 1) / 2));
    endIdx = Math.min(offsets.length - 1, startIdx + maxMounted - 1);
    startIdx = Math.max(0, endIdx - maxMounted + 1);
  }

  const visibleSlides: number[] = [];
  const neighbourSlides: number[] = [];
  const mountedSlides: number[] = [];

  for (let i = startIdx; i <= endIdx; i++) {
    const slide = offsets[i]!.slide;
    mountedSlides.push(slide);
    (i >= firstVisible && i <= lastVisible ? visibleSlides : neighbourSlides).push(slide);
  }

  return {
    currentSlide: offsets[currentIdx]!.slide,
    visibleSlides,
    neighbourSlides,
    mountedSlides,
  };
}

export function computeSlideVisibleRect(
  slideSize: SlideSize,
  cssScale: number,
  cardRect: { left: number; top: number; width: number; height: number },
  viewportRect: { left: number; top: number; width: number; height: number },
  marginFraction = 0.08,
): SlideRect | null {
  const scale = Math.max(0.05, cssScale);
  const left = Math.max(cardRect.left, viewportRect.left);
  const top = Math.max(cardRect.top, viewportRect.top);
  const right = Math.min(cardRect.left + cardRect.width, viewportRect.left + viewportRect.width);
  const bottom = Math.min(cardRect.top + cardRect.height, viewportRect.top + viewportRect.height);

  if (right <= left || bottom <= top) return null;

  const rawX = (left - cardRect.left) / scale;
  const rawY = (top - cardRect.top) / scale;
  const rawW = (right - left) / scale;
  const rawH = (bottom - top) / scale;
  const padX = rawW * marginFraction;
  const padY = rawH * marginFraction;

  const x = Math.max(0, rawX - padX);
  const y = Math.max(0, rawY - padY);
  const x1 = Math.min(slideSize.width, rawX + rawW + padX);
  const y1 = Math.min(slideSize.height, rawY + rawH + padY);
  return { x, y, width: Math.max(1, x1 - x), height: Math.max(1, y1 - y) };
}

export function computeScrollAnchor(
  scrollTop: number,
  viewportHeight: number,
  offsets: readonly SlideOffset[],
): ScrollAnchor {
  if (offsets.length === 0) return { slide: 1, offsetRatio: 0 };
  const probeY = Math.max(0, scrollTop + Math.min(24, viewportHeight * 0.1));
  let chosen = offsets[0]!;
  for (const item of offsets) {
    if (item.top > probeY) break;
    chosen = item;
  }
  const offsetRatio = chosen.height > 0 ? clamp((scrollTop - chosen.top) / chosen.height, 0, 1) : 0;
  return { slide: chosen.slide, offsetRatio };
}

export function resolveScrollTopFromAnchor(
  anchor: ScrollAnchor,
  offsets: readonly SlideOffset[],
): number {
  const match = offsets.find((o) => o.slide === anchor.slide) ?? offsets[0];
  if (!match) return 0;
  return Math.max(0, match.top + match.height * clamp(anchor.offsetRatio, 0, 1));
}

export function setWindowGaps(viewEl: HTMLElement): void {
  let left = 0;
  let top = 0;
  for (let el: HTMLElement | null = viewEl; el; el = el.offsetParent as HTMLElement | null) {
    left += el.offsetLeft;
    top += el.offsetTop;
  }
  const win = viewEl.ownerDocument.defaultView ?? window;
  const gaps = {
    top,
    right: win.innerWidth - left - viewEl.offsetWidth,
    bottom: win.innerHeight - top - viewEl.offsetHeight,
    left,
  };
  for (const [edge, gap] of Object.entries(gaps)) {
    viewEl.style.setProperty(`--slide-ink-gap-${edge}`, `${Math.max(0, gap)}px`);
  }
}
