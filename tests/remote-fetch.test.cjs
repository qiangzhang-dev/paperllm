'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createRemoteDownloader, publicAddress, requestOptions, validateRemoteUrl, validateUrl } = require('../lib/remote-fetch.cjs');
const { createServer, importRemote } = require('../server.cjs');

// All transport-boundary checks below use in-memory responses or a loopback
// fixture. No DNS request, real paper or upstream credential is used.
const a4 = { address:'93.184.216.34', family:4 };
const a6 = { address:'2606:4700:4700::1111', family:6 };
const mockLookup = async () => [a4];
const rejects = (fn, status) => assert.rejects(fn, e => e.status === status);
const pinned = (opts, name, flags) => new Promise((ok, fail) => opts.lookup(name, flags, (err, value, family) =>
  err ? fail(err) : ok(flags.all ? value : { address:value, family })));
async function use(options, fn) {
  const downloader = createRemoteDownloader({ lookup:mockLookup, ...options });
  try { return await fn(downloader); } finally { downloader.close(); }
}

test('URL policy accepts public HTTP(S) documents including IPv6/custom web ports, but not private/reserved destinations', async () => {
  assert.equal(publicAddress(a4.address), true);
  assert.equal(publicAddress(a6.address), true);
  for (const ip of ['','127.0.0.1','10.3.2.1','169.254.0.1','172.18.1.1','192.168.1.2',
    '198.19.0.1','192.88.99.1','198.51.100.1','240.10.1.1','::1','::ffff:c000:0201','fc00::1','febf::1',
    '64:ff9b::1','2001:db8::42','2002::1','3fff::1','2606:4700::1%test']) assert.equal(publicAddress(ip), false, ip);
  for (const url of ['https://localhost./paper','https://internal/','https://127.0.0.1/','file:///paper.txt',
    'http://user:pw@paper.example.test','https://paper.example.test:22/','http://paper.example.test:0/']) {
    assert.throws(() => validateUrl(url), e => e.status === 400);
  }
  assert.equal(validateUrl('http://paper.example.test:8088/a?q=1#page=2').href, 'http://paper.example.test:8088/a?q=1');
  await rejects(() => validateRemoteUrl('https://paper.example.test', async () => [a4,{address:'10.0.0.1', family:4}]), 400);
  const url = validateUrl('https://[' + a6.address + ']:8443/book');
  const opts = requestOptions(url, [a6], new AbortController().signal);
  assert.equal(opts.hostname, a6.address); assert.equal(opts.headers.Host, '[' + a6.address + ']:8443');
  assert.equal(opts.rejectUnauthorized, true); assert.equal(opts.servername, undefined);
});

test('TLS/HTTP preserve original origin, path and Host while native address selection sees only vetted DNS records', async () => {
  const opts = requestOptions(validateUrl('https://journal.example.test:9443/download?q=1#p3'), [a6, a4], new AbortController().signal);
  assert.equal(opts.agent, false);
  assert.equal(opts.hostname, 'journal.example.test'); assert.equal(opts.servername, 'journal.example.test'); assert.equal(opts.port, 9443);
  assert.equal(opts.rejectUnauthorized, true); assert.equal(opts.path,'/download?q=1'); assert.equal(opts.headers.Host,'journal.example.test:9443');
  assert.ok(!Object.keys(opts.headers).some(k => /authorization|cookie|referer/i.test(k)));
  assert.deepEqual(await pinned(opts, opts.hostname, { all:true }), [a6,a4]);
  assert.deepEqual(await pinned(opts, opts.hostname, { family:4 }), a4);
  await rejects(() => pinned(opts, 'different.example.test', { all:true }), 400);
});

