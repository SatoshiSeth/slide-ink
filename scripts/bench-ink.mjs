import { openHarnessPage } from "./harness-lib.mjs";

const BUDGET = {
  handlerP95Ms: 0.5,
  wetFrameP95Ms: 4.0,
  finishStrokeP95Ms: 4.0,
  lostStrokes: 0,
  totalCanvasPixels: 48_000_000,
};

const harness = await openHarnessPage({ viewport: { width: 1120, height: 780 } });

try {
  const result = await harness.page.evaluate(async () => {
    const api = window.__SLIDE_INK_HARNESS__;
    const inkCanvas = document.querySelector("[data-testid='ink-slide-host'] canvas");
    const rect = inkCanvas.getBoundingClientRect();
    const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

    const makeStrokes = (count, pointsPerStroke, suffix) => {
      let seed = 7;
      const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      return Array.from({ length: count }, (_, i) => {
        const bx = 20 + (i % 25) * 36;
        const by = 18 + Math.floor(i / 25) * 12.5;
        const points = Array.from({ length: pointsPerStroke }, (_, p) => {
          const t = p / (pointsPerStroke - 1);
          return [
            +(bx + t * 26 + 3 * Math.sin(t * 18 + i) + rnd() * 0.1).toFixed(2),
            +(by + Math.sin(t * 25 + i) * 4.5 + rnd() * 0.1).toFixed(2),
            +(0.3 + 0.35 * Math.sin(t * Math.PI) + rnd() * 0.03).toFixed(3),
            p * 4,
          ];
        }).flat();
        const h = i % 20 === 0;
        const pc = !h && i % 10 === 1;
        let style = { tool: "pen", color: i % 3 === 0 ? "#1d4ed8" : "#111827", width: 2.1, opacity: 1 };
        if (h) style = { tool: "highlighter", color: "#facc15", width: 12, opacity: 0.34 };
        else if (pc) style = { tool: "pencil", color: "#334155", width: 2.8, opacity: 0.9 };
        return {
          id: `${String(i).padStart(9, "0")}-${suffix}`,
          ...style,
          pressure: !h,
          points,
        };
      });
    };

    const makeTouch = (type, id, clientX, clientY) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      const t = { identifier: id, clientX, clientY, touchType: "stylus" };
      Object.defineProperty(ev, "changedTouches", { value: [t] });
      Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [t] });
      return ev;
    };

    const makePen = (type, id, clientX, clientY, pressure, buttons, coalesced) => {
      const ev = new PointerEvent(type, {
        pointerId: id,
        pointerType: "pen",
        isPrimary: true,
        button: type === "pointerdown" ? 0 : -1,
        buttons,
        clientX,
        clientY,
        pressure,
        bubbles: true,
        cancelable: true,
      });
      if (coalesced?.length) {
        Object.defineProperty(ev, "getCoalescedEvents", { value: () => coalesced });
      }
      return ev;
    };

    const runStroke = async ({ id, start, moves, end, perMoveFrame = true, waitAfterDown = true }) => {
      inkCanvas.dispatchEvent(makeTouch("touchstart", id, start[0], start[1]));
      inkCanvas.dispatchEvent(makePen("pointerdown", id, start[0], start[1], start[2], 1));
      if (waitAfterDown) await nextFrame();
      for (const m of moves) {
        const coalesced = m.coalesced?.map((c) => makePen("pointermove", id, c[0], c[1], c[2], 1));
        inkCanvas.dispatchEvent(makeTouch("touchmove", id, m.x, m.y));
        inkCanvas.dispatchEvent(makePen("pointermove", id, m.x, m.y, m.p, 1, coalesced));
        if (perMoveFrame) await nextFrame();
      }
      inkCanvas.dispatchEvent(makePen("pointerup", id, end[0], end[1], 0, 0));
      inkCanvas.dispatchEvent(makeTouch("touchend", id, end[0], end[1]));
      if (perMoveFrame) await nextFrame();
    };

    const sampleSteps = (n, fn) => Array.from({ length: n }, (_, idx) => fn((idx + 1) / n, idx + 1));

    api.seedStrokes(makeStrokes(1000, 10, "seed0000"));
    await nextFrame();
    await nextFrame();
    api.resetStats();

    const lx0 = rect.left + 40;
    const ly0 = rect.top + 80;
    const lxEnd = rect.left + rect.width - 40;
    const longMoves = sampleSteps(220, (t, s) => {
      const tA = (s - 0.5) / 220;
      const xA = lx0 + tA * (rect.width - 80);
      const yA = ly0 + Math.sin(tA * Math.PI * 12) * 140;
      const x = lx0 + t * (rect.width - 80);
      const y = ly0 + Math.sin(t * Math.PI * 12) * 140;
      const p = 0.25 + 0.65 * Math.abs(Math.sin(t * Math.PI * 6));
      return { x, y, p, coalesced: [[xA, yA, p], [x, y, p]] };
    });
    await runStroke({ id: 101, start: [lx0, ly0, 0.45], moves: longMoves, end: [lxEnd, ly0] });

    api.setTool("pencil", { color: "#334155", width: 2.8, opacity: 0.9 });
    await runStroke({
      id: 151,
      start: [lx0, ly0 + 40, 0.5],
      moves: sampleSteps(60, (t) => ({
        x: lx0 + t * (rect.width - 80),
        y: rect.top + 120 + Math.sin(t * Math.PI * 8) * 60,
        p: 0.3 + 0.5 * Math.sin(t * Math.PI),
      })),
      end: [lxEnd, ly0 + 40],
    });
    api.setTool("pen", { color: "#111827", width: 2.2, opacity: 1 });

    const rapidCount = 60;
    const beforeRapidStrokes = api.getStrokes().length;
    for (let k = 0; k < rapidCount; k++) {
      const sx = rect.left + 50 + (k % 15) * 52;
      const sy = rect.top + 280 + Math.floor(k / 15) * 45;
      const moves =
        k % 5 === 0
          ? []
          : sampleSteps(5, (_t, m) => ({ x: sx + m * 6, y: sy + Math.sin(m) * 8, p: 0.35 + m * 0.1 }));
      await runStroke({
        id: 200 + k,
        start: [sx, sy, 0.5],
        moves,
        end: [sx + 30, sy],
        perMoveFrame: false,
        waitAfterDown: false,
      });
      if (k % 5 !== 0) await nextFrame();
    }
    await new Promise((r) => setTimeout(r, 140));
    const afterRapidStrokes = api.getStrokes().length;
    const drawSnapshot = api.getSnapshot();

    api.setTool("eraser", { color: "#000000", width: 16 });
    const eraseBefore = api.getStrokes().length;
    const eraseStart = performance.now();
    await runStroke({
      id: 500,
      start: [rect.left + 30, rect.top + 100, 0.5],
      moves: sampleSteps(30, (t, e) => ({
        x: rect.left + 30 + t * (rect.width - 60),
        y: rect.top + 100 + Math.sin(e * 0.4) * 30,
        p: 0.5,
      })),
      end: [rect.left + rect.width - 30, rect.top + 100],
      waitAfterDown: false,
    });
    const eraseAfter = api.getStrokes().length;
    const eraseTotalMs = performance.now() - eraseStart;

    const currentStrokes = api.getStrokes();
    const measureSeed = async (list) => {
      const t0 = performance.now();
      api.seedStrokes(list);
      await nextFrame();
      return performance.now() - t0;
    };
    const setStrokesNoopMs = await measureSeed(currentStrokes.slice());
    const setStrokesUndoMs = await measureSeed(currentStrokes.slice(0, currentStrokes.length - 1));

    const baseScale = 1366 / 960;
    const zoomPixels = {};
    for (const zoom of [1, 2, 4]) {
      api.setScale(baseScale * zoom, 2);
      const visW = Math.min(960, 1366 / (baseScale * zoom));
      const visH = Math.min(540, 1024 / (baseScale * zoom));
      api.setViewport({
        x: Math.max(0, (960 - visW) * 0.5),
        y: Math.max(0, (540 - visH) * 0.5),
        width: visW,
        height: visH,
      });
      await nextFrame();
      const info = api.getCanvasPixelInfo();
      const slidePixels = info.width * info.height;
      const sharedGlPixels = info.sharedGlWidth * info.sharedGlHeight;
      zoomPixels[zoom] = {
        ...info,
        slidePixels,
        sharedGlPixels,
        totalInkPixels: slidePixels + sharedGlPixels,
      };
    }

    api.setTool("pen", { color: "#1d4ed8", width: 2.2 });
    api.resetStats();
    const zRect = inkCanvas.getBoundingClientRect();
    await runStroke({
      id: 700,
      start: [zRect.left + 40, zRect.top + 40, 0.5],
      moves: sampleSteps(40, (t) => ({
        x: zRect.left + 40 + t * Math.max(40, zRect.width - 80),
        y: zRect.top + 40 + Math.sin(t * Math.PI * 4) * Math.max(20, zRect.height * 0.25),
        p: 0.4 + 0.4 * Math.sin(t * Math.PI),
      })),
      end: [zRect.left + 80, zRect.top + 40],
    });
    await new Promise((r) => setTimeout(r, 120));
    const zoomSnapshot = api.getSnapshot();

    api.setScale(baseScale, 2);
    api.setViewport(null);
    api.seedStrokes(makeStrokes(1000, 60, "redraw00"));
    await nextFrame();
    await nextFrame();
    const ctx2d = inkCanvas.getContext("2d");
    const redrawTimes = [];
    for (let r = 0; r < 9; r++) {
      await new Promise((res) => setTimeout(res, 16));
      const t0 = performance.now();
      api.setScale(baseScale, 2);
      ctx2d.getImageData(5, 5, 1, 1);
      redrawTimes.push(performance.now() - t0);
    }
    redrawTimes.sort((a, b) => a - b);

    return {
      drawSnapshot,
      zoomSnapshot,
      zoomPixels,
      redraw1000x60: {
        width: inkCanvas.width,
        height: inkCanvas.height,
        medianMs: redrawTimes[redrawTimes.length >> 1],
        maxMs: redrawTimes.at(-1),
      },
      expectedNewStrokes: 2 + rapidCount,
      actualNewStrokes: afterRapidStrokes - (beforeRapidStrokes - 2),
      rapidLost: rapidCount - (afterRapidStrokes - beforeRapidStrokes),
      erasedCount: eraseBefore - eraseAfter,
      eraseTotalMs,
      setStrokesNoopMs,
      setStrokesUndoMs,
    };
  });

  const snap = result.drawSnapshot;
  const zSnap = result.zoomSnapshot;
  const totalLost =
    snap.suspectedLostStrokes + zSnap.suspectedLostStrokes + Math.max(0, result.rapidLost);

  console.log("Slide Ink Headless Chrome Benchmark (1,000 dry strokes)");
  const fmtLine = (label, p95, max, budget) =>
    console.log(
      `  ${label} p95 / max: ${p95.toFixed(3)} / ${max.toFixed(3)} ms` +
        (budget !== undefined ? ` (budget < ${budget} ms)` : ""),
    );
  fmtLine("Pointer handler", snap.handlerP95Ms, snap.handlerMaxMs, BUDGET.handlerP95Ms);
  fmtLine("Wet ink frame  ", snap.wetFrameP95Ms, snap.wetFrameMaxMs, BUDGET.wetFrameP95Ms);
  fmtLine("Finish stroke  ", snap.finishStrokeP95Ms, snap.finishStrokeMaxMs, BUDGET.finishStrokeP95Ms);
  console.log(
    `  Input-to-frame  p95 / max: ${snap.inputToFrameP95Ms.toFixed(2)} / ${snap.inputToFrameMaxMs.toFixed(2)} ms`,
  );
  const rd = result.redraw1000x60;
  console.log(
    `  Full redraw 1000x60 (${rd.width}x${rd.height}) median / max: ` +
      `${rd.medianMs.toFixed(2)} / ${rd.maxMs.toFixed(2)} ms`,
  );
  console.log(
    `  Zoomed (4x) handler p95: ${zSnap.handlerP95Ms.toFixed(3)} ms, ` +
      `wet p95: ${zSnap.wetFrameP95Ms.toFixed(3)} ms, finish p95: ${zSnap.finishStrokeP95Ms.toFixed(3)} ms`,
  );
  for (const zoom of [1, 2, 4]) {
    const zp = result.zoomPixels[zoom];
    console.log(
      `  Canvas pixels @ zoom ${zoom}x (1366x1024 @ 2x): ` +
        `slide ${zp.width}x${zp.height} (${zp.slidePixels.toLocaleString()}), ` +
        `sharedGL ${zp.sharedGlWidth}x${zp.sharedGlHeight} (${zp.sharedGlPixels.toLocaleString()}), ` +
        `total=${zp.totalInkPixels.toLocaleString()}`,
    );
  }
  console.log(`  Lost strokes (suspected + missing): ${totalLost} (budget == ${BUDGET.lostStrokes})`);
  console.log(`  Rapid strokes recorded: ${result.actualNewStrokes}/${result.expectedNewStrokes}`);
  console.log(`  Eraser sweep removed ${result.erasedCount} strokes in ${result.eraseTotalMs.toFixed(1)} ms`);
  console.log(
    `  setStrokes (1,000 strokes) noop: ${result.setStrokesNoopMs.toFixed(2)} ms, 1-stroke undo: ${result.setStrokesUndoMs.toFixed(2)} ms`,
  );

  const failures = [];
  for (const [label, val, limit] of [
    ["Pointer handler p95", snap.handlerP95Ms, BUDGET.handlerP95Ms],
    ["Wet ink frame p95", snap.wetFrameP95Ms, BUDGET.wetFrameP95Ms],
    ["Finish stroke p95", snap.finishStrokeP95Ms, BUDGET.finishStrokeP95Ms],
    ["Zoomed handler p95", zSnap.handlerP95Ms, BUDGET.handlerP95Ms],
    ["Zoomed wet frame p95", zSnap.wetFrameP95Ms, BUDGET.wetFrameP95Ms],
    ["Zoomed finish stroke p95", zSnap.finishStrokeP95Ms, BUDGET.finishStrokeP95Ms],
  ]) {
    if (val >= limit) failures.push(`${label} ${val.toFixed(3)} ms >= ${limit} ms`);
  }
  for (const zoom of [1, 2, 4]) {
    const zp = result.zoomPixels[zoom];
    if (zp.totalInkPixels >= BUDGET.totalCanvasPixels) {
      failures.push(`Zoom ${zoom}x ink pixels ${zp.totalInkPixels} >= ${BUDGET.totalCanvasPixels}`);
    }
  }
  if (totalLost !== BUDGET.lostStrokes) failures.push(`Lost strokes ${totalLost} !== ${BUDGET.lostStrokes}`);
  if (result.erasedCount <= 0) failures.push("Eraser sweep removed 0 strokes");

  if (failures.length > 0) {
    console.error("BENCHMARK FAILED:\n  " + failures.join("\n  "));
    process.exitCode = 1;
  } else {
    console.log("BENCHMARK PASSED");
  }
} finally {
  await harness.close();
}
