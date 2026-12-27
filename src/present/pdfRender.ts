import type {
  DeckLayer,
  ImageAssetProvider,
  SlideObject,
  SlideSize,
  Stroke,
} from "../contracts";
import { imageFilesOf } from "../ink/imageLoader";
import { inkModule } from "../view/inkModule";
import { clampCanvasScale } from "../view/layout";
import { createElIn } from "../util/createElIn";

export interface PdfViewport {
  width: number;
  height: number;
}

export interface PdfRenderTask {
  promise: Promise<void>;
  cancel(): void;
}

export interface PdfPageProxy {
  getViewport(params: { scale: number }): PdfViewport;
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: PdfViewport;
    transform?: number[];
  }): PdfRenderTask;
  cleanup(): void;
}

export interface PdfDocumentProxy {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageProxy>;
  destroy(): Promise<void>;
}

export interface FittedSlideRect {
  cssWidth: number;
  cssHeight: number;
  cssScale: number;
}

export const MAX_PRESENT_SLIDE_PIXELS = 6_000_000;

export function computeFitRect(
  slideSize: SlideSize,
  containerWidth: number,
  containerHeight: number,
): FittedSlideRect {
  const safeW = Math.max(1, slideSize.width);
  const safeH = Math.max(1, slideSize.height);
  const cssScale = Math.min(Math.max(1, containerWidth) / safeW, Math.max(1, containerHeight) / safeH);
  return {
    cssWidth: Math.max(1, Math.round(safeW * cssScale)),
    cssHeight: Math.max(1, Math.round(safeH * cssScale)),
    cssScale,
  };
}

export async function renderPdfPageToCanvas(params: {
  pdfDoc: PdfDocumentProxy;
  slide: number;
  canvas: HTMLCanvasElement;
  slideSize: SlideSize;
  desiredScale: number;
  maxPixels?: number;
  onTask?: (task: PdfRenderTask | null) => void;
}): Promise<{ scale: number; page: PdfPageProxy } | null> {
  const { pdfDoc, slide, canvas, slideSize, desiredScale, onTask } = params;
  const scale = clampCanvasScale(
    slideSize.width,
    slideSize.height,
    desiredScale,
    params.maxPixels ?? MAX_PRESENT_SLIDE_PIXELS,
  );

  let page: PdfPageProxy;
  try {
    page = await pdfDoc.getPage(slide);
  } catch {
    return null;
  }

  const viewport = page.getViewport({ scale });
  const pixelW = Math.max(1, Math.round(viewport.width));
  const pixelH = Math.max(1, Math.round(viewport.height));
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }

  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) {
    page.cleanup();
    return null;
  }

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, pixelW, pixelH);

  const task = page.render({ canvasContext: ctx, viewport });
  onTask?.(task);
  try {
    await task.promise;
    return { scale, page };
  } catch {
    return null;
  } finally {
    onTask?.(null);
  }
}

export interface OverlayRenderOptions {
  objects?: readonly SlideObject[];
  layers?: readonly DeckLayer[];
  imageProvider?: ImageAssetProvider;
}

export async function renderSlideInkToCanvas(
  targetCanvas: HTMLCanvasElement,
  strokes: readonly Stroke[],
  slideSize: SlideSize,
  pixelWidth: number,
  pixelHeight: number,
  options: OverlayRenderOptions = {},
): Promise<void> {
  await options.imageProvider?.preload?.(imageFilesOf(options.objects));
  const ctx = targetCanvas.getContext("2d");
  if (!ctx || pixelWidth <= 0 || pixelHeight <= 0) return;
  if (targetCanvas.width !== pixelWidth || targetCanvas.height !== pixelHeight) {
    targetCanvas.width = pixelWidth;
    targetCanvas.height = pixelHeight;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pixelWidth, pixelHeight);
  const objects = options.objects ?? [];
  if ((strokes.length === 0 && objects.length === 0) || slideSize.width <= 0 || slideSize.height <= 0) {
    return;
  }

  const tempHost = createElIn(targetCanvas.ownerDocument, "div");
  const surface = inkModule.createInkSurface({
    host: tempHost,
    size: slideSize,
    strokes: strokes.slice(),
    objects: objects.slice(),
    layers: options.layers,
    imageProvider: options.imageProvider,
    onChange: () => undefined,
    onActiveChange: () => undefined,
  });
  try {
    surface.setViewport(null);
    surface.setScale(pixelWidth / slideSize.width, 1);
    const rendered = tempHost.querySelector("canvas");
    if (rendered && rendered.width > 0 && rendered.height > 0) {
      ctx.drawImage(rendered, 0, 0, rendered.width, rendered.height, 0, 0, pixelWidth, pixelHeight);
    }
  } finally {
    surface.release();
    surface.destroy();
  }
}
