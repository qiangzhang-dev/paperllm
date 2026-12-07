'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { MAX_HTML_BYTES, normalizePaperLink, parsePaperHtml } = require('../lib/paper-link.cjs');

const paper = 'https://publisher.example/volume/paper-7?lang=en';
const paragraph = 'We measured the reading performance of both groups using the same questions. The results were independently reproduced.';
const html = (fragment, head = '') => '<!doctype html><html><head>' + head + '</head><body>' + fragment + '</body></html>';
const restricted = fn => assert.throws(fn, err => err.status === 422 && /公开|直链|上传|编码|链接/.test(err.message));

test('canonicalizes only official arXiv abstracts, HTML and PDFs, preserving modern and legacy versions', () => {
  for (const [link, expected] of [
    ['http://arxiv.org/abs/1706.03762?download=1#about','https://arxiv.org/pdf/1706.03762'],
    ['https://www.arxiv.org/html/0704.0001v2/','https://arxiv.org/pdf/0704.0001v2'],
    ['https://export.arxiv.org/abs/hep-th%2F9901001v3','https://arxiv.org/pdf/hep-th/9901001v3'],
    ['https://arxiv.org/pdf/math/0309136.pdf','https://arxiv.org/pdf/math/0309136'],
    ['https://arxiv.org/abs/math.GT/0309136v2','https://arxiv.org/pdf/math.GT/0309136v2'],
    ['https://arxiv.org/abs/search','https://arxiv.org/abs/search'],
    ['https://arxiv.org.evil.example/abs/1706.03762','https://arxiv.org.evil.example/abs/1706.03762'],
    ['https://publisher.example/paper?id=1#page=2','https://publisher.example/paper?id=1'],
  ]) assert.equal(normalizePaperLink(link),expected);
  for (const value of ['javascript:alert(1)', 'https://a:b@publisher.example/paper', 'file:///C:/users', '', 'not a URL']) {
    assert.throws(() => normalizePaperLink(value), err => err.status===400);
  }
});

test('discovers published PDF metadata, resolves relative links against the final page/base and preserves title and query', () => {
  const page=html('<main><p>'+paragraph+'</p></main>',[
    '<title>Journal portal</title>',
    '<meta name="citation_title" content="A &amp; B &#x3B2; &gt; C">',
    '<base href="/content/vol1/">',
    '<link rel="alternate" type="application/pdf" href="/other.pdf">',
    '<meta content="files/download?fn=a&amp;v=2" name="citation_pdf_url">'
  ].join(''));
  assert.deepEqual(parsePaperHtml(Buffer.from(page),paper), {
    kind:'link',url:'https://publisher.example/content/vol1/files/download?fn=a&v=2',title:'A & B β > C',
  });
  assert.deepEqual(parsePaperHtml(page,paper,'text/html',{preferText:true}),{kind:'text',text:paragraph,title:'A & B β > C'});
});

test('official OpenReview forum URLs use their stable PDF endpoint without downloading JS or guessing an ID', () => {
  const link='https://openreview.net/forum?id=abc-123_X&noteId=review1#discussion';
  assert.equal(normalizePaperLink(link),'https://openreview.net/pdf?id=abc-123_X');
  for (const other of ['https://openreview.net.evil.example/forum?id=abc','https://openreview.net/forum?id=a&id=b','https://openreview.net/forum','https://openreview.net/group?id=venue']) {
    assert.equal(normalizePaperLink(other),other);
  }
});

test('recognizes only declared PDF links or unambiguous download affordances, not arbitrary links or speculative URL rewriting', () => {
  for (const tag of [
    '<link rel="alternate" type="application/pdf" href="//repo.example/get/7">',
    '<link href="//repo.example/get/7" type=application/pdf rel="alternate next">',
    '<a type="application/pdf" href="//repo.example/get/7">阅读全文</a>',
    '<a href="//repo.example/get/7"><span>Download</span> PDF</a>',
    '<a href="//repo.example/get/7">查看全文 PDF</a>',
  ]) assert.equal(parsePaperHtml(html(tag),paper).url,'https://repo.example/get/7');
  restricted(() => parsePaperHtml(html('<a href="/file.pdf">See bibliography</a>'),paper));
  restricted(() => parsePaperHtml(html('<a href="/one.pdf">PDF</a> <a href="/two.pdf">PDF</a>'),paper));
  restricted(() => parsePaperHtml(html('<link href="/style.pdf" rel="stylesheet" type="text/css">'),paper));
  restricted(() => parsePaperHtml(html('<meta name="citation_pdf_url" content="file:///c:/local"><link rel="alternate" type="application/pdf" href="https://ab:pw@repo.example/get/7">'),paper));
  restricted(() => parsePaperHtml(html('<meta name="citation_pdf_url" content="#same">'),paper));
  // A sole PDF in the references or ordinary body is not the paper's own PDF.
  const cited = html('<article><h1><a href="./paper">Article <em>one</em></a></h1><p>'+paragraph+
    ' Prior work: <a href="/cited.pdf">PDF</a>.</p><section class="references"><a type="application/pdf" href="/other-paper.pdf">Download</a></section></article>');
  assert.equal(parsePaperHtml(cited,paper).kind,'text');
  assert.equal(parsePaperHtml(cited,paper).title,'Article one');
  assert.equal(parsePaperHtml(html('<a aria-label="Download PDF" href="/dl"><img src="icon.png"></a>'),paper).url,'https://publisher.example/dl');
});

