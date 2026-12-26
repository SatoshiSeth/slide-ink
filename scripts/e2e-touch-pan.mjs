import { openDeck } from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

const failures = [];
const check = (label, actual, expected, tolerance) => {
  const ok = Math.abs(actual - expected) <= tolerance;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${actual.toFixed(1)} (expected ${expected.toFixed(1)} +/- ${tolerance})`);
  if (!ok) failures.push(label);
};

withSession("touch-pan", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1180, height: 820, deviceScaleFactor: 2, mobile: false });
  await openDeck(page, "Deck60.pdf", { waitSelector: ".slide-ink-view canvas", settleMs: 800 });

  const scroller = await page.evaluateHandle(() =>
    [...document.querySelector(".slide-ink-view").querySelectorAll("*")].find(
      (el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 200,
    ),
  );
  const area = await scroller.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  const [cx, cy] = [area.x + area.w / 2, area.y + area.h / 2];
  const grab = (x, y) =>
    page.evaluate(
      ([px, py]) => {
        const gap = (r) => Math.max(r.top - py, py - r.bottom, 0);
        const card = [...document.querySelectorAll(".slide-ink-slide")].reduce((a, b) =>
          gap(b.getBoundingClientRect()) < gap(a.getBoundingClientRect()) ? b : a,
        );
        const r = card.getBoundingClientRect();
        return { slide: card.dataset.slide, u: (px - r.x) / r.width, v: (py - r.y) / r.height };
      },
      [x, y],
    );
  const locate = (point) =>
    page.evaluate((p) => {
      const r = document.querySelector(`.slide-ink-slide[data-slide="${p.slide}"]`).getBoundingClientRect();
      return { x: r.x + p.u * r.width, y: r.y + p.v * r.height, w: r.width };
    }, point);
  const gesture = async ({ from, to, startGap, endGap, steps = 16, point, settle = 150 }) => {
    const points = (t) => {
      const [x, y] = [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
      const half = (startGap + (endGap - startGap) * t) / 2;
      return [{ x: x - half, y, id: 1 }, { x: x + half, y, id: 2 }];
    };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(0) });
    for (let i = 1; i <= steps; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(i / steps) });
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(settle);
    const during = point ? await locate(point) : null;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(500);
    return during;
  };
  const held = async (label, options) => {
    const point = await grab(...options.from);
    const start = await locate(point);
    const during = await gesture({ ...options, point });
    const after = await locate(point);
    const off = (p) => Math.hypot(p.x - options.to[0], p.y - options.to[1]);
    check(`${label}, distance from fingers while moving`, off(during), 0, 4);
    check(`${label}, distance from fingers after lifting`, off(after), 0, 4);
    return { start, after };
  };

  await gesture({ from: [cx, cy], to: [cx, cy], startGap: 100, endGap: 220 });
  await scroller.evaluate((el) => {
    el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    el.scrollTop = el.scrollHeight / 4;
  });
  await page.waitForTimeout(500);

  const edges = await scroller.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const card = el.querySelector(".slide-ink-slide");
    const keep = [el.scrollLeft, el.scrollTop];
    el.scrollLeft = 0;
    const left = card.getBoundingClientRect().left - view.left;
    el.scrollLeft = el.scrollWidth;
    const right = view.right - card.getBoundingClientRect().right;
    [el.scrollLeft, el.scrollTop] = keep;
    return { left, right };
  });
  check("left edge can be reached when zoomed", Math.min(edges.left, 0), 0, 0.5);
  check("right edge can be reached when zoomed", Math.min(edges.right, 0), 0, 0.5);

  await held("pan up", { from: [cx, cy + 80], to: [cx, cy - 80], startGap: 140, endGap: 140 });
  await held("pan sideways", { from: [cx + 70, cy], to: [cx - 70, cy], startGap: 140, endGap: 140 });
  const steady = await held("pan with uneven fingers", { from: [cx, cy - 60], to: [cx, cy + 60], startGap: 140, endGap: 146 });
  check("uneven fingers do not change the zoom", steady.after.w / steady.start.w, 1, 0.001);
  const zoomed = await held("pan and zoom together", { from: [cx - 50, cy + 60], to: [cx + 50, cy - 60], startGap: 140, endGap: 200 });
  check("pan and zoom together changes the zoom", zoomed.after.w / zoomed.start.w, 200 / 152, 0.12);

  const flick = await grab(cx, cy + 80);
  await gesture({ from: [cx, cy + 80], to: [cx, cy - 80], startGap: 140, endGap: 140, steps: 8, settle: 0 });
  await page.waitForTimeout(900);
  const rest = await locate(flick);
  console.log(`glide after a quick flick: ${(cy - 80 - rest.y).toFixed(0)} px`);
  check("a quick flick keeps gliding", Math.min(cy - 80 - rest.y, 400), 400, 370);

  if (failures.length > 0) {
    console.error(`${failures.length} checks failed`);
    process.exitCode = 1;
  }
});
