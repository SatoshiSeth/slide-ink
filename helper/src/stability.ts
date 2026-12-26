import type { Stats } from "node:fs";
import { access, stat } from "node:fs/promises";
import { getICloudPlaceholderPath, walkSortedDir } from "./paths";
import type { ExecFileRunner, StabilityConfig } from "./types";

export type SourceReadyResult =
  | { ready: true; mtimeMs: number; size: number }
  | {
      ready: false;
      reason: "missing" | "icloud-timeout" | "unstable-timeout" | "empty" | "aborted";
    };

export const DEFAULT_STABILITY_CONFIG: StabilityConfig = {
  stabilityIntervalMs: 250,
  stabilityWindowMs: 600,
  stabilityTimeoutMs: 30_000,
  icloudTimeoutMs: 60_000,
};

interface SourceSnapshot {
  signature: string;
  mtimeMs: number;
  size: number;
  dataless: boolean;
}

export const isStatDataless = (info: Pick<Stats, "isFile" | "size" | "blocks">): boolean =>
  info.isFile() && info.size > 0 && info.blocks === 0;

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function inspectSource(absPath: string): Promise<SourceSnapshot | null> {
  let rootStat: Stats;
  try {
    rootStat = await stat(absPath);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory()) {
    return {
      signature: `F:${rootStat.size}:${rootStat.mtimeMs}:${rootStat.blocks}`,
      mtimeMs: rootStat.mtimeMs,
      size: rootStat.size,
      dataless: isStatDataless(rootStat),
    };
  }

  let totalSize = 0;
  let maxMtimeMs = rootStat.mtimeMs;
  let dataless = false;
  const parts: string[] = [];
  try {
    await walkSortedDir(absPath, async (entry, entryAbs, entryRel) => {
      if (entry.name.startsWith(".") && entry.name.endsWith(".icloud")) {
        dataless = true;
        return;
      }
      if (!entry.isFile()) return;
      const info = await stat(entryAbs);
      totalSize += info.size;
      if (info.mtimeMs > maxMtimeMs) maxMtimeMs = info.mtimeMs;
      if (isStatDataless(info)) dataless = true;
      parts.push(`${entryRel}:${info.size}:${info.mtimeMs}:${info.blocks}`);
    });
  } catch {
    return null;
  }
  return { signature: `D:${parts.join("|")}`, mtimeMs: maxMtimeMs, size: totalSize, dataless };
}

export async function waitForSourceReady(
  absPath: string,
  config: Partial<StabilityConfig> & { execFile?: ExecFileRunner; signal?: AbortSignal } = {},
): Promise<SourceReadyResult> {
  const { stabilityIntervalMs, stabilityWindowMs, stabilityTimeoutMs, icloudTimeoutMs } = {
    ...DEFAULT_STABILITY_CONFIG,
    ...config,
  };
  const { signal } = config;
  const requestDownload =
    config.requestICloudDownload ??
    (config.execFile
      ? async (target: string, sig?: AbortSignal) => {
          await config
            .execFile!("/usr/bin/brctl", ["download", target], { timeoutMs: 15_000, signal: sig })
            .catch(() => {});
        }
      : undefined);

  const placeholderPath = getICloudPlaceholderPath(absPath);
  let downloadRequested = false;
  let icloudWaitStart: number | null = null;
  let stabilityStart: number | null = null;
  let lastSignature: string | null = null;
  let stableSince: number | null = null;

  while (true) {
    if (signal?.aborted) return { ready: false, reason: "aborted" };
    const now = Date.now();
    const snapshot = await inspectSource(absPath);

    let icloudTarget: string | null = null;
    if (snapshot === null) {
      const hasPlaceholder = await access(placeholderPath).then(
        () => true,
        () => false,
      );
      if (!hasPlaceholder) return { ready: false, reason: "missing" };
      icloudTarget = placeholderPath;
    } else if (snapshot.dataless) {
      icloudTarget = absPath;
    }

    if (icloudTarget !== null) {
      if (!downloadRequested) {
        downloadRequested = true;
        icloudWaitStart = now;
        await requestDownload?.(icloudTarget, signal);
      }
      if (icloudWaitStart !== null && now - icloudWaitStart >= icloudTimeoutMs) {
        return { ready: false, reason: "icloud-timeout" };
      }
      lastSignature = null;
      stableSince = null;
    } else {
      stabilityStart ??= now;
      if (snapshot!.signature === lastSignature) {
        if (stableSince !== null && now - stableSince >= stabilityWindowMs) {
          if (snapshot!.size > 0) {
            return { ready: true, mtimeMs: snapshot!.mtimeMs, size: snapshot!.size };
          }
          if (now - stabilityStart >= stabilityTimeoutMs) return { ready: false, reason: "empty" };
        }
      } else {
        lastSignature = snapshot!.signature;
        stableSince = now;
      }
      if (now - stabilityStart >= stabilityTimeoutMs) {
        return { ready: false, reason: snapshot!.size === 0 ? "empty" : "unstable-timeout" };
      }
    }

    if (!(await sleep(stabilityIntervalMs, signal))) return { ready: false, reason: "aborted" };
  }
}
