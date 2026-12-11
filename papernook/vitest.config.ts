import { configDefaults, defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Linux installer, Compose lifecycle and credential-sync sidecar jobs have
    // their own POSIX suite. Windows exercises its real supervisor and Git
    // maintenance commands in tests/windows instead.
    exclude: [
      ...configDefaults.exclude,
      ...(process.platform === "win32"
        ? [
            "tests/scripts/start-stack.test.ts",
            "tests/scripts/papernook-cli.test.ts",
            "tests/lib/install/install-env.test.ts",
            "tests/lib/agent/credential-sync-script.test.ts",
          ]
        : []),
    ],
    maxWorkers: 4,
    testTimeout: process.platform === "win32" ? 120000 : 5000,
    hookTimeout: process.platform === "win32" ? 30000 : 10000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
