import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const server = base.webServer;
if (Array.isArray(server)) {
  throw new Error("Expected one browser fixture server");
}

export default defineConfig({
  ...base,
  testDir: "./tests/e2e",
  testMatch: "**/passkey.integration.ts",
  projects: [
    {
      name: "chromium",
      use: process.platform === "win32" ? { channel: "chrome" } : {},
    },
  ],
  use: { ...base.use, baseURL: "http://localhost:3107" },
  ...(server
    ? {
        webServer: {
          ...server,
          command: "node tests/e2e/support/server.mjs",
          env: { ...server.env, PAPERNOOK_URL: "http://localhost:3107" },
        },
      }
    : {}),
});
