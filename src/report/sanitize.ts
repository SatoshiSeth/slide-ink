const MAX_ERROR_NAME_LEN = 48;
const MAX_ERROR_CODE_LEN = 24;
const MAX_ERROR_MESSAGE_LEN = 160;
const MAX_STACK_FRAMES = 5;
const MAX_STACK_LEN = 400;

const ENGINE_ERROR_NAMES = new Set(["TypeError", "ReferenceError", "RangeError"]);
const ERRNO_CODE_REGEX = /^[A-Z][A-Z0-9_]{1,23}$/;
const MESSAGE_ERRNO_REGEX = /^(E[A-Z0-9_]{2,20})(?::|\b)/;

const URL_REGEX =
  /\b(?:https?|file|app|capacitor|obsidian|mailto|ftp):\/\/[^\s"'`<>()[\]]+|\bwww\.[^\s"'`<>()[\]]+|\bdocs\.google\.com\/[^\s"'`<>()[\]]+/gi;

const QUOTED_REGEX =
  /"[^"\r\n]*"|'[^'\r\n]*'|`[^`\r\n]*`|「[^」\r\n]*」|『[^』\r\n]*』|“[^”\r\n]*”|‘[^’\r\n]*’|«[^»\r\n]*»/g;

const ABS_POSIX_PATH_REGEX =
  /(?:~|\/(?:Users|home|private|var|Volumes|Applications|Library|mnt|opt|tmp|etc|System|Mobile\s+Documents))(?:\/[^\r\n:;,"'`<>|?*]+)+/g;

const MESSAGE_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[\r\n\t]+/g, " "],
  [URL_REGEX, "<link>"],
  [QUOTED_REGEX, "<redacted>"],
  [/[A-Za-z]:\\[^\r\n:;,"'`<>|?*]+/g, "<path>"],
  [ABS_POSIX_PATH_REGEX, "<path>"],
  [/(?:[A-Za-z0-9._~-]+\/)+(?:[A-Za-z0-9._~-]+\/?)+/g, "<path>"],
  [/[^\x20-\x7E]+/g, " <redacted> "],
  [/(?:<redacted>\s*){2,}/g, "<redacted> "],
  [/(?:<path>\s*){2,}/g, "<path> "],
  [/\s+/g, " "],
];

const SLIDE_INK_MARKER_REGEX =
  /plugin:slide-ink|(?:^|[/\\])plugins[/\\]slide-ink[/\\]|slide-ink[/\\]main\.js|src[/\\](?:report|view|deck|ink|convert)[/\\]/i;

const OTHER_PLUGIN_REGEX = /plugin:([a-z0-9_-]+)|[/\\]plugins[/\\]([a-z0-9_-]+)[/\\]/i;
const SRC_REL_REGEX =
  /(src[/\\](?:report|view|deck|ink|convert)[/\\][A-Za-z0-9_.-]+\.(?:ts|js))(?::(\d+)(?::(\d+))?)?/i;

export interface SanitizedError {
  name: string;
  code?: string;
  message: string;
  stack: string;
}

function capString(value: string, maxLen: number): string {
  return value.length <= maxLen ? value : `${value.slice(0, Math.max(0, maxLen - 3))}...`;
}

function readErrorRecord(error: unknown) {
  if (typeof error === "string") return { name: "Error", message: error, stack: "", code: undefined };
  if (typeof error === "object" && error !== null) {
    const rec = error as Record<string, unknown>;
    return {
      name: typeof rec.name === "string" && rec.name ? rec.name : "Error",
      message: typeof rec.message === "string" ? rec.message : "",
      stack: typeof rec.stack === "string" ? rec.stack : "",
      code: rec.code,
    };
  }
  return { name: "Error", message: "", stack: "", code: undefined };
}

export function sanitizeEngineErrorMessage(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  let text = raw;
  for (const [pattern, replacement] of MESSAGE_REPLACEMENTS) text = text.replace(pattern, replacement);
  return capString(text.trim(), MAX_ERROR_MESSAGE_LEN);
}

function extractErrorCode(rawCode: unknown, rawMessage: string): string | undefined {
  if (typeof rawCode === "string" && ERRNO_CODE_REGEX.test(rawCode)) {
    return capString(rawCode, MAX_ERROR_CODE_LEN);
  }
  const match = MESSAGE_ERRNO_REGEX.exec(rawMessage.trim());
  return match?.[1] ? capString(match[1], MAX_ERROR_CODE_LEN) : undefined;
}

function getOtherPluginId(line: string): string | null {
  const match = OTHER_PLUGIN_REGEX.exec(line);
  const id = (match?.[1] ?? match?.[2] ?? "").toLowerCase();
  return id && id !== "slide-ink" ? id : null;
}

function formatCleanFrame(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || !SLIDE_INK_MARKER_REGEX.test(trimmed) || getOtherPluginId(trimmed) !== null) {
    return null;
  }

  const fnName =
    /^at\s+([A-Za-z0-9_$.<>]+)\s+\(/.exec(trimmed)?.[1] ??
    /^([A-Za-z0-9_$.]+)@/.exec(trimmed)?.[1] ??
    "";

  let location = "plugin:slide-ink";
  const srcRel = SRC_REL_REGEX.exec(trimmed);
  const lineCol = /:(\d+):(\d+)\)?$/.exec(trimmed);
  if (srcRel?.[1]) {
    const ln = srcRel[2] ? `:${srcRel[2]}` : "";
    const col = srcRel[3] ? `:${srcRel[3]}` : "";
    location = `${srcRel[1].replace(/\\/g, "/")}${ln}${col}`;
  } else if (lineCol) {
    location = `plugin:slide-ink:${lineCol[1]}:${lineCol[2]}`;
  }

  return fnName ? `at ${fnName} (${location})` : `at ${location}`;
}

export function sanitizePluginStack(rawStack: string): string {
  if (!rawStack || typeof rawStack !== "string") return "";
  const kept: string[] = [];
  for (const line of rawStack.split(/\r?\n/)) {
    const cleaned = formatCleanFrame(line);
    if (!cleaned) continue;
    kept.push(cleaned);
    if (kept.length >= MAX_STACK_FRAMES) break;
  }
  return capString(kept.join("\n"), MAX_STACK_LEN);
}

export function isSlideInkError(error: unknown, filename?: string): boolean {
  if (filename) {
    if (getOtherPluginId(filename) !== null) return false;
    if (SLIDE_INK_MARKER_REGEX.test(filename)) return true;
  }

  const { stack } = readErrorRecord(error);
  if (!stack) return false;

  let sawFrame = false;
  let hasSlideInkFrame = false;
  for (const rawLine of stack.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || (!line.startsWith("at ") && !line.includes("@") && !/:\d+:\d+/.test(line))) continue;
    if (!sawFrame) {
      sawFrame = true;
      if (getOtherPluginId(line) !== null) return false;
    }
    if (SLIDE_INK_MARKER_REGEX.test(line)) hasSlideInkFrame = true;
  }
  return hasSlideInkFrame;
}

export function sanitizeError(error: unknown, filename?: string): SanitizedError {
  const { name, message, stack, code: rawCode } = readErrorRecord(error);
  const safeName = capString(name.replace(/[^A-Za-z0-9_$-]/g, "") || "Error", MAX_ERROR_NAME_LEN);
  const code = extractErrorCode(rawCode, message);
  const safeMessage = ENGINE_ERROR_NAMES.has(safeName) ? sanitizeEngineErrorMessage(message) : "";
  let safeStack = sanitizePluginStack(stack);
  if (!safeStack && filename && SLIDE_INK_MARKER_REGEX.test(filename)) safeStack = "at plugin:slide-ink";

  const result: SanitizedError = { name: safeName, message: safeMessage, stack: safeStack };
  if (code) result.code = code;
  return result;
}
