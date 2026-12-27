import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { testTimeout: 30000, setupFiles: ["harness/obsidianDom.ts"] },
});