test('native download revalidates each redirect, drops response cookies, and decodes compressed bytes', async t => {
  const payload = Buffer.from('从真正的本机 HTTP 响应流读取文本。');
  const observed = [], resolved = [], built = [];
  const origin = http.createServer((req, res) => {
    observed.push({host:req.headers.host, url:req.url, keys:Object.keys(req.headers)});
    if (req.url === '/start') {
      res.writeHead(302, {location:'http://files.example.test:8080/file.txt?q=1', 'set-cookie':'fixture=only'});
      return res.end('Ignored redirect body');
    }
    res.writeHead(200, {'content-type':'text/plain; charset=UTF-8','content-encoding':'gzip'});
    res.end(zlib.gzipSync(payload));
  });
  await new Promise(resolve => origin.listen(0,'127.0.0.1',resolve)); t.after(() => new Promise(resolve => origin.close(resolve)));
  // A fixture-only connector diverts the authorized native request to this
  // process. Production uses the Node socket options exactly as asserted here.
  const requestImpl = (opts, cb) => {
    built.push(opts);
    return http.request({ ...opts, hostname:'127.0.0.1', port:origin.address().port }, cb);
  };
  await use({requestImpl, lookup:async host => { resolved.push(host); return [a4,a6]; }}, async d => {
    const result = await d.download('http://journal.example.test/start');
    assert.deepEqual(result.body,payload); assert.equal(result.url,'http://files.example.test:8080/file.txt?q=1');
  });
  assert.deepEqual(resolved,['journal.example.test','files.example.test']);
  assert.deepEqual(built.map(o => o.hostname),resolved);
  for (const o of built) assert.deepEqual(await pinned(o,o.hostname,{all:true}),[a4,a6]);
  assert.deepEqual(observed.map(o=>o.host), ['journal.example.test','files.example.test:8080']);
  assert.ok(observed.every(o=>!o.keys.some(k=>/cookie|authorization|referer/.test(k))));
});

test('forward-only test transport: deny mixed/private resolutions and HTTPS downgrades before making a second call', async () => {
  for (const mode of ['mixed','downgrade','loop']) {
    const calls = [];
    const options = {
      lookup:async host => host.startsWith('files.') && mode === 'mixed' ? [a4,{address:'192.168.1.10',family:4}] : [a4],
      fetchImpl:async url => {
        calls.push(url);
        const target = mode === 'mixed' ? 'https://files.example.test/file' : mode === 'downgrade' ? 'http://files.example.test/file' : url;
        return new Response(null,{status:301,headers:{location:target}});
      }
    };
    await use(options, d => rejects(() => d.download('https://journal.example.test/landing'),mode==='loop'?422:400));
    assert.deepEqual(calls,['https://journal.example.test/landing']);
  }
});

test('one deadline covers DNS, headers, stalled bodies, or a disconnected importer', async () => {
  const never = () => new Promise(()=>{});
  let called = false;
  await use({timeoutMs:35,lookup:never,fetchImpl:() => { called=true; }}, d => rejects(() => d.download('https://papers.example.test/a'),504));
  assert.equal(called,false);
  await use({timeoutMs:35,fetchImpl:never}, d => rejects(() => d.download('https://papers.example.test/a'),504));
  let cancelled = false;
  const stream = new ReadableStream({ start(c) { c.enqueue(Buffer.from('prefix')); },cancel(){cancelled=true;} });
  await use({timeoutMs:35,fetchImpl:async()=>new Response(stream)}, d => rejects(() => d.download('https://papers.example.test/a'),504));
  assert.equal(cancelled,true);
  const controller = new AbortController();
  await use({signal:controller.signal,fetchImpl:never}, async d => {
    const inFlight = d.download('https://papers.example.test/a');
    controller.abort(); await rejects(() => inFlight,499);
  });
});

