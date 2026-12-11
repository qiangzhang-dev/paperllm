import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import webdav from "./webdav.cjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
process.chdir(root);
let scratch;
if (!process.env.PAPERNOOK_DATA_DIR) {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "paperdesk-build-"));
  process.env.PAPERNOOK_DATA_DIR = path.join(scratch, "library");
  createRequire(import.meta.url)(
    "./bin/" + process.arch + "/paperdesk.node",
  ).ensurePrivateRoot(process.env.PAPERNOOK_DATA_DIR);
  process.on("exit", () => {
    if (
      path.dirname(scratch) === path.resolve(os.tmpdir()) &&
      path.basename(scratch).startsWith("paperdesk-build-")
    )
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  });
}
webdav.install();
for (const script of [
  "windows/prepare",
  "patch-tldraw-font-manager",
  "vendor-three",
  "conversations/build",
  "sharing/build",
  "build-offline",
  "extension/build-chrome",
])
  execFileSync(process.execPath, ["scripts/" + script + ".mjs"], {
    stdio: "inherit",
    windowsHide: true,
  });

const assets = path.resolve("public/paperdesk");
fs.mkdirSync(assets, { recursive: true });
fs.copyFileSync(
  "scripts/windows/reader-tools.mjs",
  path.join(assets, "reader-tools.mjs"),
);
for (const name of [
  "figure-capture.mjs",
  "formula-detection.mjs",
  "formula-worker.mjs",
  "vendor/onnxruntime",
]) {
  fs.cpSync(path.resolve("../public", name), path.join(assets, name), {
    recursive: true,
  });
}
execFileSync(
  process.execPath,
  ["--max-old-space-size=6144", "node_modules/next/dist/bin/next", "build"],
  {
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  },
);
await build({
  entryPoints: ["scripts/sidedoor/access.ts"],
  outfile: "build/windows-access.cjs",
  platform: "node",
  target: "node22",
  bundle: true,
  packages: "external",
  format: "cjs",
});
