export type SlideExtension = ".pptx" | ".ppt" | ".odp" | ".key";
export type ConverterKind = "libreoffice" | "keynote";
export type ConversionMode = "auto" | "retry" | "force";

export type SourceConversionState =
  | "missing"
  | "up-to-date"
  | "outdated"
  | "not-owned"
  | "unsupported"
  | "missing-source";

export interface ConversionRecord {
  sourcePath: string;
  pdfPath: string;
  sourceHash: string;
  pdfHash: string;
  sourceMtimeMs: number;
  pdfMtimeMs: number;
  convertedAt: number;
}

export interface HelperData {
  version: 1;
  records: Record<string, ConversionRecord>;
}

export type SkipReason =
  | "unsupported"
  | "exported-ink"
  | "missing-source"
  | "not-owned"
  | "unchanged-hash"
  | "pdf-newer"
  | "previous-failure"
  | "aborted"
  | "cancelled";

export type ConversionOutcome =
  | {
      status: "converted";
      sourcePath: string;
      pdfPath: string;
      pageCount: number;
      sourceHash: string;
      pdfHash: string;
    }
  | { status: "skipped"; sourcePath: string; pdfPath: string; reason: SkipReason }
  | { status: "missing-tool"; sourcePath: string; pdfPath: string; tool: ConverterKind }
  | { status: "failed"; sourcePath: string; pdfPath: string; error: string; timedOut?: boolean };

export interface RenameOutcome {
  action:
    | "moved-pdf"
    | "moved-record"
    | "moved-folder-records"
    | "skipped-target-exists"
    | "scheduled-auto"
    | "noop";
  movedCount?: number;
}

export interface ExecFileOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<ExecFileResult>;

export interface HelperPersistence {
  load(): Promise<unknown>;
  save(data: HelperData): Promise<void>;
}

export interface ToolLocator {
  findLibreOffice(): Promise<string | null>;
  findKeynote(): Promise<string | null>;
}

export interface StabilityConfig {
  stabilityIntervalMs: number;
  stabilityWindowMs: number;
  stabilityTimeoutMs: number;
  icloudTimeoutMs: number;
  requestICloudDownload?: (absPath: string, signal?: AbortSignal) => Promise<void>;
}

export type MoveVaultFile = (oldVaultPath: string, newVaultPath: string) => Promise<void>;

export interface ConversionServiceConfig {
  vaultRoot: string;
  persistence: HelperPersistence;
  notify: (message: string) => void;
  moveFile?: MoveVaultFile;
  execFile?: ExecFileRunner;
  toolLocator?: ToolLocator;
  conversionTimeoutMs?: number;
  debounceMs?: number;
  stability?: Partial<StabilityConfig>;
  tempRoot?: string;
}
