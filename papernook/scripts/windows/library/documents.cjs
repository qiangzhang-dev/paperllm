"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const {
  acquireFileLockSync,
  syncDirectory,
} = require("thesidedoor-core/storage");
const { PDFDocument, PDFName, PDFHexString } = require("pdf-lib");

const extract = promisify(execFile);
const digest = (bytes) =>
  crypto.createHash("sha256").update(bytes).digest("hex");
const topic = "paperdesk";
const json = (file, value) =>
  fs.writeFileSync(file, JSON.stringify(value) + "\n", { flag: "wx" });
const cleanUrl = (value) => {
  try {
    const u = new URL(value);
    return ["http:", "https:"].includes(u.protocol) ? u.href : "";
  } catch {
    return "";
  }
};

async function textPdf(text, filename) {
  const { chromium } = require("playwright");
  let browser;
  for (const channel of ["msedge", "chrome"]) {
    try {
      browser = await chromium.launch({
        channel,
        headless: true,
        chromiumSandbox: true,
      });
      break;
    } catch (error) {
      if (channel === "chrome")
        throw new Error(
          "文本排版需要本机安装的 Microsoft Edge 或 Google Chrome。",
          { cause: error },
        );
    }
  }
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent(
      '<!doctype html><meta charset="utf-8"><style>@page{size:A4;margin:16mm}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:11pt/1.45 "Microsoft YaHei",Arial,sans-serif}pre+pre{break-before:page}</style><main></main>',
    );
    await page.evaluate(
      ({ source, name }) => {
        document.title = name;
        const root = document.querySelector("main");
        for (const part of source.split("\f")) {
          const section = document.createElement("pre");
          section.textContent = part;
          root.append(section);
        }
      },
      { source: text, name: filename },
    );
    return await page.pdf({
      preferCSSPageSize: true,
      tagged: true,
      timeout: 120000,
    });
  } finally {
    await browser.close();
  }
}

function pdfPoint(page, x, y) {
  const box = page.getCropBox();
  const turns = ((page.getRotation().angle % 360) + 360) % 360;
  const [u, v] =
    turns === 90
      ? [y, x]
      : turns === 180
        ? [1 - x, y]
        : turns === 270
          ? [1 - y, 1 - x]
          : [x, 1 - y];
  return [box.x + u * box.width, box.y + v * box.height];
}

async function annotate(pdfBytes, annotations) {
  if (!annotations?.length) return pdfBytes;
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  for (const note of annotations) {
    if (
      !Number.isInteger(note.page) ||
      note.page < 1 ||
      note.page > doc.getPageCount()
    )
      continue;
    const page = doc.getPage(note.page - 1);
    const rects = (note.rects || []).filter(
      (r) =>
        r && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0,
    );
    const quads = rects.flatMap((r) => [
      pdfPoint(page, r.x, r.y),
      pdfPoint(page, r.x + r.w, r.y),
      pdfPoint(page, r.x, r.y + r.h),
      pdfPoint(page, r.x + r.w, r.y + r.h),
    ]);
    const bounds = quads.length
      ? quads
      : [pdfPoint(page, 0.02, 0.02), pdfPoint(page, 0.045, 0.045)];
    const xs = bounds.map((p) => p[0]),
      ys = bounds.map((p) => p[1]);
    const hex = /^#[0-9a-f]{6}$/i.test(note.color)
      ? note.color.slice(1)
      : "ffdf66";
    const ref = doc.context.register(
      doc.context.obj({
        Type: "Annot",
        Subtype: quads.length ? "Highlight" : "Text",
        P: page.ref,
        F: 4,
        Rect: [
          Math.min(...xs),
          Math.min(...ys),
          Math.max(...xs),
          Math.max(...ys),
        ],
        ...(quads.length
          ? { QuadPoints: quads.flat() }
          : { Name: PDFName.of("Comment") }),
        C: [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255),
        Contents: PDFHexString.fromText(
          [note.quote, note.note].filter(Boolean).join("\n\n"),
        ),
        NM: PDFHexString.fromText(String(note.id)),
        T: PDFHexString.fromText("PaperDesk"),
      }),
    );
    page.node.addAnnot(ref);
  }
  return Buffer.from(await doc.save());
}

