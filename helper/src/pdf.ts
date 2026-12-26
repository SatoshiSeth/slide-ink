import { createHash, randomUUID } from "node:crypto";
import { copyFile, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { PDFDocument } from "pdf-lib";

export type PdfValidationResult =
  | { valid: true; pageCount: number; hash: string }
  | { valid: false; reason: string };

const PDF_HEADER_RE = /^%PDF-[12]\.\d/;

export async function validatePdfFile(absPath: string): Promise<PdfValidationResult> {
  let bytes: Buffer;
  try {
    bytes = await readFile(absPath);
  } catch (error) {
    return {
      valid: false,
      reason: `Cannot read PDF: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (bytes.length < 32) return { valid: false, reason: "PDF file is too small" };
  if (!PDF_HEADER_RE.test(bytes.subarray(0, 16).toString("latin1"))) {
    return { valid: false, reason: "Missing %PDF header" };
  }
  if (!bytes.subarray(Math.max(0, bytes.length - 1024)).toString("latin1").includes("%%EOF")) {
    return { valid: false, reason: "Missing %%EOF trailer" };
  }
  let pageCount: number;
  try {
    pageCount = (await PDFDocument.load(bytes, { throwOnInvalidObject: false })).getPageCount();
  } catch (error) {
    return {
      valid: false,
      reason: `PDF structure parse failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (pageCount < 1) return { valid: false, reason: "PDF has zero pages" };
  return { valid: true, pageCount, hash: createHash("sha256").update(bytes).digest("hex") };
}

export async function atomicReplaceFile(tempSourcePath: string, targetPath: string): Promise<void> {
  const stagePath = path.join(path.dirname(targetPath), `.slide-ink-helper-${randomUUID()}.tmp`);
  try {
    await copyFile(tempSourcePath, stagePath);
    const handle = await open(stagePath, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(stagePath, targetPath);
  } catch (error) {
    await rm(stagePath, { force: true }).catch(() => {});
    throw error;
  }
}
