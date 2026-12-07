'use strict';

// Contract of the public-fake-key upstream used for manual browser acceptance.
// Dynamic loopback ports only; no PaperDesk data, credentials or real gateway.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mockModel, MODELS, FAKE_KEY, REQUESTS_PATH } = require('./browser-fixture.cjs');

async function localMock(t) {
  const server = mockModel();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  return (path, { body, key = FAKE_KEY } = {}) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(key && { Authorization: 'Bearer ' + key }), ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
}

test('fixture needs its public fake key, lists distinct selectable IDs and does not capture auth failures', async t => {
  const request = await localMock(t);
  for (const key of ['', 'not-the-fixture-key']) {
    for (const path of ['/v1/models', REQUESTS_PATH]) assert.equal((await request(path, { key })).status, 401);
  }
  assert.equal((await request('/v1')).status, 404);
  const list = await (await request('/v1/models')).json();
  assert.equal(list.object, 'list');
  assert.deepEqual(list.data.map(row => row.id), MODELS);
  assert.ok(new Set(MODELS).size >= 2);
  assert.deepEqual(await (await request(REQUESTS_PATH)).json(), {
    requests: [{ seq: 1, method: 'GET', path: '/v1/models', purpose: 'list' }],
  });
});

test('captures actual per-turn wire fields in both protocols without storing paper text or keys', async t => {
  const request = await localMock(t);
  const privateMarker = 'fictional-paper-never-log-this';
  const input = JSON.stringify({ question: 'How many correct answers in Condition A and B?', evidence: [{
    page: 2, excerpt: 'Condition A 3 correct answers out of 10. Condition B 6 correct answers out of 10. ' + privateMarker,
  }] });
  const chat = '/v1/chat/completions', responses = '/v1/responses';
  const turns = [
    [chat, { model: MODELS[0], reasoning_effort: 'low' }],
    [chat, { model: MODELS[1], reasoning_effort: 'high' }],
    [responses, { model: MODELS[1], reasoning: { effort: 'medium' } }],
    [responses, { model: MODELS[0] }],
  ];
  for (const [path, fields] of turns) {
    const body = path === responses ? { ...fields, instructions: 'Answer from the evidence', input }
      : { ...fields, messages: [{ role: 'user', content: input }] };
    const result = await request(path, { body });
    assert.equal(result.status, 200);
    const reply = await result.json();
    const text = path === responses ? reply.output[0].content[0].text : reply.choices[0].message.content;
    assert.match(text, /3\/10/); assert.match(text, /6\/10/); assert.match(text, /\[p\.2\]/);
  }
  const captured = await (await request(REQUESTS_PATH)).json();
  assert.deepEqual(captured.requests, turns.map(([path, payload], i) => ({ seq: i + 1, method: 'POST', path, purpose: 'paper', payload })));
  const dump = JSON.stringify(captured);
  assert.ok(!dump.includes(privateMarker)); assert.ok(!dump.includes(FAKE_KEY));
});

test('connection checks are distinguishable and wrong-protocol fields and literal auto are rejected', async t => {
  const request = await localMock(t);
  for (const [path, base] of [
    ['/v1/responses', { model: MODELS[1], input: 'Reply with OK.' }],
    ['/v1/chat/completions', { model: MODELS[0], messages: [{ role: 'user', content: 'Reply with OK.' }] }],
  ]) {
    const responses = path === '/v1/responses';
    for (const fields of [responses ? { reasoning_effort: 'high' } : { reasoning: { effort: 'high' } },
      responses ? { reasoning: { effort: 'auto' } } : { reasoning_effort: 'auto' }]) {
      assert.equal((await request(path, { body: { ...base, ...fields } })).status, 400);
    }
    const ok = await (await request(path, { body: base })).json();
    assert.equal(responses ? ok.output[0].content[0].text : ok.choices[0].message.content, 'OK');
  }
  const rows = (await (await request(REQUESTS_PATH)).json()).requests;
  assert.deepEqual(rows.map(x => x.purpose), ['test', 'test']);
});
