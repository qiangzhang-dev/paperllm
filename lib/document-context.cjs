'use strict';

// Budget the serialized evidence (including per-page metadata and escaping),
// not the number of pages. Context limits vary by model; this is a character
// budget, not a promise about a provider's tokenizer.
const EVIDENCE_LIMIT = 48_000;
const MAX_BATCHES = 10;
const WINDOW = 1200;
const stop = new Set(('the and can you how does this that what which when where whether using with for from about are was were will could would ' +
  'please paper papers on of at in or to is as be an a it their we our they results ' +
  '什么 如何 这个 这是 介绍 这篇 篇论 论文 总结 说明 一下 怎样 了吗 对于 分别').split(/\s+/));
const whole = /全文|整篇|整本|通读|whole (?:paper|document)|entire (?:paper|document)/i;
const overview = /全文|整篇|整本|通读|主要内容|主旨|摘要|总结|概述|概括|概览|贡献|这篇.*(?:讲|做|研究)|overview|summar(?:y|i[sz]e)|whole (?:paper|document)|main (?:finding|contribution)|key takeaway/i;
const concepts = [
  [/方法|流程|机制|架构|框架|怎么做|原理|algorithm|method|architecture/i, 'method approach algorithm architecture framework'],
  [/训练|目标函数|损失|train|objective|loss/i, 'train objective loss optimization'],
  [/实验|消融|对照|评测|评估|ablation|evaluation/i, 'ablation experiment evaluation baseline table'],
  [/指标|准确率|性能|结果|效果|metric|accuracy|result/i, 'accuracy performance metric results'],
  [/数据集|语料|样本|dataset/i, 'dataset corpus data'],
  [/局限|不足|失败|limitation|failure/i, 'limitation limitations failure discussion'],
  [overview, 'abstract introduction contribution conclusion'],
];
function termsFor(question) {
  const q = question.normalize('NFKC').toLowerCase();
  const items = [];
  for (const [re, synonyms] of concepts) if (re.test(q)) items.push(...synonyms.split(' '));
  items.push(...(q.match(/[a-z0-9][a-z0-9_+#.-]{1,48}/g) || []));
  for (const run of q.match(/[\u3400-\u9fff]+/g) || []) {
    if (run.length === 1) items.push(run);
    else for (let i = 0; i < run.length - 1 && i < 100; i++) items.push(run.slice(i, i + 2));
  }
  return [...new Set(items.filter(t => !stop.has(t)))].slice(0, 48);
}
function norm(text) { return text.normalize('NFKC').toLowerCase(); }
function relevance(text, terms) {
  let score = 0;
  for (const term of terms) if (text.includes(term)) score += Math.min(term.length, 7);
  return score;
}
const source = (page, excerpt) => ({ page, excerpt });
const weight = row => 1 + JSON.stringify(row).length;
function fits(rows) {
  let size = 1;
  for (const r of rows) {
    if (size + r.excerpt.length > EVIDENCE_LIMIT || (size += weight(r)) > EVIDENCE_LIMIT) return false;
  }
  return true;
}
const problem = (status, code, message) => Object.assign(new Error(message), { status, code });

function pageNumber(value) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = '零一二三四五六七八九', units = {十:10, 百:100, 千:1000};
  let sum = 0, digit = 0;
  for (const c of value) {
    if (units[c]) { sum += (digit || 1) * units[c]; digit = 0; }
    else digit = digits.indexOf(c === '两' ? '二' : c);
  }
  return sum + digit;
}
function pageRanges(question, current, total) {
  const q = question.normalize('NFKC'), ranges = [];
  function add(start,end) { ranges.push([Math.min(start,end),Math.max(start,end)]); }
  // Only consume numbers inside an explicit page expression, not unrelated
  // metrics elsewhere in a question. "2 and 10" is two pages, not 2–10.
  const num = '[0-9零一二两三四五六七八九十百千]+';
  const cnSep = '(?:[-–—~至到、,和与及]|以及)', cnExpr = '第\\s*' + num + '(?:\\s*页?\\s*' + cnSep + '\\s*第?\\s*' + num + ')*\\s*页';
  function collect(expr,numbers) {
    let previous, end = 0;
    for (const hit of expr.matchAll(numbers)) {
      const n = pageNumber(hit[0]);
      if (previous != null && /[-–—~至到]|\bto\b/i.test(expr.slice(end,hit.index))) add(previous,n);
      else add(n,n);
      previous=n; end=hit.index+hit[0].length;
    }
  }
  for (const m of q.matchAll(new RegExp(cnExpr,'g'))) collect(m[0],new RegExp(num,'g'));
  for (const m of q.matchAll(/\b(?:pages?\s*|pp?\.\s*)\d+(?:\s*(?:[-–—~&]|,\s*(?:and\s+)?|and\b|to\b)\s*(?:(?:pages?\s*|pp?\.\s*))?\d+)*/gi)) collect(m[0],/\d+/g);
  if (/最后一页|末页|\blast page\b/i.test(q)) add(total,total);
  if (current && /当前页|本页|这(?:一)?页|\b(?:this|current) page\b/i.test(q)) add(current,current);
  const merged=[];
  for(const [lo,hi] of ranges.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){
    const last=merged.at(-1);
    if(last&&lo<=last[1]+1)last[1]=Math.max(last[1],hi);
    else merged.push([lo,hi]);
  }
  return merged;
}
function evenly(items, count) {
  if (items.length <= count) return items;
  return Array.from({length:count}, (_, i) => items[Math.round(i * (items.length - 1) / Math.max(1, count - 1))]);
}
// Split on UTF-16 boundaries without breaking a supplementary character.
function boundary(text, end) {
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}
function sample(rows, question, targeted, broad) {
  const terms = termsFor(question), ranked = [], reps = [];
  for (const row of rows) {
    const text = row.excerpt;
    let best = null;
    for (let i = 0; i < text.length;) {
      const end = boundary(text, Math.min(i + WINDOW, text.length));
      const chunk = { page:row.page, at:i, score:relevance(norm(text.slice(i,end)), terms),
        excerpt:(i ? '…' : '') + text.slice(i,end) + (end < text.length ? '…' : '') };
      ranked.push(chunk);
      if (!best || chunk.score > best.score) best = chunk;
      if (end === text.length) break;
      i = boundary(text,end - 110); // overlap for a detail split by a window boundary
    }
    reps.push(best);
  }
  const byScore = (a,b) => b.score - a.score || a.page - b.page || a.at - b.at;
  const priority = ranked.filter(r => targeted.has(r.page)).sort(byScore);
  const matches = ranked.filter(r => r.score > 0).sort(byScore);
  const chosen = new Set(); let size = 1;
  const take = (items, cap = EVIDENCE_LIMIT) => {
    for (const r of items) {
      if (chosen.has(r)) continue;
      const cost = weight(source(r.page,r.excerpt));
      if (size + cost <= cap) { chosen.add(r); size += cost; }
      if (cap - size < 28) break;
    }
  };
  // Preserve specific page requests and distinctive query matches, but keep
  // room for an overview across the document rather than just its first hits.
  if (priority.length) {
    take(reps.filter(r=>targeted.has(r.page))); // include every explicitly requested page before filling space
    if (new Set([...chosen].map(r=>r.page)).size<targeted.size) throw problem(413,'PAGE_CONTEXT_TOO_LARGE',
      '指定页数太多，一次请求无法同时覆盖。请缩小页码范围，或选择“逐段通读”。未向模型发送请求。');
    take(priority, EVIDENCE_LIMIT * .48);
  }
  if (!broad) take(matches, EVIDENCE_LIMIT * .65);
  let costPerWindow = 1; // include both ends even when JSON has expensive escapes
  for (const r of ranked) costPerWindow = Math.max(costPerWindow,weight(source(r.page,r.excerpt)));
  const slots = Math.max(2, Math.floor((EVIDENCE_LIMIT - size) / costPerWindow));
  take(evenly(reps, slots));                // page distribution
  take(evenly(ranked, slots));              // also cover the middle of a dense page
  take(matches); take(ranked);
  return [...chosen].sort((a,b) => a.page - b.page || a.at - b.at).map(r => source(r.page,r.excerpt));
}
function makeBatches(rows, limit = EVIDENCE_LIMIT, max = MAX_BATCHES) {
  const batches = []; let batch = [], size = 1;
  // JSON may escape one UTF-16 code unit as six. Exact accounting below
  // packs adjacent pieces. No overlap, omissions, or synthetic text.
  const piece = Math.floor((limit - 100) / 6);
  if (piece < 2) throw Error('Invalid text budget');
  for (const row of rows) {
    for (let start = 0; start < row.excerpt.length;) {
      const end = boundary(row.excerpt, Math.min(start + piece, row.excerpt.length));
      const r = source(row.page, row.excerpt.slice(start,end)), cost = weight(r);
      if (size + cost > limit) { batches.push(batch); batch = []; size = 1; }
      if (batches.length >= max) throw problem(413, 'READ_TOO_LONG',
        '这篇文献超过逐段通读上限（最多 ' + max + ' 段）。未发送模型请求。请拆分文献，或切换为整篇检索。');
      batch.push(r); size += cost; start = end;
    }
  }
  if (batch.length) batches.push(batch);
  return batches;
}
function documentContext(records, { question, page, totalPages, allowPartial = false, thorough = false }) {
  if (!Number.isSafeInteger(totalPages) || totalPages < 1) throw problem(409, 'INDEX_INCOMPLETE', '请先在阅读区打开文献，等全文索引就绪后再发送。未向模型发送请求。');
  const indexed = new Map();
  for (const r of records) if (Number.isSafeInteger(r?.page) && r.page > 0 && r.page <= totalPages && typeof r.text === 'string') indexed.set(r.page, r.text);
  if (indexed.size < totalPages && !allowPartial) throw problem(409, 'INDEX_INCOMPLETE',
    '全文索引尚未完成（' + indexed.size + '/' + totalPages + ' 页）。请等索引就绪再发送。未向模型发送请求。');
  const rows = [...indexed].filter(([,v]) => /\S/u.test(v)).sort((a,b) => a[0] - b[0]).map(([n,t]) => source(n,t));
  if (!rows.length) throw problem(422, 'NO_PAPER_TEXT', '没有可读的正文。扫描文献请先做 OCR；未向模型发送请求。');
  function plan(mode, sources, batches) {
    return { sources, ...(batches ? {batches} : {}), coverage:{mode, totalPages, indexedPages:indexed.size,
      readablePages:rows.length, sourcePages:batches ? rows.length : new Set(sources.map(r=>r.page)).size, requests:batches ? batches.length + 1 : 1} };
  }
  const ranges = pageRanges(question,page,totalPages);
  const named = [];
  if (ranges.length) {
    const readable = new Map(rows.map(r=>[r.page,r]));
    for (const [lo,hi] of ranges) {
      const invalid = lo < 1 ? lo : hi > totalPages ? hi : null;
      if (invalid != null) throw problem(422,'NO_PAGE_TEXT',(Number.isSafeInteger(invalid)?'第 '+invalid+' 页':'指定的页码')+'超出范围（共 '+totalPages+' 页）。请核对页码。未向模型发送请求。');
      for (let n=lo;n<=hi;n++) {
        if (!readable.has(n)) throw problem(422,'NO_PAGE_TEXT','指定的第 '+n+' 页没有已索引的可读文字。请核对页码，或先做 OCR。未向模型发送请求。');
        named.push(readable.get(n));
      }
    }
  }
  const global = overview.test(question) && (!ranges.length || whole.test(question));
  if (fits(rows)) return plan('full',rows);
  if (thorough) return plan('thorough',rows,makeBatches(rows));
  if (named.length && !global && fits(named)) return plan('pages',named);
  const targeted = new Set(named.map(r=>r.page));
  const candidates = named.length && !global ? named : rows;
  return plan(global ? 'overview' : 'retrieved',sample(candidates,question,targeted,global));
}
module.exports = { documentContext, makeBatches, termsFor, norm, relevance, EVIDENCE_LIMIT, MAX_BATCHES };
