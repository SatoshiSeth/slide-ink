import type { App, TFile } from "obsidian";
import { yieldToUi } from "../deck/exportPptxPackage";
import { findSourcePptxFile } from "../deck/exportVaultDeck";
import { computePdfSha256Hex } from "../deck/id";
import { extractPptxSpeakerNotes } from "../deck/pptxNotes";
import { isConvertedSourceChanged } from "../deck/sourceChanged";
import type { InkStorage } from "../deck/storage";

export interface LoadVaultPptxNotesOptions {
  app: App;
  storage: InkStorage;
  deckId: string;
  deckFile: TFile;
  sourceFilePath?: string;
  slideCount: number;
}

export async function loadVaultPptxSpeakerNotes(
  options: LoadVaultPptxNotesOptions,
): Promise<Map<number, string> | null> {
  try {
    const sourcePptxFile = await findSourcePptxFile(
      options.app,
      options.storage,
      options.deckId,
      options.deckFile,
      options.sourceFilePath,
    );
    if (!sourcePptxFile) return null;

    const deckMeta = await options.storage.readDeckMeta(options.deckId);
    const originalPdfMtimeMs = deckMeta?.originalPdfMtimeMs ?? options.deckFile.stat.mtime;
    const recordedSourceHash = deckMeta?.sourceHash;
    const sourceMtimeMs = sourcePptxFile.stat.mtime;

    if (!recordedSourceHash && isConvertedSourceChanged({ sourceMtimeMs, originalPdfMtimeMs })) {
      return null;
    }

    const sourceBytes = await options.app.vault.readBinary(sourcePptxFile);
    if (recordedSourceHash) {
      const currentSourceHash = await computePdfSha256Hex(sourceBytes);
      if (
        isConvertedSourceChanged({
          currentSourceHash,
          recordedSourceHash,
          sourceMtimeMs,
          originalPdfMtimeMs,
        })
      ) {
        return null;
      }
    }

    await yieldToUi();
    const parsed = extractPptxSpeakerNotes(sourceBytes, { expectedPageCount: options.slideCount });
    return parsed.ok ? parsed.notesBySlide : null;
  } catch {
    return null;
  }
}
