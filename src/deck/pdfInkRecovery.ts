import type { LocalStorageAdapter } from "../report/activityLog";
import { isNonEmptyString } from "../util/numbers";
import { isRecord, randomHex } from "./deckUtil";
import { computePdfSha256Hex } from "./id";
import { toArrayBuffer } from "./newDeck";
import { isBasicValidPdfStructure } from "./pdfInk";
import { errorMessage } from "../util/errors";

export const VAULT_JOURNAL_ID_STORAGE_KEY = "slide-ink:pdf-journal-vault-id";
const JOURNAL_DB_PREFIX = "slide-ink-pdf-write-journal-";
const JOURNAL_STORE_NAME = "pendingWrites";

export interface PendingPdfWriteRecord {
  pdfPath: string;
  bytes: Uint8Array;
  expectedLength: number;
  expectedHash: string;
  baseHash: string;
  originalLength: number;
  originalHash: string;
  baseMtimeMs: number;
  createdAt: number;
}

export interface PdfWriteJournalStore {
  put(record: PendingPdfWriteRecord): Promise<void>;
  get(pdfPath: string): Promise<PendingPdfWriteRecord | null>;
  getAll(): Promise<PendingPdfWriteRecord[]>;
  delete(pdfPath: string): Promise<void>;
}

export interface BinaryVaultFileAdapter {
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
}

export type RecoveryOutcome =
  | { status: "none" }
  | { status: "cleaned" }
  | { status: "restored"; byteLength: number }
  | { status: "skipped-other-valid" }
  | { status: "unrecognized-invalid" }
  | { status: "failed"; error: unknown };

const READ_ONLY_CODES = new Set(["EACCES", "EPERM", "EROFS"]);
const READ_ONLY_PHRASES = [
  "eacces",
  "eperm",
  "erofs",
  "read-only",
  "readonly",
  "permission denied",
  "operation not permitted",
];

function asExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : toArrayBuffer(bytes);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function isReadOnlyError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && READ_ONLY_CODES.has(code.toUpperCase())) return true;
  }
  const msg = errorMessage(error).toLowerCase();
  return READ_ONLY_PHRASES.some((phrase) => msg.includes(phrase));
}

export function getOrCreateVaultJournalId(localStorage: LocalStorageAdapter): string {
  const existing = localStorage.load(VAULT_JOURNAL_ID_STORAGE_KEY);
  if (typeof existing === "string" && /^[0-9a-f]{16,64}$/.test(existing)) return existing;
  const created = randomHex(16);
  localStorage.save(VAULT_JOURNAL_ID_STORAGE_KEY, created);
  return created;
}

function normalizeRecord(raw: unknown): PendingPdfWriteRecord | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.pdfPath)) return null;
  let bytes: Uint8Array | null = null;
  if (raw.bytes instanceof Uint8Array) bytes = raw.bytes;
  else if (raw.bytes instanceof ArrayBuffer) bytes = new Uint8Array(raw.bytes);
  if (!bytes) return null;
  const numKeys = ["expectedLength", "originalLength", "baseMtimeMs", "createdAt"] as const;
  if (
    !numKeys.every((k) => typeof raw[k] === "number") ||
    typeof raw.expectedHash !== "string" ||
    typeof raw.originalHash !== "string"
  ) {
    return null;
  }
  return {
    pdfPath: raw.pdfPath,
    bytes,
    expectedLength: raw.expectedLength as number,
    expectedHash: raw.expectedHash,
    baseHash: isNonEmptyString(raw.baseHash) ? raw.baseHash : raw.originalHash,
    originalLength: raw.originalLength as number,
    originalHash: raw.originalHash,
    baseMtimeMs: raw.baseMtimeMs as number,
    createdAt: raw.createdAt as number,
  };
}

const cloneRecord = (record: PendingPdfWriteRecord): PendingPdfWriteRecord => ({
  ...record,
  bytes: new Uint8Array(record.bytes),
});

