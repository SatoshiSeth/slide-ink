import { PDFDocument } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

export const normalizeMockPath = (p: string): string =>
  p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");

export interface ObsidianMockOptions {
  pdfJs?: "none" | "pdf-lib" | "pdfjs";
  platform?: Record<string, boolean>;
}

export function createObsidianMock(options: ObsidianMockOptions = {}) {
  const notices: string[] = [];
  const noop = () => {};

  class ItemView {
    app: unknown;
    contentEl = { empty: noop, addClass: noop };
    constructor(public leaf: unknown) {
      this.app = (leaf as { app?: unknown })?.app ?? {};
    }
  }
  class FileView extends ItemView {
    scope: unknown = null;
    getState = () => ({});
    setState = async () => {};
    onRename = async () => {};
    onPaneMenu = noop;
    registerEvent = noop;
  }
  class Modal {
    contentEl: Record<string, unknown> = {};
    constructor(public app: unknown) {}
    setTitle = noop;
    open = noop;
    close = noop;
  }
  class FuzzySuggestModal<T> {
    constructor(public app: unknown) {}
    setPlaceholder = noop;
    open = noop;
    getItems = (): T[] => [];
    getItemText = () => "";
    onChooseItem = noop;
  }
  class Scope {
    register = noop;
  }
  class TAbstractFile {
    name: string;
    constructor(public path: string) {
      this.name = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
    }
  }
  class TFile extends TAbstractFile {
    extension: string;
    basename: string;
    stat = { ctime: 0, mtime: 0, size: 0 };
    constructor(path: string, ext?: string, mtime?: number, size?: number) {
      super(path);
      const dot = this.name.lastIndexOf(".");
      this.extension = ext ?? (dot > 0 ? this.name.slice(dot + 1) : "");
      this.basename = dot > 0 ? this.name.slice(0, dot) : this.name;
      if (mtime !== undefined || size !== undefined) {
        this.stat = { ctime: mtime ?? 1000, mtime: mtime ?? 1000, size: size ?? 0 };
      }
    }
  }
  class TFolder extends TAbstractFile {
    isRoot = () => this.path === "" || this.path === "/";
  }
  class Notice {
    hidden = false;
    constructor(public message: unknown) {
      notices.push(typeof message === "string" ? message : String(message));
    }
    hide = () => void (this.hidden = true);
  }

  const loadPdfJs = async () => {
    if (options.pdfJs === "pdfjs") {
      return {
        OPS: pdfjsLib.OPS,
        getDocument: ({ data }: { data: Uint8Array }) => {
          const task = pdfjsLib.getDocument({ data: new Uint8Array(data) });
          return {
            promise: task.promise.then((doc) => ({
              numPages: doc.numPages,
              getPage: (n: number) => doc.getPage(n),
              destroy: () => task.destroy(),
            })),
          };
        },
      };
    }
    if (options.pdfJs === "pdf-lib") {
      return {
        getDocument: ({ data }: { data: Uint8Array }) => ({
          promise: PDFDocument.load(data).then((doc) => ({
            numPages: doc.getPageCount(),
            getPage: async (pageNumber: number) => {
              const { width, height } = doc.getPage(pageNumber - 1).getSize();
              return {
                getViewport: ({ scale }: { scale: number }) => ({ width: width * scale, height: height * scale }),
                render: () => ({ promise: Promise.resolve(), cancel: noop }),
                cleanup: noop,
              };
            },
            destroy: async () => {},
          })),
        }),
      };
    }
    return {};
  };

  return {
    ItemView,
    FileView,
    Modal,
    FuzzySuggestModal,
    Scope,
    TAbstractFile,
    TFile,
    TFolder,
    Notice,
    __notices: notices,
    apiVersion: "1.16.0",
    Platform: {
      isDesktop: true,
      isMobile: false,
      isDesktopApp: true,
      isMobileApp: false,
      isIosApp: false,
      isAndroidApp: false,
      isPhone: false,
      isTablet: false,
      isMacOS: true,
      ...options.platform,
    },
    setIcon: noop,
    loadPdfJs,
    normalizePath: normalizeMockPath,
    requestUrl: async () => ({ status: 200, arrayBuffer: new ArrayBuffer(0), headers: {}, text: "" }),
  };
}

export function ensureGlobalWindow(): void {
  if (typeof globalThis.window === "undefined") {
    (globalThis as unknown as { window: unknown }).window = globalThis;
  }
}

export function createMockTFile<T>(TFileCtor: unknown, path: string, size = 0, mtime = 1000): T {
  const file = new (TFileCtor as new (p: string) => T & { stat: { ctime: number; mtime: number; size: number } })(path);
  file.stat = { ctime: 1000, mtime, size };
  return file;
}
