'use strict';

// No live account, real paper or external network is used here. Exercise the
// actual HTTP API and the real disk store against a disposable loopback model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const PDF = '%PDF-1.4\n1 0 obj\n<</Type/Catalog>>\nendobj\n%%EOF';
const { createServer } = require('../server.cjs');
const { endpointFor, isLoopbackUrl, chooseSources } = require('../lib/ai.cjs');

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function close(s) {
  if (!s?.listening) return;
  const closed = new Promise(resolve => s.close(resolve));
  s.closeAllConnections();
  await closed;
}
async function json(base, route, method = 'GET', body) {
  const opts = { method };
  if (body !== undefined) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
  const response = await fetch(base + route, opts);
  return { status: response.status, data: await response.json() };
}
async function rig(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-test-ai-'));
  const servers = [];
  // Refuse to clean any directory other than the exact temp directory created
  // by the fixture. Cleanup uses Node path APIs on the same platform.
  t.after(async () => {
    for (const s of servers) await close(s);
    assert.equal(path.dirname(path.resolve(dataDir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dataDir), /^paperdesk-test-ai-[\w-]+$/);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  async function app() {
    const server = createServer({ dataDir }); servers.push(server);
    return { base: await listen(server), server };
  }
  const { base, server } = await app();
  const upload = await fetch(base + '/api/papers', {
    method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-Filename': 'test-paper.pdf' },
    body: Buffer.from(PDF),
  });
  assert.equal(upload.status, 201);
  const paper = (await upload.json()).paper;
  const r = { base, server, id: paper.id, dataDir, calls: [], mode: 'ok', app };
  const provider = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    r.calls.push({ url: req.url, method:req.method, body, auth: req.headers.authorization || '' });
    if (r.mode === 'redirect') { res.writeHead(307, { location: '/must-not-receive' }); res.end(); return; }
    if (r.mode === 'auth-fail') { res.writeHead(401); res.end(JSON.stringify({ error: { message: 'should not relay ' + req.headers.authorization } })); return; }
    if (r.mode === 'bad-json') { res.end('not json'); return; }
    if (r.mode === 'big') { res.writeHead(200, { 'Transfer-Encoding': 'chunked' }); res.end('x'.repeat(580 * 1024)); return; }
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && /\/models$/.test(req.url)) {
      if (r.modelsHook) { await r.modelsHook(req, res); return; }
      res.end(JSON.stringify({object:'list', data:[
        {id:'test/alpha', supported_reasoning_efforts:[{effort:'low'},{effort:'high'},{effort:'max'},{effort:'not-exposed'}]},
        {id:'test/beta'}, {id:'test/beta'}, {id:''}, {id:'invalid\nmodel'},
      ]})); return;
    }
    if (r.mode === 'effort-rejected') { res.writeHead(400); res.end('{}'); return; }
    if ((body.input === 'Reply with OK.' || body.messages?.at(-1)?.content === 'Reply with OK.')) {
      res.end(JSON.stringify(body.messages ? {choices:[{message:{content:'OK'}}]} : {object:'response',status:'completed',output_text:'OK'})); return;
    }
    if (r.answerHook) {
      const text = await r.answerHook(JSON.parse(body.input ?? body.messages.at(-1).content));
      res.end(JSON.stringify(body.messages ? {choices:[{message:{content:text}}]} : {object:'response',status:'completed',output_text:text})); return;
    }
    if (req.url === '/v1/responses') {
      const input = JSON.parse(body.input);
      const ref = '[p.' + input.evidence[0].page + ']';
      const secret = String(req.headers.authorization || '');
      const msg = {
        type: 'message', role: 'assistant', status: 'completed', content: [
          { type: 'input_text', text: 'should not appear in answer' },
          { type: 'output_text', text: '标准 Responses 文本 ' + ref },
          { type: 'output_text', text: '第二段。' },
        ],
      };
      const leak = { message: 'must not leak ' + secret };
      const object = { object: 'response', status: 'completed' };
      let output;
      switch (r.mode) {
        case 'responses-top': output = { ...object, output_text: '聚合文本 ' + ref }; break;
        case 'responses-error': output = { ...object, error: leak, output: [msg] }; break;
        case 'responses-partial': output = { ...object, status: 'incomplete', output: [msg] }; break;
        case 'responses-item-partial': output = { ...object, output: [{ ...msg, status: 'in_progress' }] }; break;
        case 'responses-refusal': output = { ...object, output: [{ ...msg, content: [{ type: 'refusal', refusal: 'cannot comply' }] }] }; break;
        case 'responses-wrong-schema': output = { choices: [{ message: { content: 'wrong wire API' } }] }; break;
        case 'responses-text-key': output = { ...object, output_text: secret + ' ' + ref }; break;
        case 'responses-sse': res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: ' + JSON.stringify(leak) + '\n\n'); return;
        default: output = { ...object, output: [
          { type: 'reasoning', content: [{ type: 'output_text', text: 'private reasoning' }] }, msg,
          { type: 'function_call', name: 'unused', arguments: 'not user-visible' },
        ] };
      }
      res.end(JSON.stringify(output)); return;
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end('{}'); return; }
    const evidence = JSON.parse(body.messages.at(-1).content).evidence;
    const content = r.mode === 'invalid-citation' ? 'Unverified [p.998]' : r.mode === 'echo'
      ? 'echoed ' + req.headers.authorization : '消融实验在此页 [p.' + evidence[0].page + ']。';
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  servers.push(provider);
  r.provider = await listen(provider);
  r.paperPath = '/api/papers/' + paper.id;
  r.settings = (obj) => json(r.base, '/api/settings', 'PUT', obj);
  r.addText = pages => json(r.base, r.paperPath + '/text', 'POST', { pages });
  r.chat = input => json(r.base, r.paperPath + '/chat', 'POST', input);
  r.state = () => json(r.base, r.paperPath + '/state');
  return r;
}

test('normalizes bare host, provider prefix, v1 and full endpoint; remote plain HTTP is forbidden', () => {
  assert.equal(endpointFor('https://company.example'), 'https://company.example/v1/chat/completions');
  assert.equal(endpointFor('https://company.example/openai/v1/'), 'https://company.example/openai/v1/chat/completions');
  assert.equal(endpointFor('https://company.example/api/chat/completions/'), 'https://company.example/api/chat/completions');
  assert.equal(isLoopbackUrl('http://[::1]:8080/v1'), true);
  assert.equal(isLoopbackUrl('http://localhost.example:8080/v1'), false);
  for (const url of ['http://company.example/v1', 'http://192.168.4.2/v1', 'https://secret@company.example/v1',
    'https://api.example/v1?key=value', 'https://api.example/v1#token', 'ftp://host/model', 'not a URL']) {
    assert.throws(() => endpointFor(url));
  }
});

test('retrieves current and relevant pages without uploading arbitrary text; focuses selected evidence', () => {
  const pages = [{ page: 1, text: '第一章预备知识' }, { page: 2, text: 'Unrelated unrelated.' }, { page: 3, text: 'The evaluation includes an ablation study showing 4%' }];
  assert.deepEqual(chooseSources(pages, '消融实验怎么设计？', 1, '').map(s => s.page), [1, 3]);
  assert.deepEqual(chooseSources(pages, '这句什么意思？', 3, 'ablation study'), [{ page: 3, excerpt: 'ablation study' }]);
  assert.deepEqual(chooseSources(pages, 'translate', null, 'ablation study'), [{ page: 3, excerpt: 'ablation study' }]);
  const many = Array.from({length: 15}, (_, i) => ({ page: i + 1, text: (i ? 'method abc '.repeat(500) : 'x '.repeat(5000) + 'targetToken hypothesis') }));
  const matches = chooseSources(many, 'targetToken hypothesis method', 1, '');
  assert.ok(matches[0].excerpt.includes('targetToken'));
  assert.ok(matches.length <= 4 && matches.every(s => s.excerpt.length <= 2402));
  const long=Array.from({length:100},(_,i)=>({page:i+1,text:'Fixture content on logical page '+(i+1)+'. '+ 'Appendix row. '.repeat(255)}));
  assert.deepEqual(chooseSources(long,'这张图是什么意思？',50,'').map(r=>r.page),[50]);
});

test('explicit legacy document scope waits for the complete index and eagerly sends short papers; quotes stay isolated', async t => {
  const r = await rig(t), q = {question:'总结整篇论文。',page:1,scope:'document',expectedPages:3};
  await r.settings({baseUrl:r.provider,model:'reader'});
  await json(r.base,'/api/papers/text','POST',{filename:'other.txt',text:'OTHER_LIBRARY_SENTINEL'});
  await r.addText([{page:1,text:'First page'}]);
  let out = await r.chat(q);
  assert.equal(out.data.code,'INDEX_INCOMPLETE'); assert.equal(r.calls.length,0);
  await r.addText([{page:2,text:''},{page:3,text:'The never-visited final result is 972.'}]);
  r.answerHook = ({evidence}) => evidence.at(-1).excerpt + ' [p.'+evidence.at(-1).page+']';
  out = await r.chat(q);
  assert.equal(out.status,200); assert.match(out.data.answer,/972.*\[p\.3\]/);
  assert.deepEqual(out.data.coverage,{mode:'full',totalPages:3,indexedPages:3,readablePages:2,sourcePages:2,requests:1});
  assert.deepEqual(out.data.messages.at(-1).coverage,out.data.coverage);
  const posted = JSON.parse(r.calls[0].body.messages.at(-1).content);
  assert.deepEqual(posted.evidence,out.data.sources); assert.equal(posted.readingPage,1);
  assert.equal(posted.coverage.mode,'full'); assert.ok(!JSON.stringify(r.calls).includes('OTHER_LIBRARY_SENTINEL'));
  out = await r.chat({...q,scope:'thorough',quote:'First',question:'Translate it.'});
  assert.deepEqual(JSON.parse(r.calls[1].body.messages.at(-1).content),{question:'Translate it.',evidence:[{page:1,excerpt:'First'}]});
  const longQuote='原文'.repeat(5000);
  out = await r.chat({...q,scope:'thorough',quote:longQuote});
  assert.equal(out.status,200);assert.deepEqual(JSON.parse(r.calls[2].body.messages.at(-1).content),{question:q.question,evidence:[{page:1,excerpt:longQuote}]});
  assert.equal((await r.chat({...q,quote:longQuote+'字'})).data.code,'FIELD_TOO_LONG');assert.equal(r.calls.length,3);
  out = await r.chat({...q,question:'Compare pages 1 and 5'});
  assert.equal(out.data.code,'NO_PAGE_TEXT');assert.match(out.data.error,/第 5 页/);assert.equal(r.calls.length,3);
});

test('confirmed multi-pass reading covers a long imported text without gaps; synthesized citations refer to verified original quotes', async t => {
  const r = await rig(t);
  await r.settings({baseUrl:r.provider,model:'reader',apiStyle:'responses'});
  const source = Array.from({length:13},(_,i)=>'Page '+(i+1)+' seed. '+(i%2?'evidence章 ':'Results 🦋 ').repeat(700));
  source[11]+=' FINAL_VALUE=972';
  const imported = await json(r.base,'/api/papers/text','POST',{filename:'synthetic.txt',text:source.join('\f')});
  assert.equal(imported.status,201);
  const chat = data => json(r.base,'/api/papers/'+imported.data.paper.id+'/chat','POST',data);
  const q = {question:'Compare the results across the whole paper.',page:1,scope:'thorough'};
  let response = await chat(q); assert.equal(response.status,409); assert.equal(response.data.code,'CONFIRM_FULL_READ');
  const expected = response.data.requests; assert.ok(expected>=3&&expected<=11); assert.equal(r.calls.length,0);
  assert.equal((await chat({...q,confirmRequests:1})).data.code,'CONFIRM_FULL_READ'); assert.equal(r.calls.length,0);
  const parts = new Map(); let stage = 0;
  r.answerHook = input => {
    if (input.section) {
      assert.equal(input.section,++stage);
      for (const r of input.evidence) parts.set(r.page,(parts.get(r.page)||'')+r.excerpt);
      const selected = input.evidence.find(r=>r.excerpt.includes('FINAL_VALUE=972'));
      const r = selected || input.evidence[0], quote = selected ? 'FINAL_VALUE=972' : r.excerpt.slice(0,30);
      return JSON.stringify([{page:r.page,quote,note:'Relevant source.'},{page:2000,quote:'not actually seen',note:'invalid'}]);
    }
    const found = input.evidence.find(r=>r.excerpt==='FINAL_VALUE=972');
    assert.equal(input.coverage.mode,'thorough'); assert.equal(found.page,12);
    assert.ok(!JSON.stringify(input).includes('not actually seen'));
    return 'The final value was 972 [p.12]; unknown [p.2000].';
  };
  response = await chat({...q,confirmRequests:expected});
  assert.equal(response.status,200);
  assert.equal(r.calls.length,expected); assert.equal(stage,expected-1);
  for (let i=0;i<source.length;i++) assert.equal(parts.get(i+1),source[i]);
  assert.deepEqual([...parts.keys()],source.map((_,i)=>i+1));
  assert.equal(response.data.coverage.sourcePages,13);
  assert.ok(response.data.sources.some(r=>r.page===12&&r.excerpt==='FINAL_VALUE=972'));
  assert.ok(response.data.sources.every(r=>source[r.page-1].includes(r.excerpt)));
  assert.match(response.data.answer,/972 \[p\.12\]/); assert.ok(!response.data.answer.includes('[p.2000]'));
});

test('failure of a reading section does not silently synthesize from a partial document or save answers', async t => {
  const r = await rig(t); await r.settings({baseUrl:r.provider,model:'reader'});
  await r.addText([{page:1,text:'more than one chunk. '.repeat(3200)}]);
  const question={question:'Read all pages',scope:'thorough',expectedPages:1};
  const count=(await r.chat(question)).data.requests;
  r.answerHook = input=>input.section===1?'[{"page":1,"quote":"more than one chunk.","note":"fixture"}]':'not valid model notes';
  const failed=await r.chat({...question,confirmRequests:count});
  assert.equal(failed.status,502); assert.equal(failed.data.code,'READ_SECTION_FAILED');
  assert.match(failed.data.error,/2\//); assert.equal(r.calls.length,2); assert.deepEqual((await r.state()).data.messages,[]);
});

test('settings are local until a question; protected key is never returned, boundary and missing text failures send nothing', async t => {
  const r = await rig(t);
  const empty = await json(r.base, '/api/settings');
  assert.equal(empty.data.configured, false);
  let out = await r.chat({ question: '还没设置。', page: 1 });
  assert.equal(out.status, 409); assert.equal(out.data.code, 'AI_NOT_CONFIGURED');
  const sentinel = 'fixture-key-not-a-real-credential';
  let s = await r.settings({ baseUrl: r.provider + '/v1', model: 'fake-instruct', apiKey: sentinel });
  assert.equal(s.status, 200); assert.equal(s.data.hasKey, true); assert.equal(s.data.keyStorage, 'windows-dpapi');
  assert.equal(s.data.configured, true); assert.ok(!JSON.stringify(s.data).includes(sentinel));
  assert.equal((await json(r.base, '/api/settings')).data.hasKey, true);
  const disk = await fs.readFile(path.join(r.dataDir, 'ai-settings.json'), 'utf8');
  assert.ok(!disk.includes(sentinel)); assert.deepEqual(Object.keys(JSON.parse(disk)).sort(), ['apiStyle', 'baseUrl', 'model']);
  const insecure = await r.settings({ baseUrl: 'http://192.168.1.22/api', model: 'x' });
  assert.equal(insecure.status, 400);
  assert.equal((await json(r.base, '/api/settings')).data.baseUrl, r.provider + '/v1');
  out = await r.chat({ question: '扫描页如何？', page: 1 });
  assert.equal(out.status, 422); assert.equal(out.data.code, 'NO_PAPER_TEXT');
  s = await r.settings({ baseUrl: 'https://private.example.invalid/v1', model: 'private' }); // never contacted
  assert.equal(s.data.hasKey, false); assert.equal(s.data.keyRequired, true);
  out = await r.chat({ question: '别发送。', page: 1 });
  assert.equal(out.status, 409); assert.equal(out.data.code, 'API_KEY_REQUIRED');
  assert.deepEqual(r.calls, []); assert.deepEqual((await r.state()).data.messages, []);
});

test('real store and HTTP round-trip: local no-key model, selected text only, citations, persisted messages and nonsecret settings', async t => {
  const r = await rig(t);
  const notForProvider = 'UNRELATED_LOCAL_ONLY_BETA';
  await r.addText([{ page: 1, text: 'The introduction. ' + notForProvider }, { page: 2, text: 'The ablation improves accuracy by 3%. More context not requested.' }]);
  const s = await r.settings({ baseUrl: r.provider + '/v1', model: 'fixture' });
  assert.equal(s.data.hasKey, false); assert.equal(s.data.configured, true);
  const q = await r.chat({ question: '解释这个结果。', page: 2, quote: 'The ablation improves accuracy by 3%.' });
  assert.equal(q.status, 200); assert.match(q.data.answer, /\[p\.2\]/);
  assert.deepEqual(q.data.sources, [{ page: 2, excerpt: 'The ablation improves accuracy by 3%.' }]);
  assert.deepEqual(q.data.messages.map(m => m.role), ['user', 'assistant']);
  assert.ok(q.data.messages.every(m => Number.isFinite(Date.parse(m.createdAt))));
  assert.equal(r.calls.length, 1); assert.equal(r.calls[0].url, '/v1/chat/completions');
  assert.equal(r.calls[0].auth, ''); assert.equal(r.calls[0].body.model, 'fixture');
  assert.deepEqual(r.calls[0].body.messages.map(m => m.role), ['system','user']);
  const posted = JSON.stringify(r.calls[0].body);
  assert.ok(!posted.includes(notForProvider) && !posted.includes('More context not requested') && !posted.includes('%PDF'));
  const doc = await r.state();
  assert.deepEqual(doc.data.messages, q.data.messages);
  assert.equal((await r.settings({ baseUrl: r.provider + '/v1', model: 'fixture', apiKey: 'temp-fixture-key' })).data.hasKey, true);
  await close(r.server);
  const fresh = await r.app(); r.base = fresh.base;
  const after = await json(r.base, '/api/settings');
  assert.deepEqual([after.data.baseUrl, after.data.model, after.data.hasKey], [r.provider + '/v1', 'fixture', true]);
  assert.deepEqual((await r.state()).data.messages, doc.data.messages);
});

test('upstream failures neither mutate history nor expose echoed secrets; redirects are not followed', async t => {
  const r = await rig(t);
  const key = 'test-private-fake-token';
  await r.settings({ baseUrl: r.provider + '/v1/chat/completions', model: 'fixture', apiKey: key });
  await r.addText([{ page: 7, text: 'Neutral source evidence.' }]);
  const first = await r.chat({ question: 'Prior session question is private.', page: 7 });
  assert.equal(first.status, 200);
  const history = first.data.messages;
  for (const [mode, code] of [['auth-fail','PROVIDER_ERROR'], ['redirect','PROVIDER_REDIRECT'], ['bad-json','BAD_PROVIDER_JSON'], ['big','PROVIDER_TOO_LARGE']]) {
    r.mode = mode;
    const out = await r.chat({ question: '当前问题', page: 7 });
    assert.equal(out.status, 502); assert.equal(out.data.code, code);
    assert.ok(!JSON.stringify(out.data).includes(key)); assert.deepEqual((await r.state()).data.messages, history);
  }
  assert.equal(r.calls.length, 5);
  assert.ok(r.calls.every(c => c.url === '/v1/chat/completions' && c.auth === 'Bearer ' + key));
  assert.ok(!JSON.stringify(r.calls.at(-1).body).includes('Prior session question'));
  r.mode = 'invalid-citation';
  let out = await r.chat({ question: '验证证据。', page: 7 });
  assert.equal(out.status, 200);
  assert.ok(!out.data.answer.includes('[p.998]') && !out.data.answer.includes('[p.7]')); // do not invent citations
  assert.match(out.data.answer, /未核实|未给出/);
  r.mode = 'echo'; out = await r.chat({ question: '正常问题。', page: 7 });
  assert.ok(!JSON.stringify(out.data).includes(key));
  await r.settings({ baseUrl: r.provider + '/v1/chat/completions', model: 'fixture', clearKey: true });
  assert.equal((await json(r.base, '/api/settings')).data.hasKey, false);
});

// Re-create the server in a second OS process as well as a new JS instance.
// IPC only communicates ephemeral listen addresses and a shutdown signal.
test('actual Node process restart retains history/settings and decrypts the protected key for its exact gateway', { timeout: 20000 }, async t => {
  const { fork } = require('node:child_process');
  const { once } = require('node:events');
  const r = await rig(t);
  const bootstrap = path.join(r.dataDir, 'isolated-test-server.cjs');
  const moduleName = path.resolve(__dirname, '..', 'server.cjs');
  await fs.writeFile(bootstrap, [
    "'use strict';",
    'const s = require(' + JSON.stringify(moduleName) + ').createServer({dataDir:__dirname});',
    "process.on('message', m => { if (m === 'stop') { s.close(() => process.exit(0)); s.closeAllConnections(); } });",
    "s.listen(0, '127.0.0.1', () => process.send(s.address().port));",
  ].join('\n'));
  const children = [];
  t.after(() => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(); });
  async function start() {
    const child = fork(bootstrap, [], { windowsHide: true, silent: true, execArgv: [], env: { ...process.env, NODE_OPTIONS: '' } });
    children.push(child);
    const wait = once(child, 'message');
    const earlyExit = new Promise((_, reject) => child.once('exit', (code, sig) => reject(new Error('test process exited ' + (code ?? sig)))));
    const [port] = await Promise.race([wait, earlyExit]);
    return { child, base: 'http://127.0.0.1:' + port };
  }
  async function stop(child) {
    const done = once(child, 'exit'); child.send('stop');
    const [code] = await done; assert.equal(code, 0);
  }
  const one = await start();
  let data = await json(one.base, '/api/settings', 'PUT', { baseUrl: r.provider + '/v1', model: 'isolated', apiKey: 'fixture-session-only' });
  assert.equal(data.data.hasKey, true);
  data = await json(one.base, r.paperPath + '/chat', 'POST', { question: 'Explain.', quote: 'The fixture is immutable.', page: 3 });
  assert.equal(data.status, 200);
  assert.deepEqual(r.calls.map(c => c.auth), ['Bearer fixture-session-only']);
  const saved = data.data.messages;
  await stop(one.child);
  const two = await start();
  const publicConfig = (await json(two.base, '/api/settings')).data;
  assert.equal(publicConfig.hasKey, true);
  assert.equal(publicConfig.baseUrl, r.provider + '/v1');
  assert.equal(publicConfig.model, 'isolated');
  assert.deepEqual((await json(two.base, r.paperPath + '/state')).data.messages, saved);
  const restored = await json(two.base, r.paperPath + '/chat','POST',{question:'restored',page:3,quote:'Neutral'});
  assert.equal(restored.status,200); assert.equal(r.calls.at(-1).auth,'Bearer fixture-session-only');
  async function scan(dir) {
    for (const ent of await fs.readdir(dir,{withFileTypes:true})) {
      const target=path.join(dir,ent.name); if (ent.isDirectory()) await scan(target);
      if (ent.isFile()) {
        const data=await fs.readFile(target);
        assert.ok(!data.includes(Buffer.from('fixture-session-only')) && !data.includes(Buffer.from('fixture-session-only','utf16le')));
      }
    }
  }
  await scan(r.dataDir);
  await stop(two.child);
});

test('Responses URL selection keeps HTTPS restriction and rejects conflicting or doubled paths before writing', async t => {
  const r = await rig(t);
  assert.equal(endpointFor('https://company.example', 'responses'), 'https://company.example/v1/responses');
  assert.equal(endpointFor('https://company.example/openai/v1/', 'responses'), 'https://company.example/openai/v1/responses');
  assert.equal(endpointFor('https://company.example/openai/v1/responses/', 'responses'), 'https://company.example/openai/v1/responses');
  assert.throws(() => endpointFor('http://192.168.8.1/v1', 'responses'), e => e.code === 'INSECURE_URL');
  for (const [style, suffix] of [['responses','/chat/completions'], ['chat','/responses'], ['responses','/chat/completions/responses'],
    ['chat','/responses/chat/completions'], ['responses','/responses/responses']]) {
    const bad = await r.settings({baseUrl: r.provider + '/v1' + suffix, model: 'fixture', apiStyle: style});
    assert.equal(bad.status,400); assert.match(bad.data.code, /API_STYLE_MISMATCH|INVALID_API_ENDPOINT/);
  }
  let bad = await r.settings({baseUrl: r.provider + '/v1', model:'fixture', apiStyle:'other'});
  assert.equal(bad.status, 400); assert.equal(bad.data.code, 'INVALID_API_STYLE');
  bad = await r.settings({baseUrl: 'http://company.example.invalid/v1', model:'fixture', apiStyle:'responses'});
  assert.equal(bad.status,400); assert.equal(bad.data.code, 'INSECURE_URL');
  assert.equal((await json(r.base, '/api/settings')).data.configured, false);
  assert.equal(r.calls.length, 0);
});

test('Responses uses store:false, stream:false and bounded evidence; accepts canonical or aggregate text; key never returned', async t => {
  const r = await rig(t);
  const key = 'fake-responses-fixture-key';
  let settings = await r.settings({baseUrl:r.provider + '/v1/responses', model:'fixture', apiStyle:'responses', apiKey:key});
  assert.equal(settings.status,200);
  assert.equal(settings.data.apiStyle, 'responses'); assert.equal(settings.data.hasKey,true);
  assert.ok(!JSON.stringify(settings.data).includes(key));
  await r.addText([{ page:1,text:'LOCAL_ONLY_NOT_SENT' },{page:2,text:'A selected quote. Not material I selected.'}]);
  let call = await r.chat({question:'解释一下。',page:2,quote:'A selected quote.'});
  assert.equal(call.status,200);
  assert.match(call.data.answer, /标准 Responses 文本 \[p\.2\]/);
  assert.match(call.data.answer,/第二段/);
  assert.doesNotMatch(call.data.answer,/private reasoning|should not appear|not user-visible/);
  assert.deepEqual(call.data.sources,[{page:2, excerpt:'A selected quote.'}]);
  let upstream = r.calls[0];
  assert.equal(upstream.url,'/v1/responses'); assert.equal(upstream.auth,'Bearer ' + key);
  assert.deepEqual(Object.keys(upstream.body).sort(),['input','instructions','model','store','stream']);
  assert.equal(upstream.body.store,false); assert.equal(upstream.body.stream,false);
  assert.match(upstream.body.instructions,/\[p\.2\]/);
  assert.deepEqual(JSON.parse(upstream.body.input),{question:'解释一下。',evidence:call.data.sources});
  assert.ok(!JSON.stringify(upstream.body).includes('LOCAL_ONLY_NOT_SENT'));
  r.mode='responses-top';
  call = await r.chat({question:'新问题。',page:2,quote:'A selected quote.'});
  assert.equal(call.status,200); assert.equal(call.data.answer,'聚合文本 [p.2]');
  assert.ok(!JSON.stringify(r.calls[1].body).includes('解释一下。'));
  r.mode='responses-text-key';
  call = await r.chat({question:'再问',page:2,quote:'A selected quote.'});
  assert.equal(call.status,200); assert.ok(!JSON.stringify(call.data).includes(key));
  assert.ok(!(await fs.readFile(path.join(r.dataDir,'ai-settings.json'),'utf8')).includes(key));
  assert.ok(!JSON.stringify((await r.state()).data.messages).includes(key));
  await close(r.server);
  const fresh = await r.app(); r.base=fresh.base;
  settings=await json(r.base,'/api/settings');
  assert.equal(settings.data.apiStyle,'responses'); assert.equal(settings.data.hasKey,true);
});

test('Responses failure, incomplete, malformed and streaming payloads cannot become answers or change history', async t => {
  const r=await rig(t), key='responses-failure-secret-in-test-only';
  await r.settings({baseUrl:r.provider+'/v1',model:'fixture',apiStyle:'responses',apiKey:key});
  const input={question:'测试此引文。',page:1,quote:'Neutral test sentence.'};
  const success=await r.chat(input);
  assert.equal(success.status,200);
  const old=success.data.messages;
  const cases=[
    ['responses-error','PROVIDER_RESPONSE_FAILED'],['responses-partial','PROVIDER_RESPONSE_FAILED'],
    ['responses-item-partial','PROVIDER_RESPONSE_FAILED'],['responses-refusal','EMPTY_RESPONSE'],
    ['responses-wrong-schema','EMPTY_RESPONSE'],['responses-sse','BAD_PROVIDER_JSON'],
    ['auth-fail','PROVIDER_ERROR'],['redirect','PROVIDER_REDIRECT'],
  ];
  for (const [mode,code] of cases) {
    r.mode=mode; const result=await r.chat(input);
    assert.equal(result.status,502); assert.equal(result.data.code, code);
    assert.ok(!result.data.answer && !JSON.stringify(result.data).includes(key));
    assert.deepEqual((await r.state()).data.messages,old);
  }
  assert.equal(r.calls.length,1+cases.length);
});

test('old settings file lacking apiStyle uses Chat Completions and changes protocol only when requested', async t => {
  const r=await rig(t);
  await fs.writeFile(path.join(r.dataDir,'ai-settings.json'),JSON.stringify({baseUrl:r.provider+'/v1',model:'old-model'}));
  const s=(await json(r.base,'/api/settings')).data;
  assert.equal(s.apiStyle,'chat'); assert.equal(s.hasKey,false); assert.equal(s.model,'old-model');
  let call=await r.chat({question:'old config',page:1,quote:'dummy'});
  assert.equal(call.status,200); assert.equal(r.calls[0].url,'/v1/chat/completions');
  assert.equal((await r.settings({apiStyle:'responses'})).data.apiStyle,'responses');
  assert.equal((await r.settings({model:'new-model'})).data.apiStyle,'responses');
  call=await r.chat({question:'new config',page:1,quote:'dummy'});
  assert.equal(call.status,200);
  assert.equal(r.calls[1].url,'/v1/responses'); assert.equal(r.calls[1].body.model,'new-model');
});

test('explicit empty-endpoint draft persists model/protocol but never a key, active connection, or outbound call', async t => {
  const r = await rig(t);
  const draft = { draft: true, baseUrl: '', model: 'fixture-draft-model', apiStyle: 'responses' };
  let result = await r.settings(draft);
  assert.equal(result.status, 200);
  function checkDraft(s) {
    assert.deepEqual(
      [s.baseUrl, s.model, s.apiStyle, s.configured, s.hasKey, s.endpointType, s.keyRequired],
      ['', 'fixture-draft-model', 'responses', false, false, 'unset', false]);
  }
  checkDraft(result.data);
  checkDraft((await json(r.base, '/api/settings')).data);
  const disk = JSON.parse(await fs.readFile(path.join(r.dataDir, 'ai-settings.json'), 'utf8'));
  assert.deepEqual(disk, { baseUrl: '', model: 'fixture-draft-model', apiStyle: 'responses' });
  await close(r.server);
  const fresh = await r.app(); r.base = fresh.base;
  checkDraft((await json(r.base, '/api/settings')).data);
  result = await r.chat({ question: 'Do not send.', page: 1, quote: 'Only a synthetic smoke fixture.' });
  assert.equal(result.status, 409); assert.equal(result.data.code, 'AI_NOT_CONFIGURED');
  assert.deepEqual((await r.state()).data.messages, []);
  for (const invalid of [
    { model: 'ordinary save', baseUrl: '' }, { draft: 'true', model: 'bad type', baseUrl: '' },
    { ...draft, model: '' }, { ...draft, model: 'invalid\nmodel' }, { draft: true, apiStyle: 'chat' },
    { ...draft, apiStyle: 'bogus' }, { ...draft, baseUrl: r.provider + '/v1' },
    { ...draft, apiKey: 'fake-fixture-only' }, { ...draft, apiKey: '' },
  ]) {
    result = await r.settings(invalid);
    assert.equal(result.status, 400);
    checkDraft((await json(r.base, '/api/settings')).data);
  }
  // Normal configuration is still possible; once it exists, no draft can
  // silently replace it, even if a remote key is cleared later.
  const config = { baseUrl: r.provider + '/v1', model: 'fixture-configured', apiStyle: 'chat', apiKey: 'fake-fixture-only' };
  assert.equal((await r.settings(config)).status, 200);
  for (const hasKey of [true, false]) {
    if (!hasKey) assert.equal((await r.settings({clearKey: true})).status, 200);
    result = await r.settings(draft);
    assert.equal(result.status, 409); assert.equal(result.data.code, 'DRAFT_CONFLICT');
    const current = (await json(r.base, '/api/settings')).data;
    assert.deepEqual([current.baseUrl,current.model,current.apiStyle,current.hasKey], [config.baseUrl,config.model,'chat',hasKey]);
  }
  assert.equal(r.calls.length, 0);
});

test('remote plain HTTP requires a URL-bound explicit opt-in; persists only destination consent, never a key or consent for a different URL', async t => {
  const r=await rig(t);
  const url='http://consent-fixture.invalid:8123/gateway/v1';
  const other='http://consent-fixture.invalid:8123/changed/v1';
  const key='never-real-consent-fixture';
  const options={baseUrl:url,model:'http-fixture',apiStyle:'responses'};
  for (const extra of [{},{allowInsecureHttp:false},{allowInsecureHttp:'true'},{allowInsecureHttp:1}]) {
    const out=await r.settings({...options,...extra,apiKey:key});
    assert.equal(out.status,400); assert.equal(out.data.code,'INSECURE_URL');
  }
  assert.equal((await r.settings({model:'http-fixture',allowInsecureHttp:true})).status,400);
  assert.equal((await r.settings({...options,baseUrl:'https://consent-fixture.invalid/v1',allowInsecureHttp:true})).status,400);
  let out=await r.settings({...options,allowInsecureHttp:true,apiKey:key});
  assert.equal(out.status,200); assert.deepEqual([out.data.baseUrl,out.data.insecureTransport,out.data.transportWarning,out.data.configured,out.data.keyRequired],[url,true,'INSECURE_HTTP',true,true]);
  assert.ok(!JSON.stringify(out.data).includes(key));
  const file=path.join(r.dataDir,'ai-settings.json');
  const disk=await fs.readFile(file,'utf8');
  assert.equal(JSON.parse(disk).allowedInsecureBaseUrl,url); assert.ok(!disk.includes(key));
  // Even with previous consent, an unrelated destination or omitted URL is not authorization.
  for (const change of [{baseUrl:other},{baseUrl:'http://other-host-fixture.invalid:8123/gateway/v1'},
    {baseUrl:'http://consent-fixture.invalid:8133/gateway/v1'}, {model:'edited'}, {allowInsecureHttp:true,model:'edited'}]) {
    assert.equal((await r.settings(change)).status,400);
    const state=(await json(r.base,'/api/settings')).data;
    assert.equal(state.baseUrl,url); assert.equal(state.hasKey,true);
  }
  // Simulated restart: authorization and the endpoint-bound protected key survive.
  await close(r.server); const fresh=await r.app(); r.base=fresh.base;
  let state=(await json(r.base,'/api/settings')).data;
  assert.deepEqual([state.baseUrl,state.insecureTransport,state.hasKey,state.configured,state.transportWarning],[url,true,true,true,'INSECURE_HTTP']);
  assert.equal((await r.settings({...options,allowInsecureHttp:true,clearKey:true})).data.hasKey,false);
  const noKey=await json(r.base,'/api/settings/test','POST',{});
  assert.equal(noKey.status,409); assert.equal(noKey.data.code,'API_KEY_REQUIRED');
  assert.equal((await r.settings({...options,allowInsecureHttp:true,apiKey:key})).data.hasKey,true);
  out=await r.settings({...options,baseUrl:other,allowInsecureHttp:true});
  assert.equal(out.data.baseUrl,other); assert.equal(out.data.hasKey,false);
  out=await r.settings({baseUrl:r.provider+'/v1',model:'local',apiStyle:'chat'});
  assert.deepEqual([out.data.insecureTransport,out.data.transportWarning],[false,null]);
  assert.ok(!Object.hasOwn(JSON.parse(await fs.readFile(file,'utf8')),'allowedInsecureBaseUrl'));
  assert.equal(r.calls.length,0); // settings and checks for missing keys never contacted a provider
});

test('explicit HTTP connection test is one fixed prompt; exact consent-bound endpoints, no real destination, no paper data or history on failures', async t => {
  const r=await rig(t);
  const builtInFetch=globalThis.fetch;
  const offline=new URL('http://provider-stub.invalid:9123/mock/v1');
  const offlineCalls=[];
  let mode='ok';
  // Intercept EVERY attempted non-loopback fetch BEFORE DNS/network. Real
  // transport is used solely for our fixture's 127.0.0.1 HTTP API.
  t.mock.method(globalThis,'fetch', async (destination,init={}) => {
    const u=new URL(String(destination));
    if (u.hostname==='127.0.0.1') return builtInFetch(destination,init);
    assert.equal(u.origin,offline.origin,'no real upstream is allowed in this test');
    const body=JSON.parse(init.body);
    offlineCalls.push({url:u.href,auth:init.headers.Authorization,body,mode:init.redirect,method:init.method});
    if (mode==='error') return new Response('upstream echoed '+init.headers.Authorization,{status:503});
    const probe=body.input==='Reply with OK.' || body.messages?.at(-1)?.content==='Reply with OK.';
    const text=probe ? (mode==='mismatch' ? 'A different reply' : 'OK') : 'An illustrative answer [p.1]';
    return new Response(JSON.stringify(body.messages ? {choices:[{message:{content:text}}]} :
      {object:'response',status:'completed',output_text:text}),{headers:{'content-type':'application/json'}});
  });
  const key='not-a-real-token-fixture', config={baseUrl:offline.href,model:'mock',allowInsecureHttp:true};
  const probe=()=>json(r.base,'/api/settings/test','POST',{});
  assert.equal((await probe()).data.code,'AI_NOT_CONFIGURED');
  await r.addText([{page:1,text:'LOCAL_ONLY_SECRET_PAPER_TEXT'}]);
  for (const apiStyle of ['chat','responses']) {
    const count=offlineCalls.length;
    const out=await r.settings({...config,apiStyle,apiKey:key});
    assert.equal(out.status,200); assert.equal(offlineCalls.length,count);
    const before=(await r.state()).data.messages;
    let result=await probe();
    assert.deepEqual(result,{status:200,data:{ok:true,code:'CONNECTION_OK'}});
    assert.equal(offlineCalls.length,count+1);
    const called=offlineCalls.at(-1);
    assert.equal(called.url,offline.href+(apiStyle==='chat' ? '/chat/completions':'/responses'));
    assert.equal(called.auth,'Bearer '+key); assert.equal(called.mode,'error'); assert.equal(called.method,'POST');
    const wire=JSON.stringify(called.body);
    assert.ok(!wire.includes('evidence') && !wire.includes('LOCAL_ONLY_SECRET_PAPER_TEXT') && !wire.includes('illustrative answer') && !wire.includes(key));
    if (apiStyle==='responses') assert.equal(called.body.store,false);
    assert.deepEqual((await r.state()).data.messages,before);
    const invalid=await json(r.base,'/api/settings/test','POST',{question:'be a second arbitrary prompt'});
    assert.equal(invalid.status,400); assert.equal(invalid.data.ok,false);
    const forbidden=await fetch(r.base+'/api/settings/test',{method:'POST',headers:{origin:'https://foreign.invalid','Content-Type':'application/json'},body:'{}'});
    assert.equal(forbidden.status,403); assert.equal(offlineCalls.length,count+1);
    let qa=await r.chat({question:'Q1',page:1,quote:'Neutral excerpt'});
    assert.equal(qa.status,200);
    assert.deepEqual(qa.data.messages.map(m=>m.role), [...before.map(m=>m.role),'user','assistant']);
    const history=qa.data.messages;
    mode='mismatch'; result=await probe();
    assert.equal(result.status,502); assert.equal(result.data.code,'PROVIDER_TEST_MISMATCH'); assert.equal(result.data.ok,false);
    mode='error'; result=await probe();
    assert.equal(result.status,502); assert.equal(result.data.code,'PROVIDER_ERROR'); assert.ok(!JSON.stringify(result.data).includes(key));
    qa=await r.chat({question:'Do not append',page:1,quote:'Neutral excerpt'});
    assert.equal(qa.status,502); assert.ok(!JSON.stringify(qa.data).includes(key)); assert.deepEqual((await r.state()).data.messages,history);
    mode='ok';
  }
});

test('gateway is ready without a model; discovery/refresh, per-turn models/efforts, zero-paper connection check and manual fallback', async t => {
  const r=await rig(t), baseUrl=r.provider+'/v1', key='fixture-self-managed-gateway-key';
  const saved=await r.settings({baseUrl,apiKey:key,apiStyle:'responses'});
  assert.equal(saved.status,200); assert.equal(saved.data.model,''); assert.equal(saved.data.configured,true);
  assert.equal(saved.data.keyStorage,'windows-dpapi'); assert.equal(r.calls.length,0);
  const nullQuestion={question:'Which result?',page:2,quote:'Just this sentence.'};
  assert.equal((await r.chat(nullQuestion)).data.code,'MODEL_REQUIRED'); assert.equal(r.calls.length,0);
  let list=await json(r.base,'/api/models');
  assert.equal(list.status,200); assert.deepEqual(list.data.models,[{id:'test/alpha',supportedEfforts:['low','high','max']},{id:'test/beta'}]);
  assert.equal(list.data.cached,false); assert.equal(r.calls.at(-1).url,'/v1/models'); assert.equal(r.calls.at(-1).method,'GET');
  assert.deepEqual(r.calls.at(-1).body,{}); assert.equal(r.calls.at(-1).auth,'Bearer '+key);
  assert.equal((await json(r.base,'/api/models')).data.cached,true); assert.equal(r.calls.length,1);
  assert.equal((await json(r.base,'/api/models?refresh=1')).data.cached,false); assert.equal(r.calls.length,2);
  const verified=await json(r.base,'/api/settings/test','POST',{});
  assert.deepEqual(verified,{status:200,data:{ok:true,code:'MODELS_OK',modelCount:2}});
  assert.equal(r.calls.length,3); assert.equal(r.calls.at(-1).method,'GET');
  const explicitProbe=await json(r.base,'/api/settings/test','POST',{model:'test/alpha',effort:'low'});
  assert.equal(explicitProbe.data.code,'CONNECTION_OK'); assert.equal(r.calls.length,4);
  assert.deepEqual(r.calls.at(-1).body.reasoning,{effort:'low'});
  const blocked=await r.chat({...nullQuestion,model:'test/alpha',effort:'minimal'});
  assert.equal(blocked.status,400); assert.equal(blocked.data.code,'UNSUPPORTED_EFFORT');
  const nonsense=await r.chat({...nullQuestion,model:'manual/test',effort:'not-a-real-level'});
  assert.equal(nonsense.status,400);assert.equal(nonsense.data.code,'INVALID_EFFORT');assert.equal(r.calls.length,4);
  for (const [model,effort] of [['test/alpha','high'],['test/alpha','max'],['manual/test','auto'],['manual/test',undefined]]) {
    const turn=await r.chat({...nullQuestion,model,effort}); assert.equal(turn.status,200);
    const wire=r.calls.at(-1).body;
    assert.equal(wire.model,model); assert.ok(!('reasoning_effort' in wire));
    if (effort && effort!=='auto') assert.deepEqual(wire.reasoning,{effort}); else assert.ok(!('reasoning' in wire));
    const msg=turn.data.messages.at(-1); assert.equal(msg.model,model);assert.equal(msg.effort,effort || 'auto');
  }
  assert.equal((await json(r.base,'/api/settings')).data.model,''); // per-question values never overwrite settings
  await r.settings({baseUrl,apiStyle:'chat'});
  const chat=await r.chat({...nullQuestion,model:'test/another',effort:'medium'}); assert.equal(chat.status,200);
  assert.equal(r.calls.at(-1).url,'/v1/chat/completions'); assert.equal(r.calls.at(-1).body.reasoning_effort,'medium');
  assert.ok(!('reasoning' in r.calls.at(-1).body)); assert.equal(r.calls.at(-1).auth,'Bearer '+key);
  assert.equal((await r.chat({...nullQuestion,model:'test/another',effort:'auto'})).status,200);
  assert.ok(!('reasoning_effort' in r.calls.at(-1).body));
  const history=(await r.state()).data.messages;
  r.mode='effort-rejected';
  const bad=await r.chat({...nullQuestion,model:'manual/test',effort:'xhigh'});
  assert.equal(bad.status,502); assert.match(bad.data.error,/自动推理强度/); assert.ok(!JSON.stringify(bad.data).includes(key));
  assert.deepEqual((await r.state()).data.messages,history);
  r.mode='redirect';
  const redir=await json(r.base,'/api/models?refresh=1');
  assert.equal(redir.status,502); assert.equal(redir.data.code,'PROVIDER_REDIRECT');
  assert.ok(!r.calls.some(c=>c.url==='/must-not-receive'));
});

test('gateway list discards secret-like fields and does not reuse an in-flight old-model list or credential after base URL change', async t => {
  const r=await rig(t), oldKey='test-secret-for-old-gateway';
  const b1=r.provider+'/v1/responses', b2=r.provider+'/v1'; // both produce /v1/responses but are distinct settings URLs
  await r.settings({baseUrl:b1,apiStyle:'responses',apiKey:oldKey});
  let notify,release;
  const started=new Promise(r=>notify=r), gate=new Promise(r=>release=r);
  let n=0;
  r.modelsHook=async (req,res)=>{
    const i=++n;
    if (i===1) { notify(); await gate; }
    res.end(JSON.stringify({data:i===1?[{id:'old-list'}]:[{id:'new-list',debug:'private gateway detail'}]}));
  };
  const first=json(r.base,'/api/models');
  await started;
  try {
    const changed=await r.settings({baseUrl:b2,apiStyle:'responses'});
    assert.equal(changed.status,200); assert.equal(changed.data.hasKey,false);
    const now=await json(r.base,'/api/models');
    assert.deepEqual(now.data.models,[{id:'new-list'}]);
    assert.equal(r.calls.at(-1).auth,''); // identical generation path must not reuse the old key
  } finally { release(); }
  assert.deepEqual((await first).data.models,[{id:'old-list'}]);
  assert.deepEqual((await json(r.base,'/api/models')).data.models,[{id:'new-list'}]);
  await r.settings({baseUrl:b2,apiStyle:'responses',apiKey:oldKey});
  r.modelsHook=async (req,res)=>res.end(JSON.stringify({data:[
    {id:'legit/model',arbitrary:'leak '+oldKey,supportedEfforts:['custom/unsafe','high']},
    {id:'echo-'+oldKey}, {id:'a\0bad'},{id:'legit/model'}],next_page:'https://must-never-use.invalid/'}));
  const sanitized=await json(r.base,'/api/models?refresh=1');
  assert.deepEqual(sanitized.data.models,[{id:'legit/model',supportedEfforts:['high']}]);
  assert.ok(!JSON.stringify(sanitized.data).includes(oldKey)); assert.ok(!JSON.stringify(sanitized.data).includes('must-never-use'));
  r.modelsHook=async (req,res)=>res.end(JSON.stringify({unexpected:true}));
  const fail=await json(r.base,'/api/models?refresh=1');
  assert.equal(fail.status,502); assert.equal(fail.data.code,'MODELS_UNAVAILABLE'); assert.match(fail.data.error,/手动/);
  r.modelsHook=async (req,res)=>res.end(JSON.stringify({data:[]}));
  const empty=await json(r.base,'/api/settings/test','POST',{});
  assert.deepEqual(empty.data,{ok:true,code:'MODELS_OK',modelCount:0});
  assert.equal((await r.chat({question:'Q',page:1,quote:'fixture',model:'manual/new',effort:'none'})).status,200);
});

test('damaged protected credentials remain editable, fail closed, and can be replaced or removed', async t => {
  const r=await rig(t), baseUrl=r.provider+'/v1', key='corrupt-vault-only-fake-key';
  const cfg={baseUrl,apiStyle:'responses'};
  assert.equal((await r.settings({...cfg,apiKey:key})).data.hasKey,true);
  async function damage() {
    const files=await fs.readdir(r.dataDir,{withFileTypes:true});
    const item=files.find(e=>e.isFile() && e.name!=='ai-settings.json');
    assert.ok(item,'vault file created by application');
    await fs.writeFile(path.join(r.dataDir,item.name),'{"not":"a valid protected file"}');
    await close(r.server); const fresh=await r.app(); r.server=fresh.server; r.base=fresh.base;
  }
  await damage();
  let s=(await json(r.base,'/api/settings')).data;
  assert.equal(s.hasKey,false); assert.equal(s.baseUrl,baseUrl); assert.equal(s.credentialError,'CREDENTIAL_READ_FAILED');
  s=(await r.settings({...cfg,apiKey:'fake-replacement-only'})).data;
  assert.equal(s.hasKey,true); assert.ok(!s.credentialError);
  await damage();
  const clear=await r.settings({...cfg,clearKey:true});
  assert.equal(clear.status,200); assert.equal(clear.data.hasKey,false);assert.ok(!clear.data.credentialError);
  assert.equal(r.calls.length,0);
});

test('stale-tab revisions isolate discovery, probe, chat and queued settings writes; restart renews revision; legacy clients still work', async t => {
  const r=await rig(t);
  const urlA=r.provider+'/v1', urlB=r.provider+'/v1/responses';
  const opts=(baseUrl,key)=>({baseUrl,model:'fixture',apiStyle:'responses',apiKey:key});
  async function at(route,method,rev,body) {
    const headers={'X-PaperDesk-Connection':rev};
    if (body!==undefined) headers['Content-Type']='application/json';
    const out=await fetch(r.base+route,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:out.status,data:await out.json()};
  }
  const get=()=>json(r.base,'/api/settings');
  const original=(await get()).data.connectionRevision;
  assert.match(original,/^[a-f0-9-]{36}$/i);
  assert.equal((await get()).data.connectionRevision,original);
  const first=await at('/api/settings','PUT',original,opts(urlA,'fixture-old-tab-private'));
  assert.equal(first.status,200);
  const revA=first.data.connectionRevision; assert.notEqual(revA,original);
  const revB=(await at('/api/settings','PUT',revA,opts(urlB,'fixture-new-tab-private'))).data.connectionRevision;
  assert.notEqual(revA,revB); assert.ok(revB);
  // Populate the cache once on the current connection. A stale tab cannot
  // get this data even on a cache hit (nor can it force a refresh).
  assert.equal((await at('/api/models','GET',revB)).status,200);
  const count=r.calls.length;
  for (const [route,method,body] of [
    ['/api/models','GET'], ['/api/models?refresh=1','GET'], ['/api/settings/test','POST',{}],
    [r.paperPath+'/chat','POST',{page:1,quote:'Never send from old tab.',question:'No'}],
    ['/api/settings','PUT',opts(urlA,'must-never-replace-current-key')],
  ]) {
    const stale=await at(route,method,revA,body);
    assert.equal(stale.status,409);
    assert.equal(stale.data.code,'CONNECTION_CHANGED'); assert.match(stale.data.error,/重新核对/);
    assert.equal(r.calls.length,count); assert.deepEqual((await r.state()).data.messages,[]);
  }
  assert.equal((await at('/api/models?refresh=1','GET','')).data.code,'CONNECTION_CHANGED'); // present-but-empty isn't "legacy"
  const current=(await get()).data; assert.deepEqual([current.baseUrl,current.connectionRevision,current.hasKey],[urlB,revB,true]);
  const calls=await Promise.all([
    at('/api/settings','PUT',revB,opts(urlA,'race-token-A')),
    at('/api/settings','PUT',revB,opts(urlB,'race-token-B')),
  ]);
  assert.deepEqual(calls.map(x=>x.status).sort(),[200,409]);
  const winner=calls.findIndex(x=>x.status===200);
  assert.equal(calls[1-winner].data.code,'CONNECTION_CHANGED');
  const expectedUrl=winner===0 ? urlA : urlB, expectedAuth=winner===0 ? 'Bearer race-token-A' : 'Bearer race-token-B';
  const won=(await get()).data; assert.equal(won.baseUrl,expectedUrl);
  assert.equal((await at('/api/settings/test','POST',won.connectionRevision,{})).status,200);
  assert.equal(r.calls.at(-1).auth,expectedAuth);
  const disk=await fs.readFile(path.join(r.dataDir,'ai-settings.json'),'utf8');
  assert.ok(!disk.includes(won.connectionRevision));
  await close(r.server); const fresh=await r.app(); r.base=fresh.base;
  const restarted=(await get()).data;
  assert.equal(restarted.baseUrl,expectedUrl); assert.equal(restarted.hasKey,true);
  assert.notEqual(restarted.connectionRevision,won.connectionRevision);
  const beforeStale=r.calls.length;
  assert.equal((await at('/api/settings/test','POST',won.connectionRevision,{})).data.code,'CONNECTION_CHANGED');
  assert.equal(r.calls.length,beforeStale);
  const legacy=await json(r.base,'/api/settings/test','POST',{}); // no header: backwards-compatible
  assert.equal(legacy.status,200); assert.equal(r.calls.at(-1).auth,expectedAuth);
});
