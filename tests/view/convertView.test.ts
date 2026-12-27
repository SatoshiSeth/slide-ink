import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import { computePdfSha256Hex } from "../../src/deck/id";
import { makePdf } from "../helpers/builders";
import { createDeckViewHarness } from "../helpers/deckViewHarness";
import { createMockTFile, ensureGlobalWindow } from "../helpers/obsidianMock";

const mockNotices: string[] = [];
vi.mock("obsidian", async () => {
  const mock = (await import("../helpers/obsidianMock")).createObsidianMock({ pdfJs: "pdf-lib" });
  const BaseNotice = mock.Notice;
  class TrackingNotice extends BaseNotice {
    constructor(message: unknown) {
      super(message);
      mockNotices.push(typeof message === "string" ? message : String(message));
    }
  }
  return { ...mock, Notice: TrackingNotice };
});

const convertPptxMock = vi.fn();
vi.mock("../../src/convert/convert", () => ({
  convertPptx: (...args: unknown[]) => convertPptxMock(...args),
}));

import { TFile } from "obsidian";
import { formatSlideInkSourceComment } from "../../src/deck/sourceComment";
import { resetSessionDeckNoticesForTests } from "../../src/view/DeckView";

beforeAll(ensureGlobalWindow);
afterEach(() => {
  vi.useRealTimers();
  convertPptxMock.mockReset();
  mockNotices.length = 0;
  resetSessionDeckNoticesForTests();
});

function makePptxBytes(title: string): Uint8Array {
  return zipSync({ "ppt/presentation.xml": strToU8(`<p:presentation>${title}</p:presentation>`) });
}

async function makeStampedValidPdf(sourceComment: string): Promise<Uint8Array> {
  const base = await makePdf(2);
  const nl = base.indexOf(0x0a);
  const head = new TextEncoder().encode(`%PDF-1.7\n${sourceComment}\n`);
  const rest = nl >= 0 ? base.subarray(nl + 1) : base;
  const out = new Uint8Array(head.byteLength + rest.byteLength);
  out.set(head, 0);
  out.set(rest, head.byteLength);
  return out;
}

function gate(): { reached: Promise<void>; wait: () => Promise<void>; open: () => void } {
  let arrive!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    reached,
    open,
    wait: () => {
      arrive();
      return opened;
    },
  };
}

function attachVaultFiles(
  harness: ReturnType<typeof createDeckViewHarness>,
) {
  const files = new Map<string, TFile>();
  const app = harness.view.app as unknown as {
    vault: {
      getAbstractFileByPath?: (p: string) => unknown;
      createBinary?: (p: string, data: ArrayBuffer) => Promise<TFile>;
    };
  };
  const seed = (p: string, bytes: Uint8Array): TFile => {
    harness.adapter.clock += 10;
    harness.adapter.seedBinary(p, bytes, harness.adapter.clock);
    const tf = createMockTFile<TFile>(TFile, p, bytes.byteLength, harness.adapter.clock);
    files.set(p, tf);
    return tf;
  };
  app.vault.getAbstractFileByPath = (p: string) => files.get(p) ?? null;
  app.vault.createBinary = async (p: string, data: ArrayBuffer) => seed(p, new Uint8Array(data));

  const statusCalls: Array<{
    heading: string;
    detail: string;
    action?: { text: string; onClick: () => void };
    detailEl: { textContent: string };
  }> = [];
  harness.v.showStatusMessage = (
    heading: string,
    detail: string,
    action?: { text: string; onClick: () => void },
  ) => {
    const detailEl = { textContent: detail };
    statusCalls.push({ heading, detail, action, detailEl });
    return detailEl;
  };
  return { files, seed, statusCalls };
}

