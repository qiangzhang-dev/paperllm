'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { createRemoteDownloader, validateUrl, validateRemoteUrl, publicAddress, remoteError } = require('./lib/remote-fetch.cjs');
const { MAX_HTML_BYTES, normalizePaperLink, parsePaperHtml } = require('./lib/paper-link.cjs');
const path = require('node:path');
const { URL } = require('node:url');
const { createStore, httpError } = require('./lib/store.cjs');
const { createFormulaModel, MODEL_ROUTE, SIZE: FORMULA_MODEL_SIZE } = require('./lib/formula-model.cjs');

const MAX_JSON = 8 * 1024 * 1024;
const MAX_PDF = 250 * 1024 * 1024;
const MAX_TEXT = 25 * 1024 * 1024;
const ROOT = __dirname;

function sendJson(res, status, value, headers = {}) {
  const data = Buffer.from(JSON.stringify(value));
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': data.length, ...headers });
  res.end(data);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const data = Buffer.from(String(text));
  res.writeHead(status, { 'content-type': contentType, 'content-length': data.length, 'cache-control': 'no-store' });
  res.end(data);
}

function readJson(req, maxBytes = MAX_JSON) {
  return new Promise((resolve, reject) => {
    let total = 0; let tooLarge = false; const chunks = [];
    req.on('data', chunk => { total += chunk.length; if (total > maxBytes) { tooLarge = true; return; } if (!tooLarge) chunks.push(chunk); });
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, 'Request body too large'));
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('expected JSON object');
        resolve(body);
      } catch (_) { reject(httpError(400, 'Request must be a JSON object')); }
    });
    req.on('error', reject);
  });
}

function readBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0; const chunks = []; let tooLarge = false;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) { tooLarge = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => tooLarge ? reject(httpError(413, 'Request body too large')) : resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function remoteFilename(url, disposition) {
  // Only metadata; PaperStore always generates the actual paths itself.
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition || '');
  const ordinary = /(?:^|;)\s*filename\s*=\s*(?:"([^"]{1,600})"|([^;]{1,600}))/i.exec(disposition || '');
  let name = '';
  if (encoded) { try { name = decodeURIComponent(encoded[1].trim()); } catch { /* use fallback */ } }
  if (!name && ordinary) name = (ordinary[1] || ordinary[2]).trim();
  if (!name) {
    try { name = decodeURIComponent(path.posix.basename(new URL(url).pathname)); } catch { /* fallback below */ }
  }
  return path.win32.basename(name).replace(/[<>:"|?*\x00-\x1f\x7f]/g, '').trim().slice(0, 230);
}
function nameAs(name, kind) {
  const known = /\.(?:pdf|txt|md|markdown|x?html?)$/i;
  const correct = kind === 'pdf' ? /\.pdf$/i : /\.(?:txt|md|markdown)$/i;
  return correct.test(name) ? name : ((name || 'imported').replace(known, '') || 'imported') + (kind === 'pdf' ? '.pdf' : '.txt');
}
function documentKind(url, type, disposition, sample) {
  const mime = String(type).split(';', 1)[0].trim().toLowerCase();
  const name = remoteFilename(url, disposition);
  const generic = !mime || /^(?:application|binary)\/(?:octet-stream|(?:x-|force-)?download)$/.test(mime);
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  if (['application/pdf','application/x-pdf'].includes(mime)) return 'pdf';
  if (['text/plain','text/markdown','text/x-markdown'].includes(mime)) return 'text';
  if (generic) {
    if (sample?.includes('%PDF-')) return 'pdf';
    if (sample && /^\s*(?:<!doctype\s+html|<html\b)/i.test(sample.toString('utf8'))) return 'html';
    if (/\.pdf$/i.test(name)) return 'pdf';
    if (/\.(?:txt|md|markdown)$/i.test(name)) return 'text';
    if (/\.x?html?$/i.test(name)) return 'html';
    // No file extension / MIME: signed downloads and arXiv may still be PDFs.
    if (!sample) return 'unknown';
    if (sample.length && !/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(sample.toString('latin1'))) {
      try {
        // A 1024-byte sample may end halfway through a valid Unicode scalar.
        // PaperStore then validates the entire text strictly before saving.
        new TextDecoder('utf-8', { fatal:true }).decode(sample, { stream:true });
        return 'text';
      } catch { /* not an unlabelled UTF-8 text document */ }
    }
  }
  throw remoteError(415, '链接未返回 PDF、UTF-8 文本或可提取正文的公开网页。');
}

async function importRemote(store, rawUrl, options = {}) {
  const sourceUrl = validateUrl(rawUrl).href;
  const initial = normalizePaperLink(sourceUrl);
  const maxPdf = options.maxPdfBytes ?? MAX_PDF;
  const maxText = options.maxTextBytes ?? MAX_TEXT;
  const maxHtml = Math.min(options.maxHtmlBytes ?? MAX_HTML_BYTES, MAX_HTML_BYTES);
  const sizes = { pdf:maxPdf, text:maxText, html:maxHtml, unknown:maxPdf };
  const session = createRemoteDownloader({
    // One budget covers the landing page, any discovered PDF and every
    // redirect body.  A large PDF must not gain another full budget merely
    // because it was linked from a large HTML page.
    ...options, maxBytes:options.maxBytes ?? Math.max(maxPdf, maxText),
    normalizeRedirect:normalizePaperLink,
    sizeLimit:(url, mime, disposition) => sizes[documentKind(url, mime, disposition)],
  });
  const explicitTitle = typeof options.title === 'string' ? options.title.trim().slice(0,500) : '';
  async function importPage(url, previous, inheritedTitle, depth) {
    const page = await session.download(url, { previous });
    const name = remoteFilename(page.url, page.disposition);
    const kind = documentKind(page.url, page.contentType, page.disposition, page.body.subarray(0, 1024));
    if (page.body.length > sizes[kind]) throw remoteError(413, '远端文档超过该类型的大小限制。');
    if (kind === 'pdf') {
      return store.createPaper({ filename:nameAs(name, kind), buffer:page.body, maxBytes:maxPdf, title:explicitTitle, sourceTitle:inheritedTitle, sourceUrl });
    }
    if (kind === 'text') {
      return store.createTextPaper({ filename:nameAs(name, kind), buffer:page.body, maxBytes:maxText, title:explicitTitle, sourceTitle:inheritedTitle, sourceUrl });
    }
    const extract = preferText => parsePaperHtml(page.body, page.url, page.contentType, { preferText });
    let parsed = extract(depth >= 2);
    if (parsed.kind === 'link') {
      const resolved = normalizePaperLink(validateUrl(parsed.url).href);
      try {
        return await importPage(resolved, page.url, inheritedTitle || parsed.title, depth + 1);
      } catch (err) {
        // A publisher can advertise an inaccessible PDF while still serving
        // the full article openly in HTML. Do not fall back on a security
        // rejection, cancellation, timeout or size limit.
        if (![415,422,502].includes(err.status)) throw err;
        try { parsed = extract(true); } catch { throw err; }
      }
    }
    return store.createTextPaper({ filename:nameAs(name, 'text'), text:parsed.text, maxBytes:maxText, title:explicitTitle, sourceTitle:inheritedTitle || parsed.title, sourceUrl });
  }
  try { return await importPage(initial, undefined, '', 0); }
  finally { session.close(); }
}

function hostAllowed(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host)) return false;
  if (req.socket.localPort && Number(new URL('http://' + host).port || 80) !== req.socket.localPort) return false;
  // Entering the public start page by following a link is safe. Embedded
  // resource requests and all API requests still require local, same-origin access.
  if (req.headers['sec-fetch-site'] === 'cross-site' && !(req.method === 'GET' && req.url === '/' &&
      req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document')) return false;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    try {
      if (origin !== new URL('http://' + host).origin) return false;
    } catch (_) { return false; }
  }
  return true;
}

function decodeFilename(value, fallback = 'paper.pdf') {
  if (!value) return fallback;
  try { return decodeURIComponent(String(value)); } catch (_) { return String(value); }
}

function parseRange(value, size) {
  if (value === undefined) return null;
  if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(value)) return 'invalid';
  const [a, b] = value.slice(6).split('-');
  const start = a === '' ? Math.max(0, size - Number(b)) : Number(a);
  const end = (a === '' || b === '') ? size - 1 : Math.min(size - 1, Number(b));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return 'invalid';
  return { start, end };
}

