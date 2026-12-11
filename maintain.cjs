'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const launch = require('./launch.cjs');
const root = path.resolve(__dirname);
const nativeFs = () =>
  require(path.join(root, 'papernook/scripts/windows/bin', process.arch, 'paperdesk.node'));

function git(args, env = process.env) {
  const options = [
    '-c',
    'credential.interactive=never',
    '-c',
    'safe.directory=' + root.split(path.sep).join('/'),
    '-C',
    root,
  ];
  return execFileSync('git', [...options, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
async function remoteGit(args) {
  const remote = git(['remote', 'get-url', 'origin']);
  if (process.platform !== 'win32' || !/^https?:\/\//i.test(remote)) return git(args);
  const { childProxyEnv } = require('./lib/download-proxy.cjs');
  return git(args, await childProxyEnv(new URL(remote)));
}
function revision() {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  try {
    return git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  } catch (error) {
    if (error.status === 1) return null; // A newly initialized repository has no commit yet.
    throw error;
  }
}
const stamp = () =>
  new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
function guardedChild(parent, name) {
  if (!name || /[\\/:\u0000-\u001f]/.test(name) || name === '.' || name === '..')
    throw Error('无效的备份文件名。');
  const result = path.resolve(parent, name);
  if (path.dirname(result) !== path.resolve(parent)) throw Error('备份路径不属于目标目录。');
  return result;
}
function assertDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('请选择本机上的普通资料目录。');
}
function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
  );
}
function include(relative) {
  const parts = relative.split('/');
  if (parts[0].startsWith('.paperdesk-')) return false;
  if (parts[0] !== 'papernook') return true;
  return ![
    '.locks',
    'locks',
    'index.db',
    'index.db-wal',
    'index.db-shm',
    'webdav-cache',
    'paperdesk-staging',
  ].includes(parts[1]);
}
async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}
async function duplicate(source, destination, filter) {
  const result = [];
  async function walk(from, to, prefix = '') {
    assertDirectory(from);
    for (const item of fs
      .readdirSync(from, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix + item.name;
      if (filter && !filter(relative)) continue;
      const sourceFile = guardedChild(from, item.name),
        target = guardedChild(to, item.name);
      if (item.isSymbolicLink()) throw Error('备份中含有链接，请将文献放在资料目录内。');
      if (item.isDirectory()) {
        fs.mkdirSync(target);
        await walk(sourceFile, target, relative + '/');
      } else if (item.isFile()) {
        fs.copyFileSync(sourceFile, target, fs.constants.COPYFILE_EXCL);
        const size = fs.statSync(target).size;
        result.push({ path: relative, bytes: size, sha256: await hashFile(target) });
      } else throw Error('资料目录中存在不支持的文件类型。');
    }
  }
  await walk(source, destination);
  return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function backupRoot(data) {
  const parent = path.dirname(data);
  if (parent === data || isInside(data, root)) throw Error('请选择 PaperDesk 的资料目录。');
  const backups = guardedChild(parent, 'paperdesk-backups');
  if (isInside(data, backups)) throw Error('备份目录必须在资料目录之外。');
  nativeFs().ensurePrivateRoot(backups);
  return backups;
}
async function snapshot(data) {
  assertDirectory(data);
  const out = guardedChild(backupRoot(data), 'snapshot-' + stamp());
  nativeFs().ensurePrivateRoot(out);
  const files = guardedChild(out, 'files');
  fs.mkdirSync(files);
  const entries = await duplicate(data, files, include);
  fs.writeFileSync(
    guardedChild(out, 'manifest.json'),
    JSON.stringify({
      format: 'paperdesk-backup-v1',
      revision: revision(),
      createdAt: new Date().toISOString(),
      entries,
    }),
    { flag: 'wx' },
  );
  return out;
}
function manifest(dir) {
  assertDirectory(dir);
  const file = guardedChild(dir, 'manifest.json');
  if (!fs.lstatSync(file).isFile()) throw Error('备份缺少清单。');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record.format !== 'paperdesk-backup-v1' || !Array.isArray(record.entries))
    throw Error('备份格式无效。');
  return record;
}
async function restore(data, backup) {
  const parent = path.dirname(data);
  if (data === parent || isInside(data, root) || isInside(data, backup) || isInside(backup, data))
    throw Error('备份和资料目录必须相互独立。');
  if (fs.existsSync(data)) assertDirectory(data);
  const record = manifest(backup);
  const stage = guardedChild(parent, '.paperdesk-restore-' + stamp());
  nativeFs().ensurePrivateRoot(stage);
  const prior = guardedChild(backupRoot(data), 'before-restore-' + stamp());
  try {
    const actual = await duplicate(guardedChild(backup, 'files'), stage);
    if (JSON.stringify(actual) !== JSON.stringify(record.entries))
      throw Error('备份文件与 SHA-256 清单不一致。');
    if (fs.existsSync(data)) fs.renameSync(data, prior);
    try {
      fs.renameSync(stage, data);
    } catch (error) {
      if (fs.existsSync(prior)) fs.renameSync(prior, data);
      throw error;
    }
    return prior;
  } finally {
    if (path.dirname(stage) === parent && path.basename(stage).startsWith('.paperdesk-restore-'))
      fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
async function quiescent(scope, operation) {
  const active = [];
  let release;
  try {
    if (fs.existsSync(scope.dataDir)) {
      for (const file of fs
        .readdirSync(scope.dataDir)
        .filter((n) => /^\.paperdesk-runtime-[a-f0-9]{32}\.json$/.test(n))) {
        const entry = JSON.parse(fs.readFileSync(path.join(scope.dataDir, file), 'utf8'));
        const candidate = { ...scope, requestedPort: entry.requestedPort };
        if (!launch.sameScope(entry, candidate))
          throw Error('发现属于另一份安装的运行记录，请先关闭该实例。');
        const result = await launch.stop(candidate);
        if (result.stopped)
          active.push({ port: entry.requestedPort, classic: entry.engine !== 'papernook' });
      }
    }
    release = require('./lib/papernook-native.cjs').maintenanceGuard(scope.dataDir, true);
    return await operation();
  } finally {
    release?.();
    for (const instance of active) {
      execFileSync(
        process.execPath,
        [
          path.join(root, 'launch.cjs'),
          '--no-browser',
          '--data',
          scope.dataDir,
          '--port',
          String(instance.port),
          ...(instance.classic ? ['--classic'] : []),
        ],
        { stdio: 'inherit', windowsHide: true },
      );
    }
  }
}
async function main([operation, ...args]) {
  const argsForLaunch = [];
  let selected;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--snapshot' && args[i + 1]) selected = path.resolve(args[++i]);
    else argsForLaunch.push(args[i]);
  }
  const scope = launch.resolveOptions(launch.parseArgs(argsForLaunch));
  if (operation === 'check') {
    const upstream = (
      await remoteGit(['ls-remote', '--exit-code', 'origin', 'refs/heads/main'])
    ).split(/\s/)[0];
    console.log(upstream === revision() ? '已是最新版本。' : '远程 main 与本地不同：' + upstream);
    return;
  }
  if (!['backup', 'restore', 'update', 'rollback'].includes(operation))
    throw Error(
      '用法：node maintain.cjs backup|restore|check|update|rollback [--data 资料目录] [--snapshot 备份目录]',
    );
  if ((operation === 'restore' || operation === 'rollback') && !selected)
    throw Error('请通过 --snapshot 指定要恢复的备份。');
  if (operation === 'update' || operation === 'rollback') {
    if (git(['status', '--porcelain'])) throw Error('工作区有本地改动，请先保存后再切换版本。');
    if (operation === 'update' && git(['branch', '--show-current']) !== 'main')
      throw Error('更新前请切回 main 分支。');
  }
  return quiescent(scope, async () => {
    if (operation === 'backup') {
      console.log(await snapshot(scope.dataDir));
      return;
    }
    if (operation === 'restore') {
      console.log('恢复完成。原资料保存在 ' + (await restore(scope.dataDir, selected)));
      return;
    }
    if (operation === 'update') {
      const saved = await snapshot(scope.dataDir);
      console.log('更新前备份 ' + saved);
      await remoteGit(['pull', '--ff-only', 'origin', 'main']);
      return;
    }
    const prior = revision(),
      target = manifest(selected).revision;
    if (
      !/^[a-f0-9]{40}$/.test(target || '') ||
      git(['rev-parse', '--verify', target + '^{commit}']) !== target
    )
      throw Error('备份对应的版本在本机不可用。');
    const branch = git(['branch', '--show-current']);
    git(['switch', '--detach', target]);
    try {
      console.log(
        '已恢复版本 ' +
          target +
          ' 和资料。原资料保存在 ' +
          (await restore(scope.dataDir, selected)),
      );
    } catch (error) {
      git(branch ? ['switch', branch] : ['switch', '--detach', prior]);
      throw error;
    }
  });
}
if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
module.exports = { snapshot, restore };
