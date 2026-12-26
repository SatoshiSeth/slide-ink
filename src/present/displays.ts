import { Platform } from "obsidian";

export interface DisplayBounds {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isPrimary: boolean;
}

export interface DisplayEnvironment {
  isDesktop: boolean;
  displays: DisplayBounds[];
  secondaryDisplay: DisplayBounds | null;
}

interface ElectronRemoteLike {
  screen?: {
    getAllDisplays(): Array<{ id: number; bounds: { x: number; y: number; width: number; height: number } }>;
    getPrimaryDisplay(): { id: number };
    on?(event: string, listener: (...args: unknown[]) => void): void;
    removeListener?(event: string, listener: (...args: unknown[]) => void): void;
  };
  getCurrentWindow?: () => {
    setBounds?(bounds: { x: number; y: number; width: number; height: number }): void;
    setFullScreen?(flag: boolean): void;
  };
}

function getElectronRemote(win: Window = window): ElectronRemoteLike | null {
  try {
    const req = (win as unknown as { require?: (id: string) => unknown }).require;
    if (typeof req !== "function") return null;
    try {
      const remotePkg = req("@electron/remote") as ElectronRemoteLike | undefined;
      if (remotePkg?.screen || remotePkg?.getCurrentWindow) return remotePkg;
    } catch {
      void 0;
    }
    return (req("electron") as { remote?: ElectronRemoteLike } | undefined)?.remote ?? null;
  } catch {
    return null;
  }
}

export function detectDisplayEnvironment(): DisplayEnvironment {
  if (!Platform?.isDesktopApp || Platform?.isMobile) {
    return { isDesktop: false, displays: [], secondaryDisplay: null };
  }

  const screenApi = getElectronRemote(window)?.screen;
  if (typeof screenApi?.getAllDisplays === "function") {
    try {
      const primaryId = screenApi.getPrimaryDisplay?.()?.id;
      const curX = window.screenX ?? 0;
      const curY = window.screenY ?? 0;
      const displays: DisplayBounds[] = screenApi.getAllDisplays().map((d, idx) => ({
        id: d.id,
        ...d.bounds,
        isPrimary: primaryId !== undefined ? d.id === primaryId : idx === 0,
      }));
      const current = displays.find(
        (d) => curX >= d.x && curX < d.x + d.width && curY >= d.y && curY < d.y + d.height,
      );
      const secondaryDisplay =
        displays.find((d) => (current ? d.id !== current.id : !d.isPrimary)) ?? null;
      return { isDesktop: true, displays, secondaryDisplay };
    } catch {
      void 0;
    }
  }

  const hasWin = typeof window !== "undefined";
  const width = hasWin ? window.screen.width : 1280;
  const height = hasWin ? window.screen.height : 800;
  const primary: DisplayBounds = { id: 1, x: 0, y: 0, width, height, isPrimary: true };
  if (hasWin && (window.screen as Screen & { isExtended?: boolean }).isExtended) {
    const secondary: DisplayBounds = { id: 2, x: width, y: 0, width, height, isPrimary: false };
    return { isDesktop: true, displays: [primary, secondary], secondaryDisplay: secondary };
  }
  return { isDesktop: true, displays: [primary], secondaryDisplay: null };
}

export function watchDisplayChanges(onChange: (env: DisplayEnvironment) => void): () => void {
  const cleanups: Array<() => void> = [];
  const notify = (): void => onChange(detectDisplayEnvironment());
  const screen = getElectronRemote(window)?.screen;

  if (typeof screen?.on === "function") {
    try {
      screen.on("display-removed", notify);
      screen.on("display-added", notify);
      cleanups.push(() => {
        screen.removeListener?.("display-removed", notify);
        screen.removeListener?.("display-added", notify);
      });
    } catch {
      void 0;
    }
  }

  const screenEvents = window.screen as Screen & {
    addEventListener?: (type: string, fn: EventListener) => void;
    removeEventListener?: (type: string, fn: EventListener) => void;
  };
  if (typeof screenEvents.addEventListener === "function") {
    screenEvents.addEventListener("change", notify);
    cleanups.push(() => screenEvents.removeEventListener?.("change", notify));
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}

export async function tryEnterFullscreen(element: HTMLElement): Promise<boolean> {
  if (!Platform?.isDesktopApp || Platform?.isMobile || typeof element.requestFullscreen !== "function") {
    return false;
  }
  const doc = element.ownerDocument;
  if (doc.fullscreenElement === element) return true;
  try {
    await element.requestFullscreen();
    return doc.fullscreenElement === element;
  } catch {
    return false;
  }
}

export async function tryExitFullscreen(doc: Document): Promise<void> {
  if (!doc.fullscreenElement || typeof doc.exitFullscreen !== "function") return;
  try {
    await doc.exitFullscreen();
  } catch {
    void 0;
  }
}

export async function tryPositionAndFullscreenWindow(
  win: Window,
  element: HTMLElement,
  targetDisplay: DisplayBounds | null,
): Promise<boolean> {
  if (!targetDisplay) return false;
  let moved = false;
  let fullscreened = false;
  const bw = getElectronRemote(win)?.getCurrentWindow?.();

  if (bw) {
    try {
      bw.setBounds?.({
        x: Math.round(targetDisplay.x),
        y: Math.round(targetDisplay.y),
        width: Math.round(targetDisplay.width),
        height: Math.round(targetDisplay.height),
      });
      moved = true;
    } catch {
      void 0;
    }
    if (typeof bw.setFullScreen === "function") {
      try {
        bw.setFullScreen(true);
        fullscreened = true;
      } catch {
        void 0;
      }
    }
  }

  if (!fullscreened) fullscreened = await tryEnterFullscreen(element);
  return moved && fullscreened;
}
