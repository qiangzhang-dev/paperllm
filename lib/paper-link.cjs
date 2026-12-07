'use strict';

// A bounded, non-rendering reader for public publisher pages. This module never
// runs scripts, fetches embeds, submits forms or follows a link itself. Every
// returned URL must go through the same DNS/IP-checked downloader as user URLs.
const { URL } = require('node:url');

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const LIMITS = { nodes: 260000, depth: 256, regions: 1024, links: 128 };
const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const RAW = new Set(['script', 'style', 'textarea', 'iframe', 'noembed', 'noframes', 'xmp', 'title']);
const SKIP = new Set('script style noscript template iframe textarea canvas svg object embed noembed noframes xmp nav aside footer form button select dialog'.split(' '));
const BLOCK = new Set('address article blockquote caption dd div dl dt figcaption figure h1 h2 h3 h4 h5 h6 li main ol p pre section table tr ul'.split(' '));
const NAMED = Object.freeze({
  amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ', ensp:' ', emsp:' ', thinsp:' ', shy:'',
  ndash:'–', mdash:'—', hellip:'…', lsquo:'‘', rsquo:'’', ldquo:'“', rdquo:'”', laquo:'«', raquo:'»',
  bull:'•', middot:'·', copy:'©', reg:'®', trade:'™', minus:'−', times:'×', divide:'÷', plusmn:'±',
  le:'≤', ge:'≥', ne:'≠', asymp:'≈', sum:'∑', radic:'√', infin:'∞', rarr:'→', larr:'←', harr:'↔',
  alpha:'α', beta:'β', gamma:'γ', delta:'δ', epsilon:'ε', theta:'θ', lambda:'λ', mu:'μ', pi:'π', sigma:'σ', phi:'φ', omega:'ω',
  Gamma:'Γ', Delta:'Δ', Theta:'Θ', Lambda:'Λ', Sigma:'Σ', Phi:'Φ', Omega:'Ω', eacute:'é', Eacute:'É'
});

function fail(status, message) { return Object.assign(new Error(message), { status }); }
function entities(value) {
  return value.replace(/&(#x[\da-f]{1,8}|#\d{1,10}|[a-z][a-z\d]{1,31});/gi, (literal, token) => {
    if (token[0] !== '#') {
      if (Object.hasOwn(NAMED, token)) return NAMED[token];
      return ['AMP','QUOT','GT','LT'].includes(token) ? NAMED[token.toLowerCase()] : literal;
    }
    const hex = token[1].toLowerCase() === 'x';
    const n = Number.parseInt(token.slice(hex ? 2 : 1), hex ? 16 : 10);
    // An invalid numeric reference is not a character in the original paper.
    return n && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\ufffd';
  });
}

