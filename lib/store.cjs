'use strict';

// The persistence layer deliberately uses only node:fs and JSON files.  A
// paper is a small directory, which makes the data easy to back up and avoids
// pulling a database into the local desktop application.
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const titleTools = import('../public/paper-title.mjs');

const ALLOWED_ID = /^[A-Za-z0-9_-]{8,96}$/;
const MAX_SOURCE_URL = 8192;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function assertId(id) {
  if (typeof id !== 'string' || !ALLOWED_ID.test(id)) throw httpError(400, 'Invalid paper id');
  return id;
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function now() { return new Date().toISOString(); }

function defaultTitle(filename) {
  const base = String(filename || 'Untitled paper').replace(/\\/g, '/').split('/').pop();
  return base.replace(/\.(?:pdf|txt|md|markdown)$/i, '') || 'Untitled paper';
}

function cleanFilenameOf(filename, fallback = 'paper.pdf') {
  const value = path.win32.basename(String(filename || fallback))
    .replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 240);
  return value || fallback;
}

function splitTextPages(text, maxPageChars = 12000) {
  // A form-feed is a natural page boundary for exported text.  For ordinary
  // .txt/.md files, use bounded chunks so searching and chat retrieval never
  // has to load one unbounded page into the browser.
  const raw = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const pages = [];
  function append(value) {
    if (pages.length >= 20000) throw httpError(413, '文本分页过多，请拆分后再导入。');
    pages.push({ page: pages.length + 1, text: value });
  }
  // Scan form feeds incrementally. Preserve interior blank pages, but don't
  // invent a final empty page for a document with a terminating form feed.
  for (let start = 0; start < raw.length;) {
    const feed = raw.indexOf('\f', start), stop = feed < 0 ? raw.length : feed;
    if (start === stop) append('');
    while (start < stop) {
      let end = Math.min(start + maxPageChars, stop);
      if (end < stop) {
        const chunk = raw.slice(start, end), lastLine = chunk.lastIndexOf('\n');
        if (lastLine >= maxPageChars * 0.75) end = start + lastLine + 1;
        else if (/[\uD800-\uDBFF]/u.test(raw.charAt(end - 1))) end--;
      }
      append(raw.slice(start, end)); start = end;
    }
    start = stop + 1;
  }
  return pages;
}

function decodeUtf8(buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch (_) { throw httpError(422, 'Text is not valid UTF-8'); }
}

async function readJsonFile(file, fallback) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return clone(fallback);
    // Never follow a parse error with an "empty" read/modify/write: that
    // would replace the user's remaining notes instead of preserving them.
    throw err;
  }
}

