export type InkTool = "pen" | "pencil" | "highlighter";
export type ActiveTool = InkTool | "eraser" | "select" | "text";

export interface SlideSize {
  width: number;
  height: number;
}

export interface SlideRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Stroke {
  id: string;
  tool: InkTool;
  color: string;
  width: number;
  pressure: boolean;
  opacity?: number;
  group?: string;
  origin?: string;
  layer?: string;
  z?: number;
  points: number[];
}

export interface SlideObjectBase {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  opacity?: number;
  group?: string;
  origin?: string;
  layer?: string;
  z?: number;
}

export interface SlideImage extends SlideObjectBase {
  type: "image";
  file: string;
}

export interface SlideTextBox extends SlideObjectBase {
  type: "text";
  text: string;
  font: "sans" | "serif" | "mono";
  size: number;
  color: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  bullets?: boolean;
  align?: "left" | "center" | "right";
  background?: string;
}

export type SlideObject = SlideImage | SlideTextBox;

export interface DeckLayer {
  id: string;
  name: string;
  order: number;
  hidden: boolean;
  locked: boolean;
  deleted?: boolean;
  updatedAt: number;
}

export interface DeckLayersFile {
  version: 1;
  layers: DeckLayer[];
}

export const POINT_STRIDE = 4;

export interface SlideInk {
  version: 1;
  slide: number;
  size: SlideSize;
  strokes: Stroke[];
  objects?: SlideObject[];
  deleted: string[];
}

export interface ToolStyle {
  color: string;
  width: number;
  opacity?: number;
}

export interface InkChange {
  added: Stroke[];
  removed: Stroke[];
  addedObjects?: SlideObject[];
  removedObjects?: SlideObject[];
}

export interface InkSelection {
  ids: string[];
  bounds: SlideRect;
}

export interface ImageAssetRecord {
  status: "loading" | "ready" | "missing";
  source?: CanvasImageSource;
  width?: number;
  height?: number;
}

export interface ImageAssetProvider {
  get(file: string): ImageAssetRecord;
  subscribe(listener: (file: string) => void): () => void;
  preload?(files: readonly string[]): Promise<void>;
  trim?(keep: ReadonlySet<string>): void;
}

export interface InkSurfaceOptions {
  host: HTMLElement;
  size: SlideSize;
  strokes: Stroke[];
  objects?: SlideObject[];
  layers?: readonly DeckLayer[];
  activeLayerId?: string;
  imageProvider?: ImageAssetProvider;
  onChange: (change: InkChange) => void;
  onActiveChange: (active: boolean) => void;
  onSelectionChange?: (selection: InkSelection | null) => void;
  onBlockedDraw?: (reason: "hidden" | "locked") => void;
  onEditTextBox?: (objectId: string) => void;
  onPlaceTextBox?: (rect: SlideRect) => void;
}

export interface InkSurface {
  setTool(tool: ActiveTool, style: ToolStyle): void;
  setStrokes(strokes: Stroke[]): void;
  setObjects?(objects: SlideObject[]): void;
  setLayers?(layers: readonly DeckLayer[], activeLayerId?: string): void;
  setEditingObjectId?(id: string | null): void;
  setSelection(ids: string[]): void;
  setScale(cssPixelsPerUnit: number, devicePixelRatio: number): void;
  setViewport(visible: SlideRect | null): void;
  release(): void;
  destroy(): void;
}

export interface InkModule {
  createInkSurface(options: InkSurfaceOptions): InkSurface;
  strokeOutline(stroke: Stroke): number[][];
}
