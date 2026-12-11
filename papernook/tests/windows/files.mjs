import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { PDFDocument, PDFName, degrees } from "pdf-lib";

const require = createRequire(import.meta.url);
const { createStore } = require("../../../lib/store.cjs");
const {
  storeDocument,
  migrateLegacy,
} = require("../../scripts/windows/library/documents.cjs");
const webdav = require("../../scripts/windows/webdav.cjs");
const outer = fs.mkdtempSync(path.join(os.tmpdir(), "paperdesk-files-"));
const native = path.join(outer, "native");
require("thesidedoor-flock").ensurePrivateRoot(native);
let dav;
try {
  const old = createStore({ dataDir: path.join(outer, "classic") });
  const source = await PDFDocument.create();
  source.addPage().drawText("Local research text");
  source.addPage().setRotation(degrees(90));
  const bytes = Buffer.from(await source.save());
  const paper = await old.createPaper({
    filename: "Local.pdf",
    title: "Local research",
    tags: ["研究"],
    buffer: bytes,
  });
  await old.updatePaper(paper.id, { lastPage: 2, pageCount: 2 });
  await old.addAnnotation(paper.id, {
    page: 2,
    rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.04 }],
    note: "旋转页批注",
  });
  await old.appendMessages(paper.id, [
    { role: "user", content: "What page?" },
    { role: "assistant", content: "Page 2." },
  ]);
  assert.equal(await migrateLegacy(native, old.dataDir, "reader"), 1);
  assert.equal(await migrateLegacy(native, old.dataDir, "reader"), 0);
  assert.deepEqual(fs.readFileSync(old.pdfPath(paper.id)), bytes);
  const [slug] = fs.readdirSync(path.join(native, "library", "paperdesk"));
  const companion = path.join(native, "library", "paperdesk", slug);
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(companion, "positions", "reader.json")),
    ).page,
    2,
  );
  assert.ok(
    fs
      .readFileSync(path.join(companion, "text.txt"), "utf8")
      .includes("Local research text"),
  );
  const chats = path.join(companion, "chats", "reader");
  assert.ok(
    fs
      .readFileSync(path.join(chats, fs.readdirSync(chats)[0]), "utf8")
      .includes("Page 2."),
  );
  const copied = await PDFDocument.load(
    fs.readFileSync(path.join(native, "papers", "paperdesk", slug + ".pdf")),
  );
  const mark = copied.context.lookup(copied.getPage(1).node.Annots().get(0));
  assert.equal(mark.lookup(PDFName.of("Contents")).decodeText(), "旋转页批注");
  assert.equal(mark.lookup(PDFName.of("QuadPoints")).size(), 8);
  const plain = Buffer.from("# 研究笔记\n公式与检索\nsearchable original");
  const input = {
    root: native,
    username: "reader",
    filename: "研究笔记.md",
    bytes: plain,
    isText: true,
  };
  const text = await storeDocument(input);
  assert.equal((await storeDocument(input)).reused, true);
  const textDir = path.join(native, "library", text.topic, text.slug);
  assert.deepEqual(fs.readFileSync(path.join(textDir, "original.txt")), plain);
  const textPdf = path.join(native, "papers", text.topic, text.slug + ".pdf");
  const { execFileSync } = require("node:child_process");
  const decoded = execFileSync(
    process.execPath,
    ["scripts/windows/pdf-text.mjs", textPdf, "50000"],
    { encoding: "utf8" },
  );
  assert.match(decoded, /研究笔记/);
  dav = await webdav.start(native, 0);
  const authorization =
    "Basic " + Buffer.from(dav.user + ":" + dav.password).toString("base64");
  const request = (route, method = "GET", body) =>
    fetch(dav.localUrl + route, {
      method,
      headers: { authorization, Depth: "1" },
      body,
    });
  assert.equal((await fetch(dav.localUrl + "/")).status, 401);
  const listing = await request("/", "PROPFIND");
  assert.equal(listing.status, 207);
  const xml = await listing.text();
  assert.match(xml, /paperdesk/);
  assert.doesNotMatch(xml, /identity\.json|library\/|chats\/|webdav-access/);
  assert.equal((await request("/paperdesk/" + slug + ".pdf")).status, 200);
  assert.ok((await request("/paperdesk/test-copy.pdf", "PUT", bytes)).ok);
  assert.deepEqual(
    Buffer.from(
      await (await request("/paperdesk/test-copy.pdf")).arrayBuffer(),
    ),
    bytes,
  );
  console.log(
    "Legacy PDF, portable annotation, reading position, personal chat, searchable Chinese Markdown, duplicate import and authenticated WebDAV round-trip verified.",
  );
} finally {
  await dav?.close();
  if (
    path.dirname(outer) === path.resolve(os.tmpdir()) &&
    path.basename(outer).startsWith("paperdesk-files-")
  )
    fs.rmSync(outer, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
}
