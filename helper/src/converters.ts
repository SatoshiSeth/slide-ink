import { execFile as nodeExecFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ConverterKind,
  ExecFileOptions,
  ExecFileResult,
  ExecFileRunner,
  ToolLocator,
} from "./types";

export class ExecTimeoutError extends Error {
  readonly timedOut = true;

  constructor(file: string, timeoutMs: number) {
    super(`Command timed out after ${timeoutMs} ms: ${file}`);
    this.name = "ExecTimeoutError";
  }
}

export class ExecAbortError extends Error {
  readonly aborted = true;

  constructor(file: string) {
    super(`Command aborted: ${file}`);
    this.name = "ExecAbortError";
  }
}

const KEYNOTE_EXPORT_SCRIPT = [
  "on run argv",
  "  set sourcePath to item 1 of argv",
  "  set outputPath to item 2 of argv",
  "  set sourceFile to POSIX file sourcePath",
  "  set outputFile to POSIX file outputPath",
  '  tell application "Keynote"',
  "    set doc to open sourceFile",
  "    try",
  "      export doc to outputFile as PDF with properties {PDF image quality:Best}",
  "    on error errMsg number errNum",
  "      try",
  "        close doc saving no",
  "      end try",
  "      error errMsg number errNum",
  "    end try",
  "    close doc saving no",
  "  end tell",
  "end run",
].join("\n");

export const defaultExecFile: ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<ExecFileResult> =>
  new Promise<ExecFileResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new ExecAbortError(file));
      return;
    }
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer: number | undefined;

    const child = nodeExecFile(
      file,
      [...args],
      { cwd: options.cwd, env: options.env, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        window.clearTimeout(timeoutTimer);
        if (killTimer !== undefined) window.clearTimeout(killTimer);
        options.signal?.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        if (aborted) reject(new ExecAbortError(file));
        else if (timedOut) reject(new ExecTimeoutError(file, options.timeoutMs));
        else if (error) {
          reject(
            new Error(`Command failed (${file}): ${stderr.trim() || stdout.trim() || error.message}`),
          );
        } else {
          resolve({ stdout, stderr });
        }
      },
    );

    const tryKill = (sig: NodeJS.Signals): boolean => {
      try {
        child.kill(sig);
        return true;
      } catch {
        return false;
      }
    };
    const terminate = () => {
      if (!tryKill("SIGTERM")) return;
      killTimer = window.setTimeout(() => tryKill("SIGKILL"), 2_000);
    };
    const timeoutTimer = window.setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });

async function findAppCandidate(relPath: string, mode: number): Promise<string | null> {
  for (const base of ["/Applications", path.join(os.homedir(), "Applications")]) {
    const candidate = path.join(base, relPath);
    if (await access(candidate, mode).then(() => true, () => false)) return candidate;
  }
  return null;
}

export const createDefaultToolLocator = (): ToolLocator => ({
  findLibreOffice: () => findAppCandidate("LibreOffice.app/Contents/MacOS/soffice", constants.X_OK),
  findKeynote: () => findAppCandidate("Keynote.app", constants.F_OK),
});

export async function convertSourceToPdf(
  tool: ConverterKind,
  toolPath: string,
  sourcePath: string,
  tempDir: string,
  execFile: ExecFileRunner,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const outDir = path.join(tempDir, "out");
  await mkdir(outDir, { recursive: true });
  const isKeynote = tool === "keynote";
  let cmd = "/usr/bin/osascript";
  let args: string[];
  let expected: string;

  if (isKeynote) {
    expected = path.join(outDir, "output.pdf");
    args = ["-e", KEYNOTE_EXPORT_SCRIPT, "--", sourcePath, expected];
  } else {
    const profileDir = path.join(tempDir, "lo-profile");
    await mkdir(profileDir, { recursive: true });
    cmd = toolPath;
    expected = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}.pdf`);
    args = [
      "--headless",
      "--nologo",
      "--nodefault",
      "--norestore",
      "--nolockcheck",
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      "--convert-to",
      "pdf",
      "--outdir",
      outDir,
      sourcePath,
    ];
  }

  await execFile(cmd, args, options);
  if (await access(expected, constants.R_OK).then(() => true, () => false)) return expected;
  if (!isKeynote) {
    const pdfs = (await readdir(outDir)).filter((name) => name.toLowerCase().endsWith(".pdf"));
    if (pdfs.length === 1 && pdfs[0]) return path.join(outDir, pdfs[0]);
  }
  throw new Error(
    `${isKeynote ? "Keynote" : "LibreOffice"} did not produce a PDF for ${path.basename(sourcePath)}`,
  );
}
