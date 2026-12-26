import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { execFile } from "./e2e-fixtures.mjs";
import { assertHarnessBuilt, startHarnessServer } from "./harness-lib.mjs";

const SWIFT_SCRIPT = resolve("scripts/webkit-runner.swift");
const SHOT_PATH = resolve(".test-vault/screenshots/webkit-bench.png");

assertHarnessBuilt();

const BENCH_SNIPPET = `<script>
window.__RUN_WEBKIT_BENCH__ = async () => {
  while (!window.__SLIDE_INK_HARNESS__) await new Promise((r) => setTimeout(r, 10));
  const api = window.__SLIDE_INK_HARNESS__;
  const canvas = document.querySelector("[data-testid='ink-slide-host'] canvas");
  const ctx = canvas.getContext("2d");
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
  const pause = () => new Promise((r) => setTimeout(r, 16));

  const strokes = [];
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 1000; i++) {
    const bx = 20 + (i % 25) * 36;
    const by = 18 + Math.floor(i / 25) * 12.5;
    const pts = [];
    for (let k = 0; k < 60; k++) {
      const t = k / 59;
      pts.push(
        +(bx + t * 26 + 3 * Math.sin(t * 18 + i) + rnd() * 0.1).toFixed(2),
        +(by + Math.sin(t * 25 + i) * 4.5 + rnd() * 0.1).toFixed(2),
        +(0.3 + 0.35 * Math.sin(t * Math.PI) + rnd() * 0.03).toFixed(3),
        k * 4
      );
    }
    const h = i % 20 === 0;
    let color = i % 3 ? "#111827" : "#1d4ed8";
    if (h) color = "#facc15";
    strokes.push({
      id: String(i).padStart(9, "0") + "-wkbench0",
      tool: h ? "highlighter" : "pen",
      color,
      width: h ? 12 : 2.1,
      pressure: !h,
      points: pts,
    });
  }

  const baseScale = 1366 / 960;
  api.setScale(baseScale, 2);
  api.setViewport(null);
  api.seedStrokes(strokes);
  await nextFrame();
  await nextFrame();

  const redrawTimes = [];
  for (let r = 0; r < 11; r++) {
    await pause();
    const t0 = performance.now();
    api.setScale(baseScale, 2);
    ctx.getImageData(5, 5, 1, 1);
    redrawTimes.push(performance.now() - t0);
  }
  redrawTimes.sort((a, b) => a - b);

  api.resetStats();
  api.setTool("pen", { color: "#dc2626", width: 2.4 });
  const rect = canvas.getBoundingClientRect();
  const makeStylus = (type, x, y) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    const t = { identifier: 99, clientX: x, clientY: y, touchType: "stylus" };
    Object.defineProperty(ev, "changedTouches", { value: [t] });
    Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [t] });
    return ev;
  };
  const makePen = (type, x, y, p, buttons) => new PointerEvent(type, {
    pointerId: 99, pointerType: "pen", isPrimary: true,
    button: type === "pointerdown" ? 0 : -1, buttons,
    clientX: x, clientY: y, pressure: p, bubbles: true, cancelable: true,
  });

  canvas.dispatchEvent(makeStylus("touchstart", rect.left + 40, rect.top + 80));
  canvas.dispatchEvent(makePen("pointerdown", rect.left + 40, rect.top + 80, 0.45, 1));
  await nextFrame();
  for (let s = 1; s <= 120; s++) {
    const t = s / 120;
    const x = rect.left + 40 + t * (rect.width - 80);
    const y = rect.top + 120 + Math.sin(t * Math.PI * 8) * 90;
    canvas.dispatchEvent(makeStylus("touchmove", x, y));
    canvas.dispatchEvent(makePen("pointermove", x, y, 0.3 + 0.5 * Math.abs(Math.sin(t * Math.PI * 4)), 1));
    await nextFrame();
  }
  canvas.dispatchEvent(makePen("pointerup", rect.left + rect.width - 40, rect.top + 120, 0, 0));
  canvas.dispatchEvent(makeStylus("touchend", rect.left + rect.width - 40, rect.top + 120));
  await nextFrame();
  const snap = api.getSnapshot();
  const info = api.getCanvasPixelInfo();

  return {
    ua: navigator.userAgent,
    canvas: { width: info.width, height: info.height, sharedGlWidth: info.sharedGlWidth, sharedGlHeight: info.sharedGlHeight },
    redraw1000x60: {
      medianMs: +redrawTimes[redrawTimes.length >> 1].toFixed(2),
      maxMs: +redrawTimes[redrawTimes.length - 1].toFixed(2),
    },
    liveWritingOn1000x60: {
      handlerP95Ms: +snap.handlerP95Ms.toFixed(3),
      wetFrameMedianMs: +snap.wetFrameMedianMs.toFixed(3),
      wetFrameP95Ms: +snap.wetFrameP95Ms.toFixed(3),
      finishStrokeMaxMs: +snap.finishStrokeMaxMs.toFixed(3),
    },
  };
};
</script>`;

mkdirSync(resolve(".test-vault/screenshots"), { recursive: true });
const { server, url } = await startHarnessServer({ injectHtml: BENCH_SNIPPET });
try {
  const { stdout } = await execFile("swift", [SWIFT_SCRIPT, url, SHOT_PATH], { timeout: 100_000 });
  const data = JSON.parse(stdout.trim());
  console.log("Slide Ink macOS WKWebView Benchmark (1,000 strokes x 60 points)");
  console.log(JSON.stringify(data, null, 2));
} finally {
  server.close();
}
