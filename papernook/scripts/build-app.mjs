import { execFileSync } from "node:child_process";
if (process.platform === "win32") {
  await import("./windows/build-app.mjs");
} else {
  for (const script of [
    "scripts/conversations/build.mjs",
    "scripts/sharing/build.mjs",
    "scripts/build-offline.mjs",
    "node_modules/next/dist/bin/next",
    "scripts/sidedoor/build-access.mjs",
    "scripts/prepare-runtime.mjs",
    "scripts/assert-standalone-safe.mjs",
  ]) {
    execFileSync(
      process.execPath,
      script === "node_modules/next/dist/bin/next"
        ? [script, "build"]
        : [script],
      { stdio: "inherit" },
    );
  }
}
