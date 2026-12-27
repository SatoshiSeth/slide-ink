import "./obsidianDom";
import type { ActiveTool, SlideRect, Stroke, ToolStyle } from "../../src/contracts";
import { isPencilBusy, strokeOutline } from "../../src/ink/index";
import { mountPencilTestWithController, type DiagnosticsSnapshot } from "../../src/ink/diagnostics";
import { sharedGpuRenderer } from "../../src/ink/gpuRenderer";
import type { InkDrawMode } from "../../src/ink/surface";

interface SlideInkHarnessApi {
  seedStrokes(strokes: Stroke[]): void;
  getStrokes(): Stroke[];
  setTool(tool: ActiveTool, style: ToolStyle): void;
  setDrawMode(mode: InkDrawMode): void;
  setScale(cssPixelsPerUnit: number, devicePixelRatio: number): void;
  setViewport(visible: SlideRect | null): void;
  getCanvasPixelInfo(): {
    width: number;
    height: number;
    sharedGlWidth: number;
    sharedGlHeight: number;
    coverRect: SlideRect;
  };
  getSharedGlCanvas(): HTMLCanvasElement | null;
  getSnapshot(): DiagnosticsSnapshot;
  buildReportJson(): string;
  resetStats(): void;
  isPencilBusy(): boolean;
  strokeOutline(stroke: Stroke): number[][];
}

declare global {
  interface Window {
    __SLIDE_INK_HARNESS__?: SlideInkHarnessApi;
  }
}

const root = document.getElementById("app") ?? document.body;
const controller = mountPencilTestWithController(root);

window.__SLIDE_INK_HARNESS__ = {
  seedStrokes(strokes: Stroke[]): void {
    controller.setStrokes(strokes);
  },
  getStrokes(): Stroke[] {
    return controller.getStrokes();
  },
  setTool(tool: ActiveTool, style: ToolStyle): void {
    controller.setTool(tool, style);
  },
  setDrawMode(mode: InkDrawMode): void {
    controller.setDrawMode(mode);
  },
  setScale(cssPixelsPerUnit: number, devicePixelRatio: number): void {
    controller.surface.setScale(cssPixelsPerUnit, devicePixelRatio);
  },
  setViewport(visible: SlideRect | null): void {
    controller.setViewport(visible);
  },
  getCanvasPixelInfo() {
    return controller.surface.getCanvasPixelInfo();
  },
  getSharedGlCanvas() {
    return sharedGpuRenderer.getCanvasForTests();
  },
  getSnapshot(): DiagnosticsSnapshot {
    return controller.getSnapshot();
  },
  buildReportJson(): string {
    return controller.buildReportJson();
  },
  resetStats(): void {
    controller.resetStats();
  },
  isPencilBusy,
  strokeOutline,
};
