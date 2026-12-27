import type {
  FontBook,
  FontFace,
  Matrix,
  Page,
  Paint,
  Part,
  Path,
  PdfBuilder,
  PdfImage,
  Rect,
  Rgba,
  StrokeStyle,
  TextRequest,
  XmlNode,
} from "../../src/convert/types";

export type PageOp =
  | { op: "save" }
  | { op: "restore" }
  | { op: "transform"; matrix: Matrix }
  | { op: "clip"; path: Path; evenOdd?: boolean }
  | { op: "fill"; path: Path; paint: Paint; evenOdd?: boolean }
  | { op: "stroke"; path: Path; paint: Paint; style: StrokeStyle }
  | { op: "text"; x: number; baseline: number; text: string; color: Rgba }
  | { op: "image"; image: PdfImage; box: Rect; alpha?: number }
  | { op: "link"; box: Rect; url: string };

export interface RecordedPage {
  readonly width: number;
  readonly height: number;
  readonly ops: PageOp[];
}

export interface RecordedCalls {
  readonly pages: RecordedPage[];
  readonly textRequests: Array<{ slideNumber: number; request: TextRequest }>;
  readonly tableCalls: Array<{ box: Rect; styles: readonly XmlNode[]; table: XmlNode }>;
  readonly chartCalls: Array<{ box: Rect; chart: Part }>;
}

function probeImageSize(bytes: Uint8Array): PdfImage | null {
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.byteLength) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1]!;
      const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
      if (marker >= 0xc0 && marker <= 0xc3) {
        const height = (bytes[i + 5]! << 8) | bytes[i + 6]!;
        const width = (bytes[i + 7]! << 8) | bytes[i + 8]!;
        return { width, height };
      }
      if (len < 2) break;
      i += 2 + len;
    }
    return { width: 100, height: 100 };
  }
  return null;
}

export function createRecordingPdf(): { pdf: PdfBuilder; pages: RecordedPage[] } {
  const pages: RecordedPage[] = [];
  const pdf: PdfBuilder = {
    addPage(width: number, height: number): Page {
      const ops: PageOp[] = [];
      pages.push({ width, height, ops });
      let open = 0;
      return {
        get depth() {
          return open;
        },
        save: () => {
          open++;
          ops.push({ op: "save" });
        },
        restore: (depth = open - 1) => {
          for (; open > depth; open--) ops.push({ op: "restore" });
        },
        transform: (matrix) => ops.push({ op: "transform", matrix }),
        clip: (path, evenOdd) => ops.push({ op: "clip", path, evenOdd }),
        fill: (path, paint, evenOdd) => ops.push({ op: "fill", path, paint, evenOdd }),
        stroke: (path, paint, style) => ops.push({ op: "stroke", path, paint, style }),
        text: (_face, _size, x, baseline, text, color) => ops.push({ op: "text", x, baseline, text, color }),
        image: (image, box, alpha) => ops.push({ op: "image", image, box, alpha }),
        link: (box, url) => ops.push({ op: "link", box, url }),
      };
    },
    addImage(bytes: Uint8Array): PdfImage | null {
      return probeImageSize(bytes);
    },
    addPixels(_rgba, width, height): PdfImage {
      return { width, height };
    },
    finish(): Uint8Array {
      return new TextEncoder().encode(`%PDF-1.4\n%pages=${pages.length}\n%%EOF`);
    },
  };
  return { pdf, pages };
}

export function createFakeFontBook(): FontBook {
  const face: FontFace = {
    ascent: 0.8,
    descent: -0.2,
    lineGap: 0.2,
    has: () => true,
    advance: () => 0.5,
  };
  return { face: () => face };
}
