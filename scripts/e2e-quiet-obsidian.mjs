import { execFile, spawn } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const OBSIDIAN_BIN = "/Applications/Obsidian.app/Contents/MacOS/Obsidian";
const INSTALLED_DATA = resolve(homedir(), "Library/Application Support/obsidian");

const NEVER_ACTIVATE = `(() => {
  const { app, BrowserWindow } = require("electron");
  BrowserWindow.prototype.show = function () { this.showInactive(); };
  BrowserWindow.prototype.focus = function () {};
  BrowserWindow.prototype.moveTop = function () {};
  app.focus = () => {};
  app.on("web-contents-created", (_event, contents) => {
    const setHandler = contents.setWindowOpenHandler.bind(contents);
    contents.setWindowOpenHandler = (handler) =>
      setHandler((details) => {
        const response = handler(details);
        if (response.action !== "allow") return response;
        const options = { ...response.overrideBrowserWindowOptions, show: false };
        return { ...response, overrideBrowserWindowOptions: options };
      });
    contents.on("did-create-window", (window) => window.showInactive());
  });
})();
`;

export function readAsar(archive) {
  const headerPickleSize = archive.readUInt32LE(4);
  const headerLength = archive.readUInt32LE(12);
  return {
    header: JSON.parse(archive.toString("utf8", 16, 16 + headerLength)),
    data: archive.subarray(8 + headerPickleSize),
  };
}

export function writeAsar(header, data) {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const paddedLength = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16 + paddedLength);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedLength + 8, 4);
  prefix.writeUInt32LE(paddedLength + 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  return Buffer.concat([prefix, data]);
}

export function makeQuiet(archive) {
  const { header, data } = readAsar(archive);
  const main = header.files["main.js"];
  const start = Number(main.offset);
  const source = data.subarray(start, start + main.size);
  const patched = Buffer.concat([Buffer.from(NEVER_ACTIVATE, "utf8"), source]);
  header.files["main.js"] = { size: patched.length, offset: String(data.length) };
  return writeAsar(header, Buffer.concat([data, patched]));
}

export async function installQuietObsidian(userDataDir) {
  const newest = (await readdir(INSTALLED_DATA))
    .filter((name) => /^obsidian-\d+\.\d+\.\d+\.asar$/.test(name))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .at(-1);
  if (!newest) {
    throw new Error(
      `No Obsidian package in ${INSTALLED_DATA}. Without it the test window would take keyboard focus.`,
    );
  }
  const archive = await readFile(resolve(INSTALLED_DATA, newest));
  await writeFile(resolve(userDataDir, newest), makeQuiet(archive));
}

export function startObsidian(userDataDir, args) {
  return spawn(OBSIDIAN_BIN, [`--user-data-dir=${userDataDir}`, ...args], { stdio: "ignore" });
}

export function watchFocus(child) {
  let stopped = false;
  let heldSamples = 0;
  const startedAt = Date.now();
  const loop = async () => {
    while (!stopped) {
      const taken = await isFrontmost(child.pid).catch(() => false);
      heldSamples = taken ? heldSamples + 1 : 0;
      if (taken) console.error(`The test window had keyboard focus ${Date.now() - startedAt} ms after launch`);
      if (heldSamples === 2) {
        console.error(`Stopped the test because pid ${child.pid} held keyboard focus`);
        process.exitCode = 1;
        child.kill("SIGKILL");
        return;
      }
      await new Promise((done) => setTimeout(done, 100).unref());
    }
  };
  void loop();
  return () => {
    stopped = true;
  };
}

async function isFrontmost(pid) {
  const { stdout: front } = await run("lsappinfo", ["front"]);
  const { stdout: info } = await run("lsappinfo", ["info", "-only", "pid", front.trim()]);
  return Number(info.match(/=(\d+)/)?.[1]) === pid;
}
