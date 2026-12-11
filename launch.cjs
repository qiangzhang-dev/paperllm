'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname);
const DEFAULT_PORT = 3218;
const RUNTIME_VERSION = 1;
const STALE_MS = 8000;
const IPC_TIMEOUT = 1800;

function fail(message, code = 1) {
  const err = new Error(message);
  err.exitCode = code;
  return err;
}

function canonical(p) {
  let value = path.normalize(path.resolve(String(p)));
  if (process.platform === 'win32') value = value.toLowerCase();
  return value;
}

function parsePort(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_PORT;
  const port = Number(String(value).trim());
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw fail('端口必须是 0 到 65535 的整数。');
  return port;
}

function parseArgs(argv = process.argv.slice(2)) {
  const out = { stop: false, noBrowser: false, data: undefined, port: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '--stop' || arg === '-s') out.stop = true;
    else if (arg === '--worker') out.worker = true;
    else if (arg === '--classic') out.classic = true;
    else if (arg === '--no-browser') out.noBrowser = true;
    else if (arg === '--data') {
      if (i + 1 >= argv.length) throw fail('--data 需要目录路径。');
      out.data = argv[++i];
    } else if (arg === '--port') {
      if (i + 1 >= argv.length) throw fail('--port 需要端口号。');
      out.port = argv[++i];
    } else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg) throw fail('无法识别参数：' + arg);
  }
  return out;
}

function resolveOptions(parsed) {
  const dataValue = parsed.data ?? process.env.PAPERDESK_DATA ?? path.join(ROOT, 'data');
  const portValue = parsed.port ?? process.env.PAPERDESK_PORT ?? process.env.PORT;
  return {
    projectRoot: canonical(ROOT),
    dataDir: canonical(dataValue),
    requestedPort: parsePort(portValue),
    noBrowser: Boolean(parsed.noBrowser),
    native: process.platform === 'win32' && !parsed.classic,
  };
}

function scopeHash(scope) {
  return crypto.createHash('sha256')
    .update(scope.projectRoot + '\0' + scope.dataDir + '\0' + String(scope.requestedPort))
    .digest('hex').slice(0, 32);
}

function endpointFor(scope) {
  const hash = scopeHash(scope);
  if (process.platform === 'win32') return '\\\\.\\pipe\\paperdesk-' + hash;
  return path.join(scope.dataDir, '.paperdesk-' + hash + '.sock');
}

function runtimePath(scope) {
  return path.join(scope.dataDir, '.paperdesk-runtime-' + scopeHash(scope) + '.json');
}

function sameScope(a, scope) {
  return a && a.version === RUNTIME_VERSION &&
    canonical(a.projectRoot) === scope.projectRoot &&
    canonical(a.dataDir) === scope.dataDir &&
    Number(a.requestedPort) === scope.requestedPort &&
    typeof a.nonce === 'string' && /^[a-f0-9]{64}$/.test(a.nonce) &&
    a.endpoint === endpointFor(scope);
}

async function readRuntime(scope) {
  const file = runtimePath(scope);
  try {
    const stat = await fsp.stat(file);
    const value = JSON.parse(await fsp.readFile(file, 'utf8'));
    return { file, value, age: Date.now() - stat.mtimeMs };
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return { file, value: null, age: Infinity };
    throw err;
  }
}

async function writeRuntime(file, value, exclusive = false) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  if (exclusive) {
    let handle;
    try {
      handle = await fsp.open(file, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(value) + '\n', 'utf8');
      await handle.close();
      return true;
    } catch (err) {
      await handle?.close().catch(() => {});
      if (err.code === 'EEXIST') return false;
      throw err;
    }
  }
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    await fsp.writeFile(tmp, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
  return true;
}

async function removeRuntime(scope, nonce) {
  const file = runtimePath(scope);
  try {
    const value = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (nonce && value.nonce !== nonce) return false;
    await fsp.rm(file, { force: true });
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    return false;
  }
}

function jsonLine(socket, value) {
  try { socket.write(JSON.stringify(value) + '\n'); } catch (_) {}
}

