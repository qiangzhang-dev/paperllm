// Run from papernook/ after a production build. This tests the native server
// with a disposable library and an uncredentialed environment.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { PDFDocument } from "pdf-lib";
import { chromium } from "playwright";

const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperdesk-native-"));
const library = path.join(root, "library");
require("thesidedoor-flock").ensurePrivateRoot(library);
const topic = "methods";
const slug = "reference-test";
const paper = "/api/v1/papers/" + topic + "/" + slug;
const companion = path.join(library, "library", topic, slug);
fs.mkdirSync(companion, { recursive: true });
fs.mkdirSync(path.join(library, "papers", topic), { recursive: true });
fs.writeFileSync(
  path.join(companion, "meta.json"),
  JSON.stringify({
    title: "Native reader test",
    authors: ["Test Author"],
    year: 2026,
    tags: ["methods"],
    related: [],
    venue: null,
    arxivId: null,
    bibtex: null,
    addedAt: new Date().toISOString(),
    addedBy: "test-owner",
  }),
);
fs.writeFileSync(
  path.join(companion, "text.txt"),
  "retrieval finds two retrieval matches",
);
const pdf = await PDFDocument.create();
pdf
  .addPage()
  .drawText("retrieval finds two retrieval matches", { x: 40, y: 700 });
pdf.addPage().drawText("References", { x: 40, y: 700 });
fs.writeFileSync(
  path.join(library, "papers", topic, slug + ".pdf"),
  await pdf.save(),
);
const sample = process.env.PAPERDESK_SAMPLE_PDF;
const legacy = path.join(root, "classic");
let cases;
if (sample) {
  cases = JSON.parse(
    fs.readFileSync(
      process.env.PAPERDESK_SAMPLE_CASES ??
        new URL("./stable-rag-anchors.json", import.meta.url),
      "utf8",
    ),
  ).paper;
  assert.equal(
    createHash("sha256").update(fs.readFileSync(sample)).digest("hex"),
    cases.pdf_sha256,
    "reference PDF identity",
  );
  const sampleCompanion = path.join(library, "library", topic, "sample");
  fs.mkdirSync(sampleCompanion, { recursive: true });
  fs.copyFileSync(
    path.join(companion, "meta.json"),
    path.join(sampleCompanion, "meta.json"),
  );
  fs.copyFileSync(sample, path.join(library, "papers", topic, "sample.pdf"));
  fs.mkdirSync(path.join(legacy, "models"), { recursive: true });
  fs.copyFileSync(
    process.env.PAPERDESK_SAMPLE_WEIGHTS ??
      path.resolve("../data/models/pix2text-mfd-1.5.onnx"),
    path.join(legacy, "models", "pix2text-mfd-1.5.onnx"),
  );
}

