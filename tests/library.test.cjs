'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer, importRemote, validateRemoteUrl } = require('../server.cjs');
const { createStore } = require('../lib/store.cjs');

async function request(server, method, route, body, headers = {}) {
  const address = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: address.port, path: route, method, headers: { host: `127.0.0.1:${address.port}`, ...headers } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}

test('paper CRUD, persistence, annotations, text index and PDF ranges', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-'));
  const server = createServer({ dataDir: dir, publicDir: path.join(dir, 'none') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const pdf = Buffer.from('%PDF-1.4\nhello local paper\n%%EOF');
  const uploaded = await request(server, 'POST', '/api/papers', pdf, { 'content-type': 'application/pdf', 'x-filename': encodeURIComponent('中文 paper.pdf') });
  assert.equal(uploaded.status, 201);
  const paper = JSON.parse(uploaded.body).paper; assert.equal(paper.filename, '中文 paper.pdf');
  const state0 = await request(server, 'GET', `/api/papers/${paper.id}/state`); assert.equal(state0.status, 200); assert.deepEqual(JSON.parse(state0.body).annotations, []);
  const ann = await request(server, 'POST', `/api/papers/${paper.id}/annotations`, Buffer.from(JSON.stringify({ page: 2, quote: 'q', note: 'n', rects: [{ x: -2, y: .4, w: 3, h: .2 }] })), { 'content-type': 'application/json' });
  assert.equal(ann.status, 201); assert.equal(JSON.parse(ann.body).annotation.rects[0].x, 0); assert.equal(JSON.parse(ann.body).annotation.rects[0].w, 1);
  const indexed = await request(server, 'POST', `/api/papers/${paper.id}/text`, Buffer.from(JSON.stringify({ pages: [{ page: 2, text: 'indexed text' }] })), { 'content-type': 'application/json' }); assert.equal(indexed.status, 200);
  const update = await request(server, 'PATCH', `/api/papers/${paper.id}`, Buffer.from(JSON.stringify({ lastPage: 2, tags: ['ml'] })), { 'content-type': 'application/json' }); assert.equal(update.status, 200);
  const range = await request(server, 'GET', `/api/papers/${paper.id}/pdf`, null, { range: 'bytes=0-7' }); assert.equal(range.status, 206); assert.equal(range.body.length, 8); assert.equal(range.headers['content-range'], `bytes 0-7/${pdf.length}`);
  const md = await request(server, 'GET', `/api/papers/${paper.id}/notes.md`); assert.equal(md.status, 200); assert.match(md.headers['content-disposition'], /attachment/); assert.match(md.body.toString(), /> q\nn/);
  const server2 = createServer({ dataDir: dir, publicDir: path.join(dir, 'none') }); await new Promise(resolve => server2.listen(0, '127.0.0.1', resolve)); t.after(() => server2.close());
  const listed = await request(server2, 'GET', '/api/papers'); assert.equal(JSON.parse(listed.body).papers.length, 1);
  const reopened = JSON.parse((await request(server2, 'GET', `/api/papers/${paper.id}/state`)).body);
  assert.equal(reopened.lastPage, 2);
  assert.deepEqual(reopened.paper.tags, ['ml']);
  assert.deepEqual(reopened.indexedPages, [2]);
  assert.equal(reopened.annotations[0].note, 'n');
  assert.deepEqual(await server2.paperStore.getTextPages(paper.id), [{page: 2, text: 'indexed text'}]);
  const whole = await request(server2, 'GET', `/api/papers/${paper.id}/pdf`);
  assert.deepEqual(whole.body, pdf);
  const suffix = await request(server2, 'GET', `/api/papers/${paper.id}/pdf`, null, { range: 'bytes=-5' });
  assert.equal(suffix.status, 206); assert.deepEqual(suffix.body, pdf.subarray(-5));
  const head = await request(server2, 'HEAD', `/api/papers/${paper.id}/pdf`);
  assert.equal(head.headers['content-length'], String(pdf.length)); assert.equal(head.body.length, 0);
  const badRange = await request(server2, 'GET', `/api/papers/${paper.id}/pdf`, null, { range: 'bytes=999999-' });
  assert.equal(badRange.status, 416); assert.equal(badRange.headers['content-range'], 'bytes */'+pdf.length);
  assert.equal((await request(server2, 'PATCH', `/api/papers/${paper.id}/annotations/${reopened.annotations[0].id}`, Buffer.from('{"note":"edited"}'), {'content-type':'application/json'})).status, 200);
  assert.equal((await request(server2, 'DELETE', `/api/papers/${paper.id}/annotations/${reopened.annotations[0].id}`)).status, 200);
  assert.equal((await request(server2, 'DELETE', `/api/papers/${paper.id}`)).status, 200);
  assert.equal((await request(server2, 'GET', `/api/papers/${paper.id}/pdf`)).status, 404);
  assert.deepEqual(JSON.parse((await request(server2, 'GET', '/api/papers')).body).papers, []);
});
test('rejects non-local host and wrong upload content type', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-')); const server = createServer({ dataDir: dir, publicDir: path.join(dir, 'none') }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const badHost = await request(server, 'GET', '/api/health', null, { host: 'evil.example' }); assert.equal(badHost.status, 403);
  const wrong = await request(server, 'POST', '/api/papers', Buffer.from('x'), { 'content-type': 'text/plain' }); assert.equal(wrong.status, 415);
  const falsePdf = await request(server, 'POST', '/api/papers', Buffer.from('this is not PDF'), { 'content-type':'application/pdf' }); assert.equal(falsePdf.status, 422);
  const otherPort = await request(server, 'GET', '/api/health', null, { origin: 'http://127.0.0.1:43210' }); assert.equal(otherPort.status, 403);
  const untrusted = await request(server, 'GET', '/api/health', null, { origin: 'https://example.invalid' }); assert.equal(untrusted.status, 403);
  const sameOrigin = await request(server, 'GET', '/api/health', null, { origin: 'http://127.0.0.1:'+server.address().port }); assert.equal(sameOrigin.status, 200);
  assert.equal((await request(server, 'GET', '/server.cjs')).status, 404);
});