export class MemoryPdfWriteJournalStore implements PdfWriteJournalStore {
  private readonly records = new Map<string, PendingPdfWriteRecord>();

  async put(record: PendingPdfWriteRecord): Promise<void> {
    this.records.set(record.pdfPath, cloneRecord(record));
  }

  async get(pdfPath: string): Promise<PendingPdfWriteRecord | null> {
    const rec = this.records.get(pdfPath);
    return rec ? cloneRecord(rec) : null;
  }

  async getAll(): Promise<PendingPdfWriteRecord[]> {
    return Array.from(this.records.values(), cloneRecord);
  }

  async delete(pdfPath: string): Promise<void> {
    this.records.delete(pdfPath);
  }
}

export class SharedMemoryJournalOrigin {
  private readonly dbs = new Map<string, MemoryPdfWriteJournalStore>();

  forVault(vaultId: string): PdfWriteJournalStore {
    const dbName = `${JOURNAL_DB_PREFIX}${vaultId}`;
    let store = this.dbs.get(dbName);
    if (!store) {
      store = new MemoryPdfWriteJournalStore();
      this.dbs.set(dbName, store);
    }
    return store;
  }
}

export class IndexedDbPdfWriteJournalStore implements PdfWriteJournalStore {
  private readonly dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(vaultId: string) {
    this.dbName = `${JOURNAL_DB_PREFIX}${vaultId}`;
  }

  getDatabaseName(): string {
    return this.dbName;
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable"));
        return;
      }
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(JOURNAL_STORE_NAME)) {
          req.result.createObjectStore(JOURNAL_STORE_NAME, { keyPath: "pdfPath" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error("Failed to open IndexedDB"));
      };
    });
    return this.dbPromise;
  }

  private async runTx<T>(
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest | void,
    label: string,
  ): Promise<T> {
    const db = await this.openDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(JOURNAL_STORE_NAME, mode);
      const req = fn(tx.objectStore(JOURNAL_STORE_NAME));
      if (mode === "readonly" && req) {
        req.onsuccess = () => resolve(req.result as T);
        req.onerror = () => reject(req.error ?? new Error(`IndexedDB ${label} failed`));
      } else {
        tx.oncomplete = () => resolve(undefined as T);
        tx.onerror = () => reject(tx.error ?? new Error(`IndexedDB ${label} failed`));
        tx.onabort = () => reject(tx.error ?? new Error(`IndexedDB ${label} aborted`));
      }
    });
  }

  put(record: PendingPdfWriteRecord): Promise<void> {
    return this.runTx(
      "readwrite",
      (s) => {
        s.put({ ...record, bytes: asExactArrayBuffer(record.bytes) });
      },
      "put",
    );
  }

  async get(pdfPath: string): Promise<PendingPdfWriteRecord | null> {
    return normalizeRecord(await this.runTx<unknown>("readonly", (s) => s.get(pdfPath), "get"));
  }

  async getAll(): Promise<PendingPdfWriteRecord[]> {
    const rawList = await this.runTx<unknown>("readonly", (s) => s.getAll(), "getAll");
    return Array.isArray(rawList)
      ? rawList.map(normalizeRecord).filter((r): r is PendingPdfWriteRecord => r !== null)
      : [];
  }

  delete(pdfPath: string): Promise<void> {
    return this.runTx(
      "readwrite",
      (s) => {
        s.delete(pdfPath);
      },
      "delete",
    );
  }
}

export function createVaultPdfWriteJournalStore(
  localStorage: LocalStorageAdapter,
): { vaultId: string; store: PdfWriteJournalStore } {
  const vaultId = getOrCreateVaultJournalId(localStorage);
  return { vaultId, store: new IndexedDbPdfWriteJournalStore(vaultId) };
}

async function writeAndVerify(
  vault: BinaryVaultFileAdapter,
  pdfPath: string,
  bytes: Uint8Array,
): Promise<boolean> {
  await vault.writeBinary(pdfPath, asExactArrayBuffer(bytes));
  return bytesEqual(new Uint8Array(await vault.readBinary(pdfPath)), bytes);
}

