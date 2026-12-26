import { Platform, apiVersion } from "obsidian";
import type { SlideInkSettings } from "../deck/types";
import { isFiniteNumber, round2 } from "../util/numbers";
import type { PlatformKind } from "./activityLog";

export interface ReportEnvironment {
  pluginVersion: string;
  obsidianVersion: string;
  platform: PlatformKind;
  osVersion: string;
  screenWidth: number;
  screenHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  supportsCoalescedEvents: boolean;
  supportsPredictedEvents: boolean;
  settings: {
    activeTool: SlideInkSettings["activeTool"];
    selectedPenIndex: number;
    penWidths: [number, number, number];
    highlighterWidth: number;
    activityLogEnabled: boolean;
    savedBookmarksCount: number;
  };
}

const VERSION_NUMBER_REGEX = /^\d+(?:\.\d+)*$/;

export function detectPlatformKind(
  info: {
    isIosApp?: boolean;
    isTablet?: boolean;
    isAndroidApp?: boolean;
    isMacOS?: boolean;
    isDesktopApp?: boolean;
    isMobile?: boolean;
  } = Platform,
): PlatformKind {
  if (info.isIosApp) return info.isTablet ? "iPadOS" : "iOS";
  if (info.isAndroidApp) return "Android";
  if (info.isDesktopApp) return info.isMacOS ? "macOS" : "Desktop";
  return info.isMobile ? "Mobile" : "Unknown";
}

export function getDesktopSystemVersion(): string | undefined {
  const proc =
    typeof window !== "undefined"
      ? (window as Window & { process?: { getSystemVersion?: () => string } }).process
      : undefined;
  if (typeof proc?.getSystemVersion !== "function") return undefined;
  try {
    const version = proc.getSystemVersion();
    return typeof version === "string" && VERSION_NUMBER_REGEX.test(version.trim())
      ? version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function formatOsVersion(
  platform: PlatformKind,
  systemVersion?: string,
  info: { isWin?: boolean; isLinux?: boolean } = Platform,
): string {
  const trimmed = systemVersion?.trim();
  const validVer = trimmed && VERSION_NUMBER_REGEX.test(trimmed) ? trimmed : undefined;
  if (platform === "macOS") return validVer ? `macOS ${validVer}` : "macOS";
  if (platform === "Desktop") {
    if (info.isWin) return validVer ? `Windows ${validVer}` : "Windows";
    if (info.isLinux) return validVer ? `Linux ${validVer}` : "Linux";
  }
  return platform;
}

export function collectReportEnvironment(input: {
  pluginVersion: string;
  settings: SlideInkSettings;
  activityLogEnabled: boolean;
}): ReportEnvironment {
  const platform = detectPlatformKind(Platform);
  const win = typeof window !== "undefined" ? window : undefined;
  const rawDpr = isFiniteNumber(win?.devicePixelRatio) ? win.devicePixelRatio : 1;
  const peProto = typeof PointerEvent !== "undefined" ? PointerEvent.prototype : undefined;
  const { settings } = input;

  return {
    pluginVersion: input.pluginVersion,
    obsidianVersion: typeof apiVersion === "string" ? apiVersion : "unknown",
    platform,
    osVersion: formatOsVersion(platform, getDesktopSystemVersion(), Platform),
    screenWidth: win?.screen?.width ?? 0,
    screenHeight: win?.screen?.height ?? 0,
    viewportWidth: win?.innerWidth ?? 0,
    viewportHeight: win?.innerHeight ?? 0,
    devicePixelRatio: round2(rawDpr),
    supportsCoalescedEvents: typeof peProto?.getCoalescedEvents === "function",
    supportsPredictedEvents: typeof peProto?.getPredictedEvents === "function",
    settings: {
      activeTool: settings.activeTool,
      selectedPenIndex: settings.selectedPenIndex,
      penWidths: settings.penPresets.map((p) => p.width) as [number, number, number],
      highlighterWidth: settings.highlighter.width,
      activityLogEnabled: input.activityLogEnabled,
      savedBookmarksCount: Object.keys(settings.viewStates).length,
    },
  };
}
