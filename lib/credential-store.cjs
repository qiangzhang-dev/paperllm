'use strict';

// One encrypted credential per local library. A write replaces the old
// endpoint/key as a unit. The optional entropy is an endpoint/library binding,
// not a secret: Windows DPAPI CurrentUser is the actual key store.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

const FILE = 'ai-credential.dpapi.json';
const MAX_FILE = 128 * 1024;
const MAX_SECRET = 16 * 1024;
const queues = new Map();
const CODE = {
  unsupported: ['CREDENTIAL_STORAGE_UNAVAILABLE', 501, '持久保存密钥需要 Windows 当前用户的 DPAPI。未回退到明文保存。'],
  invalidAddress: ['INVALID_CREDENTIAL_ENDPOINT', 400, '密钥必须绑定到完整且不含登录信息、查询参数或片段的 HTTP(S) 地址。'],
  invalidSecret: ['INVALID_CREDENTIAL', 400, '密钥不能为空、过长或包含控制字符。'],
  read: ['CREDENTIAL_READ_FAILED', 500, '无法读取当前用户和文献库的已保存密钥；请重新输入或清除后重试。'],
  write: ['CREDENTIAL_WRITE_FAILED', 500, '无法在当前 Windows 用户下安全保存密钥；未写入明文。'],
  clear: ['CREDENTIAL_CLEAR_FAILED', 500, '无法删除已保存的密钥，请检查文献库目录权限。'],
};
function error(kind) {
  const [code,status,message] = CODE[kind];
  return Object.assign(new Error(message), {code,status});
}
function supported() { if (process.platform !== 'win32') throw error('unsupported'); }
function endpoint(value) {
  try {
    if (typeof value !== 'string' || value.length > 4096 || value.trim() !== value ||
        /[\u0000-\u0020\u007f\\?#]/.test(value) || !/^https?:\/\//i.test(value)) throw Error();
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
        /^[a-z]+:\/\/[^/]*@/i.test(value)) throw Error();
    // Normalize equivalent scheme/host casing and default ports; retain all
    // path components (including case and trailing slash), not just origin.
    return url.href;
  } catch { throw error('invalidAddress'); }
}
function validSecret(value) {
  return typeof value === 'string' && value.length > 0 && value.trim().length > 0 &&
    Buffer.byteLength(value, 'utf8') <= MAX_SECRET && !/[\u0000-\u001f\u007f]/.test(value);
}
function binding(realDir, url) {
  return createHash('sha256').update('PaperDesk.dpapi.current-user.v1\0')
    .update(realDir.toLowerCase()).update('\0').update(url).digest();
}
function serialized(dir, operation) {
  let tail;
  const run = (queues.get(dir) || Promise.resolve()).then(operation);
  tail = run.then(() => undefined, () => undefined);
  queues.set(dir, tail);
  return run.finally(() => { if (queues.get(dir) === tail) queues.delete(dir); });
}

// This exact program, never user input, is the entire -Command argument.
// Its IPC is raw Base64 ASCII on inherited pipes, avoiding OEM/UTF-16 console
// encoding and command line / script block interpolation of credentials. It
// writes no files and never relays OS/provider error text to the caller.
const HELPER = [
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';",
  '$p=$null; $b=$null; $e=$null; $r=$null; try {',
  'Add-Type -AssemblyName System.Security;',
  '$s=[Console]::OpenStandardInput(); $p=New-Object System.IO.MemoryStream;',
  '$s.CopyTo($p); $fields=[Text.Encoding]::ASCII.GetString($p.ToArray()).Split([char]124);',
  'if ($fields.Length -ne 3) { exit 2 };',
  '$e=[Convert]::FromBase64String($fields[1]); $b=[Convert]::FromBase64String($fields[2]);',
  '$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser;',
  "if ($fields[0] -eq 'P') { $r=[Security.Cryptography.ProtectedData]::Protect($b,$e,$scope) }",
  "elseif ($fields[0] -eq 'U') { $r=[Security.Cryptography.ProtectedData]::Unprotect($b,$e,$scope) }",
  'else { exit 2 };',
  '$encoded=[Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($r));',
  '$out=[Console]::OpenStandardOutput(); $out.Write($encoded,0,$encoded.Length); $out.Flush();',
  '} catch { exit 2 } finally { if ($p) {$p.Dispose()};',
  'if ($b) {[Array]::Clear($b,0,$b.Length)}; if ($r) {[Array]::Clear($r,0,$r.Length)} };',
  'exit 0;',
].join(' ');
// Do not copy provider API keys or unrelated application environment
// variables into the helper; CurrentUser DPAPI only needs the OS profile.
function helperEnv() {
  const env = {};
  for (const name of ['SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA',
    'HOMEDRIVE','HOMEPATH','ProgramFiles','ProgramFiles(x86)','ProgramData','SystemDrive','COMPUTERNAME']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}
function dpapi(mode, entropy, bytes) {
  const failure = mode === 'P' ? 'write' : 'read';
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
    'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const input = Buffer.from(mode+'|'+entropy.toString('base64')+'|'+bytes.toString('base64'), 'ascii');
  return new Promise((resolve,reject) => {
    let child;
    try {
      child = spawn(exe, ['-NoLogo','-NoProfile','-NonInteractive','-Command',HELPER], {
        windowsHide:true, shell:false, cwd:path.dirname(exe), env:helperEnv(), stdio:['pipe','pipe','ignore'],
      });
    } catch { input.fill(0); return reject(error(failure)); }
    let settled=false, count=0;
    const chunks=[];
    const finish = (failed, output) => {
      if (settled) return;
      settled=true; clearTimeout(timer);
      input.fill(0); for (const c of chunks) c.fill(0);
      if (failed) reject(error(failure)); else resolve(output);
    };
    const abort = () => { child.kill(); finish(true); };
    const timer = setTimeout(abort,15000);
    child.on('error', () => finish(true));
    child.stdin.on('error', abort);
    child.stdout.on('error', abort);
    child.stdout.on('data', chunk => {
      if (settled) return;
      count += chunk.length;
      if (count > MAX_FILE) abort(); else chunks.push(chunk);
    });
    child.on('close', code => {
      if (settled) return;
      if (code !== 0 || !count) return finish(true);
      const combined=Buffer.concat(chunks), str=combined.toString('ascii'); combined.fill(0);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(str) || str.length%4 !== 0) return finish(true);
      return finish(false,Buffer.from(str,'base64'));
    });
    child.stdin.end(input);
  });
}

async function readEnvelope(file) {
  let handle;
  try {
    handle = await fs.open(file,'r');
    if ((await handle.stat()).size > MAX_FILE) throw error('read');
    const env = JSON.parse(await handle.readFile('utf8'));
    if (env?.version!==1 || env.protection!=='Windows-DPAPI-CurrentUser' ||
        typeof env.binding!=='string' || !/^[a-f0-9]{64}$/.test(env.binding) ||
        typeof env.blob!=='string' || !env.blob.length || env.blob.length%4!==0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(env.blob)) throw error('read');
    return env;
  } catch (e) {
    if (e.code==='ENOENT') return null;
    throw error('read');
  } finally { if (handle) await handle.close().catch(() => {}); }
}
function createCredentialStore(dataDir) {
  if (typeof dataDir!=='string' || !dataDir.trim()) throw error('read');
  const dir = path.resolve(dataDir);
  const scope = process.platform==='win32'?dir.toLowerCase():dir;
  return Object.freeze({
    read(baseUrl) {
      return serialized(scope,async () => {
        supported();
        const url=endpoint(baseUrl);
        let real;
        try { real=await fs.realpath(dir); } catch (e) {
          if (e.code==='ENOENT') return null; throw error('read');
        }
        const env=await readEnvelope(path.join(real,FILE));
        if (!env) return null;
        const entropy=binding(real,url);
        if (env.binding!==entropy.toString('hex')) return null;
        const output=await dpapi('U',entropy,Buffer.from(env.blob,'base64'));
        try {
          const key=output.toString('utf8');
          if (!validSecret(key)) throw error('read');
          return key;
        } finally { output.fill(0); }
      });
    },
    write(baseUrl,key) {
      return serialized(scope,async () => {
        supported();
        const url=endpoint(baseUrl);
        if (!validSecret(key)) throw error('invalidSecret');
        let real;
        try { await fs.mkdir(dir,{recursive:true}); real=await fs.realpath(dir); }
        catch { throw error('write'); }
        const entropy=binding(real,url), plain=Buffer.from(key,'utf8');
        let cipher;
        try { cipher=await dpapi('P',entropy,plain); }
        finally { plain.fill(0); }
        const data=JSON.stringify({version:1,protection:'Windows-DPAPI-CurrentUser',
          binding:entropy.toString('hex'),blob:cipher.toString('base64')})+'\n';
        cipher.fill(0);
        const dest=path.join(real,FILE), tmp=dest+'.'+randomUUID()+'.tmp';
        let handle;
        try {
          handle=await fs.open(tmp,'wx',0o600);
          await handle.writeFile(data,'utf8'); await handle.sync();
          await handle.close(); handle=null;
          // Never unlink an existing working credential before replacement.
          await fs.rename(tmp,dest);
        } catch { throw error('write'); }
        finally {
          if (handle) await handle.close().catch(() => {});
          await fs.unlink(tmp).catch(() => {});
        }
      });
    },
    clear() {
      return serialized(scope,async () => {
        supported();
        try { await fs.unlink(path.join(dir,FILE)); }
        catch (e) { if (e.code!=='ENOENT') throw error('clear'); }
      });
    },
  });
}

module.exports = {createCredentialStore};
