import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { inspectDeckRecord } from "../../src/deck/deckRecord";
import { walkSortedDir } from "./paths";

const TAIL_SCAN_BYTES = 8192;

export async function sha256File(absPath: string, endByteExclusive?: number): Promise<string> {
  const hash = createHash("sha256");
  if (endByteExclusive !== undefined && endByteExclusive <= 0) return hash.digest("hex");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(
      absPath,
      endByteExclusive !== undefined ? { start: 0, end: endByteExclusive - 1 } : undefined,
    );
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

export async function sha256OriginalPdfFile(absPath: string): Promise<string> {
  const info = await stat(absPath);
  if (info.size >= 16) {
    const readLen = Math.min(info.size, TAIL_SCAN_BYTES);
    const handle = await open(absPath, "r");
    try {
      const tail = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(tail, 0, readLen, info.size - readLen);
      const { record, isTrailing } = inspectDeckRecord(tail.subarray(0, bytesRead));
      if (record && isTrailing && record.original && record.original > 0 && record.original < info.size) {
        return sha256File(absPath, record.original);
      }
    } finally {
      await handle.close();
    }
  }
  return sha256File(absPath);
}

export async function sha256Source(absPath: string): Promise<string> {
  if (!(await stat(absPath)).isDirectory()) return sha256File(absPath);
  const hash = createHash("sha256").update("dir\0");
  await walkSortedDir(absPath, async (entry, entryAbs, entryRel) => {
    if (entry.isDirectory()) hash.update(`D:${entryRel}\0`);
    else if (entry.isFile()) hash.update(`F:${entryRel}\0${await sha256File(entryAbs)}\0`);
  });
  return hash.digest("hex");
}
