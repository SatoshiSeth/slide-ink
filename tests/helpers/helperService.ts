import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeAll } from "vitest";
import { SlideConversionService } from "../../helper/src/service";
import type { ExecFileRunner, HelperData, HelperPersistence } from "../../helper/src/types";
import { ensureGlobalWindow } from "./obsidianMock";

beforeAll(ensureGlobalWindow);

type ServiceOpts = ConstructorParameters<typeof SlideConversionService>[0];

export const FAST_STABILITY = {
  stabilityIntervalMs: 10,
  stabilityWindowMs: 25,
  stabilityTimeoutMs: 2_000,
  icloudTimeoutMs: 2_000,
};

export function useTempDirs(prefix = "slide-ink-helper-", externalDirs?: string[]): () => Promise<string> {
  const dirs = externalDirs ?? [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}

export function createMemoryPersistence(initial?: HelperData): {
  persistence: HelperPersistence;
  getData: () => HelperData | undefined;
} {
  let stored: HelperData | undefined = initial;
  return {
    persistence: {
      load: async () => stored,
      save: async (data) => {
        stored = structuredClone(data);
      },
    },
    getData: () => stored,
  };
}

export async function buildHelperPdf(tag: string, pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(tag);
  for (let i = 0; i < pages; i++) doc.addPage([640, 360]);
  return doc.save();
}

export async function writeLibreOfficeOutput(
  args: readonly string[],
  content: Uint8Array | string,
): Promise<{ src: string; stem: string }> {
  const outDir = args[args.indexOf("--outdir") + 1];
  const src = args[args.length - 1];
  if (!outDir || !src) throw new Error("Missing expected LibreOffice arguments");
  const stem = path.basename(src, path.extname(src));
  await writeFile(path.join(outDir, `${stem}.pdf`), content);
  return { src, stem };
}

export function createFakeLibreOffice(
  options: {
    delayMs?: number;
    onStart?: (sourcePath: string, args: readonly string[]) => void;
    onFinish?: (sourcePath: string) => void;
    counter?: { current?: number; maxConcurrent?: number; calls: number };
  } = {},
): ExecFileRunner {
  let seq = 0;
  return async (_file, args) => {
    seq += 1;
    const outDir = args[args.indexOf("--outdir") + 1];
    const sourcePath = args[args.length - 1];
    if (!outDir || !sourcePath) throw new Error("Missing expected LibreOffice arguments");
    if (options.counter) {
      options.counter.calls += 1;
      if (options.counter.current !== undefined && options.counter.maxConcurrent !== undefined) {
        options.counter.current += 1;
        options.counter.maxConcurrent = Math.max(options.counter.maxConcurrent, options.counter.current);
      }
    }
    options.onStart?.(sourcePath, args);
    try {
      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      const stem = path.basename(sourcePath, path.extname(sourcePath));
      await writeFile(path.join(outDir, `${stem}.pdf`), await buildHelperPdf(`run-${seq}-${stem}`));
      return { stdout: "", stderr: "" };
    } finally {
      if (options.counter?.current !== undefined) options.counter.current -= 1;
      options.onFinish?.(sourcePath);
    }
  };
}

export function createHelperService(
  vaultRoot: string,
  overrides: Partial<Omit<ServiceOpts, "vaultRoot">> & {
    initialData?: HelperData;
    counter?: { current?: number; maxConcurrent?: number; calls: number };
    movedPairs?: Array<[string, string]>;
  } = {},
) {
  const mem = createMemoryPersistence(overrides.initialData);
  const notices: string[] = [];
  const movedPairs = overrides.movedPairs ?? [];
  const counter = overrides.counter ?? { calls: 0 };
  const service = new SlideConversionService({
    vaultRoot,
    persistence: overrides.persistence ?? mem.persistence,
    notify: overrides.notify ?? ((msg) => notices.push(msg)),
    moveFile:
      overrides.moveFile ??
      (async (oldRel, newRel) => {
        movedPairs.push([oldRel, newRel]);
        await rename(path.join(vaultRoot, oldRel), path.join(vaultRoot, newRel));
      }),
    execFile: overrides.execFile ?? createFakeLibreOffice({ counter }),
    toolLocator: overrides.toolLocator ?? {
      findLibreOffice: async () => "/Applications/LibreOffice.app/Contents/MacOS/soffice",
      findKeynote: async () => null,
    },
    conversionTimeoutMs: overrides.conversionTimeoutMs,
    stability: overrides.stability ?? FAST_STABILITY,
  });
  return { service, notices, movedPairs, counter, getData: mem.getData };
}
