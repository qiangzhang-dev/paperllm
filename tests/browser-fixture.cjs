'use strict';

// Manual end-to-end fixture. Does not contact external services, read a real key,
// bind to LAN interfaces, or reuse the normal PaperDesk data directory.
// Usage: node tests/browser-fixture.cjs     (Ctrl+C to close and clean up)
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server.cjs');
const { readTurn, toolCall, finalText } = require('./model-wire.cjs');

const LOOPBACK = '127.0.0.1';
const FAKE_KEY = 'paperdesk-fixture-only'; // Deliberately public: never use a real provider credential here.
const MODELS = Object.freeze(['paperdesk-browser-fixture', 'paperdesk-browser-fixture-pro']);
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const REQUESTS_PATH = '/__fixture/requests';

function fixturePort(value, fallback) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1024 || n > 65535 || n === 3218) throw Error('验收端口必须为 1024–65535 的整数，且不能占用日常端口 3218。');
  return n;
}

function isComparison(question) {
  const q = String(question || '').normalize('NFKC').toLowerCase();
  const both = /\bcondition\s*a\b/i.test(q) && /\b(?:condition\s*b|(?:and|vs\.?|versus)\s*b)\b|(?:和|与)\s*b\b|\/\s*b\b/i.test(q);
  const asksCounts = /正确率|答对|正确(?:答案|题数|数)|(?:提高|提升|改善).{0,8}(?:多少|幅度)|(?:correct answers?|accuracy|percentage points?|how many more)/i.test(q);
  return both || asksCounts;
}
function answerFor(question, evidence) {
  if (!isComparison(question)) return '验收模拟模型只回答样例中 Condition A 与 Condition B 的正确题数或正确率；这次问题不在该范围内。';
  const text = (Array.isArray(evidence) ? evidence : [])
    .filter(e => e && Number(e.page) === 2 && typeof e.excerpt === 'string')
    .map(e => e.excerpt.normalize('NFKC').replace(/\s+/gu, ' ')).join(' ');
  function row(label) {
    // Read both numbers strictly from the actual page-two source. No numbers
    // are hardcoded in the response, and no page marker is emitted on a miss.
    const re = new RegExp('\\bCondition\\s+' + label + '\\s*[:：\\-–—]?\\s*(\\d{1,6})\\s+correct\\s+answers?\\s+out\\s+of\\s+(\\d{1,6})\\b', 'i');
    const m = re.exec(text);
    return m && +m[2] > 0 && +m[1] <= +m[2] ? { correct: +m[1], total: +m[2] } : null;
  }
  const a = row('A'), b = row('B');
  if (!a || !b) return '当前提供的第 2 页文本没有同时给出 Condition A 和 Condition B 的正确题数与总数；无法据此比较。';
  const rateA = 100 * a.correct / a.total, rateB = 100 * b.correct / b.total;
  const fmt = n => String(Number(n.toFixed(2)));
  const percentage = rateB >= rateA ? '高 ' + fmt(rateB - rateA) : '低 ' + fmt(rateA - rateB);
  const difference = b.correct - a.correct;
  const counts = a.total === b.total ? '，' + (difference >= 0 ? '多答对 ' : '少答对 ') + Math.abs(difference) + ' 题' : '';
  return 'Condition A 答对 ' + a.correct + '/' + a.total + ' 题（' + fmt(rateA) + '%），Condition B 答对 ' +
    b.correct + '/' + b.total + ' 题（' + fmt(rateB) + '%）。B 的正确率比 A ' + percentage + ' 个百分点' + counts + '。[p.2]';
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function mockModel() {
  // Only record the protocol and the allow-listed wire fields needed to verify
  // per-request selection. Never retain the Authorization value, raw payload,
  // prompts, paper excerpts or unknown model strings, even on a failure.
  const captures = [];
  let seq = 0;
  const record = (method, path, purpose, payload) => {
    captures.push({ seq: ++seq, method, path, purpose, ...(payload && { payload }) });
    if (captures.length > 100) captures.shift();
  };
  return http.createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== 'Bearer ' + FAKE_KEY) { json(res, 401, { error: { message: '仅接受验收用假 Key；请勿输入真实密钥。' } }); return; }
      if (req.method === 'GET' && req.url === REQUESTS_PATH) { json(res, 200, { requests: captures }); return; }
      if (req.method === 'GET' && req.url === '/v1/models') {
        record('GET', req.url, 'list');
        json(res, 200, { object: 'list', data: MODELS.map(id => ({ id, object: 'model', created: 0, owned_by: 'local-test-fixture' })) }); return;
      }
      const responses = req.url === '/v1/responses';
      if (req.method !== 'POST' || (!responses && req.url !== '/v1/chat/completions')) { json(res, 404, { error: { message: 'Unknown fixture endpoint' } }); return; }
      let length = 0; const chunks = [];
      for await (const c of req) {
        length += c.length;
        if (length <= 128 * 1024) chunks.push(c);
      }
      if (length > 128 * 1024) { json(res, 413, { error: { message: 'Test request too large' } }); return; }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!MODELS.includes(payload?.model)) { json(res, 400, { error: { message: 'Use a model listed by the fixture' } }); return; }
      const selected = { model: payload.model };
      if (Object.hasOwn(payload, responses ? 'reasoning_effort' : 'reasoning')) {
        json(res, 400, { error: { message: 'Reasoning setting was sent in the wrong protocol field' } }); return;
      }
      // Automatic/provider default means omitting the field, not sending null or 'auto'.
      if (Object.hasOwn(payload, responses ? 'reasoning' : 'reasoning_effort')) {
        const effort = responses ? payload.reasoning?.effort : payload.reasoning_effort;
        if (!EFFORTS.has(effort)) { json(res, 400, { error: { message: 'Invalid fixture reasoning effort' } }); return; }
        if (responses) selected.reasoning = { effort }; else selected.reasoning_effort = effort;
      }
      const {userText, outputs} = readTurn(payload, responses);
      const test = userText === 'Reply with OK.';
      const input = test ? null : JSON.parse(userText);
      record('POST', req.url, test ? 'test' : 'paper', selected);
      const id = 'local-e2e-fixture-' + seq;
      let result;
      if (!test && Array.isArray(payload.tools) && isComparison(input.question)) {
        if (!outputs.length) result = toolCall(responses, 'lookup-' + seq, 'search_paper', {query:'Condition B'});
        else if (outputs.at(-1).id.startsWith('lookup-')) {
          const hit = outputs.at(-1).value.sources?.find(s => /condition\s+B\s*:/i.test(s.excerpt));
          if (hit) result = toolCall(responses, 'read-' + seq, 'read_pages', { start_page:hit.page });
        }
      }
      const evidence = outputs.length ? outputs.at(-1).value.sources : input?.evidence;
      result ||= finalText(responses, test ? 'OK' : answerFor(input.question, evidence));
      json(res,200,{id,model:payload.model,...result});
    } catch { if (!res.headersSent) json(res, 400, { error: { message: 'Invalid fixture request' } }); }
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const error = err => reject(err);
    server.once('error', error);
    server.listen({ port, host: LOOPBACK, exclusive: true }, () => { server.off('error', error); resolve(); });
  });
}
async function stop(server) {
  if (!server?.listening) return;
  const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing;
}

