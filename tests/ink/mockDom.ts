import { sharedGpuRenderer } from "../../src/ink/gpuRenderer";

export interface RecordedListener {
  type: string;
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
  passive?: boolean;
}

const noopProxy = <T extends object>(target: T, fallback: unknown): T =>
  new Proxy(target, {
    get(obj, prop, receiver) {
      return prop in obj || typeof prop === "symbol" ? Reflect.get(obj, prop, receiver) : fallback;
    },
  });

function createMockStyle() {
  const props = new Map<string, string>();
  return noopProxy(
    {
      setProperty: (name: string, value: string) => void props.set(name, value),
      getPropertyValue: (name: string) => props.get(name) ?? "",
      removeProperty: (name: string) => void props.delete(name),
    } as Record<string, unknown> & {
      setProperty(name: string, value: string): void;
      getPropertyValue(name: string): string;
      removeProperty(name: string): void;
    },
    "",
  );
}

export class MockCanvasContext2D {
  fillStyle = "";
  strokeStyle = "";
  lineWidth = 1;
  globalAlpha = 1;
  fillCalls = 0;
  drawImageCalls = 0;
  clearRectCalls = 0;
  constructor() {
    return noopProxy(this, () => undefined);
  }
  fill = () => void this.fillCalls++;
  fillRect = () => void this.fillCalls++;
  measureText = (text: string) => ({ width: text.length * 8 });
  clearRect = () => void this.clearRectCalls++;
  drawImage = () => void this.drawImageCalls++;
}

export class MockWebGL2Context {
  readonly VERTEX_SHADER = 0x8b31;
  readonly FRAGMENT_SHADER = 0x8b30;
  readonly COMPILE_STATUS = 0x8b81;
  readonly LINK_STATUS = 0x8b82;
  readonly DEPTH_BITS = 0x0d56;
  readonly DEPTH_TEST = 0x0b71;
  readonly LESS = 0x0201;
  readonly BLEND = 0x0be2;
  readonly ONE = 1;
  readonly ONE_MINUS_SRC_ALPHA = 0x0303;
  readonly ARRAY_BUFFER = 0x8892;
  readonly DYNAMIC_DRAW = 0x88e8;
  readonly FLOAT = 0x1406;
  readonly SCISSOR_TEST = 0x0c11;
  readonly COLOR_BUFFER_BIT = 0x4000;
  readonly DEPTH_BUFFER_BIT = 0x0100;
  readonly TRIANGLE_STRIP = 5;

  bufferDataCalls = 0;
  bufferSubDataCalls = 0;
  drawInstancedCalls = 0;
  createdBuffers = 0;
  deletedBuffers = 0;
  lastScissor: [number, number, number, number] | null = null;
  readonly bufferUploads = new Map<object, number>();
  private boundBuffer: object | null = null;

  constructor() {
    return noopProxy(this, () => undefined);
  }
  createProgram = () => ({});
  createShader = () => ({});
  createTexture = () => ({});
  getUniformLocation = () => ({});
  getShaderParameter = () => true;
  getProgramParameter = () => true;
  createBuffer = () => ({ id: ++this.createdBuffers });
  deleteBuffer = (buf: object | null) => {
    if (buf) this.deletedBuffers++;
  };
  bindBuffer = (_target: number, buf: object | null) => {
    this.boundBuffer = buf;
  };
  bufferData = () => void this.bufferDataCalls++;
  bufferSubData = () => {
    this.bufferSubDataCalls++;
    if (this.boundBuffer) {
      this.bufferUploads.set(this.boundBuffer, (this.bufferUploads.get(this.boundBuffer) ?? 0) + 1);
    }
  };
  getParameter = (param: number) => (param === this.DEPTH_BITS ? 24 : 0);
  scissor = (x: number, y: number, w: number, h: number) => {
    this.lastScissor = [x, y, w, h];
  };
  drawArraysInstanced = () => void this.drawInstancedCalls++;
  drawArrays = () => void this.drawInstancedCalls++;
}

function updateListeners(
  list: RecordedListener[],
  add: boolean,
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions,
): void {
  const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
  if (add) {
    list.push({ type, listener, capture, passive: typeof options === "object" ? options?.passive : undefined });
  } else {
    const idx = list.findIndex((l) => l.type === type && l.listener === listener && l.capture === capture);
    if (idx !== -1) list.splice(idx, 1);
  }
}

