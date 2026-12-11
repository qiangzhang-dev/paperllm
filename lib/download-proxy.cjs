'use strict';

// Only local process/OS settings may select the proxy, never an import URL,
// redirect, web page or model setting. No global HTTP agent is changed.
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');

const proxyError = message => Object.assign(new Error(message), { status:502, publicMessage:message });
const bare = name => name.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
const defaultPort = url => url.port || (url.protocol === 'https:' ? '443' : '80');

function parseProxy(value) {
  try {
    const raw = value.trim();
    if (!raw || /[\s\\\x00-\x1f\x7f]/.test(raw)) throw Error();
    const p = new URL(raw.includes('://') ? raw : 'http://' + raw);
    if (!['http:','https:'].includes(p.protocol) || !p.hostname || p.pathname !== '/' || p.search || p.hash || p.port === '0') throw Error();
    // Decode before use so malformed credentials never become a raw error or
    // get logged. Proxy credentials are sent to the CONNECT endpoint only.
    const auth = p.username || p.password ? Buffer.from(decodeURIComponent(p.username) + ':' + decodeURIComponent(p.password)).toString('base64') : '';
    return { protocol:p.protocol, hostname:bare(p.hostname), port:Number(defaultPort(p)), auth };
  } catch { throw proxyError('下载代理地址无效：请配置 HTTP(S) 代理，或检查 Windows 系统代理设置。'); }
}

function bypassed(url, list, windows = false) {
  const host = bare(url.hostname), port = defaultPort(url);
  for (let token of String(list || '').trim().toLowerCase().split(/[\s,;]+/)) {
    if (!token) continue;
    if (token === '*') return true;
    if (token === '<local>') { if (windows && !host.includes('.') && !net.isIP(host)) return true; continue; }
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(token);
    if (m) { if (m[2] !== port) continue; token = m[1]; }
    token = bare(token);
    if (windows) {
      const pattern = token.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      if (new RegExp('^' + pattern + '$', 'i').test(host)) return true;
    } else {
      const domain = token.replace(/^(?:\*?\.)/, '');
      if (host === domain || (!net.isIP(host) && host.endsWith('.' + domain))) return true;
    }
  }
  return false;
}

const winSettingsKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
let cachedSettings;
function windowsSettings() {
  // Read only the three manual settings; do not execute PAC scripts, echo
  // registry output, start a shell or block the event loop during imports.
  if (!cachedSettings || Date.now() >= cachedSettings.until) {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const read = name => new Promise(resolve => execFile(reg, ['query', winSettingsKey, '/v', name],
      { windowsHide:true, timeout:3000, maxBuffer:64 * 1024 }, (err, output) => {
        const line = !err && output.split(/\r?\n/).find(s => new RegExp('^\\s*' + name + '\\s+REG_', 'i').test(s));
        resolve(line ? line.trim().split(/\s+REG_\w+\s+/)[1] || '' : '');
      }));
    const value = Promise.all(['ProxyEnable','ProxyServer','ProxyOverride'].map(read)).then(([enabled,server,override]) =>
      ({ enabled:Number(enabled) === 1, server, override }));
    cachedSettings = { value, until:Date.now() + 30_000 };
  }
  return cachedSettings.value;
}

// WinINet's effective per-origin choice may differ from the three manual
// registry values (connection-specific settings, enterprise configuration,
// automatic discovery). Ask Windows itself; never interpret or fetch PAC here.
const resolvedRoutes = new Map();
function windowsRoute(origin) {
  const entry = resolvedRoutes.get(origin);
  if (entry && Date.now() < entry.until) return entry.value;
  if (resolvedRoutes.size >= 32) resolvedRoutes.delete(resolvedRoutes.keys().next().value);
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  // No user-controlled text is part of PowerShell source or arguments. Only
  // scheme/host/port enter the OS resolver. Never pass PDF paths or queries.
  const source = "$ErrorActionPreference='Stop'; $u=[Uri]$env:PAPERDESK_PROXY_ORIGIN; $p=[Net.WebRequest]::GetSystemWebProxy(); $r=$p.GetProxy($u); if($null -eq $r -or $r -eq $u){[Console]::Write('DIRECT')}else{[Console]::Write($r.AbsoluteUri)}";
  const value = new Promise(resolve => execFile(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',source],
    {env:{ ...process.env, PAPERDESK_PROXY_ORIGIN:origin }, windowsHide:true, timeout:7000, maxBuffer:16 * 1024}, (err,out) => {
      const route = !err && out.trim();
      resolve(route === 'DIRECT' ? null : route || undefined);
    }));
  resolvedRoutes.set(origin,{value,until:Date.now()+30_000});
  return value;
}

async function downloadProxy(url, { env = process.env, platform = process.platform, system = windowsSettings, effective = windowsRoute } = {}) {
  const get = name => env[name.toLowerCase()] || env[name] || '';
  if (bypassed(url, get('NO_PROXY'))) return null;
  const scheme = url.protocol.slice(0, -1);
  const fromEnv = get(scheme.toUpperCase() + '_PROXY') || get('ALL_PROXY');
  if (fromEnv) return parseProxy(fromEnv);
  if (platform !== 'win32') return null;
  const route = await effective(url.origin);
  if (route === null) return null; // Windows explicitly selected DIRECT.
  if (route !== undefined) return parseProxy(route);
  // System resolution unavailable (e.g. PowerShell restricted by policy):
  // fall back to *enabled* manual settings, never a stale ProxyServer value.
  const settings = await system();
  if (!settings.enabled || !settings.server || bypassed(url, settings.override, true)) return null;
  // WinINet accepts a single server or http=host:port;https=host:port.
  const parts = settings.server.split(';').map(s => s.trim()).filter(Boolean);
  const perScheme = parts.some(s => /^[a-z]+\s*=/i.test(s));
  const match = parts.find(s => s.split('=',1)[0].trim().toLowerCase() === scheme && s.includes('='));
  const value = perScheme ? match?.slice(match.indexOf('=') + 1) : parts[0];
  return value ? parseProxy(value) : null;
}

