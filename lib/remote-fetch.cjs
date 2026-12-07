'use strict';

// Only the system resolver may nominate destinations. Each socket consumes a
// frozen set of addresses from that lookup, never a second DNS answer. No
// cookies, proxy credentials or model settings are forwarded to the origin.
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns').promises;
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');
const { downloadProxy, proxyRequest } = require('./download-proxy.cjs');

// Bound each kind of stall, not every successful document to the old 45 s.
// Redirects, HTML discovery and compressed bodies still share one deadline.
const TOTAL_MS = 5 * 60_000, HEADERS_MS = 30_000, IDLE_MS = 35_000;
const MAX_BYTES = 250 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const ACCEPT = 'application/pdf,text/html,application/xhtml+xml,text/plain,text/markdown,application/octet-stream;q=0.5';
const RESTRICTED_PORTS = new Set(('1 7 9 11 13 15 17 19 20 21 22 23 25 37 42 43 53 69 77 79 87 95 101 102 103 104 109 110 111 113 115 117 119 123 135 137 138 139 143 161 179 389 427 445 465 512 513 514 515 526 530 531 532 540 548 554 556 563 587 601 636 989 990 993 995 1719 1720 1723 2049 3659 4045 4190 5060 5061 6000 6566 6665 6666 6667 6668 6669 6697 10080').split(' ').map(Number));

function remoteError(status, message) {
  // Only controlled, locally authored messages may be returned by the route.
  return Object.assign(new Error(message), { status, publicMessage: message });
}
const retryable = err => Object.assign(err, { retryableTransfer:true });
const transient = err => ['ECONNRESET','ETIMEDOUT','EPIPE','EHOSTUNREACH','ENETUNREACH','ERR_STREAM_PREMATURE_CLOSE'].includes(err?.code);
const denied = () => remoteError(400, '只允许公开网址，不能导入本机、内网或保留地址。');
const tooLarge = () => remoteError(413, '远程文档超过大小限制；请选用较小的文件。');
const timeout = () => remoteError(504, '文献导入超过总时限；请检查网络或下载到本机后导入。');
const blocked4 = new net.BlockList();
for (const [base, prefix] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],
  ['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],
  ['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4],
]) blocked4.addSubnet(base, prefix, 'ipv4');
// Azure's virtual platform endpoint is not a public web origin.
blocked4.addAddress('168.63.129.16', 'ipv4');
const global6 = new net.BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new net.BlockList();
for (const [base, prefix] of [
  ['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20],
]) blocked6.addSubnet(base, prefix, 'ipv6');

function publicAddress(address) {
  if (typeof address !== 'string' || address.includes('%')) return false;
  const family = net.isIP(address);
  if (family === 4) return !blocked4.check(address, 'ipv4');
  // Accept global unicast only. Mapped/translated IPv4, unique local,
  // link/site local, multicast, 6to4, documentation etc. are not origins.
  return family === 6 && global6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6');
}
const hostName = hostname => hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
function validateUrl(raw) {
  let url;
  if (typeof raw !== 'string' || raw.length > 8192 || /[\x00-\x1f\x7f\\]/.test(raw) ||
      !/^https?:\/\//i.test(raw.trim())) throw remoteError(400, '请提供正确的公开 HTTP(S) 链接。');
  try { url = new URL(raw.trim()); } catch { throw remoteError(400, '导入链接格式不正确。'); }
  if (!url.hostname || url.username || url.password) throw remoteError(400, '网址不能含用户名或密码。');
  const host = hostName(url.hostname);
  if (net.isIP(host)) { if (!publicAddress(host)) throw denied(); }
  else if (!host.includes('.') || /(^|\.)(localhost|local|internal|home\.arpa|onion)$/.test(host)) throw denied();
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!port || RESTRICTED_PORTS.has(port)) throw remoteError(400, '该端口不适用于公开网页导入。');
  url.hash = ''; // fragments are never part of an HTTP request
  return url;
}

function untilAbort(work, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(work).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function validatedAddresses(url, lookup, signal) {
  signal.throwIfAborted();
  const host = hostName(url.hostname);
  if (net.isIP(host)) return [{ address: host, family: net.isIP(host) }];
  let rows;
  try { rows = await untilAbort(lookup(host, { all: true, verbatim: true }), signal); }
  catch { if (signal.aborted) throw signal.reason; throw remoteError(502, '无法解析链接中的域名。'); }
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => row && publicAddress(row.address))) throw denied();
  return rows.map(({ address }) => ({ address, family: net.isIP(address) }));
}

