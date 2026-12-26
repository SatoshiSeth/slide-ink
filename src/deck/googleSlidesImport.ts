import { normalizePath, requestUrl, type App, type TFile } from "obsidian";
import {
  describeGoogleSlidesError,
  extractFilenameFromDisposition,
  isPdfBytes,
  parseGoogleSlidesLink,
} from "./googleSlides";

export async function findUniqueVaultPath(app: App, desiredPath: string): Promise<string> {
  const normalized = normalizePath(desiredPath);
  if (!(await app.vault.adapter.exists(normalized))) return normalized;
  const dot = normalized.lastIndexOf(".");
  const stem = dot > 0 ? normalized.slice(0, dot) : normalized;
  const ext = dot > 0 ? normalized.slice(dot) : "";
  for (let i = 2; ; i++) {
    const candidate = normalizePath(`${stem} ${i}${ext}`);
    if (!(await app.vault.adapter.exists(candidate))) return candidate;
  }
}

export async function importGoogleSlidesDeck(
  app: App,
  link: string,
  targetFolder = "",
): Promise<TFile> {
  const parsed = parseGoogleSlidesLink(link);
  if (!parsed) {
    throw new Error(
      "That does not look like a Google Slides link. Paste a link like " +
        "https://docs.google.com/presentation/d/<ID>/edit.",
    );
  }

  const response = await requestUrl({ url: parsed.exportUrl, method: "GET", throw: false });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(describeGoogleSlidesError(response.status, response.text ?? ""));
  }

  const buffer = response.arrayBuffer;
  if (!isPdfBytes(buffer)) {
    const preview = new TextDecoder("utf-8", { fatal: false }).decode(
      new Uint8Array(buffer.slice(0, 2048)),
    );
    throw new Error(describeGoogleSlidesError(response.status, preview));
  }

  const disposition =
    response.headers["content-disposition"] ?? response.headers["Content-Disposition"];
  const filename = extractFilenameFromDisposition(disposition, parsed.id);
  const folderPrefix = targetFolder ? `${normalizePath(targetFolder)}/` : "";
  const filePath = await findUniqueVaultPath(app, `${folderPrefix}${filename}`);
  return app.vault.createBinary(filePath, buffer);
}
