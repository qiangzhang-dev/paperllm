import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const args = [
  "node_modules/vitest/vitest.mjs",
  "run",
  ...process.argv.slice(2),
];
if (process.platform !== "win32") {
  process.exitCode =
    spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1;
} else {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "paperdesk-tests-"));
  const directory = path.join(parent, "private");
  createRequire(import.meta.url)("thesidedoor-flock").ensurePrivateRoot(
    directory,
  );
  try {
    const env = {
      SystemRoot: process.env.SystemRoot,
      COMSPEC: process.env.COMSPEC,
      PATH: [
        path.dirname(process.execPath),
        path.join(process.env.SystemRoot, "System32"),
        path.join(process.env.SystemRoot, "System32", "OpenSSH"),
        path.join(
          process.env.ProgramFiles || "C:\\Program Files",
          "Git",
          "cmd",
        ),
        path.join(
          process.env.ProgramFiles || "C:\\Program Files",
          "Git",
          "bin",
        ),
      ].join(path.delimiter),
      PATHEXT: process.env.PATHEXT,
      USERPROFILE: directory,
      HOME: directory,
      APPDATA: directory,
      LOCALAPPDATA: directory,
      TEMP: directory,
      TMP: directory,
      NEXT_TELEMETRY_DISABLED: "1",
      NODE_ENV: "test",
    };
    const result = spawnSync(process.execPath, args, {
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (
      path.dirname(parent) === path.resolve(os.tmpdir()) &&
      path.basename(parent).startsWith("paperdesk-tests-")
    )
      fs.rmSync(parent, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 250,
      });
  }
}