describe("DeckView built-in PowerPoint conversion", () => {
  it("shows progress only after 150 ms, updates slide count, and shows one warning notice", async () => {
    vi.useFakeTimers();
    const harness = createDeckViewHarness({ TFileCtor: TFile, stubRender: true });
    const { seed, statusCalls } = attachVaultFiles(harness);
    const pptx = seed("Talk.pptx", makePptxBytes("Slow"));

    const converting = gate();
    let onSlideCb: ((done: number, total: number) => void) | undefined;
    convertPptxMock.mockImplementation(
      async (
        _b: Uint8Array,
        _h: unknown,
        onSlide: ((done: number, total: number) => void) | undefined,
        comment: string,
      ) => {
        onSlideCb = onSlide;
        onSlide?.(1, 3);
        await converting.wait();
        onSlide?.(3, 3);
        return { pdf: await makeStampedValidPdf(comment), slides: 2, warnings: ["3D charts", "3D charts"] };
      },
    );

    const loading = harness.view.onLoadFile(pptx);
    await converting.reached;
    await vi.advanceTimersByTimeAsync(100);
    expect(statusCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(60);
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]?.heading).toBe("Converting Talk.pptx");
    expect(statusCalls[0]?.detailEl.textContent).toBe("Slide 1 of 3");

    onSlideCb?.(2, 3);
    expect(statusCalls[0]?.detailEl.textContent).toBe("Slide 2 of 3");

    converting.open();
    await loading;

    expect(harness.view.hasLoadedDeck()).toBe(true);
    expect(mockNotices).toEqual(["Some parts could not be shown: 3D charts."]);
  });

  it("finishes conversion without opening the view if the user leaves while converting", async () => {
    const harness = createDeckViewHarness({ TFileCtor: TFile, stubRender: true });
    const { seed, files } = attachVaultFiles(harness);
    const pptx = seed("LeaveMidway.pptx", makePptxBytes("Leave"));

    const converting = gate();
    convertPptxMock.mockImplementation(
      async (_b: Uint8Array, _h: unknown, _p: unknown, comment: string) => {
        await converting.wait();
        return { pdf: await makeStampedValidPdf(comment), slides: 2, warnings: ["SmartArt"] };
      },
    );

    const loading = harness.view.onLoadFile(pptx);
    await converting.reached;
    await harness.view.onUnloadFile(pptx);
    converting.open();
    await loading;

    expect(files.has("LeaveMidway.pptx.pdf")).toBe(true);
    expect(harness.view.hasLoadedDeck()).toBe(false);
    expect(mockNotices).toHaveLength(0);
  });

  it("shows clear error with Try again button for password and damaged files", async () => {
    const harness = createDeckViewHarness({ TFileCtor: TFile, stubRender: true });
    const { seed, statusCalls } = attachVaultFiles(harness);
    const bad = seed("Damaged.pptx", new TextEncoder().encode("short"));

    await harness.view.onLoadFile(bad);
    expect(statusCalls.at(-1)?.heading).toBe("Could not open PowerPoint file");
    expect(statusCalls.at(-1)?.action?.text).toBe("Try again");

    const goodBytes = makePptxBytes("Fixed");
    const fixed = seed("Damaged.pptx", goodBytes);
    const expectedComment = formatSlideInkSourceComment(await computePdfSha256Hex(goodBytes));
    convertPptxMock.mockResolvedValueOnce({
      pdf: await makeStampedValidPdf(expectedComment),
      slides: 2,
      warnings: [],
    });

    await harness.view.onLoadFile(fixed);
    expect(harness.view.hasLoadedDeck()).toBe(true);
  });

  it("shows export message for .key/.ppt/.odp without Mac or helper mention and opens existing PDFs", async () => {
    const harness = createDeckViewHarness({ TFileCtor: TFile, stubRender: true });
    const { seed, statusCalls } = attachVaultFiles(harness);
    const keyFile = seed("Slides.key", new TextEncoder().encode("keynote"));

    await harness.view.onLoadFile(keyFile);
    expect(harness.view.hasLoadedDeck()).toBe(false);
    const card = statusCalls.at(-1)!;
    expect(card.detail).toContain(".pptx");
    expect(card.detail).toContain("PDF");
    expect(`${card.heading} ${card.detail}`).not.toMatch(/mac|helper/i);

    seed("Slides.key.pdf", await makePdf(1));
    await harness.view.onLoadFile(keyFile);
    expect(harness.view.hasLoadedDeck()).toBe(true);
  });
});
