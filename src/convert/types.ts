export type Matrix = readonly [number, number, number, number, number, number];

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface GradientStop {
  at: number;
  color: Rgba;
}

export type Paint =
  | { kind: "solid"; color: Rgba }
  | { kind: "linear"; x1: number; y1: number; x2: number; y2: number; stops: GradientStop[] }
  | { kind: "radial"; cx: number; cy: number; r: number; stops: GradientStop[] };

export type PathCommand =
  | readonly ["M", number, number]
  | readonly ["L", number, number]
  | readonly ["C", number, number, number, number, number, number]
  | readonly ["Z"];

export type Path = readonly PathCommand[];

export interface StrokeStyle {
  width: number;
  cap: "butt" | "round" | "square";
  join: "miter" | "round" | "bevel";
  dash: readonly number[];
}

export interface PdfImage {
  readonly width: number;
  readonly height: number;
}

export interface FontFace {
  readonly ascent: number;
  readonly descent: number;
  readonly lineGap: number;
  has(codePoint: number): boolean;
  advance(codePoint: number): number;
}

export interface FontBook {
  face(family: string, bold: boolean, italic: boolean): FontFace;
}

export interface Page {
  readonly depth: number;
  save(): void;
  restore(depth?: number): void;
  transform(matrix: Matrix): void;
  clip(path: Path, evenOdd?: boolean): void;
  fill(path: Path, paint: Paint, evenOdd?: boolean): void;
  stroke(path: Path, paint: Paint, style: StrokeStyle): void;
  text(face: FontFace, size: number, x: number, baseline: number, text: string, color: Rgba, spacing?: number): void;
  image(image: PdfImage, box: Rect, alpha?: number, repeatOver?: Rect): void;
  link(box: Rect, url: string): void;
}

export interface PdfBuilder {
  addPage(width: number, height: number): Page;
  addImage(bytes: Uint8Array): PdfImage | null;
  addPixels(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): PdfImage;
  finish(): Uint8Array;
}

export interface RasterText {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  advance: number;
  ascent: number;
  scale: number;
}

export interface ConvertHost {
  textAdvance?(text: string, family: string, size: number, bold: boolean, italic: boolean): number;
  rasterText?(text: string, family: string, size: number, bold: boolean, italic: boolean, color: Rgba): RasterText | null;
  decodeImage?(bytes: Uint8Array, mime: string): Promise<{ rgba: Uint8ClampedArray; width: number; height: number } | null>;
  pause?(): Promise<void>;
}

export interface XmlNode {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly XmlNode[];
  readonly text: string;
}

export interface Part {
  readonly path: string;
  readonly root: XmlNode;
  target(relationshipId: string): string | null;
  targetOfType(type: string): string | null;
}

export interface DeckPackage {
  part(path: string): Part | null;
  bytes(path: string): Uint8Array | null;
}

export interface FormatScheme {
  readonly fills: readonly XmlNode[];
  readonly lines: readonly XmlNode[];
  readonly effects: readonly XmlNode[];
  readonly backgrounds: readonly XmlNode[];
}

export interface ThemeScope {
  readonly format: FormatScheme;
  color(node: XmlNode | undefined, placeholder?: Rgba): Rgba | null;
  fontFamily(typeface: string): string;
}

export interface DrawScope {
  readonly page: Page;
  readonly pdf: PdfBuilder;
  readonly fonts: FontBook;
  readonly host: ConvertHost;
  readonly pack: DeckPackage;
  readonly part: Part;
  readonly theme: ThemeScope;
  readonly slideNumber: number;
  paint(fillParent: XmlNode | undefined, box: Rect, placeholder?: Rgba): Paint | null;
  line(node: XmlNode | undefined, box: Rect, placeholder?: Rgba): { paint: Paint; style: StrokeStyle } | null;
  warn(message: string): void;
}

export interface TextRequest {
  body: XmlNode;
  box: Rect;
  styles: readonly XmlNode[];
  bodyProperties: readonly XmlNode[];
  defaultColor?: Rgba;
  forceBold?: boolean;
}

export interface TextResult {
  height: number;
}

export type DrawText = (scope: DrawScope, request: TextRequest, measureOnly?: boolean) => TextResult;
export type DrawTable = (scope: DrawScope, table: XmlNode, box: Rect, styles: readonly XmlNode[], drawText: DrawText) => void;
export type DrawChart = (scope: DrawScope, chart: Part, box: Rect) => void;

export interface ConvertResult {
  pdf: Uint8Array;
  slides: number;
  warnings: string[];
}

export type ConvertPptx = (
  bytes: Uint8Array,
  host?: ConvertHost,
  onSlide?: (done: number, total: number) => void,
  sourceComment?: string,
) => Promise<ConvertResult>;
