'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { ROOT, runtimePath, parseArgs, resolveOptions, requestIpc } = require('../launch.cjs');

const NODE = process.execPath;
const LAUNCH = path.join(ROOT, 'launch.cjs');

function startProcess(args) {
  const child = spawn(NODE, [LAUNCH, '--classic', ...args], {
    cwd: ROOT, env: process.env, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.output = () => ({ stdout, stderr });
  child.result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return child;
}

async function run(args) {
  const child = startProcess(args);
  return child.result;
}

function request(port, pathname = '/api/health') {
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1', port, path: pathname,
      headers: { host: '127.0.0.1:' + port },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.once('error', reject);
    req.setTimeout(700, () => req.destroy(new Error('timeout')));
  });
}

async function waitForHealth(port, running = true) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    try {
      const result = await request(port);
      if (running ? result.status === 200 : result.status !== 200) return result;
    } catch (err) {
      if (!running) return { status: 0, error: err };
    }
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  throw new Error('health check timed out on ' + port);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function cleanup(data, port) {
  await run(['--stop', '--data', data, '--port', String(port)]).catch(() => {});
  await removeTemp(data);
}

async function removeTemp(data) {
  const target = path.resolve(data);
  if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith('paperdesk-launch-')) throw Error('not a test directory');
  await fs.rm(target, { recursive: true, force: true });
}

test('custom data/port starts, duplicate invocation reuses, scoped stop exits', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-launch-'));
  const port = await freePort();
  const first = startProcess(['--data', data, '--port', String(port), '--no-browser']);
  t.after(async () => {
    await cleanup(data, port);
    await first.result.catch(() => {});
  });

  await waitForHealth(port);
  // The HTTP listener can answer just before the worker atomically replaces
  // its provisional port:0 record. The launcher exits only after that write
  // and its IPC readiness handshake, so use that signal before reading it.
  const boot = await first.result;
  assert.equal(boot.code, 0, boot.stderr); // double-click window is gone; service stays up
  const scope = resolveOptions({ data, port: String(port), noBrowser: true });
  const runtime = JSON.parse(await fs.readFile(runtimePath(scope), 'utf8'));
  assert.equal(runtime.port, port);
  assert.equal(runtime.projectRoot, scope.projectRoot);
  assert.equal(runtime.dataDir, scope.dataDir);
  const wrongKey = await requestIpc(runtime.endpoint, {
    ...scope, type:'shutdown', nonce:'0'.repeat(64),
  });
  assert.equal(wrongKey.ok, false);
  const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-launch-'));
  const wrongScope = await run(['--stop', '--data', otherDir, '--port', String(port)]);
  assert.equal(wrongScope.code, 0);
  assert.equal((await request(port)).status, 200);
  await removeTemp(otherDir);

  const duplicate = await run(['--data', data, '--port', String(port), '--no-browser']);
  assert.equal(duplicate.code, 0, duplicate.stderr);
  assert.match(duplicate.stdout, /已在运行/);
  assert.equal((await request(port)).status, 200);

  const stopped = await run(['--stop', '--data', data, '--port', String(port)]);
  assert.equal(stopped.code, 0, stopped.stderr);
  await waitForHealth(port, false);
  const firstResult = await first.result;
  assert.equal(firstResult.code, 0, firstResult.stderr);
  await assert.rejects(fs.access(runtimePath(scope)));
});

test('an occupied port is never claimed or stopped', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-launch-'));
  const port = await freePort();
  const occupied = http.createServer((req, res) => res.end('other service'));
  await new Promise((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(port, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise(resolve => occupied.close(resolve));
    await removeTemp(data);
  });

  const result = await run(['--data', data, '--port', String(port), '--no-browser']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /占用|EADDRINUSE/);
  assert.equal((await request(port, '/')).body, 'other service');

  const stopped = await run(['--stop', '--data', data, '--port', String(port)]);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(occupied.listening, true);
});

test('simultaneous starts with port zero use one hidden worker and one data scope', async t => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'paperdesk-launch-'));
  t.after(() => cleanup(data, 0));
  const args = ['--no-browser','--port','0','--data',data];
  const results = await Promise.all([run(args),run(args),run(args)]);
  for (const result of results) assert.equal(result.code,0,result.stderr);
  const ports = results.map(r => Number(r.stdout.match(/127\.0\.0\.1:(\d+)/)[1]));
  assert.equal(new Set(ports).size,1);
  assert.ok(ports[0]>0);
  assert.equal(JSON.parse((await request(ports[0])).body).service,'paperdesk');
  assert.equal((await run(['--stop','--port','0','--data',data])).code,0);
  await waitForHealth(ports[0],false);
});

test('temporary port/data and parser are side-effect free', async () => {
  const parsed = parseArgs(['--no-browser', '--data', 'tmp', '--port', '4321']);
  assert.equal(parsed.noBrowser, true);
  const scope = resolveOptions(parsed);
  assert.equal(scope.requestedPort, 4321);
  assert.equal(path.isAbsolute(scope.dataDir), true);
  assert.equal(parseArgs(['--stop']).stop, true);
  assert.throws(() => resolveOptions(parseArgs(['--port', '65536'])), /端口/);
  assert.throws(() => parseArgs(['--unknown']), /无法识别/);
});
