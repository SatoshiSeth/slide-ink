import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { closeDecks } from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

const PROFILE = process.argv.includes("--profile");
const OUT_DIR = resolve(".test-vault", "perf");
const median = (list) => list.slice().sort((a, b) => a - b)[Math.floor(list.length / 2)];
const round = (value) => Math.round(value * 10) / 10;

withSession(
  "perf",
  async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    const heapMb = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      await cdp.send("HeapProfiler.collectGarbage");
      return (await cdp.send("Runtime.getHeapUsage")).usedSize / 1048576;
    };
    const profiled = async (name, work) => {
      if (!PROFILE) return work();
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
      await cdp.send("Profiler.start");
      const value = await work();
      const { profile } = await cdp.send("Profiler.stop");
      await writeFile(resolve(OUT_DIR, `${name}.cpuprofile`), JSON.stringify(profile));
      return value;
    };
    const measureMedian = async (name, fn) => round(median(await profiled(name, () => page.evaluate(fn))));

    const result = {
      mainJsKb: round((await readFile(resolve("dist/slide-ink/main.js"))).length / 1024),
      startupMs: await measureMedian("startup", async () => {
        const times = [];
        for (let i = 0; i < 9; i++) {
          await window.app.plugins.disablePlugin("slide-ink");
          const from = performance.now();
          await window.app.plugins.enablePlugin("slide-ink");
          times.push(performance.now() - from);
        }
        return times;
      }),
    };

    await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      await plugin.openFileInSlideInk(window.app.vault.getAbstractFileByPath("Deck60.pdf"), false);
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      let seed = 7;
      const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let slide = 1; slide <= 60; slide++) {
        const { width, height } = view.slideInks.get(slide).size;
        const strokes = Array.from({ length: 60 }, (_, index) => {
          let [x, y] = [next() * width, next() * height];
          const points = [];
          for (let p = 0; p < 60; p++) {
            x = Math.min(width, Math.max(0, x + (next() - 0.4) * 5));
            y = Math.min(height, Math.max(0, y + (next() - 0.5) * 5));
            points.push(Math.round(x * 100) / 100, Math.round(y * 100) / 100, 0.5, p * 8);
          }
          return {
            id: `${String(slide).padStart(3, "0")}-${String(index).padStart(4, "0")}`,
            tool: index % 9 === 0 ? "highlighter" : "pen",
            color: "#1d4ed8",
            width: index % 9 === 0 ? 16 : 2.4,
            pressure: true,
            points,
          };
        });
        await plugin.storage.saveSlideInk(view.getDeckId(), "Deck60.pdf", { ...view.slideInks.get(slide), strokes });
      }
      view.leaf.detach();
      await plugin.pdfInkCoordinator.drain();
    });

    const openOnce = () =>
      page.evaluate(async () => {
        const plugin = window.app.plugins.plugins["slide-ink"];
        const from = performance.now();
        await plugin.openFileInSlideInk(window.app.vault.getAbstractFileByPath("Deck60.pdf"), false);
        const shown = () => {
          const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0]?.view;
          return view && [...view.mounted.values()].some((entry) => entry.renderedScale > 0);
        };
        while (!shown()) await new Promise((done) => setTimeout(done, 2));
        const took = performance.now() - from;
        await new Promise((done) => setTimeout(done, 300));
        return took;
      });
    const closeDeck = () => closeDecks(page, { drain: true, waitMs: 200 });

    const heapClosed = await heapMb();
    const opens = await profiled("open", async () => {
      const times = [];
      for (let i = 0; i < 7; i++) {
        times.push(await openOnce());
        if (i < 6) await closeDeck();
      }
      return times;
    });
    result.openDeckMs = round(median(opens));
    result.openFirstMs = round(opens[0]);
    result.heapOpenMb = round((await heapMb()) - heapClosed);

    const scroll = await profiled("scroll", () =>
      page.evaluate(async () => {
        const scroller = document.querySelector(".slide-ink-scroller");
        const frames = [];
        let last = await new Promise(requestAnimationFrame);
        const max = scroller.scrollHeight - scroller.clientHeight;
        for (let i = 0; i <= 300; i++) {
          scroller.scrollTop = (max * i) / 300;
          const now = await new Promise(requestAnimationFrame);
          frames.push(now - last);
          last = now;
        }
        return frames.sort((a, b) => a - b);
      }),
    );
    result.scrollFrameP95Ms = round(scroll[Math.floor(scroll.length * 0.95)]);
    result.scrollFrameMaxMs = round(scroll.at(-1));
    result.scrollSlowFrames = scroll.filter((ms) => ms > 25).length;

    result.syncPdfMs = await measureMedian("sync", async () => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      const times = [];
      for (let i = 0; i < 5; i++) {
        const ink = view.slideInks.get(1);
        view.handleSurfaceChange(1, { added: [{ ...ink.strokes[0], id: `zz-${i}` }], removed: [] });
        await view.flushPendingSaves();
        const from = performance.now();
        await view.triggerPdfInkSync("manual");
        times.push(performance.now() - from);
        await plugin.pdfInkCoordinator.drain();
      }
      return times;
    });

    result.insertSlideMs = await measureMedian("insert", async () => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      const times = [];
      for (let i = 0; i < 5; i++) {
        const from = performance.now();
        await view.insertSlide(3);
        times.push(performance.now() - from);
      }
      return times;
    });

    for (let i = 0; i < 6; i++) {
      await closeDeck();
      await openOnce();
    }
    await closeDeck();
    result.heapKeptAfterCloseMb = round((await heapMb()) - heapClosed);
    console.log(JSON.stringify(result));
    await writeFile(resolve(OUT_DIR, "result.json"), JSON.stringify(result, null, 2));
  },
  { shotDir: OUT_DIR },
);
