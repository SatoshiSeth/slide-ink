import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const WINMUX = "/Applications/WinMuxWIP.app/Contents/Helpers/winmux";
const DISPLAY = process.env.E2E_DISPLAY ?? "slide-ink-tests";
const WORKSPACE = `virtual-${DISPLAY}`;
const FIRST_WINDOW_ONLY = Boolean(process.env.E2E_FIRST_WINDOW_ONLY);
const run = promisify(execFile);

async function winmux(...args) {
  const { stdout } = await run(WINMUX, args, { timeout: 5000 });
  return stdout;
}

export async function prepareTestDisplay() {
  if (!existsSync(WINMUX)) return;
  const displays = await winmux("virtual-display", "list");
  if (displays.split("\n").some((line) => line.split("|")[0].trim() === DISPLAY)) return;
  await winmux("virtual-display", "create", DISPLAY, "--size", "1920x1080", "--scale", "1");
}

async function moveWindows(pid) {
  const listing = await winmux(
    "list-windows",
    "--all",
    "--format",
    "%{window-id} %{app-pid} %{workspace}",
  );
  let moved = false;
  for (const line of listing.trim().split("\n")) {
    const [windowId, appPid, workspace] = line.split(" ");
    if (Number(appPid) !== pid || workspace === WORKSPACE) continue;
    await winmux("move-node-to-workspace", "--window-id", windowId, WORKSPACE);
    moved = true;
  }
  return moved;
}

export function keepWindowsOffMainScreen(pid) {
  if (!pid || !existsSync(WINMUX)) return () => undefined;
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      const moved = await moveWindows(pid).catch(() => false);
      if (moved && FIRST_WINDOW_ONLY) return;
      await new Promise((done) => setTimeout(done, 300).unref());
    }
  };
  void loop();
  return () => {
    stopped = true;
  };
}