test('merges concurrent incremental indexing, notes, and independent metadata edits', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-'));
  const store = createStore({ dataDir });
  const paper = await store.createPaper({ filename:'test.pdf', buffer:Buffer.from('%PDF-1.4\n%%EOF') });
  await Promise.all([
    store.setTextPages(paper.id, [{page:1, text:'first'}]),
    store.setTextPages(paper.id, [{page:2, text:'second'}]),
    store.updatePaper(paper.id, {title:'renamed'}),
    store.updatePaper(paper.id, {tags:['persistence']}),
    ...Array.from({length:6}, (_, i) => store.addAnnotation(paper.id, {page:1, note:'note '+i})),
    store.appendMessages(paper.id, [{role:'user',content:'Hello'}, {role:'assistant',content:'Answer with [p.1]'}])
  ]);
  const second = createStore({dataDir});
  const state = await second.readPaperState(paper.id);
  assert.equal(state.paper.title, 'renamed'); assert.deepEqual(state.paper.tags, ['persistence']);
  assert.deepEqual(state.indexedPages, [1, 2]); assert.equal(state.annotations.length, 6);
  assert.equal(state.messages.length, 2); assert.deepEqual((await second.getTextPages(paper.id)).map(p=>p.text), ['first','second']);
});

test('only public files are served; PDF.js modules and workers have browser MIME', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-'));
  const publicDir = path.join(dataDir,'public-test'); await fs.mkdir(publicDir);
  await fs.writeFile(path.join(publicDir,'index.html'), '<h1>test</h1>');
  await fs.writeFile(path.join(publicDir,'worker.mjs'), 'export {};');
  const server = createServer({dataDir,publicDir}); await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  assert.equal((await request(server,'GET','/')).body.toString(), '<h1>test</h1>');
  const module = await request(server,'GET','/worker.mjs'); assert.match(module.headers['content-type'], /javascript/);
  assert.equal((await request(server,'GET','/missing.mjs')).status, 404);
  assert.equal((await request(server,'GET','/..%2fpapers')).status, 404);
});

test('imports UTF-8 text directly and exposes bounded pages plus source metadata', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-'));
  const server = createServer({ dataDir, publicDir: path.join(dataDir, 'none') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const body = Buffer.from('\uFEFF第一节\n内容\f第二节\n更多内容', 'utf8');
  const uploaded = await request(server, 'POST', '/api/papers/text', body, { 'content-type': 'text/plain', 'x-filename': encodeURIComponent('notes.txt') });
  assert.equal(uploaded.status, 201);
  const paper = JSON.parse(uploaded.body).paper;
  assert.equal(paper.kind, 'text'); assert.equal(paper.mime, 'text/plain'); assert.equal(paper.filename, 'notes.txt');
  const pages = JSON.parse((await request(server, 'GET', `/api/papers/${paper.id}/text`)).body).pages;
  assert.deepEqual(pages.map(p => p.text), ['第一节\n内容', '第二节\n更多内容']);
  const jsonUpload = await request(server, 'POST', '/api/papers/text', Buffer.from(JSON.stringify({ text: 'json text', filename: 'readme.md' })), { 'content-type': 'application/json' });
  assert.equal(jsonUpload.status, 201); assert.equal(JSON.parse(jsonUpload.body).paper.filename, 'readme.md');
  const badEncoding = await request(server, 'POST', '/api/papers/text', Buffer.from([0xff, 0xfe]), { 'content-type': 'text/plain' });
  assert.equal(badEncoding.status, 422);
});

test('remote import validates destinations, redirects and content type without touching real URLs', async () => {
  await assert.rejects(() => validateRemoteUrl('http://127.0.0.1:3218/x.txt'), e => e.status === 400);
  await assert.rejects(() => validateRemoteUrl('file:///C:/secret.txt'), e => e.status === 400);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-')); const store = createStore({ dataDir });
  const headers = new Headers({ 'content-type': 'text/plain', 'content-length': '11' });
  const fakeFetch = async (url) => new Response('hello world', { status: 200, headers });
  const paper = await importRemote(store, 'https://papers.example.test/readme.txt', {
    fetchImpl: fakeFetch,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }]
  });
  assert.equal(paper.kind, 'text'); assert.equal(paper.sourceUrl, 'https://papers.example.test/readme.txt');
  assert.deepEqual(await store.getTextPages(paper.id), [{ page: 1, text: 'hello world' }]);
});