function requestOptions(url, addresses, signal) {
  const host = hostName(url.hostname);
  // http(s).request retains the URL's DNS name for TLS verification/SNI, but
  // lookup can return *only* the addresses approved for this exact hop. Native
  // family autoselection can then try IPv4/IPv6 without consulting DNS again.
  const lookup = (name, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    const family = typeof options === 'number' ? options : Number(options?.family) || 0;
    const matches = hostName(name) === host ? addresses.filter(row => !family || family === row.family) : [];
    queueMicrotask(() => {
      if (!matches.length) return callback(denied());
      if (options?.all) return callback(null, matches.map(row => ({ ...row })));
      callback(null, matches[0].address, matches[0].family);
    });
  };
  return {
    hostname: host, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    path: url.pathname + url.search, method: 'GET', agent: false, signal,
    headers: { Host: url.host, Accept: ACCEPT, 'Accept-Encoding': 'gzip, deflate, br', 'User-Agent': 'PaperDesk/1 (local paper reader)' },
    lookup, autoSelectFamily: true, maxHeaderSize: 32 * 1024,
    ...(url.protocol === 'https:' && {
      rejectUnauthorized: true, ...(net.isIP(host) ? {} : { servername: host }),
    }),
  };
}

async function nodeRequest(url, addresses, signal, options, proxy) {
  const opts = requestOptions(url, addresses, signal);
  if (proxy) return proxyRequest(proxy, url, addresses, opts);
  const impl = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = options.requestImpl || impl.request.bind(impl);
    const req = request(opts, res =>
      resolve({ status: res.statusCode, headers: res.headers, body: res }));
    req.on('error', reject);
    req.end();
  });
}
function header(headers, name) {
  if (typeof headers?.get === 'function') return String(headers.get(name) ?? '');
  return String(headers?.[name] ?? '');
}
function discard(body) {
  if (!body) return;
  if (typeof body.destroy === 'function') { body.destroy(); return; }
  if (typeof body.cancel === 'function') { Promise.resolve(body.cancel()).catch(() => {}); return; }
  if (typeof body.return === 'function') Promise.resolve(body.return()).catch(() => {});
}
function redirectTarget(raw, from) {
  let next;
  try { if (raw.length > 8192 || /[\x00-\x1f\x7f\\]/.test(raw)) throw Error(); next = new URL(raw, from); }
  catch { throw remoteError(502, '远端返回了无效的跳转地址。'); }
  const target = validateUrl(next.href);
  if (from.protocol === 'https:' && target.protocol === 'http:') throw remoteError(400, '为避免明文降级，不跟随从 HTTPS 跳到 HTTP 的链接。');
  return target;
}

