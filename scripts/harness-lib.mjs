import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";

export const DIST_HARNESS = resolve("dist/harness");

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

export function assertHarnessBuilt() {
  if (!existsSync(join(DIST_HARNESS, "main.js"))) {
    console.error("dist/harness/main.js not found. Run npm run build first.");
    process.exit(1);
  }
}

export function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  try {
    candidates.push(chromium.executablePath());
  } catch {
    void 0;
  }
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

export function startHarnessServer({ servedFiles, pdfjsDir, injectHtml } = {}) {
  return new Promise((done, fail) => {
    const server = createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      let filePath = join(DIST_HARNESS, rel);
      if (servedFiles?.has(rel)) filePath = servedFiles.get(rel);
      else if (pdfjsDir && rel.startsWith("pdfjs/")) filePath = join(pdfjsDir, rel.slice("pdfjs/".length));
      if (!existsSync(filePath)) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      res.setHeader("Content-Type", CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream");
      if (injectHtml && rel === "index.html") {
        res.end(readFileSync(filePath, "utf8").replace("</body>", `${injectHtml}</body>`));
      } else {
        res.end(readFileSync(filePath));
      }
    });
    server.on("error", fail);
    server.listen(0, "127.0.0.1", () => {
      done({ server, url: `http://127.0.0.1:${server.address().port}/` });
    });
  });
}

export async function openHarnessPage({ viewport, servedFiles, pdfjsDir, noChromeMsg }) {
  assertHarnessBuilt();
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    console.error(noChromeMsg ?? "No Chrome or Chromium executable found. Set CHROME_PATH.");
    process.exit(1);
  }
  const { server, url } = await startHarnessServer({ servedFiles, pdfjsDir });
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(() => Boolean(window.__SLIDE_INK_HARNESS__));
  const close = async () => {
    await browser.close();
    server.close();
  };
  return { browser, page, server, url, close };
}
