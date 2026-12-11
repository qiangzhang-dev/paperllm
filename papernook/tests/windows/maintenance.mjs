import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const source = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(import.meta.url);
const { snapshot, restore } = require(path.join(source, "maintain.cjs"));
const { maintenanceGuard } = require(
  path.join(source, "lib/papernook-native.cjs"),
);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperdesk-maintenance-"));
const data = path.join(root, "library");
fs.mkdirSync(path.join(data, "papernook"), { recursive: true });
const entry = path.join(data, "example.txt");
fs.writeFileSync(entry, "version one");
fs.writeFileSync(path.join(data, "papernook", "index.db"), "rebuildable cache");
const git = (dir, ...args) =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
try {
  const copy = await snapshot(data);
  assert.equal(
    fs.existsSync(path.join(copy, "files", "papernook", "index.db")),
    false,
  );
  fs.writeFileSync(entry, "version two");
  const previous = await restore(data, copy);
  assert.equal(fs.readFileSync(entry, "utf8"), "version one");
  assert.equal(
    fs.readFileSync(path.join(previous, "example.txt"), "utf8"),
    "version two",
  );
  fs.writeFileSync(path.join(copy, "files", "example.txt"), "corruption");
  await assert.rejects(restore(data, copy), /SHA-256/);
  assert.equal(fs.readFileSync(entry, "utf8"), "version one");
  const release = maintenanceGuard(data, true);
  try {
    assert.throws(() => maintenanceGuard(data, false));
  } finally {
    release();
  }
  const repo = path.join(root, "program");
  fs.mkdirSync(repo);
  for (const file of [
    "launch.cjs",
    "server.cjs",
    "maintain.cjs",
    "public/paper-title.mjs",
    "lib",
    "papernook/scripts/windows/bin/x64/paperdesk.node",
  ]) {
    const dest = path.join(repo, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(source, file), dest, { recursive: true });
  }
  git(repo, "init", "-b", "main");
  const initialBackup = execFileSync(
    process.execPath,
    [path.join(repo, "maintain.cjs"), "backup", "--data", data],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(initialBackup, "manifest.json"), "utf8"),
    ).revision,
    null,
  );
  fs.writeFileSync(path.join(repo, "version.txt"), "one");
  git(repo, "add", ".");
  const commit = (dir, desc) =>
    git(
      dir,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      desc,
    );
  commit(repo, "first fixture");
  const rev = git(repo, "rev-parse", "HEAD");
  const remote = path.join(root, "remote.git");
  git(root, "clone", "--bare", repo, remote);
  git(repo, "remote", "add", "origin", remote);
  const other = path.join(root, "publisher");
  git(root, "clone", remote, other);
  fs.writeFileSync(path.join(other, "version.txt"), "two");
  git(other, "add", "version.txt");
  commit(other, "second fixture");
  git(other, "push", "origin", "main");
  const cmd = (...args) =>
    execFileSync(
      process.execPath,
      [path.join(repo, "maintain.cjs"), ...args, "--data", data],
      { cwd: repo, encoding: "utf8", windowsHide: true },
    );
  assert.ok(cmd("check").includes(git(other, "rev-parse", "HEAD")));
  const saved = cmd("backup").trim();
  cmd("update");
  assert.equal(fs.readFileSync(path.join(repo, "version.txt"), "utf8"), "two");
  fs.writeFileSync(entry, "later state");
  cmd("rollback", "--snapshot", saved);
  assert.equal(git(repo, "rev-parse", "HEAD"), rev);
  assert.equal(fs.readFileSync(entry, "utf8"), "version one");
  console.log(
    "Native backup, integrity rejection, restore, local Git update and revision rollback passed.",
  );
} finally {
  if (
    path.dirname(root) === path.resolve(os.tmpdir()) &&
    path.basename(root).startsWith("paperdesk-maintenance-")
  )
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
