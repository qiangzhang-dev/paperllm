'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

const project = path.resolve(__dirname, '..');
const appDir = path.join(project, 'papernook');
const buildDir = path.join(appDir, 'build');
const operatorFile = path.join(buildDir, 'windows-access.cjs');
const appRequire = createRequire(path.join(appDir, 'package.json'));
const storage = () =>
  require(path.join(appDir, 'scripts/windows/bin', process.arch, 'paperdesk.node'));

function node(args, options = {}) {
  return execFileSync(process.execPath, args, {
    cwd: appDir,
    windowsHide: true,
    stdio: 'inherit',
    ...options,
  });
}

function digest(files) {
  const hash = crypto.createHash('sha256');
  for (const file of files.sort()) {
    hash.update(path.relative(project, file));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    return entry.isFile() ? [filename] : [];
  });
}

const buildLock = path.join(project, '.paperdesk-native-build.guard');
function fileGuard(file, exclusive) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const binding = storage();
  const fd = fs.openSync(file, 'a+');
  try {
    binding.flock(
      fd,
      (exclusive ? binding.constants.LOCK_EX : binding.constants.LOCK_SH) |
        binding.constants.LOCK_NB,
    );
    return () => fs.closeSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    if (error.code === 'EAGAIN')
      throw Error(
        exclusive
          ? '另一实例正在使用此资料库或工作台。请等启动、备份或更新完成，关闭其他运行中的实例后重试。'
          : 'PaperDesk 正在维护资料或更新程序，请稍后启动。',
      );
    throw error;
  }
}
function maintenanceGuard(data, exclusive) {
  const key = crypto
    .createHash('sha256')
    .update(path.resolve(data).toLowerCase())
    .digest('hex')
    .slice(0, 24);
  return fileGuard(
    path.join(path.dirname(data), '.paperdesk-maintenance-' + key + '.guard'),
    exclusive,
  );
}
function runtimeGuards(scope) {
  if (process.platform !== 'win32' || (!scope.native && process.arch !== 'x64')) return () => {};
  const releaseData = maintenanceGuard(scope.dataDir, false);
  try {
    const releaseBuild = scope.native ? fileGuard(buildLock, false) : () => {};
    return () => {
      releaseBuild();
      releaseData();
    };
  } catch (error) {
    releaseData();
    throw error;
  }
}
function dependencyEnv() {
  const { childProxyEnv } = require('./download-proxy.cjs');
  return childProxyEnv(new URL('https://registry.npmjs.org'), {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: '1',
  });
}
async function prepareNative() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 22))
    throw Error('完整工作台需要 Node.js 22.22 或更高版本。');
  if (!fs.existsSync(path.join(appDir, 'scripts/windows/bin', process.arch, 'paperdesk.node')))
    throw Error('此安装包需要 Windows x64 和 x64 版 Node.js。');
  fs.mkdirSync(buildDir, { recursive: true });
  const binding = storage();
  const stampFile = path.join(buildDir, 'windows-build.json');
  const stamp = () =>
    fs.existsSync(stampFile) ? JSON.parse(fs.readFileSync(stampFile, 'utf8')) : {};
  const lockfile = path.join(appDir, 'package-lock.json');
  const deps = digest([lockfile]) + '-' + process.versions.modules + '-' + process.arch;
  const source = digest([
    __filename,
    ...['package.json', 'next.config.ts', 'tsconfig.json'].map((f) => path.join(appDir, f)),
    ...['src', 'scripts', 'extension'].flatMap((f) => sourceFiles(path.join(appDir, f))),
    ...['formula-detection.mjs', 'formula-worker.mjs', 'figure-capture.mjs'].map((f) =>
      path.join(project, 'public', f),
    ),
  ]);
  const ready = (old) =>
    old.source === source &&
    old.deps === deps &&
    fs.existsSync(operatorFile) &&
    fs.existsSync(path.join(appDir, '.next/BUILD_ID')) &&
    fs.existsSync(path.join(appDir, 'node_modules/next/package.json'));
  if (ready(stamp())) return;
  const release = fileGuard(buildLock, true);
  try {
    const old = stamp();
    if (ready(old)) return;
    const buildEnv = await dependencyEnv();
    const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    if (!fs.existsSync(npm)) throw Error('请安装带 npm 的 Windows 版 Node.js。');
    const installed = path.join(appDir, 'node_modules', '.paperdesk-dependencies');
    if (
      (old.deps !== deps &&
        (!fs.existsSync(installed) || fs.readFileSync(installed, 'utf8') !== deps)) ||
      !fs.existsSync(path.join(appDir, 'node_modules/next/package.json'))
    ) {
      console.log('正在安装锁定版本的工作台依赖，首次启动可能需要几分钟。');
      node([npm, 'ci', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund'], {
        env: buildEnv,
      });
      fs.writeFileSync(installed, deps);
    }
    console.log('正在构建 Windows 工作台……');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paperdesk-build-'));
    try {
      const tempLibrary = path.join(tmp, 'library');
      binding.ensurePrivateRoot(tempLibrary);
      const env = { ...buildEnv, PAPERNOOK_DATA_DIR: tempLibrary };
      node(['scripts/windows/build-app.mjs'], { env });
    } finally {
      if (
        path.dirname(tmp) === path.resolve(os.tmpdir()) &&
        path.basename(tmp).startsWith('paperdesk-build-')
      )
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
    const tmpStamp = stampFile + '.' + crypto.randomUUID();
    fs.writeFileSync(tmpStamp, JSON.stringify({ source, deps }), { flag: 'wx' });
    fs.renameSync(tmpStamp, stampFile);
  } finally {
    release();
  }
}