function createRemoteDownloader(options = {}) {
  const lookup = options.lookup || dns.lookup.bind(dns);
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const controller = new AbortController();
  const signal = controller.signal;
  const external = options.signal;
  const abort = () => controller.abort(remoteError(499, '导入已取消。'));
  if (external?.aborted) abort(); else external?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(timeout()), options.timeoutMs ?? TOTAL_MS);
  const headersMs = options.headersTimeoutMs ?? HEADERS_MS, idleMs = options.idleTimeoutMs ?? IDLE_MS;
  const seen = new Set();
  let hops = 0, wireBytes = 0, decodedBytes = 0;
  function close() { clearTimeout(timer); external?.removeEventListener('abort', abort); if (!signal.aborted) abort(); }

  async function transfer(target, addresses, proxy) {
    const attempt = new AbortController(), active = AbortSignal.any([signal,attempt.signal]);
    let phaseTimer;
    function phase(ms,message) {
      clearTimeout(phaseTimer);
      phaseTimer = setTimeout(() => attempt.abort(retryable(remoteError(504,message))),ms);
    }
    try {
      let response;
      const testTransport = options.fetchImpl;
      try {
        phase(headersMs, '连接文献站或等待响应超时。请检查网络、Windows 系统代理或 HTTPS_PROXY 设置，再试一次。');
        // Test doubles are supplied by trusted in-process fixture code only;
        // never derive these options or headers from an incoming API request.
        const pending = testTransport
          ? testTransport(target.href, { redirect:'manual', signal:active, headers:{ accept:ACCEPT } })
          : nodeRequest(target, addresses, active, options, proxy);
        response = await untilAbort(Promise.resolve(pending).then(res => {
          if (active.aborted) { discard(res?.body); throw active.reason; } return res;
        }), active);
      } catch (err) {
        if (active.aborted) throw active.reason;
        if (err?.publicMessage) throw err;
        const failure = remoteError(502, '无法连接文献站。请检查网络和下载代理，确认网站可公开访问，或使用 PDF 直链。');
        throw transient(err) ? retryable(failure) : failure;
      } finally { clearTimeout(phaseTimer); }
      const body = response?.body;
      try {
        const status = Number(response?.status);
        if ([301,302,303,307,308].includes(status)) {
          const location = header(response.headers, 'location');
          if (!location || ++hops > maxRedirects) throw remoteError(502, '远端跳转过多或缺少跳转地址。');
          const next = redirectTarget(location, target);
          return { redirect:options.normalizeRedirect ? redirectTarget(options.normalizeRedirect(next.href), target) : next };
        }
        if (status !== 200) {
          const code = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
          throw remoteError(502, '网站返回 HTTP ' + code + '，请确认无需登录且链接可直接访问。');
        }
        if (!body) throw remoteError(502, '远端响应没有正文。');
        const contentType = header(response.headers, 'content-type');
        const disposition = header(response.headers, 'content-disposition');
        // Absolute budget is shared across redirects AND HTML-discovered files;
        // per-response MIME limits may be lower. Cap both network and plaintext
        // bytes, including compressed streams with no Content-Length.
        const limit = Math.min(maxBytes, options.sizeLimit?.(target, contentType, disposition) ?? maxBytes);
        const declared = Number(header(response.headers, 'content-length'));
        if (declared > limit || declared > maxBytes - wireBytes) throw tooLarge();
        const chunks = []; let wire = 0, plain = 0;
        phase(idleMs, '文献下载中断：已连接，但长时间没有收到新数据。请重试，或下载到本机后导入。');
        const meter = new Transform({ transform(chunk, _, cb) {
          phaseTimer.refresh();
          wire += chunk.length; wireBytes += chunk.length;
          cb(wire > limit || wireBytes > maxBytes ? tooLarge() : null, chunk);
        }});
        const sink = new Writable({ write(chunk, _, cb) {
          plain += chunk.length; decodedBytes += chunk.length;
          if (plain > limit || decodedBytes > maxBytes) return cb(tooLarge());
          chunks.push(chunk); cb();
        }});
        const encoding = header(response.headers, 'content-encoding').trim().toLowerCase();
        const decoders = { gzip:zlib.createGunzip, deflate:zlib.createInflate, br:zlib.createBrotliDecompress };
        // A fetch mock returns a Fetch Response with an already-decoded body.
        // The native pipe, in contrast, receives the origin's wire bytes.
        const decode = !testTransport && encoding && encoding !== 'identity';
        if (decode && !Object.hasOwn(decoders, encoding)) throw remoteError(415, '网站使用了不支持的内容压缩格式。');
        const stream = typeof body.getReader === 'function' ? Readable.fromWeb(body)
          : typeof body.destroy === 'function' ? body : Readable.from(body);
        await pipeline(stream, meter, ...(decode ? [decoders[encoding]()] : []), sink, { signal:active });
        return { url: target.href, body: Buffer.concat(chunks, plain), contentType, disposition };
      } catch (err) {
        if (active.aborted) throw active.reason;
        if (err.publicMessage) throw err;
        const failure = remoteError(502, '远端文档下载不完整或压缩内容损坏，请重试。');
        throw transient(err) ? retryable(failure) : failure;
      } finally { clearTimeout(phaseTimer); discard(body); }
    } finally { clearTimeout(phaseTimer); }
  }

  let retried = false; // One idempotent GET retry for the entire import, not per redirect.
  async function download(raw, { previous } = {}) {
    let target = previous ? redirectTarget(raw, validateUrl(previous)) : validateUrl(raw);
    for (;;) {
      signal.throwIfAborted();
      if (seen.has(target.href)) throw remoteError(422, '文献链接出现循环，请使用文件直链。');
      seen.add(target.href);
      const dnsTimer = setTimeout(() => controller.abort(remoteError(504, '域名解析超时。请检查本机 DNS 和网络，或下载到本机后导入。')), headersMs);
      let addresses;
      try { addresses = await validatedAddresses(target, lookup, signal); }
      finally { clearTimeout(dnsTimer); }
      signal.throwIfAborted();
      // Pin both the address set AND the selected local proxy across retries.
      // The absolute deadline and compressed/decoded byte counters never reset.
      const proxy = options.fetchImpl || options.requestImpl ? null : await untilAbort((options.proxyFor || downloadProxy)(target), signal);
      signal.throwIfAborted();
      let result;
      try { result = await transfer(target, addresses, proxy); }
      catch (err) {
        if (signal.aborted) throw signal.reason;
        if (retried || !err.retryableTransfer) throw err;
        retried = true;
        result = await transfer(target, addresses, proxy);
      }
      if (!result.redirect) return result;
      target = result.redirect;
    }
  }
  return { download, close };
}

// Backwards-compatible validation helper. A successful probe is deliberately
// not an authorization token; download always resolves and pins its own socket.
async function validateRemoteUrl(raw, lookup = dns.lookup.bind(dns)) {
  const url = validateUrl(raw);
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(timeout()), HEADERS_MS);
  try { await validatedAddresses(url, lookup, limit.signal); return url; }
  finally { clearTimeout(timer); }
}

module.exports = { createRemoteDownloader, validateUrl, validateRemoteUrl, publicAddress, requestOptions, remoteError };
