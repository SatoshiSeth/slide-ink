import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { ConverterKind, SlideExtension } from "./types";

export const SUPPORTED_EXTENSIONS: readonly SlideExtension[] = [".pptx", ".ppt", ".odp", ".key"];
const EXTENSION_SET = new Set<string>(SUPPORTED_EXTENSIONS);
const ICLOUD_PLACEHOLDER_RE = /^\.(.+)\.icloud$/;
const EXPORTED_INK_PPTX_RE = / \(ink\)(?: \d+)?\.pptx$/i;

export function normalizeVaultPath(vaultPath: string): string {
  const normalized = path.posix.normalize(vaultPath.replace(/\\/g, "/")).replace(/^\/+/, "");
  return normalized === "." ? "" : normalized;
}

export function getSlideExtension(filePath: string): SlideExtension | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_SET.has(ext) ? (ext as SlideExtension) : null;
}

export const isSupportedSlidePath = (filePath: string): boolean => getSlideExtension(filePath) !== null;

export const isExportedInkSlidePath = (filePath: string): boolean =>
  EXPORTED_INK_PPTX_RE.test(path.posix.basename(filePath.replace(/\\/g, "/")));

export function getConverterKind(filePath: string): ConverterKind | null {
  const ext = getSlideExtension(filePath);
  return ext ? (ext === ".key" ? "keynote" : "libreoffice") : null;
}

export const getPdfPathForSource = (sourcePath: string): string => `${sourcePath}.pdf`;

export function getSourcePathFromPdf(pdfPath: string): string | null {
  if (!pdfPath.toLowerCase().endsWith(".pdf")) return null;
  const candidate = pdfPath.slice(0, -4);
  return isSupportedSlidePath(candidate) ? candidate : null;
}

export const getICloudPlaceholderPath = (absPath: string): string =>
  path.join(path.dirname(absPath), `.${path.basename(absPath)}.icloud`);

export function parseICloudPlaceholderName(fileName: string): string | null {
  const target = ICLOUD_PLACEHOLDER_RE.exec(fileName)?.[1];
  return target && isSupportedSlidePath(target) ? target : null;
}

export function resolveVaultFilePath(vaultRoot: string, vaultPath: string): string {
  const root = path.resolve(vaultRoot);
  const target = path.resolve(root, ...normalizeVaultPath(vaultPath).split("/"));
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path escapes vault root: ${vaultPath}`);
  }
  return target;
}

export async function walkSortedDir(
  rootDir: string,
  onEntry: (entry: Dirent, absPath: string, relPath: string) => Promise<void> | void,
  opts?: { skipHiddenDirs?: boolean; ignoreErrors?: boolean },
): Promise<void> {
  async function walk(dir: string, relPrefix: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (opts?.ignoreErrors) return;
      throw error;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === ".DS_Store") continue;
      if (entry.isDirectory() && opts?.skipHiddenDirs && entry.name.startsWith(".")) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      await onEntry(entry, abs, rel);
      if (entry.isDirectory()) await walk(abs, rel);
    }
  }
  await walk(rootDir, "");
}

export async function scanVaultForICloudPlaceholders(vaultRoot: string): Promise<string[]> {
  const results: string[] = [];
  await walkSortedDir(
    path.resolve(vaultRoot),
    (entry, _abs, rel) => {
      if (entry.isDirectory()) return;
      const target = parseICloudPlaceholderName(entry.name);
      if (!target) return;
      const dir = path.posix.dirname(rel);
      results.push(normalizeVaultPath(dir === "." ? target : `${dir}/${target}`));
    },
    { skipHiddenDirs: true, ignoreErrors: true },
  );
  return results;
}