async function start() {
  const appPort = fixturePort(process.env.PAPERDESK_FIXTURE_APP_PORT, 14218);
  const modelPort = fixturePort(process.env.PAPERDESK_FIXTURE_MODEL_PORT, 14219);
  if (appPort === modelPort) throw Error('应用与模拟模型不能使用同一验收端口。');
  const appUrl = 'http://' + LOOPBACK + ':' + appPort;
  const modelUrl = 'http://' + LOOPBACK + ':' + modelPort;
  const tempRoot = path.resolve(os.tmpdir());
  const dataDir = await fs.mkdtemp(path.join(tempRoot, 'paperdesk-browser-fixture-'));
  const mock = mockModel();
  let app, closing;
  const cleanup = () => (closing ||= (async () => {
    await Promise.all([stop(app), stop(mock)]);
    // Only ever delete our independently generated temporary direct child.
    if (path.dirname(path.resolve(dataDir)) === tempRoot && /^paperdesk-browser-fixture-[A-Za-z0-9_-]+$/.test(path.basename(dataDir))) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  })());
  try {
    await listen(mock, modelPort);
    app = createServer({ dataDir });
    await app.paperStore.ready();
    await listen(app, appPort);
  } catch (err) {
    await cleanup();
    if (err.code === 'EADDRINUSE') throw new Error('端口 ' + (err.port || '') + ' 已被占用，验收服务未启动；没有干预占用端口的进程。');
    throw err;
  }
  const shutdown = () => { cleanup().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  if (process.send) process.once('disconnect', shutdown);
  console.log([
    'PaperDesk 浏览器验收（独立临时空库，Ctrl+C 停止并清理）',
    '应用：' + appUrl + '/',
    '本机模拟 API Base URL：' + modelUrl + '/v1',
    '仅使用假 Key：' + FAKE_KEY + '（不要输入真实密钥）。',
    '可发现模型：' + MODELS.join('、') + '；同时支持 Chat Completions 和 Responses。',
    '导入两页样例，在第 1 页选中一段并提问：「比较 Condition A 和 Condition B 的正确率」。默认按需检索、读取第 2 页后回答。',
    '检查上游选择：Invoke-RestMethod -Uri ' + modelUrl + REQUESTS_PATH + " -Headers @{ Authorization = 'Bearer " + FAKE_KEY + "' } | ConvertTo-Json -Depth 6",
    '临时数据目录：' + dataDir,
  ].join('\n'));
}
if (require.main === module) start().catch(err => { console.error('Browser fixture:', err.message); process.exitCode = 1; });
module.exports = { answerFor, mockModel, MODELS, FAKE_KEY, REQUESTS_PATH };
