export interface SourceChangeCheck {
  currentSourceHash?: string;
  recordedSourceHash?: string;
  sourceMtimeMs?: number;
  originalPdfMtimeMs?: number;
  recordedSourceMtimeMs?: number;
}

export function isConvertedSourceChanged(input: SourceChangeCheck): boolean {
  if (input.currentSourceHash && input.recordedSourceHash) {
    if (input.currentSourceHash === input.recordedSourceHash) {
      return false;
    }
    if (
      input.originalPdfMtimeMs !== undefined &&
      input.sourceMtimeMs !== undefined &&
      input.recordedSourceMtimeMs !== undefined &&
      input.originalPdfMtimeMs > input.sourceMtimeMs &&
      input.sourceMtimeMs <= input.recordedSourceMtimeMs
    ) {
      return false;
    }
    return true;
  }

  if (input.sourceMtimeMs !== undefined && input.originalPdfMtimeMs !== undefined) {
    return input.sourceMtimeMs > input.originalPdfMtimeMs;
  }

  return false;
}