async function connectTunnel(proxy, url, row, signal) {
  // The proxy must connect to a locally vetted numeric IP, not resolve the
  // publisher hostname again. The inner request still uses the real Host,
  // SNI and certificate hostname. This holds even for unencrypted HTTP.
  const authority = (row.family === 6 ? '[' + row.address + ']' : row.address) + ':' + defaultPort(url);
  const transport = proxy.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request({ hostname:proxy.hostname, port:proxy.port, agent:false, method:'CONNECT', path:authority,
      signal, maxHeaderSize:32 * 1024, rejectUnauthorized:true,
      headers:{ Host:authority, ...(proxy.auth && { 'Proxy-Authorization':'Basic ' + proxy.auth }) } });
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || head.length) {
        socket.destroy();
        const err = proxyError(res.statusCode === 407 ? '下载代理要求身份验证，请检查 HTTP(S) 代理配置。' :
          '下载代理未能连接文献站（HTTP ' + res.statusCode + '），请检查代理是否允许连接公开文献站的 IP 和端口。');
        if ([502,503,504].includes(res.statusCode)) err.retryAddress = true;
        return reject(err);
      }
      if (signal.aborted) { socket.destroy(); return reject(signal.reason); }
      resolve(socket);
    });
    req.once('error', () => reject(signal.aborted ? signal.reason : proxyError('无法连接下载代理，请确认代理已启动，并检查 HTTP(S) 或 Windows 系统代理设置。')));
    req.end();
  });
}

async function connectedSocket(proxy, url, row, opts, signal) {
  const socket = await connectTunnel(proxy, url, row, signal);
  try {
    signal.throwIfAborted();
    if (url.protocol !== 'https:') return socket;
    return await new Promise((resolve, reject) => {
      // Verify origin certificates including IP SANs; never check the origin's
      // certificate against the proxy hostname or the numeric CDN endpoint.
      const secure = tls.connect({socket, host:opts.hostname, servername:opts.servername, rejectUnauthorized:true});
      const abort = () => secure.destroy(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
      secure.once('close', () => signal.removeEventListener('abort',abort));
      secure.once('error', err => {signal.removeEventListener('abort',abort); reject(err);});
      secure.once('secureConnect', () => {signal.removeEventListener('abort',abort); resolve(secure);});
    });
  } catch (err) { socket.destroy(); throw err; }
}

async function proxyRequest(proxy, url, addresses, opts, addressTimeoutMs = 4500) {
  // A DNS answer often contains several CDN endpoints. Do not let one
  // unreachable IP consume the entire handshake deadline. Try addresses
  // sequentially through the *same* proxy, alternating families (up to 4).
  const v4 = addresses.filter(a => a.family === 4), v6 = addresses.filter(a => a.family === 6);
  const choices = []; let socket;
  for (let i=0; choices.length<4 && (v4[i] || v6[i]); i++) {
    if (v4[i]) choices.push(v4[i]); if (v6[i] && choices.length < 4) choices.push(v6[i]);
  }
  for (let i=0; i<choices.length; i++) {
    opts.signal.throwIfAborted();
    const local = new AbortController(), signal = AbortSignal.any([local.signal, opts.signal]);
    const timer = i < choices.length - 1 ? setTimeout(() => local.abort(),addressTimeoutMs) : null;
    try { socket = await connectedSocket(proxy,url,choices[i],opts,signal); break; }
    catch (err) {
      if (opts.signal.aborted) throw opts.signal.reason;
      // Only transient transport/gateway failures can try another approved
      // IP. No retries on certificate, authentication or policy rejections.
      if (i === choices.length-1 || !(local.signal.aborted || err.retryAddress || ['ETIMEDOUT','EHOSTUNREACH','ENETUNREACH','ECONNRESET'].includes(err.code))) throw err;
    } finally { clearTimeout(timer); }
  }
  try {
    opts.signal.throwIfAborted();
    return await new Promise((resolve,reject) => {
      // No agent: this single origin GET owns the connected socket. An active
      // transfer/slow first byte is not limited by the address retry timer.
      const req = (url.protocol === 'https:' ? https : http).request({...opts,agent:undefined,createConnection:()=>socket},
        res => resolve({status:res.statusCode,headers:res.headers,body:res}));
      req.once('error',reject); req.end();
    });
  } catch (err) { socket?.destroy(); throw err; }
}

// The native Git and npm clients already honor their own proxy configuration
// and environment. Supply the Windows route only when those environment
// variables are missing. Never serialize proxy credentials into child argv.
async function childProxyEnv(url, env = process.env) {
  const key = url.protocol === 'https:' ? 'https_proxy' : 'http_proxy';
  if (env[key] || env[key.toUpperCase()] || env.all_proxy || env.ALL_PROXY) return env;
  const route = await downloadProxy(url, { env });
  if (!route || route.auth) return env;
  const host = route.hostname.includes(':') ? '[' + route.hostname + ']' : route.hostname;
  return { ...env, [key]: route.protocol + '//' + host + ':' + route.port };
}

module.exports = { childProxyEnv, downloadProxy, proxyRequest };
