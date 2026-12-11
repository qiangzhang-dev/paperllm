import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
const root = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(import.meta.url);
const launcher = require(path.join(root, "launch.cjs")),
  native = require(path.join(root, "lib/papernook-native.cjs"));
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "paperdesk-first-run-"));
const scope = launcher.resolveOptions({
  data: path.join(fixture, "library"),
  port: 0,
});
const probe = net.createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const davPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const env = {
  ...process.env,
  PAPERDESK_WEBDAV_PORT: String(davPort),
  NEXT_TELEMETRY_DISABLED: "1",
  CODEX_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
};
for (const key of Object.keys(env))
  if (
    /(?:API_KEY|AUTH_TOKEN|SSH_HOST|PAPERNOOK_URL|PAPERNOOK_WEBDAV_URL|SESSION_SECRET)$/i.test(
      key,
    )
  )
    delete env[key];
const cmd = (...args) =>
  execFileSync(
    process.execPath,
    [
      path.join(root, "launch.cjs"),
      "--data",
      scope.dataDir,
      "--port",
      "0",
      "--no-browser",
      ...args,
    ],
    {
      env,
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
let browser;
try {
  cmd();
  const first = (await launcher.readRuntime(scope)).value;
  assert.equal(first.engine, "papernook");
  const origin = "http://127.0.0.1:" + first.port;
  assert.equal((await fetch(origin + "/api/v1/health")).status, 200);
  assert.equal(
    (await fetch("http://127.0.0.1:" + davPort + "/", { method: "PROPFIND" }))
      .status,
    401,
  );
  cmd();
  assert.equal((await launcher.readRuntime(scope)).value.pid, first.pid);
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  await page.goto(native.localBrowserUrl(scope, first.port));
  await page.locator('input[name="name"]').fill("Fixture");
  await page
    .locator('input[name="password"]')
    .fill(randomBytes(24).toString("hex"));
  const claimed = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/v1/access/claim" &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "创建文献库" }).click();
  assert.equal((await claimed).status(), 200);
  const profile = await page.request.post(
    origin + "/api/v1/access/select-profile",
    { headers: { Origin: origin }, data: { id: "fixture" } },
  );
  assert.equal(profile.status(), 200);
  assert.equal(
    (
      await page.request.post(origin + "/api/v1/session/wizard-done", {
        headers: { Origin: origin },
      })
    ).status(),
    200,
  );
  assert.equal(
    (await page.request.get(origin + "/api/v1/reading-list")).status(),
    200,
  );
  assert.equal(native.localBrowserUrl(scope, first.port), origin + "/");
  await browser.close();
  browser = null;
  cmd("--stop");
  assert.equal((await launcher.readRuntime(scope)).value, null);
  await assert.rejects(
    fetch("http://127.0.0.1:" + davPort + "/", {
      signal: AbortSignal.timeout(2500),
    }),
  );
  console.log(
    "Double-click entry, native HTTP and WebDAV, duplicate launch, owner form, persisted session and complete shutdown passed.",
  );
} finally {
  await browser?.close();
  if ((await launcher.readRuntime(scope)).value) cmd("--stop");
  if (
    path.dirname(fixture) === path.resolve(os.tmpdir()) &&
    path.basename(fixture).startsWith("paperdesk-first-run-")
  )
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3 });
}
