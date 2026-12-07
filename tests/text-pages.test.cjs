'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createStore} = require('../lib/store.cjs');

async function fixture(t) {
  const root = path.resolve(os.tmpdir());
  const dataDir = await fs.mkdtemp(path.join(root, 'paperdesk-text-pages-'));
  t.after(async () => {
    if (path.dirname(path.resolve(dataDir)) === root && path.basename(dataDir).startsWith('paperdesk-text-pages-'))
      await fs.rm(dataDir, { recursive:true, force:true, maxRetries:5, retryDelay:100 });
  });
  return createStore({dataDir});
}

test('text chunks preserve whole characters, explicit pages and literal Markdown', async t => {
  const store = await fixture(t);
  const value = '字'.repeat(11999) + '😀 **原文**\r\n尾行\f\f末页\f';
  const sourceUrl = 'https://example.invalid/view?id=' + 'a'.repeat(2100);
  const paper = await store.createTextPaper({text:value, filename:'论文.md', sourceUrl});
  assert.equal(paper.sourceUrl, sourceUrl);
  const reopened = createStore({dataDir:store.dataDir});
  const pages = await reopened.getTextPages(paper.id);
  assert.deepEqual(pages.map(p=>p.text), ['字'.repeat(11999), '😀 **原文**\n尾行', '', '末页']);
  assert.equal(paper.pageCount, pages.length);
  assert.equal(await fs.readFile(store.textFilePath(paper.id), 'utf8'), value);
});

test('empty, binary, over-limit and malformed text never become library entries', async t => {
  const store = await fixture(t);
  for (const input of [{text:'\uFEFF\r\n\f\t '}, {text:'\uD800'}, {buffer:Buffer.from([0xff,0xfe])},
    {text:'abc\x00def'}, {text:'%PDF-1.7\nPDF'}, {text:'x'.repeat(10),maxBytes:9}, {text:'a'+'\f'.repeat(20001)+'b'}]) {
    await assert.rejects(store.createTextPaper(input), e => e.status === 422 || e.status === 413);
  }
  assert.deepEqual(await store.listPapers(), []);
  assert.deepEqual(await fs.readdir(store.papersDir), []);
});