export class MockElement {
  readonly tagName: string;
  readonly style = createMockStyle();
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: MockElement[] = [];
  readonly recordedListeners: RecordedListener[] = [];
  ownerDocument: unknown = null;
  parentElement: MockElement | null = null;
  className = "";
  type = "";
  width = 0;
  height = 0;
  rect = { left: 0, top: 0, width: 960, height: 540 };
  rectCalls = 0;
  textMutations = 0;
  private _textContent = "";
  private _ctx: MockCanvasContext2D | null = null;
  private _gl: MockWebGL2Context | null = null;
  private readonly capturedPointers = new Set<number>();

  constructor(tagName: string, private readonly webgl2Enabled = true) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this._textContent;
  }
  set textContent(v: string) {
    if (v !== this._textContent) {
      this.textMutations++;
      this._textContent = v;
    }
  }
  set innerHTML(v: string) {
    if (v === "") this.children.length = 0;
  }
  replaceChildren(...nodes: MockElement[]): void {
    this.children.length = 0;
    for (const n of nodes) this.appendChild(n);
  }
  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: MockElement[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  remove(): void {
    const idx = this.parentElement?.children.indexOf(this) ?? -1;
    if (idx !== -1) this.parentElement!.children.splice(idx, 1);
    this.parentElement = null;
  }
  getBoundingClientRect(): DOMRect {
    this.rectCalls++;
    const { left, top, width, height } = this.rect;
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
  }
  contains(other: unknown): boolean {
    for (let cur = other as MockElement | null; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  getContext(kind: string): MockCanvasContext2D | MockWebGL2Context | null {
    if (kind === "2d") return (this._ctx ??= new MockCanvasContext2D());
    if (kind === "webgl2") return this.webgl2Enabled ? (this._gl ??= new MockWebGL2Context()) : null;
    return null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  setPointerCapture = (id: number) => void this.capturedPointers.add(id);
  hasPointerCapture = (id: number) => this.capturedPointers.has(id);
  releasePointerCapture = (id: number) => void this.capturedPointers.delete(id);
  addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) =>
    updateListeners(this.recordedListeners, true, type, listener, options);
  removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) =>
    updateListeners(this.recordedListeners, false, type, listener, options);
  dispatch(type: string, eventObj: Record<string, unknown>) {
    let defaultPrevented = false;
    let propagationStopped = false;
    const ev = {
      type,
      preventDefault: () => void (defaultPrevented = true),
      stopPropagation: () => void (propagationStopped = true),
      ...eventObj,
    };
    for (const entry of this.recordedListeners.filter((l) => l.type === type)) {
      if (typeof entry.listener === "function") entry.listener(ev as unknown as Event);
      else entry.listener.handleEvent(ev as unknown as Event);
    }
    return { defaultPrevented, propagationStopped };
  }
  allDescendants(): MockElement[] {
    return [this, ...this.children.flatMap((c) => c.allDescendants())];
  }
}

export function createOtherDocument(defaultView: unknown = {}) {
  const otherDocument = {
    defaultView,
    adopted: [] as MockElement[],
    adoptNode: (node: MockElement) => {
      node.ownerDocument = otherDocument;
      otherDocument.adopted.push(node);
      return node;
    },
  };
  return otherDocument;
}

export interface MockDomEnv {
  host: MockElement;
  allCreatedElements: MockElement[];
  dispatchWindowScroll(target?: unknown): void;
  flushFrames(): void;
  cleanup(): void;
}

export const pointerEvent = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  pointerId: 1,
  pointerType: "pen",
  button: 0,
  buttons: 1,
  clientX: 100,
  clientY: 100,
  pressure: 0.5,
  timeStamp: performance.now(),
  ...overrides,
});

export const makeTouch = (id: number, touchType?: string, x = 0, y = 0): Touch =>
  (touchType ? { identifier: id, clientX: x, clientY: y, touchType } : { identifier: id, clientX: x, clientY: y }) as unknown as Touch;

export const touchList = (...items: Touch[]): TouchList => items as unknown as TouchList;

