import { replaceControlChars } from "./deckUtil";

const GOOGLE_SLIDES_HOSTS = new Set(["docs.google.com", "www.docs.google.com"]);
const PUBLISHED_PATH_RE = /^\/presentation(?:\/u\/\d+)?\/d\/e\//i;
const PRESENTATION_ID_RE = /^\/presentation(?:\/u\/\d+)?\/d\/([a-zA-Z0-9_-]{10,})(?:\/|$)/;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;
const PRIVATE_BODY_PATTERNS = [
  "accounts.google.com",
  "sign in",
  "servicelogin",
  "request access",
  "<html",
];

export interface ParsedGoogleSlidesLink {
  id: string;
  exportUrl: string;
}

export function extractGoogleSlidesId(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!GOOGLE_SLIDES_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (PUBLISHED_PATH_RE.test(url.pathname)) return null;
  return PRESENTATION_ID_RE.exec(url.pathname)?.[1] ?? null;
}

export function buildGoogleSlidesExportUrl(id: string): string {
  return `https://docs.google.com/presentation/d/${encodeURIComponent(id)}/export/pdf`;
}

export function parseGoogleSlidesLink(input: string): ParsedGoogleSlidesLink | null {
  const id = extractGoogleSlidesId(input);
  return id ? { id, exportUrl: buildGoogleSlidesExportUrl(id) } : null;
}

export function isPdfBytes(bytes: ArrayBuffer | Uint8Array): boolean {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const limit = Math.min(view.byteLength - PDF_MAGIC.length, 1024);
  for (let offset = 0; offset <= limit; offset++) {
    if (PDF_MAGIC.every((b, i) => view[offset + i] === b)) return true;
  }
  return false;
}

export function sanitizeVaultFilename(name: string, fallback: string): string {
  return (
    replaceControlChars(name, " ")
      .replace(/[\\/:*?"<>|]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/\s+\.pdf$/i, ".pdf")
      .trim() || fallback
  );
}

export function extractFilenameFromDisposition(
  header: string | undefined,
  fallbackId: string,
): string {
  const fallback = `Google Slides ${fallbackId.slice(0, 8)}.pdf`;
  if (!header) return fallback;
  const utf8 = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)?.[1]?.trim();
  let rawName = "";
  if (utf8) {
    try {
      rawName = decodeURIComponent(utf8);
    } catch {
      rawName = utf8;
    }
  } else {
    const basic = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(header);
    rawName = (basic?.[1] ?? basic?.[2] ?? "").trim();
  }
  const sanitized = sanitizeVaultFilename(rawName, fallback);
  return sanitized.toLowerCase().endsWith(".pdf") ? sanitized : `${sanitized}.pdf`;
}

export function describeGoogleSlidesError(status: number, bodyText: string): string {
  if (status === 401 || status === 403) {
    return (
      "This Google Slides deck is private. Set sharing to 'Anyone with the link' " +
      "as Viewer and try again."
    );
  }
  if (status === 404) return "Google Slides deck not found. Check the link and try again.";
  const lower = bodyText.toLowerCase();
  if (PRIVATE_BODY_PATTERNS.some((p) => lower.includes(p))) {
    return (
      "This Google Slides deck appears to be private or requires sign-in. " +
      "Set sharing to 'Anyone with the link' as Viewer and try again."
    );
  }
  return `Could not download PDF from Google Slides (HTTP ${status}).`;
}
