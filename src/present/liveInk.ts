import type {
  ActiveTool,
  DeckLayer,
  ImageAssetProvider,
  InkChange,
  InkSurface,
  SlideObject,
  SlideSize,
  Stroke,
  ToolStyle,
} from "../contracts";
import type { SlideInkSettings } from "../deck/types";
import { inkModule } from "../view/inkModule";
import type { PresentTool } from "./state";

export interface PresentInkStageOptions {
  host: HTMLElement;
  getPresentTool?: () => PresentTool;
  getSelectedPenIndex?: () => number;
  isBlackScreen?: () => boolean;
  getSettings?: () => SlideInkSettings;
  getLayers: () => readonly DeckLayer[];
  getActiveLayerId?: () => string | undefined;
  onBlockedDraw?: () => void;
  getImageProvider: () => ImageAssetProvider | undefined;
  onChange?: (pageKey: number, change: InkChange) => void;
  onActiveChange?: (active: boolean) => void;
  readonly?: boolean;
}

const FALLBACK_TOOLS = new Set<ActiveTool>(["pencil", "highlighter"]);

function toStyle(source: ToolStyle, defaultOpacity: number): ToolStyle {
  return { color: source.color, width: source.width, opacity: source.opacity ?? defaultOpacity };
}

export function resolveInkToolForPresent(
  presentTool: PresentTool,
  selectedPenIndex: number,
  settings: SlideInkSettings,
): { tool: ActiveTool; style: ToolStyle } {
  let effectiveTool: ActiveTool = "pen";
  if (presentTool === "none" || presentTool === "laser") {
    if (FALLBACK_TOOLS.has(settings.activeTool)) effectiveTool = settings.activeTool;
  } else {
    effectiveTool = presentTool;
  }

  if (effectiveTool === "pencil") return { tool: "pencil", style: toStyle(settings.pencil, 1) };
  if (effectiveTool === "highlighter") {
    return { tool: "highlighter", style: toStyle(settings.highlighter, 0.34) };
  }
  if (effectiveTool === "eraser") return { tool: "eraser", style: { color: "#000000", width: 12 } };
  const preset = settings.penPresets[selectedPenIndex] ?? settings.penPresets[0];
  return { tool: "pen", style: toStyle(preset, 1) };
}

export class PresentInkStage {
  private readonly host: HTMLElement;
  private surface: InkSurface | null = null;
  private currentPageKey = 0;
  private currentCssScale = 1;
  private currentDpr = 1;
  private readonly onCapturePointerDown: ((event: PointerEvent) => void) | null;

  constructor(private readonly options: PresentInkStageOptions) {
    this.host = options.host;
    if (options.readonly) {
      this.onCapturePointerDown = null;
      return;
    }
    this.onCapturePointerDown = (event: PointerEvent) => {
      const tool = this.options.getPresentTool?.() ?? "none";
      const blockedMouse = event.pointerType === "mouse" && tool === "none";
      if (this.options.isBlackScreen?.() || tool === "laser" || blockedMouse) {
        event.stopPropagation();
      }
    };
    this.host.addEventListener("pointerdown", this.onCapturePointerDown, { capture: true });
  }

  getCanvas(): HTMLCanvasElement | null {
    return this.host.querySelector("canvas");
  }

  mountSlide(
    pageKey: number,
    size: SlideSize,
    strokes: readonly Stroke[],
    cssScale: number,
    dpr: number,
    objects: readonly SlideObject[] = [],
  ): void {
    const strokeList = this.options.readonly ? strokes.slice() : (strokes as Stroke[]);
    if (this.surface && this.currentPageKey === pageKey) {
      this.setScale(cssScale, dpr);
      this.surface.setStrokes(strokeList);
      this.surface.setObjects?.(objects.slice());
      if (this.options.readonly) this.surface.setLayers?.(this.options.getLayers());
      else this.syncTool();
      return;
    }

    this.clearSurface();
    this.currentPageKey = pageKey;
    this.currentCssScale = cssScale;
    this.currentDpr = dpr;

    const surface = inkModule.createInkSurface({
      host: this.host,
      size: { ...size },
      strokes: strokeList,
      objects: objects.slice(),
      layers: this.options.getLayers(),
      activeLayerId: this.options.getActiveLayerId?.(),
      onBlockedDraw: this.options.onBlockedDraw ? () => this.options.onBlockedDraw?.() : undefined,
      imageProvider: this.options.getImageProvider(),
      onChange: (change) => this.options.onChange?.(pageKey, change),
      onActiveChange: (active) => this.options.onActiveChange?.(active),
    });

    this.surface = surface;
    if (!this.options.readonly) this.syncTool();
    surface.setViewport(null);
    surface.setScale(cssScale, dpr);
  }

  setScale(cssScale: number, dpr: number): void {
    if (!this.surface) return;
    if (Math.abs(this.currentCssScale - cssScale) < 1e-4 && Math.abs(this.currentDpr - dpr) < 1e-4) {
      return;
    }
    this.currentCssScale = cssScale;
    this.currentDpr = dpr;
    this.surface.setScale(cssScale, dpr);
  }

  setStrokes(pageKey: number, strokes: Stroke[]): void {
    if (this.surface && this.currentPageKey === pageKey) this.surface.setStrokes(strokes);
  }

  setObjects(pageKey: number, objects: readonly SlideObject[]): void {
    if (this.surface && this.currentPageKey === pageKey) this.surface.setObjects?.(objects.slice());
  }

  syncTool(): void {
    if (!this.surface || !this.options.getSettings) return;
    const { tool, style } = resolveInkToolForPresent(
      this.options.getPresentTool?.() ?? "none",
      this.options.getSelectedPenIndex?.() ?? 0,
      this.options.getSettings(),
    );
    this.surface.setTool(tool, style);
  }

  destroy(): void {
    if (this.onCapturePointerDown) {
      this.host.removeEventListener("pointerdown", this.onCapturePointerDown, true);
    }
    this.clearSurface();
  }

  private clearSurface(): void {
    if (this.surface) {
      this.surface.release();
      this.surface.destroy();
      this.surface = null;
    }
    this.host.replaceChildren();
    this.currentPageKey = 0;
  }
}
