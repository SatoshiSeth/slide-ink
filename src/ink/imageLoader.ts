import type { ImageAssetProvider, ImageAssetRecord, SlideObject } from "../contracts";
import { decodeImageBytes } from "./imageImport";

export const MAX_IDLE_IMAGE_PIXELS = 16_000_000;

export type ReadImageBytesFn = (file: string) => Promise<Uint8Array | null>;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function mimeTypeFromFilename(file: string): string {
  const dot = file.lastIndexOf(".");
  const ext = dot >= 0 ? file.slice(dot + 1).toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function pixelCount(record: ImageAssetRecord): number {
  return record.status === "ready" ? (record.width ?? 0) * (record.height ?? 0) : 0;
}

export function imageFilesOf(objects: readonly SlideObject[] = []): string[] {
  const files = new Set<string>();
  for (const obj of objects) {
    if (obj.type === "image") files.add(obj.file);
  }
  return Array.from(files);
}

interface InternalEntry {
  record: ImageAssetRecord;
  close?: () => void;
  promise?: Promise<void>;
}

export class DeckImageLoader implements ImageAssetProvider {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly listeners = new Set<(file: string) => void>();
  private disposed = false;

  constructor(private readonly readBytes: ReadImageBytesFn) {}

  get(file: string): ImageAssetRecord {
    if (this.disposed || !file) return { status: "missing" };
    const existing = this.entries.get(file);
    if (existing) {
      this.entries.delete(file);
      this.entries.set(file, existing);
      return existing.record;
    }
    const entry: InternalEntry = { record: { status: "loading" } };
    this.entries.set(file, entry);
    entry.promise = this.loadEntry(file, entry);
    return entry.record;
  }

  subscribe(listener: (file: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notifyFileAvailable(file: string): void {
    if (this.disposed || !file) return;
    const existing = this.entries.get(file);
    if (!existing || existing.record.status === "ready") return;
    existing.close?.();
    this.entries.delete(file);
    this.get(file);
  }

  async preload(files: readonly string[]): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const file of files) {
      this.get(file);
      const promise = this.entries.get(file)?.promise;
      if (promise) pending.push(promise);
    }
    await Promise.all(pending);
  }

  trim(keep: ReadonlySet<string>): void {
    let idlePixels = 0;
    for (const [file, { record }] of this.entries) {
      if (!keep.has(file)) idlePixels += pixelCount(record);
    }
    for (const [file, entry] of this.entries) {
      if (idlePixels <= MAX_IDLE_IMAGE_PIXELS) return;
      if (keep.has(file) || entry.record.status !== "ready") continue;
      idlePixels -= pixelCount(entry.record);
      entry.close?.();
      this.entries.delete(file);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) entry.close?.();
    this.entries.clear();
    this.listeners.clear();
  }

  private emit(file: string): void {
    if (this.disposed) return;
    for (const fn of this.listeners) fn(file);
  }

  private async loadEntry(file: string, entry: InternalEntry): Promise<void> {
    const isCurrent = () => !this.disposed && this.entries.get(file) === entry;
    const markMissing = () => {
      entry.record = { status: "missing" };
      this.emit(file);
    };
    try {
      const bytes = await this.readBytes(file);
      if (!isCurrent()) return;
      if (!bytes || bytes.byteLength === 0) {
        markMissing();
        return;
      }
      const decoded = await decodeImageBytes(bytes, mimeTypeFromFilename(file));
      if (!isCurrent()) {
        decoded.close();
        return;
      }
      if (decoded.width <= 0 || decoded.height <= 0) {
        decoded.close();
        markMissing();
        return;
      }
      entry.close = decoded.close;
      entry.record = {
        status: "ready",
        source: decoded.source,
        width: decoded.width,
        height: decoded.height,
      };
      this.emit(file);
    } catch {
      if (isCurrent()) markMissing();
    }
  }
}