const probe = net.createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const origin = "http://127.0.0.1:" + port;
const env = {
  SystemRoot: process.env.SystemRoot,
  PATH: path.dirname(process.execPath),
  TEMP: os.tmpdir(),
  TMP: os.tmpdir(),
  USERPROFILE: root,
  HOME: root,
  APPDATA: root,
  LOCALAPPDATA: root,
  NODE_ENV: "production",
  PAPERNOOK_URL: origin,
  PAPERNOOK_DATA_DIR: library,
  ...(sample ? { PAPERDESK_LEGACY_DATA: legacy } : {}),
  NEXT_TELEMETRY_DISABLED: "1",
  SESSION_SECRET: randomBytes(32).toString("hex"),
};
assert.ok(
  fs.existsSync("build/windows-access.cjs"),
  "Build the native application before running production tests.",
);
function operator(operation) {
  return JSON.parse(
    execFileSync(process.execPath, ["build/windows-access.cjs", operation], {
      env,
      encoding: "utf8",
    }),
  );
}
operator("initialize");
const { code } = operator("claim");
const child = spawn(
  process.execPath,
  [
    "node_modules/next/dist/bin/next",
    "start",
    "--hostname",
    "127.0.0.1",
    "--port",
    String(port),
  ],
  { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
);
let diagnostic = "";
child.stderr.on("data", (data) => {
  diagnostic = (diagnostic + data).slice(-3000);
});
child.stdout.resume();
let browser;
try {
  let ready = false;
  for (let n = 0; n < 100 && child.exitCode === null; n++) {
    try {
      ready = (
        await fetch(origin + "/api/v1/health", {
          signal: AbortSignal.timeout(1500),
        })
      ).ok;
    } catch {}
    if (ready) break;
    await wait(200);
  }
  assert.ok(ready, "native production health");
  const auth = await fetch(origin + "/api/v1/access/claim", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      token: code,
      name: "Test Owner",
      password: randomBytes(24).toString("hex"),
      mode: "household",
    }),
  });
  assert.equal(auth.status, 200, "local operator can create first profile");
  let cookie = auth.headers.get("set-cookie").split(";")[0];
  const selected = await fetch(origin + "/api/v1/access/select-profile", {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ id: "test-owner" }),
  });
  assert.equal(selected.status, 200, "owner can select a profile");
  cookie = selected.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  async function api(route, options = {}) {
    const res = await fetch(origin + route, {
      ...options,
      headers: { Origin: origin, Cookie: cookie, ...options.headers },
    });
    assert.ok(res.ok, route + " returned " + res.status);
    return res;
  }
  await api("/api/v1/session/wizard-done", { method: "POST" });
  await api(paper + "/pdf");
  await api("/api/v1/graph");
  await api("/api/v1/reading-list");
  await api(paper + "/chats", {
    method: "POST",
    body: "{}",
    headers: { "Content-Type": "application/json" },
  });
  const session = cookie.indexOf("=");
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1000 },
  });
  await context.addCookies([
    {
      url: origin,
      name: cookie.slice(0, session),
      value: cookie.slice(session + 1),
      httpOnly: true,
    },
  ]);
  const page = await context.newPage();
  await page.goto(origin + "/paper/" + topic + "/" + slug);
  await page
    .locator(".pdfViewer .page canvas")
    .first()
    .waitFor({ timeout: 60000 });
  assert.ok(
    await page.getByRole("heading", { name: "Native reader test" }).count(),
  );
  await page.getByRole("button", { name: "Search paper", exact: true }).click();
  await page
    .getByRole("searchbox", { name: "Find in paper" })
    .fill("retrieval");
  await page.getByText("1 of 2", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Next match", exact: true }).click();
  await page.getByText("2 of 2", { exact: true }).waitFor();
  if (sample) {
    const trouble = [];
    page.on("pageerror", (e) => trouble.push(e.message.slice(0, 240)));
    page.on("console", (m) => {
      if (m.type() === "error") trouble.push(m.text().slice(0, 240));
    });
    page.on("response", (r) => {
      if (r.status() >= 400)
        trouble.push(r.status() + " " + new URL(r.url()).pathname);
    });
    await page.goto(origin + "/paper/" + topic + "/sample");
    const contains = (r, [x, y]) =>
      r.x <= x && x <= r.x + r.w && r.y <= y && y <= r.y + r.h;
    let linkCount = 0,
      falseHits = 0;
    for (let n = 1; n <= cases.citations_by_page.length; n++) {
      const selector = '.pdfViewer .page[data-page-number="' + n + '"]';
      const element = page.locator(selector);
      await element.evaluate((e) => e.scrollIntoView({ block: "start" }));
      await page.waitForFunction(
        (s) =>
          document.querySelector(s)?.dataset.paperdeskFormulas === "ready" ||
          [...document.querySelectorAll("button")].some(
            (b) => b.textContent === "重试公式定位",
          ),
        selector,
        { timeout: 120000 },
      );
      assert.equal(
        await element.getAttribute("data-paperdesk-formulas"),
        "ready",
        "page " + n + " " + trouble.join(" | "),
      );
      const hits = element.locator('button[data-kind="formula"]');
      const rects = await hits.evaluateAll((nodes) =>
        nodes.map((b) => ({
          x: parseFloat(b.style.left) / 100,
          y: parseFloat(b.style.top) / 100,
          w: parseFloat(b.style.width) / 100,
          h: parseFloat(b.style.height) / 100,
        })),
      );
      if (n === 5)
        for (const target of cases.equations) {
          const i = rects.findIndex(
            (r) =>
              target.inside.every((p) => contains(r, p)) &&
              (target.outside || []).every((p) => !contains(r, p)),
          );
          assert.ok(i >= 0, "full equation " + target.id);
          if (target.id === "inline_K") {
            await hits
              .nth(i)
              .evaluate((node) => node.scrollIntoView({ block: "center" }));
            const box = await hits.nth(i).boundingBox();
            assert.ok(box);
            await page.mouse.click(
              box.x + box.width * 0.9,
              box.y + box.height * 0.5,
            );
            const mousePreview = page.getByRole("dialog", { name: "公式预览" });
            await mousePreview.waitFor();
            await mousePreview.getByRole("button", { name: "关闭" }).click();
            await hits.nth(i).focus();
            await page.keyboard.press("Enter");
            const preview = page.getByRole("dialog", { name: "公式预览" });
            await preview.waitFor();
            assert.ok(
              (await preview.locator("img").getAttribute("src")).startsWith(
                "data:image/",
              ),
            );
            await preview.getByRole("button", { name: "关闭" }).click();
          }
        }
      if (n === 6)
        assert.ok(
          cases.dataset_line.points.every((p) =>
            rects.every((r) => !contains(r, p)),
          ),
          "citation dataset line",
        );
      if (cases.reference_pages.includes(n))
        assert.equal(rects.length, 0, "reference page " + n);
      linkCount += cases.citations_by_page[n - 1].length;
      falseHits += cases.citations_by_page[n - 1].filter((p) =>
        rects.some((r) => contains(r, p)),
      ).length;
    }
    assert.equal(falseHits, 0);
    console.log(
      "Formula regression passed across " +
        cases.citations_by_page.length +
        " pages and " +
        linkCount +
        " citation anchors.",
    );
  }
  console.log(
    "Native production server, owner sign-in, PDF canvas, chat creation, graph and reading list verified.",
  );
} catch (error) {
  console.error(diagnostic);
  throw error;
} finally {
  await browser?.close();
  const exited = new Promise((resolve) => child.once("exit", resolve));
  if (child.exitCode === null && child.kill()) await exited;
  if (
    path.dirname(root) === os.tmpdir() &&
    path.basename(root).startsWith("paperdesk-native-")
  )
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 4,
      retryDelay: 150,
    });
}