function requestIpc(endpoint, payload, timeout = IPC_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let data = ''; let done = false;
    const finish = (err, value) => {
      if (done) return; done = true; clearTimeout(timer);
      socket.destroy();
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => finish(fail('本地 PaperDesk 服务没有响应。')), timeout);
    socket.setEncoding('utf8');
    socket.on('connect', () => jsonLine(socket, payload));
    socket.on('data', chunk => {
      data += chunk;
      const end = data.indexOf('\n');
      if (end < 0) {
        if (data.length > 65536) finish(fail('本地 IPC 响应过大。'));
        return;
      }
      try { finish(null, JSON.parse(data.slice(0, end))); }
      catch (_) { finish(fail('本地 IPC 响应无效。')); }
    });
    socket.on('error', err => finish(err));
    socket.on('close', () => { if (!done) finish(fail('本地 PaperDesk 服务已退出。')); });
  });
}

async function browser(url) {
  const opts = { detached: true, stdio: 'ignore', windowsHide: true };
  const win = process.platform === 'win32';
  const app = win ? path.join(process.env.SystemRoot || 'C:\\Windows','System32','rundll32.exe')
    : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(app, win ? ['url.dll,FileProtocolHandler',url] : [url], opts);
  await new Promise(resolve => {
    child.once('error', () => { console.error('浏览器没有自动打开，请手动访问 ' + url); resolve(); });
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function pingRuntime(scope, runtime) {
  if (!sameScope(runtime, scope)) return null;
  try {
    const reply = await requestIpc(runtime.endpoint, {
      type: 'status', nonce: runtime.nonce, projectRoot: scope.projectRoot,
      dataDir: scope.dataDir, requestedPort: scope.requestedPort,
    });
    if (reply && reply.ok && Number.isInteger(reply.port) && reply.port > 0) return reply;
  } catch (_) {}
  return null;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = err => { server.off('listening', onListen); reject(err); };
    const onListen = () => { server.off('error', onError); resolve(server.address().port); };
    server.once('error', onError); server.once('listening', onListen);
    server.listen(port, '127.0.0.1');
  });
}

async function awaitOtherStarter(scope, deadlineMs = scope.native ? 30000 : 3500) {
  const end = Date.now() + deadlineMs;
  do {
    const { value } = await readRuntime(scope);
    if (value) {
      const status = await pingRuntime(scope, value);
      if (status) return status;
    }
    await new Promise(resolve => setTimeout(resolve, 60));
  } while (Date.now() < end);
  return null;
}

async function start(scope, notify = () => {}) {
  await fsp.mkdir(scope.dataDir, { recursive: true });
  const file = runtimePath(scope);
  const old = await readRuntime(scope);
  if (old.value) {
    const running = (await pingRuntime(scope, old.value)) ||
      (old.age < STALE_MS && await awaitOtherStarter(scope));
    if (running) {
      const url = 'http://127.0.0.1:' + running.port + '/';
      console.log('PaperDesk 已在运行：' + url);
      if (!scope.noBrowser) await browser(url);
      notify({ reused:true, port:running.port });
      return { reused: true, port: running.port };
    }
    if (old.age < STALE_MS) throw fail('PaperDesk 正在启动，请稍候再试。');
    await fsp.rm(file, { force: true });
  }

  const nonce = crypto.randomBytes(32).toString('hex');
  const metadata = {
    version: RUNTIME_VERSION, projectRoot: scope.projectRoot, dataDir: scope.dataDir,
    requestedPort: scope.requestedPort, port: 0, nonce, endpoint: endpointFor(scope),
    pid: process.pid, startedAt: new Date().toISOString(),
  };
  if (!await writeRuntime(file, metadata, true)) {
    const running = await awaitOtherStarter(scope);
    if (running) {
      const url = 'http://127.0.0.1:' + running.port + '/';
      console.log('PaperDesk 已在运行：' + url);
      if (!scope.noBrowser) await browser(url);
      notify({ reused:true, port:running.port });
      return { reused: true, port: running.port };
    }
    throw fail('PaperDesk 正在启动，请稍候再试。');
  }

  const server = scope.native ? require('./lib/papernook-native.cjs').createNativeServer(scope)
    : require('./server.cjs').createServer({ dataDir: scope.dataDir });
  let ipc; let stopping = false; let actualPort = 0;
  let stopped;
  const lifetime = new Promise(resolve => { stopped = resolve; });
  const cleanup = async () => {
    if (ipc) {
      await new Promise(resolve => ipc.close(() => resolve())).catch(() => {});
      ipc = null;
    }
    if (process.platform !== 'win32') await fsp.rm(metadata.endpoint, { force: true }).catch(() => {});
    await removeRuntime(scope, nonce);
  };
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const closed = new Promise(resolve => server.close(resolve));
    server.closeIdleConnections?.();
    const timer = setTimeout(() => server.closeAllConnections?.(), 2400);
    timer.unref();
    await closed;
    clearTimeout(timer);
    await Promise.allSettled([...(server.paperStore?.writes?.values() || [])]);
    try { await server.closeDesk?.(); } finally { await cleanup(); stopped({reused:false,port:actualPort}); }
    process.exitCode = 0;
    if (scope.native && scope.worker) setImmediate(() => process.exit(0));
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  try {
    await server.paperStore?.ready();
    actualPort = await listen(server, scope.requestedPort);
    await server.prepareDesk?.(actualPort);
    metadata.engine = scope.native ? 'papernook' : 'classic';
    metadata.port = actualPort;
    await writeRuntime(file, metadata);
    ipc = net.createServer(socket => {
      let data = ''; let responded = false;
      socket.setEncoding('utf8');
      socket.setTimeout(1800, () => socket.destroy());
      const reply = value => { if (responded) return; responded = true; jsonLine(socket, value); setTimeout(() => socket.end(), 10); };
      socket.on('data', chunk => {
        data += chunk;
        if (data.length > 65536) return reply({ ok: false, error: 'request-too-large' });
        const end = data.indexOf('\n'); if (end < 0) return;
        let command; try { command = JSON.parse(data.slice(0, end)); } catch (_) { return reply({ ok: false, error: 'invalid-request' }); }
        if (!command || command.nonce !== nonce || command.projectRoot !== scope.projectRoot ||
            command.dataDir !== scope.dataDir || Number(command.requestedPort) !== scope.requestedPort) {
          return reply({ ok: false, error: 'scope-mismatch' });
        }
        if (command.type === 'status') return reply({ ok: true, status: 'running', port: actualPort, pid: process.pid, engine: metadata.engine });
        if (command.type === 'shutdown') {
          reply({ ok: true, status: 'stopping' });
          setTimeout(() => void stop(), 20);
          return;
        }
        return reply({ ok: false, error: 'unknown-command' });
      });
      socket.on('error', () => {});
    });
    await new Promise((resolve, reject) => {
      const onError = err => { ipc.off('listening', onListen); reject(err); };
      const onListen = () => { ipc.off('error', onError); resolve(); };
      ipc.once('error', onError); ipc.once('listening', onListen); ipc.listen(metadata.endpoint);
    });
    console.log('PaperDesk 已启动：http://127.0.0.1:' + actualPort + '/');
    if (!scope.noBrowser) await browser('http://127.0.0.1:' + actualPort + '/');
    notify({ reused:false, port:actualPort });
    return await lifetime;
  } catch (err) {
    try { if (server.listening) await new Promise(resolve => server.close(() => resolve())); } catch (_) {}
    await server.closeDesk?.();
    await cleanup();
    if (err.code === 'EADDRINUSE') throw fail('端口 ' + scope.requestedPort + ' 已被其他服务占用；未抢占或停止该服务。');
    throw err;
  }
}

async function stop(scope) {
  const current = await readRuntime(scope);
  if (!current.value) { console.log('PaperDesk 未运行。'); return { stopped: false }; }
  if (!sameScope(current.value, scope)) throw fail('运行记录与当前项目/数据目录/端口不匹配，未停止任何进程。');
  let reply;
  try {
    reply = await requestIpc(current.value.endpoint, {
      type: 'shutdown', nonce: current.value.nonce, projectRoot: scope.projectRoot,
      dataDir: scope.dataDir, requestedPort: scope.requestedPort,
    }, 2500);
  } catch (_) {
    if (current.age > STALE_MS) {
      await fsp.rm(current.file, { force: true });
      console.log('PaperDesk 已不在运行，已清理过期记录。');
      return { stopped: false, stale: true };
    }
    throw fail('无法通过本地 IPC 验证 PaperDesk，未停止任何进程。');
  }
  if (!reply || !reply.ok) throw fail('PaperDesk 拒绝停止请求，未停止任何进程。');
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    const next = await readRuntime(scope);
    if (!next.value || !(await pingRuntime(scope, next.value))) {
      console.log('PaperDesk 已停止。'); return { stopped: true };
    }
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw fail('PaperDesk 未在预期时间内退出；未发送第二次终止请求。');
}

function help() {
  return [
    'PaperDesk 本地启动器',
    '  node launch.cjs [--data DIR] [--port PORT] [--no-browser] [--classic]',
    '  node launch.cjs --stop [--data DIR] [--port PORT]',
    '默认端口 3218；--data/--port 也可用 PAPERDESK_DATA/PAPERDESK_PORT 设置。',
  ].join('\n');
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.help) { console.log(help()); return 0; }
  const scope = resolveOptions(parsed);
  if (parsed.stop) {
    await stop(scope);
  } else if (parsed.worker) {
    scope.noBrowser = true;
    scope.worker = true;
    const send = message => { if (process.connected && process.send) process.send(message, () => {}); };
    let release;
    try { release = require('./lib/papernook-native.cjs').runtimeGuards(scope); await start(scope, result => send({type:'ready',...result})); }
    catch (err) { send({type:'error',message:err.message}); throw err; }
    finally { release?.(); }
  } else {
    let result;
    const current = await readRuntime(scope);
    const existing = current.value && await pingRuntime(scope, current.value);
    if (existing) result = { reused:true, port:existing.port, engine: existing.engine || 'classic' };
    else {
      // The public (double-click/CLI) command returns once the single hidden
      // worker confirms it owns BOTH the loopback HTTP port and the IPC socket.
      if (scope.native) await require('./lib/papernook-native.cjs').prepareNative();
      const child = spawn(process.execPath, [__filename,'--worker','--no-browser', ...(scope.native ? [] : ['--classic']), '--port',
        String(scope.requestedPort),'--data',scope.dataDir], {
        cwd:ROOT, detached:true, windowsHide:true, stdio:['ignore','ignore','ignore','ipc'],
      });
      result = await new Promise((resolve, reject) => {
        let finished=false;
        const finish = (err, value) => {
          if (finished) return;
          finished=true;
          clearTimeout(timer);
          if (child.connected) child.disconnect();
          child.unref();
          if (err) reject(err); else resolve(value);
        };
        const timer=setTimeout(()=>finish(fail('等待本地 PaperDesk 启动超时。')),scope.native ? 90000 : 15000);
        child.once('error',e=>finish(e));
        child.once('exit',code=>finish(fail('本地服务启动失败，退出码：'+code)));
        child.on('message',m=>{
          if (m?.type==='error') return finish(fail(m.message));
          if (m?.type==='ready' && Number.isInteger(m.port) && m.port>0 && m.port<=65535) finish(null,m);
        });
      });
    }
    const url='http://127.0.0.1:'+result.port+'/';
    console.log('PaperDesk '+(result.reused?'已在运行：':'已启动：')+url);
    if (!scope.noBrowser) {
      const native = result.engine ? result.engine === 'papernook' : scope.native;
      await browser(native ? require('./lib/papernook-native.cjs').localBrowserUrl(scope, result.port) : url);
    }
  }
  return 0;
}

if (require.main === module) {
  main().then(code => { if (code) process.exitCode = code; })
    .catch(err => { console.error('PaperDesk：' + (err.message || err)); process.exitCode = err.exitCode || 1; });
}

module.exports = {
  ROOT, DEFAULT_PORT, parseArgs, resolveOptions, endpointFor, runtimePath, sameScope,
  readRuntime, writeRuntime, requestIpc, start, stop, main,
};