test('extracts intact multilingual semantic article text, block breaks and inline formatting, not page chrome', () => {
  const page=html('<header>Site menu</header><main><article><h1>阅读实验</h1><p>模型 <em>A</em> 与 <b>B</b> 的预测比较：&alpha; &lt; &#x03b2;，覆盖全部实验。 </p>'+
    '<aside>推荐阅读与广告</aside><p hidden>hidden text</p><p style="DISPLAY: none !important">tracking</p>'+
    '<div aria-hidden="true"><p>hidden subtree</p></div><p><a href="/citations">原始数据</a>来自三个不同的数据集；详见附表。</p>'+
    '</article><footer>copyright</footer></main>');
  const result=parsePaperHtml(page,paper);
  assert.equal(result.kind,'text'); assert.equal(result.title,'阅读实验');
  assert.match(result.text,/阅读实验\n\n模型 A 与 B 的预测比较：α < β，覆盖全部实验。\n\n原始数据来自三个不同的数据集/);
  assert.doesNotMatch(result.text,/菜单|Site menu|tracking|hidden|copyright|推荐阅读|<em>/);
  const code='<pre>for item in items:\n    <code>process(item)</code>\n    return result</pre>';
  const formatted=parsePaperHtml(html('<article><svg/><p>'+paragraph+'</p>'+code+'</article>'),paper);
  assert.match(formatted.text,/for item in items:\n    process\(item\)\n    return result/);
  const xhtml='<html><head><script src="/js" /></head><article><p>'+paragraph+'</p></article></html>';
  assert.equal(parsePaperHtml(xhtml,paper,'application/xhtml+xml').text,paragraph);
});

test('never treats script, comment, noscript, hidden UI or template markup as document declarations or prose', () => {
  const bait='<meta name="citation_pdf_url" content="https://bogus.example/file.pdf"><article><p>'+paragraph+'</p></article>';
  const body='<script>const bait = \''+bait+'\';</script><!--'+bait+'--><template>'+bait+'</template>'+
    '<nav>'+bait+'</nav><div hidden>'+bait+'</div><noscript>'+bait+'</noscript>'+
    '<main><p title="A > B">'+paragraph+'</p></main>';
  assert.deepEqual(parsePaperHtml(html(body),paper), {kind:'text',title:'',text:paragraph});
  const malformed = '<html><body><script>never closed: '+bait;
  restricted(() => parsePaperHtml(malformed,paper));
  const fakeClose = html('<template></body><meta name="citation_pdf_url" content="/wrong.pdf"></template>');
  restricted(() => parsePaperHtml(fakeClose,paper));
});

test('rejects login, verification, restricted access, link indexes and navigation-only pages instead of manufacturing a paper', () => {
  for (const body of [
    html('<main><p>Verify you are human to continue. '+paragraph+'</p></main>'),
    html('<main><h1>请先登录</h1><p>'+paragraph+'</p></main>'),
    html('<article><p>Subscribe to read the full article. '+paragraph+'</p></article>', '<meta name="citation_pdf_url" content="/members.pdf">'),
    html('<main><p>'+paragraph.repeat(21)+'</p><p>This article is only available to paid subscribers.</p></main>'),
    html('<main><p>'+paragraph+'</p></main>', '<title>Just a moment...</title>'),
    html('<article><p>'+paragraph+'</p></article>', '<meta itemprop="isAccessibleForFree" content="false">'),
    html('<main><p><a href="/news">'+paragraph.repeat(3)+'</a></p><p>View the index.</p></main>'),
    html('<main><article><p>'+paragraph+'</p></article><article><p>'+paragraph+'</p></article></main>'),
    html('<nav><a href="/home">Home</a> <a href="/index">All papers</a></nav><div>'+paragraph+'</div>'),
  ]) restricted(() => parsePaperHtml(body,paper));
  restricted(() => parsePaperHtml(html('<article><p>'+paragraph+'</p></article>'),'https://publisher.example/login'));
  restricted(() => parsePaperHtml(html('<main><p>No.</p></main>'),paper));
});

test('respects byte limits, UTF BOM, HTTP charset and legacy HTML declarations; bad encodings fail visibly', () => {
  const article = html('<article><p>'+paragraph+' Résumé</p></article>','<title>Étude</title>');
  assert.equal(parsePaperHtml(Buffer.from(article,'latin1'),paper,'text/html; charset="windows-1252"').title,'Étude');
  assert.match(parsePaperHtml(Buffer.from(article.replace('<head>',"<head><meta charset='iso-8859-1'>"),'latin1'),paper).text,/Résumé/);
  assert.equal(parsePaperHtml(Buffer.concat([Buffer.from([255,254]),Buffer.from(article,'utf16le')]),paper,'text/html; charset=ascii').title,'Étude');
  restricted(() => parsePaperHtml(Buffer.from([0xef,0xfe]),paper));
  restricted(() => parsePaperHtml(Buffer.from(article),paper,'text/html; charset=no-such-encoding'));
  assert.throws(() => parsePaperHtml(Buffer.alloc(MAX_HTML_BYTES+1),paper), err => err.status===413);
  restricted(() => parsePaperHtml('<section>'.repeat(258),paper));
});
