import type { TFile } from "obsidian";
import { InkSaveCoordinator } from "../../src/deck/saveCoordinator";
import { InkStorage } from "../../src/deck/storage";
import { ActivityLog } from "../../src/report/activityLog";
import { DeckView, type DeckViewBookmarkWithKey, type DeckViewHost } from "../../src/view/DeckView";
import { makeSettings } from "./builders";
import { MemoryLocalStorage, MemoryStorageAdapter } from "./memoryAdapter";
import { createMockTFile } from "./obsidianMock";

export const makeSlot = (
  position: number,
  pageKey: number,
  size: { width: number; height: number },
  top = 16 + (position - 1) * (size.height + 16),
) => ({
  position,
  pageKey,
  slide: position,
  size,
  wrapperEl: { dataset: {}, style: {} },
  cardEl: { dataset: {}, style: {} },
  cssWidth: size.width,
  cssHeight: size.height,
  cssScale: 1,
  top,
});

export interface DeckViewHarnessOptions {
  TFileCtor: unknown;
  initialPdfBytes?: Uint8Array;
  path?: string;
  adapter?: MemoryStorageAdapter;
  storage?: InkStorage;
  saveCoordinator?: InkSaveCoordinator;
  withActivityLog?: boolean;
  failModifyBinary?: boolean;
  stubRender?: boolean;
  retryDelayMs?: number;
  onSaveError?: (err: unknown) => void;
}

export function createDeckViewHarness(options: DeckViewHarnessOptions) {
  const path = options.path ?? "Deck.pdf";
  const adapter = options.adapter ?? new MemoryStorageAdapter();
  if (options.initialPdfBytes) adapter.seedBinary(path, options.initialPdfBytes, adapter.clock);
  const storage = options.storage ?? new InkStorage({ adapter, now: () => 1700000000000 });
  const saveCoordinator =
    options.saveCoordinator ??
    new InkSaveCoordinator({ storage, retryDelayMs: options.retryDelayMs, onSaveError: options.onSaveError });
  const file = createMockTFile<TFile>(options.TFileCtor, path, options.initialPdfBytes?.byteLength ?? 0, adapter.clock);
  const activityLog = options.withActivityLog
    ? new ActivityLog({ storage: new MemoryLocalStorage(), now: () => 1700000000000, counterFlushMs: 0 })
    : undefined;

  const events: string[] = [];
  let modifyListener: ((f: TFile) => void) | null = null;
  const app = {
    scope: {},
    vault: {
      adapter,
      readBinary: async (f: TFile) => adapter.readBinary(f.path),
      modifyBinary: async (f: TFile, data: ArrayBuffer) => {
        events.push("modifyBinary");
        if (options.failModifyBinary) throw new Error("Simulated disk full during PDF write");
        adapter.clock += 10;
        const next = new Uint8Array(data);
        adapter.binaries.set(f.path, next);
        f.stat = { ctime: 1000, mtime: adapter.clock, size: next.byteLength };
        modifyListener?.(f);
      },
      on: (_ev: string, cb: (f: TFile) => void) => {
        modifyListener = cb;
      },
    },
  };

  const settings = makeSettings();
  const bookmarks = new Map<string, DeckViewBookmarkWithKey>();
  const host: DeckViewHost = {
    storage,
    saveCoordinator,
    activityLog,
    getSettings: () => settings,
    updateSettings: async (updater) => updater(settings),
    getBookmark: (k) => bookmarks.get(k),
    saveBookmark: (k, b) => void bookmarks.set(k, b),
  };

  const view = new DeckView({ app } as never, host);
  const v = view as unknown as Record<string, unknown>;
  if (options.stubRender) {
    const noop = () => {};
    Object.assign(v, {
      applySlotLayout: noop,
      syncVisibleSlides: noop,
      scheduleBookmarkSave: noop,
      hideStatusMessage: noop,
      showStatusMessage: noop,
      measureBaseWidth: noop,
      buildSlideSlots: (sizes: Array<{ width: number; height: number }>, pageOrder?: number[]) => {
        const slots = sizes.map((size, i) => makeSlot(i + 1, pageOrder?.[i] ?? i + 1, size));
        v.slots = slots;
        const byKey = v.slotByKey as Map<number, unknown>;
        byKey.clear();
        for (const s of slots) byKey.set(s.pageKey, s);
      },
    });
  }

  return {
    adapter,
    storage,
    saveCoordinator,
    activityLog,
    file,
    bookmarks,
    host,
    view,
    v,
    events,
    triggerModify: () => modifyListener?.(file),
  };
}