function nativeEnv(scope, port) {
  return {
    ...process.env,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    PAPERNOOK_VERSION: appRequire('./package.json').version,
    PAPERNOOK_URL: process.env.PAPERNOOK_URL || 'http://127.0.0.1:' + port,
    PAPERNOOK_DATA_DIR: path.join(scope.dataDir, 'papernook'),
    PAPERDESK_LEGACY_DATA: scope.dataDir,
    PAPERDESK_LISTEN_PORT: String(port),
  };
}

function operator(env, operation) {
  return JSON.parse(
    node([operatorFile, operation], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  );
}

function localBrowserUrl(scope, port) {
  const base = 'http://127.0.0.1:' + port;
  const env = nativeEnv(scope, port);
  if (operator(env, 'list').principals.length) return base + '/';
  const { code } = operator(env, 'claim');
  return base + '/login#paperdesk-setup=' + encodeURIComponent(code);
}

function createNativeServer(scope) {
  let app, handle, allowedHosts, webdav;
  const server = http.createServer((req, res) => {
    if (!handle) {
      res.writeHead(503);
      return res.end();
    }
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) {
      res.writeHead(403);
      return res.end();
    }
    if (req.url === '/api/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, service: 'paperdesk' }));
    }
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.prepareDesk = async (port) => {
    process.chdir(appDir);
    const env = nativeEnv(scope, port);
    allowedHosts = new Set([
      '127.0.0.1:' + port,
      'localhost:' + port,
      new URL(env.PAPERNOOK_URL).host.toLowerCase(),
    ]);
    for (const k of [
      'NODE_ENV',
      'NEXT_TELEMETRY_DISABLED',
      'PAPERNOOK_VERSION',
      'PAPERNOOK_URL',
      'PAPERNOOK_DATA_DIR',
      'PAPERDESK_LEGACY_DATA',
      'PAPERDESK_LISTEN_PORT',
    ])
      process.env[k] = env[k];
    storage().ensurePrivateRoot(env.PAPERNOOK_DATA_DIR);
    operator(env, 'initialize');
    if (process.env.PAPERDESK_WEBDAV !== '0') {
      webdav = await appRequire('./scripts/windows/webdav.cjs').start(
        env.PAPERNOOK_DATA_DIR,
        scope.requestedPort,
      );
      process.env.WEBDAV_USER = webdav.user;
      process.env.WEBDAV_PASS = webdav.password;
      process.env.PAPERNOOK_WEBDAV_URL ||= webdav.localUrl;
    }
    const identity = JSON.parse(
      fs.readFileSync(path.join(env.PAPERNOOK_DATA_DIR, 'identity.json'), 'utf8'),
    );
    const principal = identity.access.principals.find((entry) => entry.role === 'owner');
    if (principal) {
      const username = identity.bindings[principal.id];
      await appRequire('./scripts/windows/library/documents.cjs').migrateLegacy(
        env.PAPERNOOK_DATA_DIR,
        scope.dataDir,
        username,
      );
    }
    app = appRequire('next')({
      dev: false,
      dir: appDir,
      hostname: '127.0.0.1',
      port,
      httpServer: server,
    });
    await app.prepare();
    handle = app.getRequestHandler();
  };
  server.closeDesk = async () => {
    try {
      await app?.close();
    } finally {
      await webdav?.close();
    }
  };
  return server;
}

module.exports = {
  runtimeGuards,
  maintenanceGuard,
  prepareNative,
  createNativeServer,
  localBrowserUrl,
  nativeEnv,
};