export const dispatchTouch = (canvas: MockElement, type: string, changed: Touch[], active: Touch[] = changed) =>
  canvas.dispatch(type, { changedTouches: touchList(...changed), touches: touchList(...active) });

export function dispatchMouseTap(canvas: MockElement, x: number, y: number, overrides: Record<string, unknown> = {}) {
  const base = { pointerId: 1, pointerType: "mouse", button: 0, clientX: x, clientY: y, ...overrides };
  canvas.dispatch("pointerdown", { ...base, buttons: 1 });
  canvas.dispatch("pointerup", { ...base, buttons: 0 });
}

export function dispatchPointerStroke(
  canvas: MockElement,
  pointerId: number,
  pts: ReadonlyArray<readonly [number, number, number?]>,
  opts: { pointerType?: string; flush?: () => void; endType?: "pointerup" | "pointercancel" } = {},
): void {
  const base = { pointerId, ...(opts.pointerType ? { pointerType: opts.pointerType } : {}) };
  const [x0, y0, p0] = pts[0]!;
  canvas.dispatch(
    "pointerdown",
    pointerEvent({ ...base, clientX: x0, clientY: y0, buttons: 1, ...(p0 !== undefined ? { pressure: p0 } : {}) }),
  );
  for (let i = 1; i < pts.length; i++) {
    const [x, y, p] = pts[i]!;
    canvas.dispatch(
      "pointermove",
      pointerEvent({ ...base, clientX: x, clientY: y, buttons: 1, ...(p !== undefined ? { pressure: p } : {}) }),
    );
    opts.flush?.();
  }
  const [xLast, yLast] = pts.at(-1)!;
  canvas.dispatch(opts.endType ?? "pointerup", pointerEvent({ ...base, clientX: xLast, clientY: yLast, buttons: 0, pressure: 0 }));
}

export function installMockDom(options: { webgl2?: boolean } = {}): MockDomEnv {
  const webgl2Enabled = options.webgl2 ?? true;
  sharedGpuRenderer.resetForTests();

  const allCreatedElements: MockElement[] = [];
  const windowListeners: RecordedListener[] = [];
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  const orig = {
    document: globalThis.document,
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  const requestAnimationFrameFn = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelAnimationFrameFn = (id: number) => rafQueue.delete(id);
  const mockWindow = {
    devicePixelRatio: 2,
    innerWidth: 1366,
    innerHeight: 1024,
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: requestAnimationFrameFn,
    cancelAnimationFrame: cancelAnimationFrameFn,
    addEventListener: (t: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) =>
      updateListeners(windowListeners, true, t, l, o),
    removeEventListener: (t: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) =>
      updateListeners(windowListeners, false, t, l, o),
  };
  const mockDocument = {
    defaultView: mockWindow,
    createElement: (tag: string) => {
      const el = new MockElement(tag, webgl2Enabled);
      el.ownerDocument = mockDocument;
      allCreatedElements.push(el);
      return el;
    },
    body: new MockElement("body", webgl2Enabled),
  };
  mockDocument.body.ownerDocument = mockDocument;
  const setGlobal = (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true });
  setGlobal("document", mockDocument);
  setGlobal("window", mockWindow);
  setGlobal("requestAnimationFrame", requestAnimationFrameFn);
  setGlobal("cancelAnimationFrame", cancelAnimationFrameFn);

  const host = new MockElement("div", webgl2Enabled);
  host.ownerDocument = mockDocument;
  allCreatedElements.push(host);
  return {
    host,
    allCreatedElements,
    dispatchWindowScroll(target: unknown = mockWindow) {
      const ev = { type: "scroll", target } as unknown as Event;
      for (const entry of windowListeners) {
        if (entry.type !== "scroll") continue;
        if (typeof entry.listener === "function") entry.listener(ev);
        else entry.listener.handleEvent(ev);
      }
    },
    flushFrames() {
      const pending = Array.from(rafQueue.values());
      rafQueue.clear();
      for (const cb of pending) cb(performance.now());
    },
    cleanup() {
      sharedGpuRenderer.resetForTests();
      rafQueue.clear();
      windowListeners.length = 0;
      for (const [k, v] of Object.entries(orig)) setGlobal(k, v);
    },
  };
}