async function writeJson(file, value) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  // Rename within one directory, and never remove the old version first.
  try { await fsp.rename(temp, file); }
  finally {
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

class PaperStore {
  constructor(options = {}) {
    const configured = options.dataDir || process.env.PAPERDESK_DATA;
    this.dataDir = path.resolve(configured || path.join(__dirname, '..', 'data'));
    this.papersDir = path.join(this.dataDir, 'papers');
    this.writes = new Map();
    this._ready = this._init();
  }

  async _init() {
    await fsp.mkdir(this.papersDir, { recursive: true });
    return this;
  }

  async ready() { await this._ready; return this; }

  paperDir(id) { return path.join(this.papersDir, assertId(id)); }
  metaPath(id) { return path.join(this.paperDir(id), 'paper.json'); }
  pdfPath(id) { return path.join(this.paperDir(id), 'paper.pdf'); }
  textFilePath(id) { return path.join(this.paperDir(id), 'content.txt'); }
  annotationsPath(id) { return path.join(this.paperDir(id), 'annotations.json'); }
  messagesPath(id) { return path.join(this.paperDir(id), 'messages.json'); }
  textPath(id) { return path.join(this.paperDir(id), 'text.json'); }

  // Handle overlapping autosaves, notes and AI replies without dropping
  // the first writer's changes. Independent papers do not block each other.
  async mutate(id, action) {
    assertId(id);
    const before = this.writes.get(id) || Promise.resolve();
    const pending = before.catch(() => {}).then(action);
    this.writes.set(id, pending);
    try { return await pending; }
    finally { if (this.writes.get(id) === pending) this.writes.delete(id); }
  }

  async getPaper(id) {
    await this.ready();
    assertId(id);
    const paper = await readJsonFile(this.metaPath(id), null);
    if (!paper || paper.id !== id) throw httpError(404, 'Paper not found');
    // Legacy records had no provenance. An untouched filename is the only
    // title we can safely replace; keep every distinct existing name.
    paper.titleSource ||= paper.title === defaultTitle(paper.filename) ? 'filename' : 'provided';
    return clone(paper);
  }

  async listPapers() {
    await this.ready();
    const names = await fsp.readdir(this.papersDir, { withFileTypes: true });
    const papers = [];
    for (const ent of names) {
      if (!ent.isDirectory() || !ALLOWED_ID.test(ent.name)) continue;
      try { papers.push(await this.getPaper(ent.name)); }
      catch (err) { if (err.status !== 404) throw err; }
    }
    papers.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    return papers;
  }

  async createPaper({ filename, buffer, stream, maxBytes = 250 * 1024 * 1024, title, sourceTitle, tags, sourceUrl } = {}) {
    await this.ready();
    if (!Buffer.isBuffer(buffer) && !stream) throw httpError(400, 'PDF body is required');
    const id = crypto.randomUUID().replace(/-/g, '');
    const dir = this.paperDir(id);
    const createdAt = now();
    const cleanFilename = cleanFilenameOf(filename, 'paper.pdf');
    const provided = typeof title === 'string' && title.trim().slice(0,500);
    const cited = (await titleTools).usefulTitle(sourceTitle);
    const paper = {
      id,
      title: provided || cited || defaultTitle(cleanFilename),
      titleSource: provided ? 'provided' : cited ? 'web' : 'filename',
      filename: cleanFilename,
      tags: Array.isArray(tags) ? tags.map(String).map(s => s.trim()).filter(Boolean).slice(0, 100) : [],
      createdAt,
      updatedAt: createdAt,
      lastPage: 1,
      pageCount: null,
      size: 0,
      mime: 'application/pdf'
    };
    if (typeof sourceUrl === 'string' && sourceUrl.length <= MAX_SOURCE_URL) paper.sourceUrl = sourceUrl;
    await fsp.mkdir(dir, { recursive: false });
    let file;
    try {
      file = await fsp.open(this.pdfPath(id), 'wx', 0o600);
      const prefix = [];
      let prefixSize = 0;
      // Use backpressure: even very large PDFs are never concatenated into a
      // second full-size in-memory buffer. Buffer input is useful in tests.
      const source = stream?.iterator ? stream.iterator({destroyOnReturn:false}) : (stream || [buffer]);
      for await (const raw of source) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        paper.size += chunk.length;
        if (paper.size > maxBytes) throw httpError(413, 'PDF exceeds the upload size limit');
        if (prefixSize < 1024) {
          const n = Math.min(chunk.length, 1024 - prefixSize);
          prefix.push(Buffer.from(chunk.subarray(0, n))); prefixSize += n;
          if (prefixSize === 1024 && !Buffer.concat(prefix).includes('%PDF-')) throw httpError(422, 'Not a PDF file (no PDF header)');
        }
        await file.writeFile(chunk);
      }
      if (!Buffer.concat(prefix).includes('%PDF-')) throw httpError(422, 'Not a PDF file (no PDF header)');
      await file.close(); file = undefined;
      await writeJson(this.annotationsPath(id), []);
      await writeJson(this.messagesPath(id), []);
      await writeJson(this.textPath(id), []);
      // Only expose the new paper after all sidecars and the PDF exist.
      await writeJson(this.metaPath(id), paper);
    } catch (err) {
      if (file) await file.close().catch(() => {});
      // dir above comes exclusively from a locally generated UUID.
      if (path.dirname(dir) === this.papersDir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    return clone(paper);
  }

  // Import a UTF-8 text/Markdown document without manufacturing a PDF. Text
  // is kept as a bounded page index so the reader and AI retrieval can use the
  // same APIs as PDF papers. The original source URL is metadata only.
  async createTextPaper({ filename, text, buffer, maxBytes = 25 * 1024 * 1024, title, sourceTitle, tags, sourceUrl } = {}) {
    await this.ready();
    let value;
    if (Buffer.isBuffer(buffer)) {
      if (buffer.length > maxBytes) throw httpError(413, 'Text exceeds the upload size limit');
      value = decodeUtf8(buffer);
    } else if (typeof text === 'string') {
      value = text;
      if (Buffer.byteLength(value, 'utf8') > maxBytes) throw httpError(413, 'Text exceeds the upload size limit');
    } else throw httpError(400, 'Text body is required');
    if (!/\S/u.test(value)) throw httpError(422, '文本内容为空，请添加正文后再导入。');
    if (!value.isWellFormed() || /[\x00-\x08\x0E-\x1F\x7F]/.test(value) || /^\uFEFF?%PDF-\d\.\d/.test(value))
      throw httpError(422, '此文件不是可读取的 UTF-8 文本；PDF 请使用 PDF 导入。');
    const clean = cleanFilenameOf(filename, 'paper.txt');
    const id = crypto.randomUUID().replace(/-/g, '');
    const dir = this.paperDir(id), createdAt = now();
    const pages = splitTextPages(value);
    const {usefulTitle, titleFromText} = await titleTools;
    const provided = typeof title === 'string' && title.trim().slice(0,500);
    const cited = usefulTitle(sourceTitle), heading = !provided && !cited && titleFromText(value);
    const paper = {
      id,
      title: provided || cited || heading || defaultTitle(clean),
      titleSource: provided ? 'provided' : cited ? 'web' : heading ? 'document' : 'filename',
      filename: clean,
      tags: Array.isArray(tags) ? tags.map(String).map(s => s.trim()).filter(Boolean).slice(0, 100) : [],
      createdAt, updatedAt: createdAt, lastPage: 1, pageCount: pages.length,
      size: Buffer.byteLength(value, 'utf8'), mime: 'text/plain', kind: 'text'
    };
    if (typeof sourceUrl === 'string' && sourceUrl.length <= MAX_SOURCE_URL) paper.sourceUrl = sourceUrl;
    await fsp.mkdir(dir, { recursive: false });
    try {
      await writeJson(this.annotationsPath(id), []);
      await writeJson(this.messagesPath(id), []);
      await writeJson(this.textPath(id), pages);
      await fsp.writeFile(this.textFilePath(id), value, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await writeJson(this.metaPath(id), paper);
    } catch (err) {
      if (path.dirname(dir) === this.papersDir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    return clone(paper);
  }

  async updatePaper(id, patch = {}) {
    return this.mutate(id, () => this._updatePaper(id, patch));
  }

  async _updatePaper(id, patch) {
    const paper = await this.getPaper(id);
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
      if (typeof patch.title !== 'string') throw httpError(400, 'title must be a string');
      if (patch.title.trim()) {
        paper.title = patch.title.trim().slice(0, 500); paper.titleSource = 'provided'; changed = true;
      }
    } else if (paper.titleSource === 'filename' && patch.detectedTitle) {
      // In the per-paper write queue: a late PDF.js response (including
      // from another tab) must never overwrite the user's edit.
      const candidate = (await titleTools).usefulTitle(patch.detectedTitle);
      if (candidate) { paper.title = candidate; paper.titleSource = 'document'; changed = true; }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
      if (!Array.isArray(patch.tags)) throw httpError(400, 'tags must be an array');
      if (patch.tags.some(tag => typeof tag !== 'string' || tag.length > 120) || patch.tags.length > 100) throw httpError(400, 'Invalid tags');
      paper.tags = [...new Set(patch.tags.map(s => s.trim()).filter(Boolean))]; changed = true;
    }
    for (const key of ['lastPage', 'pageCount']) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const n = Number(patch[key]);
        if (!Number.isInteger(n) || n < 0 || n > 1000000) throw httpError(400, `${key} must be a non-negative integer`);
        paper[key] = n || (key === 'pageCount' ? null : 1); changed = true;
      }
    }
    if (!changed) return paper;
    paper.updatedAt = now();
    await writeJson(this.metaPath(id), paper);
    return clone(paper);
  }

  async deletePaper(id) {
    return this.mutate(id, async () => {
      await this.getPaper(id);
      const target = this.paperDir(id);
      if (path.dirname(target) !== this.papersDir) throw httpError(400, 'Invalid paper directory');
      await fsp.rm(target, { recursive: true, force: true });
      return true;
    });
  }

  async readPaperState(id) {
    const paper = await this.getPaper(id);
    const annotations = await readJsonFile(this.annotationsPath(id), []);
    const messages = await readJsonFile(this.messagesPath(id), []);
    const indexedPages = (await this.getTextPages(id)).map(row => row.page);
    return { paper, annotations: Array.isArray(annotations) ? annotations : [], messages: Array.isArray(messages) ? messages : [], lastPage: paper.lastPage || 1, pageCount: paper.pageCount || null, indexedPages };
  }

  async getAnnotations(id) { await this.getPaper(id); return readJsonFile(this.annotationsPath(id), []); }

  _normalizeRects(rects) {
    if (!Array.isArray(rects)) return [];
    const norm = n => Math.max(0, Math.min(1, Number(n) || 0));
    return rects.slice(0, 200).map(r => {
      const x = norm(r && r.x), y = norm(r && r.y);
      return { x, y, w: Math.min(1 - x, norm(r && r.w)), h: Math.min(1 - y, norm(r && r.h)) };
    }).filter(r => r.w > 0 && r.h > 0);
  }

  async addAnnotation(id, input = {}) {
    return this.mutate(id, () => this._addAnnotation(id, input));
  }

  async _addAnnotation(id, input) {
    await this.getPaper(id);
    const page = Number(input.page);
    if (!Number.isInteger(page) || page < 1) throw httpError(400, 'page must be a positive integer');
    const annotations = await this.getAnnotations(id);
    const annotation = {
      id: `a_${crypto.randomBytes(10).toString('hex')}`,
      page,
      quote: typeof input.quote === 'string' ? input.quote.slice(0, 10000) : '',
      note: typeof input.note === 'string' ? input.note.slice(0, 50000) : '',
      color: typeof input.color === 'string' ? input.color.slice(0, 32) : '#ffdf66',
      rects: this._normalizeRects(input.rects),
      createdAt: now(), updatedAt: now()
    };
    annotations.push(annotation);
    await writeJson(this.annotationsPath(id), annotations);
    return clone(annotation);
  }

  async updateAnnotation(id, aid, patch = {}) {
    return this.mutate(id, () => this._updateAnnotation(id, aid, patch));
  }

  async _updateAnnotation(id, aid, patch) {
    await this.getPaper(id);
    if (typeof aid !== 'string' || !/^a_[A-Za-z0-9]+$/.test(aid)) throw httpError(400, 'Invalid annotation id');
    const annotations = await this.getAnnotations(id);
    const annotation = annotations.find(a => a.id === aid);
    if (!annotation) throw httpError(404, 'Annotation not found');
    for (const key of ['quote', 'note', 'color']) if (Object.prototype.hasOwnProperty.call(patch, key)) annotation[key] = String(patch[key] == null ? '' : patch[key]).slice(0, key === 'note' ? 50000 : 10000);
    if (Object.prototype.hasOwnProperty.call(patch, 'page')) { const p = Number(patch.page); if (!Number.isInteger(p) || p < 1) throw httpError(400, 'page must be a positive integer'); annotation.page = p; }
    if (Object.prototype.hasOwnProperty.call(patch, 'rects')) annotation.rects = this._normalizeRects(patch.rects);
    annotation.updatedAt = now();
    await writeJson(this.annotationsPath(id), annotations);
    return clone(annotation);
  }

  async deleteAnnotation(id, aid) {
    return this.mutate(id, () => this._deleteAnnotation(id, aid));
  }

  async _deleteAnnotation(id, aid) {
    await this.getPaper(id);
    const annotations = await this.getAnnotations(id);
    const next = annotations.filter(a => a.id !== aid);
    if (next.length === annotations.length) throw httpError(404, 'Annotation not found');
    await writeJson(this.annotationsPath(id), next);
    return true;
  }

  async setTextPages(id, pages) {
    return this.mutate(id, () => this._setTextPages(id, pages));
  }

  async _setTextPages(id, pages) {
    await this.getPaper(id);
    if (!Array.isArray(pages) || pages.length > 20000) throw httpError(400, 'Invalid pages array');
    const out = new Map((await this.getTextPages(id)).map(row => [row.page, row]));
    for (let i = 0; i < pages.length; i++) {
      const item = pages[i];
      const page = typeof item === 'object' && item !== null ? Number(item.page) : i + 1;
      const text = typeof item === 'object' && item !== null ? item.text : item;
      if (!Number.isInteger(page) || page < 1 || page > 100000 || typeof text !== 'string' || text.length > 2_000_000) throw httpError(400, 'Invalid page index record');
      out.set(page, { page, text });
    }
    const unique = [...out.values()].sort((a, b) => a.page - b.page);
    await writeJson(this.textPath(id), unique);
    return unique.map(row => row.page);
  }

  async getTextPages(id) {
    await this.getPaper(id);
    const pages = await readJsonFile(this.textPath(id), []);
    return Array.isArray(pages) ? pages.filter(p => p && Number.isInteger(p.page) && typeof p.text === 'string').map(p => ({ page: p.page, text: p.text })) : [];
  }

  async appendMessages(id, messages) {
    return this.mutate(id, () => this._appendMessages(id, messages));
  }

  async _appendMessages(id, messages) {
    await this.getPaper(id);
    const incoming = Array.isArray(messages) ? messages : [messages];
    const old = await readJsonFile(this.messagesPath(id), []);
    const list = Array.isArray(old) ? old : [];
    for (const msg of incoming) if (msg && typeof msg === 'object') list.push({ ...clone(msg), createdAt: msg.createdAt || now() });
    await writeJson(this.messagesPath(id), list);
    return clone(list);
  }

  async getPdfStat(id) {
    const paper = await this.getPaper(id);
    if (paper.kind === 'text' || paper.mime !== 'application/pdf') throw httpError(404, 'Paper has no PDF file');
    return fsp.stat(this.pdfPath(id));
  }
  getPdfFilePath(id) { return this.pdfPath(id); }
}

function createStore(options) { return new PaperStore(options); }

module.exports = { PaperStore, createStore, httpError, assertId };