function webUrl(raw, base) {
  if (typeof raw !== 'string' || raw.length > 8192 || /[\x00-\x1f\x7f\\]/.test(raw) ||
    !raw.trim() || (!base && !/^https?:\/\//i.test(raw.trim()))) return null;
  try {
    const url = new URL(raw.trim(), base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname) return null;
    url.hash = '';
    return url;
  } catch { return null; }
}

function normalizePaperLink(raw) {
  const url = webUrl(raw);
  if (!url) throw fail(400, '请提供公开 HTTP(S) 链接，不要在地址中包含账号或密码。');
  if (!url.port && ['arxiv.org', 'www.arxiv.org', 'export.arxiv.org'].includes(url.hostname)) {
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { pathname = ''; }
    const match = /^\/(?:abs|html|pdf)\/(\d{4}\.\d{4,5}|[A-Za-z][A-Za-z.-]{0,30}\/\d{7})(v[1-9]\d{0,7})?(?:\.pdf)?\/?$/i.exec(pathname);
    if (match) return 'https://arxiv.org/pdf/' + match[1] + (match[2] || '');
  }
  // The public OpenReview forum is JS-rendered. Its official PDF endpoint
  // uses the forum id; do not guess URLs on publisher or look-alike hosts.
  if (!url.port && ['openreview.net', 'www.openreview.net'].includes(url.hostname) && /^\/forum\/?$/.test(url.pathname)) {
    const ids = url.searchParams.getAll('id');
    if (ids.length === 1 && /^[\w-]{1,128}$/.test(ids[0])) return 'https://openreview.net/pdf?id=' + ids[0];
  }
  return url.href;
}

function charsetOf(value) { return /\bcharset\s*=\s*["']?([a-z\d._:-]{1,64})/i.exec(value || '')?.[1]; }
function htmlString(input, mime) {
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > MAX_HTML_BYTES) throw fail(413, '网页超过 8 MiB，请改用 PDF 或文本直链。');
    return input.replace(/^\uFEFF/, '');
  }
  if (!Buffer.isBuffer(input)) throw fail(422, '网页没有可读取的正文。');
  if (input.length > MAX_HTML_BYTES) throw fail(413, '网页超过 8 MiB，请改用 PDF 或文本直链。');
  const sample = input.subarray(0,2048).toString('latin1').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  // Respect BOM first, then HTTP charset, then the HTML encoding declaration.
  const bom = input[0] === 0xff && input[1] === 0xfe ? 'utf-16le' :
    input[0] === 0xfe && input[1] === 0xff ? 'utf-16be' :
    input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf ? 'utf-8' : '';
  const meta = /<meta\s[^>]{0,1500}?\bcharset\s*=\s*["']?\s*([a-z\d._:-]{1,64})/i.exec(sample);
  const charset = bom || charsetOf(mime) || meta?.[1] || 'utf-8';
  try { return new TextDecoder(charset, { fatal: true }).decode(input); }
  catch { throw fail(422, '网页编码不受支持或内容已损坏，请使用 PDF 直链或上传 UTF-8 文本。'); }
}

// Tokenize only what we consume. Quoted > is not a tag terminator. Raw-text
// elements are skipped as one span so pretend metadata in JavaScript/CSS can
// never become a candidate URL. No XML entity expansion or DOM is involved.
function *scan(html, xhtml) {
  const tagAt = /<(\/?)([a-z][a-z0-9:-]*)(?=[\s/>])/iy;
  let i = 0, n = 0;
  while (i < html.length) {
    if (++n > LIMITS.nodes) throw fail(422, '网页结构过于复杂，请改用 PDF 或文本直链。');
    if (html[i] !== '<') {
      const p = html.indexOf('<', i);
      yield { text: html.slice(i, p < 0 ? html.length : p) };
      i = p < 0 ? html.length : p; continue;
    }
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4); i = end < 0 ? html.length : end + 3; continue;
    }
    if (html[i+1] === '!' || html[i+1] === '?') {
      const end = html.indexOf('>', i + 2); i = end < 0 ? html.length : end + 1; continue;
    }
    tagAt.lastIndex = i;
    const m = tagAt.exec(html);
    if (!m) { yield { text:'<' }; i++; continue; }
    let end = tagAt.lastIndex, quote = '';
    for (; end < html.length; end++) {
      const c = html[end];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    if (end >= html.length) break;
    i = end + 1;
    const name = m[2].toLowerCase(); const closing = Boolean(m[1]);
    const attrs = Object.create(null);
    if (!closing && end - tagAt.lastIndex > 65536) throw fail(422, '网页标签过长，请改用 PDF 或文本直链。');
    if (!closing) {
      const ar = /([^\s="'<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
      const body = html.slice(tagAt.lastIndex, end);
      let a;
      while ((a = ar.exec(body))) {
        const key = a[1].toLowerCase();
        if (!Object.hasOwn(attrs, key)) attrs[key] = entities(a[2] ?? a[3] ?? a[4] ?? '');
      }
    }
    const selfClosing = html[end-1] === '/';
    yield { name, attrs, closing, selfClosing };
    if (!closing && RAW.has(name) && !(xhtml && selfClosing)) {
      const terminator = new RegExp('</' + name + '(?=[\\s/>])[^>]*>', 'ig');
      terminator.lastIndex = i;
      const found = terminator.exec(html);
      if (name === 'title') yield { text: html.slice(i, found ? found.index : html.length) };
      yield { name, closing:true };
      i = found ? terminator.lastIndex : html.length;
    }
  }
}
function oneLine(text) { return (text || '').replace(/[\s\x00-\x1f\x7f]+/g,' ').trim().slice(0,500); }
function hidden(attrs) {
  return Object.hasOwn(attrs,'hidden') || Object.hasOwn(attrs,'inert') ||
    /^(?:true|1)$/i.test(attrs['aria-hidden'] || '') ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|content-visibility\s*:\s*hidden)(?=\s*(?:[;!]|$))/i.test(attrs.style || '') ||
    /(?:^|\s)(?:navigation|banner|complementary|contentinfo|dialog|button|menu|search)(?:\s|$)/i.test(attrs.role || '') ||
    /(?:^|[\s_-])(?:breadcrumbs?|cookie-banner|sidebar|pagination|share-buttons)(?:$|[\s_-])/i.test((attrs.id || '') + ' ' + (attrs.class || ''));
}
function gateTitle(value) {
  return /^(?:sign[ -]?in|log[ -]?in|access denied|just a moment|attention required|security check|captcha|page not found|404 not found|登录|请先登录|访问受限|安全验证|人机验证|页面不存在)(?:$|[.!?…：:| —-])/i.test(value);
}
function gateBody(value) {
  const challenge = /(?:verify (?:that )?you(?:'re| are) human|verifying (?:that )?you are human|checking your browser|complete the security check|完成(?:安全|人机)验证)/i;
  const english = /(?:(?:sign in|log in|subscribe|purchase|register) (?:to|for) (?:continue(?: reading)?|(?:read|access|view|unlock) (?:the |this )?(?:full(?:[- ]text)?|article|paper|content))|access to (?:this|the) (?:article|full text) is restricted|(?:this (?:article|content)|full[- ]text) is (?:only )?(?:available|accessible) (?:only )?to (?:registered |paid )?(?:members|subscribers)|purchase (?:this|a subscription to (?:read )?this) article)/i;
  const chinese = /(?:请(?:先)?登录(?:后)?(?:继续|阅读|查看)|登录(?:后|以)(?:查看|阅读|解锁)全文|(?:订阅|付费|购买)(?:后|以|即可)(?:继续)?(?:阅读|查看|解锁)(?:全文|文章)|(?:本文|全文)(?:仅限|仅对)(?:会员|订阅用户))/;
  return challenge.test(value) || english.test(value) || chinese.test(value);
}
function displayText(parts, start, end) {
  const output = [], prose = [];
  const flush = () => {
    if (prose.length) output.push(prose.join('').replace(/[ \t\u00a0]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n'));
    prose.length = 0;
  };
  for (let i=start; i<end; i++) {
    if (typeof parts[i] === 'string') prose.push(parts[i]);
    else { flush(); output.push(parts[i].pre); } // Keep indentation and newlines of source code/pseudocode.
  }
  flush();
  return output.join('').trim();
}

function parsePaperHtml(input, finalUrl, contentType = 'text/html', {preferText = false} = {}) {
  const page = webUrl(String(finalUrl));
  if (!page) throw fail(422, '网页地址无效，请检查论文链接。');
  const html = htmlString(input, contentType);
  if (html.includes('\0')) throw fail(422,'网页不是可读取的文本，请改用 PDF 直链。');
  const xhtml = /application\/xhtml\+xml/i.test(contentType || '');
  const parts = [], regions = [], candidates = [], titles = {};
  const stack = [];
  let chars = 0, linked = 0, paragraphs = 0, heading = '', firstBase = null, gate = false;
  let bodySample = '', articleHeading = '';
  function candidate(rank, href) {
    if (href && candidates.length < LIMITS.links) candidates.push({rank,href});
  }
  function leave() {
    const f = stack.pop(); if (!f) return;
    if (f.hidden) return;
    if (f.opened) Object.assign(f.opened, {end:parts.length, length:chars-f.opened.fromChars, linked:linked-f.opened.fromLinks, paragraphs:paragraphs-f.opened.fromP});
    if (f.captureOwn) {
      const label = oneLine(f.capture.value) || oneLine(f.attrs['aria-label'] || f.attrs.title);
      const outer = stack.at(-1)?.capture;
      if (outer && outer !== f.capture) outer.value += f.capture.value.slice(0, Math.max(600 - outer.value.length, 0));
      if (f.name === 'title') titles.page ||= label;
      if (f.name === 'h1' && label) { heading ||= label; if (f.region) f.region.heading ||= label; }
      if (f.name === 'a' && !f.inAnchor && !f.inRefs && /^(?:(?:download|view|read|open)(?: the)?\s+)?(?:full[- ]text\s+|article\s+|paper\s+)?pdf(?:\s*\(\s*(?:pdf|\d+(?:\.\d+)?\s*[km]b)\s*\))?$|^(?:下载|查看|阅读)(?:论文|全文)?\s*PDF(?:全文)?$/i.test(label)) candidate(f.region && f.inProse ? 4 : 3, f.attrs.href);
    }
    if (f.region && BLOCK.has(f.name)) parts.push('\n\n');
  }
  function closeTo(name) {
    let j = stack.length-1;
    while (j >= 0 && stack[j].name !== name) {
      if (stack[j].hiddenBoundary) return; // Inert markup cannot end an outer visible scope.
      j--;
    }
    if (j >= 0) while (stack.length > j) leave();
  }
  for (const tok of scan(html, xhtml)) {
    let parent = stack.at(-1);
    if (tok.text !== undefined) {
      if (!parent || parent.hidden) continue;
      const raw = entities(tok.text).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g,'');
      const chunk = parent.inPre ? raw.replace(/\r\n?/g,'\n') : raw.replace(/\s+/gu,' ');
      if (parent.capture && parent.capture.value.length < 600) parent.capture.value += chunk.slice(0,600-parent.capture.value.length);
      if (!parent.inHead && !parent.inLink && bodySample.length < 1200) {
        if ((parent.name === 'p' || parent.name === 'h1') && !/\s$/.test(bodySample)) bodySample += ' ';
        bodySample += chunk.slice(0,1200-bodySample.length);
      }
      if (parent.region) {
        parts.push(parent.inPre ? {pre:chunk} : chunk);
        const count = chunk.replace(/\s/gu,'').length;
        chars += count; if (parent.inLink) linked += count;
      }
      continue;
    }
    const { name, attrs } = tok;
    if (tok.closing) { closeTo(name); continue; }
    // Support common optional HTML end tags without building a DOM.
    if (parent && (name==='p' && parent.name==='p' || name==='li' && parent.name==='li' ||
      name==='body' && parent.name==='head')) { leave(); parent=stack.at(-1); }
    const f = {name, attrs, hidden: Boolean(parent?.hidden || SKIP.has(name) || hidden(attrs)),
      inHead: name === 'head' || !!parent?.inHead, inLink: name === 'a' || !!parent?.inLink,
      inAnchor: !!parent?.inLink, region:parent?.region, capture:parent?.capture,
      inPre: name === 'pre' || parent?.inPre, foreign: name === 'svg' || name === 'math' || parent?.foreign,
      inProse: parent?.inProse || /^(?:p|li|dd|td|blockquote)$/.test(name),
      inRefs: parent?.inRefs || /(?:^|[\s_-])(?:references?|bibliography|biblio|endnotes)(?:$|[\s_-])/i.test(
        [attrs.id,attrs.class,attrs.role,attrs.itemprop].filter(Boolean).join(' ')) };
    f.hiddenBoundary = f.hidden && !parent?.hidden;
    if (!f.hidden) {
      if (name==='base' && !firstBase && attrs.href) firstBase = webUrl(attrs.href,page);
      if (name==='meta') {
        const key=(attrs.name || attrs.property || attrs.itemprop || '').trim().toLowerCase();
        if (['citation_title','og:title','dc.title','twitter:title'].includes(key)) titles[key] ||= oneLine(attrs.content);
        if (key==='citation_pdf_url') candidate(0,attrs.content);
        if (key==='isaccessibleforfree' && /^(?:false|0)$/i.test(attrs.content || '')) gate = true;
      }
      if (!f.inRefs && (name==='link' || name==='a')) {
        const rel = (attrs.rel || '').toLowerCase().split(/\s+/);
        const pdf = /^application\/pdf(?:\s*;|$)/i.test(attrs.type || '');
        const suffix = /\.pdf(?:[?#]|$)/i.test(attrs.href || '');
        if ((rel.includes('alternate') || rel.includes('canonical')) && (pdf || suffix) ||
          name==='link' && !attrs.rel && pdf || name==='a' && Object.hasOwn(attrs,'download') && (pdf || suffix)) candidate(f.region && f.inProse && name==='a' ? 4 : 1, attrs.href);
        else if (name==='a' && pdf) candidate(f.region && f.inProse ? 4 : 2, attrs.href);
      }
      const semantic = name==='article' || /\barticlebody\b/i.test(attrs.itemprop || '') ? 'article' :
        name==='main' || /^main$/i.test(attrs.role || '') ? 'main' : '';
      if (semantic && !f.inHead) {
        if (regions.length >= LIMITS.regions) throw fail(422,'页面含有过多文章条目，请提供单篇论文链接。');
        f.opened = f.region = {type:semantic, start:parts.length, fromChars:chars, fromLinks:linked, fromP:paragraphs};
        regions.push(f.opened);
      }
      if (f.region) {
        if (name==='p') paragraphs++;
        if (name==='br' || name==='hr') parts.push('\n');
        else if (BLOCK.has(name)) parts.push('\n\n');
        else if (name==='td' || name==='th') parts.push(' ');
      }
      if (name==='title' || name==='h1' || name==='a' && attrs.href) {
        f.capture = {value:''}; f.captureOwn = true;
      }
    }
    if (!VOID.has(name)) {
      if (stack.length >= LIMITS.depth) throw fail(422, '网页嵌套过深，请提供 PDF 或文本直链。');
      stack.push(f);
      if (tok.selfClosing && (f.foreign || xhtml)) leave();
    }
  }
  while (stack.length) leave();
  const title = titles.citation_title || titles['og:title'] || titles['dc.title'] || heading || titles.page || titles['twitter:title'] || '';
  const base = firstBase || page;
  const content = regions.filter(r => {
    const prose=r.length-r.linked;
    return prose>=24 && r.linked < r.length * 0.52 && (r.paragraphs || prose>=60);
  }).sort((a,b) => Number(b.type==='article') - Number(a.type==='article') || (b.length-b.linked)-(a.length-a.linked));
  const best = content[0];
  let article;
  if (best) {
    const other = content.find(r => r.type===best.type && (r.start>=best.end || r.end<=best.start));
    // An issue/search page listing multiple articles is not one paper.
    if (!other || (best.length-best.linked)>=(other.length-other.linked)*2) {
      article=displayText(parts,best.start,best.end);
      articleHeading = best.heading || '';
    }
  }
  if (gate || [titles.page, titles.citation_title, heading].some(t => t && gateTitle(t)) ||
    gateBody(bodySample) || gateBody((article || '').slice(0,1800)) || gateBody((article || '').slice(-1200)) ||
    /\/(?:log[-_]?in|sign[-_]?in|captcha|challenge)(?:\/|$)/i.test(page.pathname)) {
    throw fail(422,'页面要求登录、付费或安全验证；请改用公开全文链接，或上传你已有的文件。');
  }
  if (!preferText) {
    // A PDF mentioned inside a prose paragraph could be a citation. Prefer
    // the page's actual article to that least-authoritative type of link.
    for (const rank of article ? [0,1,2,3] : [0,1,2,3,4]) {
      const links = new Set();
      for (const c of candidates) {
        if (c.rank!==rank || c.href.trim().startsWith('#')) continue;
        const url = webUrl(c.href,base);
        if (url && url.href!==page.href && !/\/(?:log[-_]?in|sign[-_]?in|captcha|challenge|subscribe|checkout)(?:\/|$)/i.test(url.pathname)) links.add(normalizePaperLink(url.href));
      }
      if (links.size===1) return {kind:'link',url:[...links][0],title};
      if (links.size>1) break; // Multiple distinct choices at the same authority are ambiguous.
    }
  }
  if (article) return {kind:'text',title:titles.citation_title || titles['og:title'] || articleHeading || title,text:article};
  throw fail(422,'没有找到公开 PDF 或可识别的文章正文。请提供单篇论文的 PDF、TXT、Markdown 直链，或下载后上传。');
}

module.exports = { MAX_HTML_BYTES, normalizePaperLink, parsePaperHtml };