function markdownEscape(s) { return String(s == null ? '' : s).replace(/([\\`*{}\[\]()#+.!_>\-|])/g, '\\$1'); }

async function exportMarkdown(store, id) {
  const state = await store.readPaperState(id);
  const lines = [`# ${state.paper.title}`, '', `- 文件：${state.paper.filename || ''}`, `- 标签：${(state.paper.tags || []).join(', ')}`];
  if (state.paper.sourceUrl) lines.push(`- 来源：${state.paper.sourceUrl}`);
  lines.push(`- 阅读位置：第 ${state.lastPage || 1} 页`, '');
  if (state.annotations.length) {
    lines.push('## 批注', '');
    for (const a of state.annotations) lines.push(`### 第 ${a.page} 页 · ${a.color || ''}`, '', a.quote ? `> ${a.quote.replace(/\n/g, '\n> ')}` : '', a.note || '', '');
  }
  if (state.messages.length) {
    lines.push('## AI 对话', '');
    for (const m of state.messages) lines.push(`### ${markdownEscape(m.role || 'message')}`, '', String(m.content || ''), '');
  }
  if (!state.annotations.length && !state.messages.length) lines.push('目前还没有批注或对话。', '');
  return lines.join('\n');
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.pdf': 'application/pdf',
};

function pipeFile(file, res, range) {
  const stream = fs.createReadStream(file, range || {});
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function makeStaticHandler(publicDir) {
  publicDir = path.resolve(publicDir);
  return async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    if (rel.split('/').some(s => s === '..' || s.startsWith('.')) || /[\\:\x00-\x1f]/.test(rel)) return false;
    const file = path.resolve(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep)) return false;
    let stat;
    try {
      const [root, real] = await Promise.all([fsp.realpath(publicDir), fsp.realpath(file)]);
      if (!real.startsWith(root + path.sep)) return false;
      stat = await fsp.stat(real); if (!stat.isFile()) return false;
    }
    catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false; throw err; }
    const ext = path.extname(file).toLowerCase();
    const headers = { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': 'no-cache', 'content-length': stat.size };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end(); else pipeFile(file, res);
    return true;
  };
}

function createServer(options = {}) {
  const store = options.store || createStore({ dataDir: options.dataDir });
  const publicDir = options.publicDir || path.join(ROOT, 'public');
  const aiModule = options.ai ?? require('./lib/ai.cjs');
  const serveStatic = makeStaticHandler(publicDir);
  const formulaModel = createFormulaModel(store.dataDir || options.dataDir || path.join(ROOT, 'data'));
  const server = http.createServer(async (req, res) => {
    try {
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('x-frame-options', 'SAMEORIGIN');
      res.setHeader('cross-origin-resource-policy', 'same-origin');
      res.setHeader('content-security-policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
      if (!hostAllowed(req)) return sendJson(res, 403, { error: 'Host is not allowed' });
      if (!req.url || !req.url.startsWith('/') || req.url.startsWith('//')) throw httpError(400, 'Invalid request path');
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch (_) { throw httpError(400, 'Invalid URL encoding'); }
      if (pathname === '/api/health' && req.method === 'GET') return sendJson(res, 200, { ok: true, service: 'paperdesk' });
      if (pathname === MODEL_ROUTE && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = await formulaModel();
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': FORMULA_MODEL_SIZE,
          'cache-control': 'private, max-age=31536000, immutable' });
        if (req.method === 'HEAD') return res.end();
        return pipeFile(file, res);
      }
      if (pathname.startsWith('/api/')) {
        const requestType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const isTextUpload = pathname === '/api/papers/text' && ['text/plain', 'text/markdown', 'application/octet-stream'].includes(requestType);
        const isJson = ['PUT', 'POST', 'PATCH'].includes(req.method) && !(pathname === '/api/papers' && req.method === 'POST') && !isTextUpload;
        if (isJson && String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') throw httpError(415, 'Content-Type must be application/json');
        if (aiModule && typeof aiModule.handleAi === 'function') {
          const handled = await aiModule.handleAi({ req, res, pathname, store, readJson, sendJson });
          if (handled) return;
        }
        const m = pathname.match(/^\/api\/papers\/([^/]+)(?:\/(.*))?$/);
        if (pathname === '/api/papers' && req.method === 'GET') return sendJson(res, 200, { papers: await store.listPapers() });
        if (pathname === '/api/papers' && req.method === 'POST') {
          if (String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim() !== 'application/pdf') return sendJson(res, 415, { error: 'Content-Type must be application/pdf' });
          const maxBytes = options.maxPdfBytes || MAX_PDF;
          if (Number(req.headers['content-length']) > maxBytes) throw httpError(413, 'PDF exceeds the upload size limit');
          const paper = await store.createPaper({ filename: decodeFilename(req.headers['x-filename']), stream: req, maxBytes });
          return sendJson(res, 201, { paper });
        }
        if (pathname === '/api/papers/text' && req.method === 'POST') {
          let paper;
          if (requestType === 'application/json') {
            const body = await readJson(req, MAX_TEXT + 1024 * 1024);
            if (typeof body.text !== 'string') throw httpError(400, 'text must be a string');
            paper = await store.createTextPaper({ text: body.text, filename: decodeFilename(body.filename || req.headers['x-filename'], 'paper.txt'), title: body.title, tags: body.tags, maxBytes: MAX_TEXT });
          } else {
            if (!isTextUpload) throw httpError(415, 'Content-Type must be text/plain, text/markdown or application/json');
            const body = await readBuffer(req, MAX_TEXT);
            paper = await store.createTextPaper({ buffer: body, filename: decodeFilename(req.headers['x-filename'], 'paper.txt'), maxBytes: MAX_TEXT });
          }
          return sendJson(res, 201, { paper });
        }
        if (pathname === '/api/papers/import-url' && req.method === 'POST') {
          const body = await readJson(req, 32 * 1024);
          const controller = new AbortController();
          const cancel = () => controller.abort();
          res.once('close', cancel);
          try {
            const paper = await importRemote(store, body.url, { ...options.remoteImportOptions, title: body.title, signal: controller.signal });
            return sendJson(res, 201, { paper });
          } finally { res.off('close', cancel); }
        }
        if (!m) return sendJson(res, 404, { error: 'Not found' });
        const id = m[1]; const sub = m[2] || '';
        if (!sub && req.method === 'GET') return sendJson(res, 200, { paper: await store.getPaper(id) });
        if (!sub && req.method === 'PATCH') return sendJson(res, 200, { paper: await store.updatePaper(id, await readJson(req)) });
        if (!sub && req.method === 'DELETE') { await store.deletePaper(id); return sendJson(res, 200, { ok: true }); }
        if (sub === 'state' && req.method === 'GET') return sendJson(res, 200, await store.readPaperState(id));
        if ((sub === 'export' || sub === 'notes.md') && req.method === 'GET') {
          const paper = await store.getPaper(id);
          const md = await exportMarkdown(store, id);
          const safeTitle = (paper.title || 'notes').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0,128);
          res.setHeader('content-disposition', "attachment; filename=\"notes.md\"; filename*=UTF-8''" + encodeURIComponent(safeTitle + '.md').replace(/'/g, '%27'));
          return sendText(res, 200, md, 'text/markdown; charset=utf-8');
        }
        if (sub === 'pdf' && (req.method === 'GET' || req.method === 'HEAD')) {
          const stat = await store.getPdfStat(id); const range = parseRange(req.headers.range, stat.size);
          const headers = { 'content-type': 'application/pdf', 'accept-ranges': 'bytes', 'cache-control': 'private, no-cache', 'content-length': stat.size };
          if (range === 'invalid') { res.writeHead(416, { 'content-range': `bytes */${stat.size}`, 'content-length': 0 }); return res.end(); }
          if (range) { headers['content-length'] = range.end - range.start + 1; headers['content-range'] = `bytes ${range.start}-${range.end}/${stat.size}`; }
          res.writeHead(range ? 206 : 200, headers);
          if (req.method === 'HEAD') return res.end();
          return pipeFile(store.getPdfFilePath(id), res, range);
        }
        if (sub === 'annotations' && req.method === 'POST') return sendJson(res, 201, { annotation: await store.addAnnotation(id, await readJson(req)) });
        const am = sub.match(/^annotations\/([^/]+)$/);
        if (am && req.method === 'PATCH') return sendJson(res, 200, { annotation: await store.updateAnnotation(id, am[1], await readJson(req)) });
        if (am && req.method === 'DELETE') { await store.deleteAnnotation(id, am[1]); return sendJson(res, 200, { ok: true }); }
        if (sub === 'text' && req.method === 'GET') return sendJson(res, 200, { pages: await store.getTextPages(id) });
        if (sub === 'text' && req.method === 'POST') { const body = await readJson(req); return sendJson(res, 200, { indexedPages: await store.setTextPages(id, body.pages) }); }
        return sendJson(res, 404, { error: 'Not found' });
      }
      if (await serveStatic(req, res, pathname)) return;
      return sendText(res, 404, 'Not found');
    } catch (err) {
      if (!req.complete && !req.destroyed) req.resume();
      const status = Number(err && err.status) || 500;
      if (!res.destroyed && !res.headersSent) sendJson(res, status, { error: status >= 500 ? (err.publicMessage || 'Internal server error') : String(err.message || err) }); else res.destroy();
    }
  });
  server.paperStore = store;
  return server;
}

function cliOptions(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) { if (argv[i] === '--port') out.port = Number(argv[++i]); else if (argv[i] === '--data') out.dataDir = argv[++i]; }
  return out;
}

if (require.main === module) {
  const opts = cliOptions(process.argv.slice(2));
  const port = Number(opts.port ?? process.env.PAPERDESK_PORT ?? process.env.PORT ?? 3218);
  const server = createServer(opts);
  server.on('error', err => { console.error('PaperDesk could not start: ' + err.message); process.exitCode = 1; });
  server.paperStore.ready().then(() => {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Port must be 0 to 65535');
    server.listen(port, '127.0.0.1', () => console.log(`PaperDesk listening at http://127.0.0.1:${server.address().port}`));
  }).catch(err => { console.error('PaperDesk could not start: ' + err.message); process.exitCode = 1; });
}

module.exports = { createServer, sendJson, readJson, hostAllowed, parseRange, exportMarkdown, validateRemoteUrl, importRemote, isPrivateAddress: address => !publicAddress(address) };