test('rejects oversized declared, chunked, decompressed, and cumulative downloads without saving', async t => {
  let discarded = false;
  const unopened = new ReadableStream({cancel(){discarded=true;}});
  await use({maxBytes:10,fetchImpl:async()=>new Response(unopened,{headers:{'content-length':'11'}})}, d =>
    rejects(() => d.download('https://sites.example.test/a'),413));
  assert.equal(discarded,true);
  await use({maxBytes:10,fetchImpl:async()=>new Response('123456')}, async d => {
    assert.equal((await d.download('https://files.example.test/1')).body.length,6);
    await rejects(() => d.download('https://files.example.test/2'),413);
  });
  await use({maxBytes:10,fetchImpl:async()=>new Response('A'.repeat(11))}, d => rejects(()=>d.download('https://files.example.test/chunk'),413));
  const zipped = zlib.gzipSync(Buffer.alloc(2048, 65)); assert.ok(zipped.length < 128);
  const origin = http.createServer((_req,res)=>{res.writeHead(200,{'content-encoding':'gzip'});res.end(zipped);});
  await new Promise(resolve=>origin.listen(0,'127.0.0.1',resolve)); t.after(()=>new Promise(resolve=>origin.close(resolve)));
  await use({maxBytes:128,requestImpl:(opts,cb)=>http.request({...opts,hostname:'127.0.0.1',port:origin.address().port},cb)}, d=>
    rejects(()=>d.download('http://paper.example.test/bounded'),413));
});

test('distinguishes DNS, initial-response and idle-body stalls, while an active slow download keeps making progress',async()=>{
  const never=()=>new Promise(()=>{}), url='https://papers.example.test/throttled';
  await use({headersTimeoutMs:30,lookup:never,fetchImpl:never},d=>assert.rejects(d.download(url),e=>e.status===504&&/域名解析/.test(e.message)));
  await use({headersTimeoutMs:30,fetchImpl:never},d=>assert.rejects(d.download(url),e=>e.status===504&&/等待响应/.test(e.message)));
  await use({idleTimeoutMs:30,fetchImpl:async()=>new Response(new ReadableStream({start(c){c.enqueue(Buffer.from('part'));}}))},
    d=>assert.rejects(d.download(url),e=>e.status===504&&/新数据/.test(e.message)));
  const body=new ReadableStream({start(c){let n=0;this.t=setInterval(()=>{c.enqueue(Buffer.from('x'));if(++n===6){clearInterval(this.t);c.close();}},30);},cancel(){clearInterval(this.t);}});
  await use({headersTimeoutMs:80,idleTimeoutMs:110,timeoutMs:2500,fetchImpl:async()=>new Response(body)},async d=>assert.equal((await d.download(url)).body.toString(),'xxxxxx'));
});

test('one same-hop GET retry can recover a stalled download without saving partial/duplicate papers or resetting budgets',async()=>{
  let calls=0, lookups=0, saved=0, discarded=false;
  const url='https://papers.example.test/file.pdf', full=Buffer.from('%PDF-1.4\ncomplete\n%%EOF');
  const stalled=()=>new Response(new ReadableStream({start(c){c.enqueue(Buffer.from('123'));},cancel(){discarded=true;}}),{headers:{'content-type':'application/pdf'}});
  const fetchImpl=async u=>{assert.equal(u,url);return ++calls === 1 ? stalled() : new Response(full,{headers:{'content-type':'application/pdf'}});};
  const opts={lookup:async()=>{lookups++;return [a4];},idleTimeoutMs:35,fetchImpl,timeoutMs:2000};
  const store={createPaper(input){saved++;assert.deepEqual(input.buffer,full);return {id:'saved'};}};
  assert.deepEqual(await importRemote(store,url,opts),{id:'saved'});
  assert.deepEqual([calls,lookups,saved,discarded],[2,1,1,true]);
  calls=0;await rejects(()=>importRemote(store,url,{...opts,maxBytes:full.length+2}),413);
  assert.equal(saved,1);assert.equal(calls,2);
  calls=0;await use({fetchImpl:async()=>{calls++;return new Response(null,{status:403});}},d=>rejects(()=>d.download(url),502));
  assert.equal(calls,1);
});