export async function safeJournaledPdfWrite(params: {
  journal: PdfWriteJournalStore;
  vault: BinaryVaultFileAdapter;
  pdfPath: string;
  newBytes: Uint8Array;
  baseHash: string;
  originalLength: number;
  originalHash: string;
  baseMtimeMs: number;
  now?: () => number;
}): Promise<
  | { ok: true; mtime: number; size: number }
  | { ok: false; readOnly: boolean; backupFailed?: boolean; error: unknown }
> {
  const { journal, vault, pdfPath, newBytes, baseHash, originalLength, originalHash, baseMtimeMs } = params;
  const now = params.now ?? (() => Date.now());
  const expectedHash = await computePdfSha256Hex(newBytes);

  try {
    await journal.put({
      pdfPath,
      bytes: newBytes,
      expectedLength: newBytes.byteLength,
      expectedHash,
      baseHash,
      originalLength,
      originalHash,
      baseMtimeMs,
      createdAt: now(),
    });
  } catch (error) {
    return { ok: false, readOnly: false, backupFailed: true, error };
  }

  let writeAttemptError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (await writeAndVerify(vault, pdfPath, newBytes)) {
        const afterStat = await vault.stat(pdfPath);
        await journal.delete(pdfPath).catch(() => undefined);
        return { ok: true, mtime: afterStat?.mtime ?? now(), size: afterStat?.size ?? newBytes.byteLength };
      }
      writeAttemptError = new Error("PDF write verification mismatch");
    } catch (error) {
      writeAttemptError = error;
      if (isReadOnlyError(error)) {
        try {
          if ((await computePdfSha256Hex(await vault.readBinary(pdfPath))) === baseHash) {
            await journal.delete(pdfPath).catch(() => undefined);
          }
        } catch {
          void 0;
        }
        return { ok: false, readOnly: true, error };
      }
    }
  }
  return { ok: false, readOnly: false, error: writeAttemptError };
}

export async function recoverPendingPdfWrite(params: {
  journal: PdfWriteJournalStore;
  vault: BinaryVaultFileAdapter;
  pdfPath: string;
}): Promise<RecoveryOutcome> {
  const { journal, vault, pdfPath } = params;
  let pending: PendingPdfWriteRecord | null;
  try {
    pending = await journal.get(pdfPath);
  } catch (error) {
    return { status: "failed", error };
  }
  if (!pending) return { status: "none" };

  try {
    if (!(await vault.exists(pdfPath))) {
      await journal.delete(pdfPath);
      return { status: "cleaned" };
    }

    const diskBytes = new Uint8Array(await vault.readBinary(pdfPath));
    const diskHash = await computePdfSha256Hex(diskBytes);
    if (diskBytes.byteLength === pending.expectedLength && diskHash === pending.expectedHash) {
      await journal.delete(pdfPath);
      return { status: "cleaned" };
    }

    if (isBasicValidPdfStructure(diskBytes)) {
      if (diskHash !== pending.baseHash) {
        await journal.delete(pdfPath);
        return { status: "skipped-other-valid" };
      }
    } else {
      const len = diskBytes.byteLength;
      const isPrefix =
        len <= pending.expectedLength &&
        len <= pending.bytes.byteLength &&
        bytesEqual(diskBytes, pending.bytes.subarray(0, len));
      const origLen = Math.min(len, pending.originalLength);
      const matchesOrig =
        origLen > 0 && bytesEqual(diskBytes.subarray(0, origLen), pending.bytes.subarray(0, origLen));
      if (len > 0 && !isPrefix && !matchesOrig) return { status: "unrecognized-invalid" };
    }

    if (!(await writeAndVerify(vault, pdfPath, pending.bytes))) {
      return { status: "failed", error: new Error("Recovered PDF verification mismatch") };
    }
    await journal.delete(pdfPath);
    return { status: "restored", byteLength: pending.bytes.byteLength };
  } catch (error) {
    return { status: "failed", error };
  }
}
