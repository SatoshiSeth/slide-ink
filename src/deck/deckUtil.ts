import { isFiniteNumber } from "../util/numbers";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function toUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function normalizeSlashPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function replaceControlChars(value: string, replacement: string): string {
  let out = "";
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) <= 0x1f) {
      out += value.slice(start, i) + replacement;
      start = i + 1;
    }
  }
  return start === 0 ? value : out + value.slice(start);
}

export function copyExtraFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): void {
  for (const key of Object.keys(source)) {
    if (!knownKeys.has(key) && !(key in target) && source[key] !== undefined) {
      target[key] = source[key];
    }
  }
}

export function extraFieldsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): boolean {
  const keys = new Set<string>();
  for (const k of Object.keys(a)) if (!knownKeys.has(k) && a[k] !== undefined) keys.add(k);
  for (const k of Object.keys(b)) if (!knownKeys.has(k) && b[k] !== undefined) keys.add(k);
  for (const k of keys) {
    if (a[k] !== b[k] && JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false;
  }
  return true;
}

export function runLocked<T>(
  locks: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const settled = next
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
  locks.set(key, settled);
  return next;
}