test('HTTP import: DOI-like landing/redirect to PDF, arXiv, open HTML fallback and original metadata', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-links-'));
  const calls = [];
  const html = (pdf, paragraph) => '<html><head><meta name="citation_title" content="Fixture Study">' +
    (pdf ? '<meta name="citation_pdf_url" content="' + pdf + '">' : '') +
    '</head><body><article><h1>Fixture Study</h1><p>' + paragraph + '</p></article></body></html>';
  const prose = 'A complete and readable open article describes the materials and methods of this synthetic study.';
  const pdfBytes = Buffer.from('%PDF-1.4\nfixture\n%%EOF');
  const response = (body, type, extras={}) => new Response(body,{headers:{'content-type':type,...extras}});
  const fetchImpl = async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect,'manual'); assert.ok(!Object.keys(options.headers).some(k=>/authorization|cookie|referer/i.test(k)));
    const u = new URL(url);
    if (u.hostname === 'arxiv.org' && u.pathname === '/pdf/2401.01234v2') return response(pdfBytes, 'application/octet-stream');
    switch (u.pathname) {
      case '/doi': return new Response(null,{status:302,headers:{location:'https://journal.example.test/study'}});
      case '/study': return response(html('/assets/get?article=1',prose),'text/html; charset=UTF-8');
      case '/assets/get': return response(pdfBytes,'application/octet-stream',{'content-disposition':"attachment; filename*=UTF-8''Paper%20study.pdf"});
      case '/open': return response(html('/gone.pdf',prose),'text/html');
      case '/gone.pdf': return new Response('Not found',{status:404});
      case '/restricted': return response('<html><head><title>Access denied</title></head><body>Log in</body></html>','text/html');
      case '/plain': return response('无扩展名的 UTF-8 直链。','application/octet-stream');
      case '/unsupported': return response(Buffer.from([0,1,70,3]),'application/zip');
      case '/large': return response('Not fetched','text/html',{'content-length':'8388609'});
      default: throw Error('Unexpected fixture request');
    }
  };
  const srv = createServer({dataDir, remoteImportOptions:{lookup:mockLookup, fetchImpl}});
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>srv.close(resolve));
    if(path.dirname(path.resolve(dataDir))===path.resolve(os.tmpdir()) && path.basename(dataDir).startsWith('paperdesk-links-')) {
      await fs.rm(dataDir,{recursive:true,force:true});
    }
  });
  const base = 'http://127.0.0.1:' + srv.address().port;
  const ingest = async url => {
    const reply = await fetch(base+'/api/papers/import-url',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url})});
    return {status:reply.status,...await reply.json()};
  };
  const doiUrl = 'https://ids.example.test/doi';
  const byDoi = await ingest(doiUrl); assert.equal(byDoi.status,201,byDoi.error);
  assert.equal(byDoi.paper.title,'Fixture Study'); assert.equal(byDoi.paper.filename,'Paper study.pdf'); assert.equal(byDoi.paper.sourceUrl,doiUrl);
  assert.deepEqual(Buffer.from(await (await fetch(base+'/api/papers/'+byDoi.paper.id+'/pdf')).arrayBuffer()),pdfBytes);
  assert.deepEqual(calls.slice(0,3),[doiUrl,'https://journal.example.test/study','https://journal.example.test/assets/get?article=1']);
  const arxiv = 'https://arxiv.org/abs/2401.01234v2';
  const ax = await ingest(arxiv); assert.equal(ax.status,201,ax.error); assert.equal(ax.paper.sourceUrl,arxiv);
  assert.equal(calls[3],'https://arxiv.org/pdf/2401.01234v2');
  const open = await ingest('https://journal.example.test/open'); assert.equal(open.status,201,open.error); assert.equal(open.paper.kind,'text');
  assert.match((await (await fetch(base+'/api/papers/'+open.paper.id+'/text')).json()).pages[0].text,/synthetic study/);
  const plain = await ingest('https://files.example.test/plain'); assert.equal(plain.status,201,plain.error); assert.equal(plain.paper.kind,'text');
  assert.equal((await ingest('https://journal.example.test/restricted')).status,422);
  assert.equal((await ingest('https://journal.example.test/unsupported')).status,415);
  assert.equal((await ingest('https://journal.example.test/large')).status,413);
  assert.equal((await (await fetch(base+'/api/papers')).json()).papers.length,4);
});
