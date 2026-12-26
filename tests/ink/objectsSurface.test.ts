import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeckLayer, InkChange, InkSelection, SlideObject, SlideRect } from "../../src/contracts";
import { sharedGpuRenderer } from "../../src/ink/gpuRenderer";
import { resetPalmRejectionForTests } from "../../src/ink/palmRejection";
import { createInkSurfaceInternal } from "../../src/ink/surface";
import { makeLayer, makeTextBox } from "../helpers/builders";
import {
  dispatchMouseTap,
  dispatchPointerStroke,
  installMockDom,
  type MockDomEnv,
  type MockElement,
} from "./mockDom";

const LAYER_ONE = makeLayer("layer-1", 0);
const LAYER_TWO = makeLayer("layer-2", 1);

describe("InkSurface objects and layers", () => {
  let env: MockDomEnv;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPalmRejectionForTests();
    sharedGpuRenderer.resetForTests();
    env = installMockDom();
  });

  afterEach(() => {
    env.cleanup();
    resetPalmRejectionForTests();
    sharedGpuRenderer.resetForTests();
    vi.useRealTimers();
  });

  function setup(objects: SlideObject[], options: { layers?: DeckLayer[]; activeLayerId?: string } = {}) {
    const selections: Array<InkSelection | null> = [];
    const changes: InkChange[] = [];
    const blocked: Array<"hidden" | "locked"> = [];
    const placed: SlideRect[] = [];
    const edited: string[] = [];
    const surface = createInkSurfaceInternal({
      host: env.host as unknown as HTMLElement,
      size: { width: 960, height: 540 },
      strokes: [],
      objects,
      layers: options.layers,
      activeLayerId: options.activeLayerId,
      onChange: (c) => changes.push(c),
      onActiveChange: () => undefined,
      onSelectionChange: (s) => selections.push(s),
      onBlockedDraw: (r) => blocked.push(r),
      onPlaceTextBox: (r) => placed.push(r),
      onEditTextBox: (id) => edited.push(id),
    });
    surface.setScale(1, 1);
    const canvas = env.host.children.filter((c) => c.tagName === "CANVAS").at(-1) as MockElement;
    return { surface, canvas, selections, changes, blocked, placed, edited };
  }

  it("selects a text box by tap and opens the editor on a second tap", () => {
    const { surface, canvas, selections, edited } = setup([makeTextBox("text-1", { layer: "layer-1" })]);
    surface.setTool("select", { color: "#2563eb", width: 2 });

    dispatchMouseTap(canvas, 150, 130);
    expect(selections.at(-1)?.ids).toEqual(["text-1"]);
    expect(edited).toEqual([]);
    dispatchMouseTap(canvas, 150, 130);
    expect(edited).toEqual(["text-1"]);
  });

  it.each([
    ["hidden", { ...LAYER_TWO, hidden: true }],
    ["locked", { ...LAYER_TWO, locked: true }],
  ] as const)("does not pick objects on a %s layer", (label, layer2) => {
    const s = setup([makeTextBox(`${label}-1`, { layer: "layer-2" })], { layers: [LAYER_ONE, layer2] });
    s.surface.setTool("select", { color: "#2563eb", width: 2 });
    dispatchMouseTap(s.canvas, 150, 130, { pointerId: 2 });
    expect(s.selections.every((sel) => sel === null || sel.ids.length === 0)).toBe(true);
  });

  it.each([
    ["hidden", "pen", { ...LAYER_TWO, hidden: true }],
    ["locked", "text", { ...LAYER_TWO, locked: true }],
  ] as const)("blocks %s layer for %s tool", (reason, tool, layer2) => {
    const s = setup([], { layers: [LAYER_ONE, layer2], activeLayerId: "layer-2" });
    s.surface.setTool(tool, { color: "#1c1c1e", width: 2 });
    dispatchMouseTap(s.canvas, 200, 200, { pointerId: 3 });
    expect([s.blocked, s.placed]).toEqual([[reason], []]);
  });

  it("places a text box on tap and takes the drag width on drag", () => {
    const tapSetup = setup([], { layers: [LAYER_ONE], activeLayerId: "layer-1" });
    tapSetup.surface.setTool("text", { color: "#2563eb", width: 2 });
    dispatchMouseTap(tapSetup.canvas, 300, 200, { pointerId: 4 });
    expect(tapSetup.placed).toHaveLength(1);
    expect(tapSetup.placed[0]!.x).toBeCloseTo(300, 0);
    expect(tapSetup.placed[0]!.width).toBe(240);
    expect(tapSetup.placed[0]!.height).toBeGreaterThan(20);

    const dragSetup = setup([], { layers: [LAYER_ONE], activeLayerId: "layer-1" });
    dragSetup.surface.setTool("text", { color: "#2563eb", width: 2 });
    dispatchPointerStroke(dragSetup.canvas, 4, [[200, 200], [320, 240]], { pointerType: "mouse", flush: env.flushFrames });
    expect(dragSetup.placed).toHaveLength(1);
    expect(dragSetup.placed[0]!.x).toBeCloseTo(200, 0);
    expect(dragSetup.placed[0]!.width).toBeCloseTo(120, 0);
  });

  it("moves a selected object as an immutable change that keeps origin", () => {
    const { surface, canvas, changes, selections } = setup([makeTextBox("text-1", { layer: "layer-1" })]);
    surface.setTool("select", { color: "#2563eb", width: 2 });
    surface.setSelection(["text-1"]);
    dispatchPointerStroke(canvas, 5, [[150, 130], [180, 150]], { pointerType: "mouse", flush: env.flushFrames });

    expect(changes).toHaveLength(1);
    expect(changes[0]!.removedObjects?.map((o) => o.id)).toEqual(["text-1"]);
    const moved = changes[0]!.addedObjects?.[0]!;
    expect(moved.origin).toBe("text-1");
    expect(moved.id).not.toBe("text-1");
    expect(moved.x).toBeCloseTo(130, 0);
    expect(moved.y).toBeCloseTo(120, 0);
    expect(selections.at(-1)?.ids).toEqual([moved.id]);
  });
});
