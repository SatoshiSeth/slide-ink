import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { toArrayBuffer } from "../../src/deck/newDeck";
import type { BinaryVaultFileAdapter } from "../../src/deck/pdfInkRecovery";
import type { StorageAdapter } from "../../src/deck/storage";
import { STORAGE_KEY_EVENTS, type LocalStorageAdapter } from "../../src/report/activityLog";

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");

export class MemoryStorageAdapter implements StorageAdapter, BinaryVaultFileAdapter {
  readonly files = new Map<string, string>();
  readonly binaries = new Map<string, Uint8Array>();
  readonly folders = new Set<string>();
  readonly mtimes = new Map<string, number>();
  readonly readOnlyPaths = new Set<string>();
  readCount = 0;
  writeCount = 0;
  writeBinaryCalls = 0;
  clock = 1000;
  clockStep = 10;
  failWritePrefix: string | null = null;
  failWrites = false;
  failWriteError: (() => Error) | null = null;
  cutNextWriteAt: number | null = null;
  fullPathPrefix: string | null = null;
  onWriteHook: ((path: string, data: string) => Promise<void>) | null = null;
  onReadHook: ((path: string) => Promise<void>) | null = null;
  onBeforeWriteBinary?: (path: string, attempt: number) => void;

  private addParents(n: string): void {
    let cur = "";
    for (const part of n.split("/").slice(0, -1)) {
      cur = cur ? `${cur}/${part}` : part;
      this.folders.add(cur);
    }
  }
  getFullPath = (p: string) => (this.fullPathPrefix ? `${this.fullPathPrefix}/${norm(p)}` : "");
  seedBinary(p: string, bytes: Uint8Array | ArrayBuffer, mtime?: number): void {
    const n = norm(p);
    this.addParents(n);
    this.binaries.set(n, new Uint8Array(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)));
    this.mtimes.set(n, mtime ?? this.clock);
  }
  removeBinary = (p: string) => void this.binaries.delete(norm(p));
  async exists(p: string): Promise<boolean> {
    const n = norm(p);
    return this.files.has(n) || this.binaries.has(n) || this.folders.has(n);
  }
  async stat(p: string) {
    const n = norm(p);
    const val = this.files.get(n);
    const bin = this.binaries.get(n);
    if (val !== undefined || bin !== undefined) {
      const mtime = this.mtimes.get(n) ?? this.clock;
      const size = val !== undefined ? Buffer.byteLength(val, "utf8") : bin!.byteLength;
      return { type: "file" as const, ctime: mtime, mtime, size };
    }
    return this.folders.has(n) ? { type: "folder" as const, ctime: 1000, mtime: 1000, size: 0 } : null;
  }
  async list(folder: string): Promise<{ files: string[]; folders: string[] }> {
    const n = norm(folder);
    const prefix = n ? `${n}/` : "";
    const outFiles = new Set<string>();
    const outFolders = new Set<string>();
    for (const key of [...this.files.keys(), ...this.binaries.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest.includes("/")) outFiles.add(key);
      else outFolders.add(`${prefix}${rest.slice(0, rest.indexOf("/"))}`);
    }
    for (const key of this.folders) {
      if (key.startsWith(prefix) && key !== n && !key.slice(prefix.length).includes("/")) outFolders.add(key);
    }
    return { files: [...outFiles].sort(), folders: [...outFolders].sort() };
  }
  async read(p: string): Promise<string> {
    const n = norm(p);
    await this.onReadHook?.(n);
    this.readCount++;
    const val = this.files.get(n);
    if (val === undefined) throw new Error(`ENOENT: ${n}`);
    return val;
  }
  async readBinary(p: string): Promise<ArrayBuffer> {
    const bin = this.binaries.get(norm(p));
    if (!bin) throw new Error(`ENOENT: ${norm(p)}`);
    return toArrayBuffer(bin);
  }
  async write(p: string, data: string): Promise<void> {
    const n = norm(p);
    await this.onWriteHook?.(n, data);
    if (this.failWrites) throw this.failWriteError ? this.failWriteError() : new Error("Disk write failed");
    if (this.failWritePrefix && n.includes(this.failWritePrefix)) throw new Error("Simulated write failure");
    this.writeCount++;
    this.clock += this.clockStep;
    this.addParents(n);
    this.files.set(n, data);
    this.mtimes.set(n, this.clock);
  }
  async writeBinary(p: string, data: ArrayBuffer): Promise<void> {
    const n = norm(p);
    this.writeBinaryCalls++;
    this.onBeforeWriteBinary?.(n, this.writeBinaryCalls);
    if (this.readOnlyPaths.has(n)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    this.clock += this.clockStep;
    this.addParents(n);
    const bytes = new Uint8Array(data);
    this.mtimes.set(n, this.clock);
    if (this.cutNextWriteAt !== null) {
      const cut = Math.max(0, Math.min(bytes.byteLength, this.cutNextWriteAt));
      this.binaries.set(n, new Uint8Array(bytes.subarray(0, cut)));
      throw new Error("Simulated abrupt iOS termination mid-write");
    }
    this.binaries.set(n, new Uint8Array(bytes));
  }
  mkdir = async (p: string) => void this.folders.add(norm(p));
  async remove(p: string): Promise<void> {
    const n = norm(p);
    this.files.delete(n);
    this.binaries.delete(n);
    this.folders.delete(n);
    this.mtimes.delete(n);
  }
}

export class FsVaultBridge extends MemoryStorageAdapter {
  constructor(private readonly root: string) {
    super();
  }
  override async exists(p: string): Promise<boolean> {
    if (await super.exists(p)) return true;
    return stat(path.join(this.root, p)).then(() => true, () => false);
  }
  override async stat(p: string) {
    const mem = await super.stat(p);
    if (mem) return mem;
    return stat(path.join(this.root, p)).then(
      (info) => ({
        type: info.isDirectory() ? ("folder" as const) : ("file" as const),
        ctime: info.ctimeMs,
        mtime: info.mtimeMs,
        size: info.size,
      }),
      () => null,
    );
  }
  override readBinary = async (p: string) => toArrayBuffer(new Uint8Array(await readFile(path.join(this.root, p))));
  override writeBinary = async (p: string, data: ArrayBuffer) => writeFile(path.join(this.root, p), new Uint8Array(data));
}

export class MemoryLocalStorage implements LocalStorageAdapter {
  readonly data = new Map<string, unknown>();
  readonly saveCalls: Array<{ key: string; value: unknown }> = [];
  load = (key: string) => (this.data.has(key) ? (this.data.get(key) ?? null) : null);
  save(key: string, data: unknown | null): void {
    this.saveCalls.push({ key, value: data });
    if (data === null) this.data.delete(key);
    else this.data.set(key, JSON.parse(JSON.stringify(data)));
  }
  eventWrites = () => this.saveCalls.filter((c) => c.key === STORAGE_KEY_EVENTS && c.value !== null).length;
}