function companionFor(root, slug) {
  const library = path.join(root, "library");
  if (!fs.existsSync(library)) return null;
  for (const entry of fs.readdirSync(library, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.name === "_inbox" ||
      !/^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.name)
    )
      continue;
    const dir = path.join(library, entry.name, slug),
      metaFile = path.join(dir, "meta.json");
    if (fs.existsSync(metaFile))
      return {
        dir,
        topic: entry.name,
        meta: JSON.parse(fs.readFileSync(metaFile, "utf8")),
      };
  }
  return null;
}

async function storeDocument({
  root,
  username,
  filename,
  bytes,
  isText,
  legacy,
  sourceUrl,
  sourceTitle,
  authorize = () => true,
}) {
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(username))
    throw Error("无效的文献库用户。");
  filename = path.win32
    .basename(filename)
    .replace(/[\u0000-\u001f]/g, "")
    .slice(0, 240);
  const hash = digest(bytes);
  const slug = (
    legacy ? "pd-" + digest(String(legacy.paper.id)) : "file-" + hash
  ).slice(0, 40);
  const sourceKey = legacy ? "legacy:" + legacy.paper.id : "sha256:" + hash;
  const migrationDir = path.join(root, "paperdesk-migrations");
  const receipt = path.join(migrationDir, slug + ".json");
  if (legacy && fs.existsSync(receipt)) return { slug, topic, reused: true };
  const tempRoot = path.join(root, "paperdesk-staging");
  fs.mkdirSync(tempRoot, { recursive: true });
  const stage = fs.mkdtempSync(path.join(tempRoot, "import-"));
  try {
    const stagedPdf = path.join(stage, "paper.pdf");
    let text, title, pdf;
    if (isText) {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!text.trim() || /[\u0000-\u0008\u000e-\u001f\u007f]/.test(text))
        throw Error("请选择有正文的 UTF-8 文本。");
      fs.writeFileSync(path.join(stage, "original.txt"), bytes);
      title = text
        .split(/\r?\n/)
        .map((t) => t.replace(/^#+\s*/, "").trim())
        .find(Boolean)
        ?.slice(0, 250);
      pdf = await textPdf(text, filename);
    } else {
      if (!Buffer.from(bytes.subarray(0, 1024)).includes("%PDF-"))
        throw Error("文件缺少 PDF 文件头。");
      pdf = bytes;
    }
    fs.writeFileSync(stagedPdf, await annotate(pdf, legacy?.annotations));
    if (!isText) {
      const tool = path.join(__dirname, "..", "pdf-text.mjs");
      const result = await extract(
        process.execPath,
        ["--max-old-space-size=384", tool, stagedPdf, String(8 * 1024 * 1024)],
        {
          windowsHide: true,
          encoding: "utf8",
          timeout: 65000,
          maxBuffer: 9 * 1024 * 1024,
        },
      ).catch(() => null);
      text =
        result?.stdout.trim() ||
        (legacy?.pages || []).map((p) => p.text).join("\f");
    }
    fs.writeFileSync(path.join(stage, "text.txt"), text || "");
    const prior = legacy?.paper,
      date = prior?.createdAt || new Date().toISOString();
    json(path.join(stage, "meta.json"), {
      title:
        prior?.title ||
        sourceTitle ||
        title ||
        filename.replace(/\.[^.]+$/, ""),
      authors: [],
      year: null,
      venue: null,
      arxivId: null,
      bibtex: null,
      tags: prior?.tags || [],
      related: [],
      sourceUrl: cleanUrl(prior?.sourceUrl || sourceUrl),
      addedAt: date,
      addedBy: username,
      paperdeskSource: sourceKey,
      originalFilename: filename,
      ...(isText ? { originalText: true } : {}),
    });
    if (legacy) {
      const pos = path.join(stage, "positions");
      fs.mkdirSync(pos);
      json(path.join(pos, username + ".json"), {
        page: Math.max(1, prior.lastPage || 1),
        scale: 1,
        updatedAt: Date.parse(prior.updatedAt || date) || 0,
        viewport: 0,
      });
      const messages = (legacy.messages || []).filter(
        (m) =>
          m &&
          ["user", "assistant"].includes(m.role) &&
          typeof m.content === "string",
      );
      if (messages.length) {
        const chats = path.join(stage, "chats", username),
          id = digest(sourceKey).slice(0, 16);
        fs.mkdirSync(chats, { recursive: true });
        const records = [
          {
            id,
            username,
            title: "PaperDesk 历史对话",
            titleSource: "manual",
            createdAt: messages[0].createdAt || date,
          },
          ...messages.map((m) => ({ ...m, at: m.createdAt || date })),
        ];
        fs.writeFileSync(
          path.join(chats, id + ".jsonl"),
          records.map((r) => JSON.stringify(r)).join("\n") + "\n",
        );
      }
    }
    const catalog = acquireFileLockSync(
      path.join(root, "locks", "paper-catalog.guard"),
      "shared",
    );
    try {
      const release = acquireFileLockSync(
        path.join(root, "locks", "papers", slug + ".guard"),
      );
      try {
        if (!authorize()) throw Error("当前用户已退出文献库。");
        const existing = companionFor(root, slug);
        if (existing && existing.meta.paperdeskSource !== sourceKey)
          throw Error("已有同名文献，请保留两份后重试。");
        const targetTopic = existing?.topic || topic;
        const dir = path.join(root, "library", targetTopic, slug);
        const destination = path.join(
          root,
          "papers",
          targetTopic,
          slug + ".pdf",
        );
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        if (!existing) {
          if (fs.existsSync(destination))
            throw Error("目标 PDF 已存在，请先核实文献归属。");
          fs.renameSync(stage, dir);
          syncDirectory(path.dirname(dir));
        }
        if (!fs.existsSync(destination)) {
          fs.renameSync(path.join(dir, "paper.pdf"), destination);
          syncDirectory(path.dirname(destination));
        }
        if (legacy && !fs.existsSync(receipt)) {
          fs.mkdirSync(migrationDir, { recursive: true });
          const tempReceipt = receipt + "." + crypto.randomUUID();
          json(tempReceipt, { source: sourceKey, slug, topic: targetTopic });
          fs.renameSync(tempReceipt, receipt);
        }
        return { slug, topic: targetTopic, reused: !!existing };
      } finally {
        release();
      }
    } finally {
      catalog();
    }
  } finally {
    if (
      path.dirname(stage) === tempRoot &&
      path.basename(stage).startsWith("import-")
    )
      fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function migrateLegacy(root, data, username, authorize) {
  if (!fs.existsSync(path.join(data, "papers"))) return 0;
  const { createStore } = require("../../../../lib/store.cjs");
  const old = createStore({ dataDir: data });
  let count = 0;
  for (const paper of await old.listPapers()) {
    const receipt = path.join(
      root,
      "paperdesk-migrations",
      ("pd-" + digest(String(paper.id))).slice(0, 40) + ".json",
    );
    if (fs.existsSync(receipt)) continue;
    const { annotations, messages } = await old.readPaperState(paper.id);
    const isText = paper.kind === "text";
    await storeDocument({
      root,
      username,
      filename: paper.filename,
      isText,
      authorize,
      bytes: fs.readFileSync(
        isText ? old.textFilePath(paper.id) : old.pdfPath(paper.id),
      ),
      legacy: {
        paper,
        annotations,
        messages,
        pages: await old.getTextPages(paper.id),
      },
    });
    count++;
  }
  return count;
}

async function importLink(options, url, signal) {
  const { importRemote } = require("../../../../server.cjs");
  const save = (document, isText) =>
    storeDocument({
      ...options,
      isText,
      filename: document.filename,
      bytes: document.buffer ?? Buffer.from(document.text, "utf8"),
      sourceTitle: document.sourceTitle,
      sourceUrl: document.sourceUrl,
    });
  return importRemote(
    {
      createPaper: (doc) => save(doc, false),
      createTextPaper: (doc) => save(doc, true),
    },
    url,
    { signal },
  );
}
module.exports = { storeDocument, migrateLegacy, importLink };
