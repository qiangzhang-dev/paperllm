'use strict';

const { termsFor, norm, relevance } = require('./document-context.cjs');

// Local, read-only capabilities. The caller supplies a snapshot of *one*
// paper, never a store, path, URL or credential. A model cannot select a file.
const PER_READ = 22_000, PER_QUESTION = 100_000, PAGE_BATCH = 128;
const MAX_QUERY = 400;
const definitions = [
  {name:'search_paper', description:'Search all indexed text of the current paper, not just the focus or visible page. Use specific keywords in the paper’s language. Returns up to four matching verbatim passages and reader page numbers; no matches is not proof of absence.', parameters:{type:'object',properties:{query:{type:'string',description:'Keyword or short search phrase'}},required:['query'],additionalProperties:false}},
  {name:'read_pages', description:'Read exact indexed text from any reader page or inclusive range. To read the whole paper request start_page=1 and end_page=paper.totalPages. If next is non-null, pass it unchanged to continue without gaps, including within a long page. End defaults to start. Reader pages are 1-based; offset is a character cursor, not a page number.', parameters:{type:'object',properties:{start_page:{type:'integer',minimum:1},end_page:{type:'integer',minimum:1},offset:{type:'integer',minimum:0}},required:['start_page'],additionalProperties:false}},
];
const problem = (status,code,message) => Object.assign(new Error(message),{status,code});
const invalid = (error,message) => ({error,message,sources:[]});
const ownOnly = (obj,keys) => obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).every(k=>keys.includes(k));
const cursor = (page,end,offset=0) => ({start_page:page,end_page:end,offset});
function safeEnd(s,end) { return end>0 && end<s.length && /[\uD800-\uDBFF]/.test(s[end-1]) && /[\uDC00-\uDFFF]/.test(s[end]) ? end-1 : end; }
function merge(spans,start,end) {
  if (start>=end) return spans;
  const result=[];
  for (const [lo,hi] of [...spans,[start,end]].sort((a,b)=>a[0]-b[0])) {
    const last=result.at(-1);
    if(last && lo<=last[1]) last[1]=Math.max(hi,last[1]); else result.push([lo,hi]);
  }
  return result;
}
function makeReader(records,{title,totalPages,allowPartial,page,quote}) {
  if (!Number.isSafeInteger(totalPages) || totalPages<1) throw problem(409,'INDEX_INCOMPLETE','请先打开文献，等待全文索引就绪；未向模型发送请求。');
  const indexed=new Map();
  for(const r of records) if(Number.isSafeInteger(r?.page)&&r.page>=1&&r.page<=totalPages&&typeof r.text==='string') indexed.set(r.page,r.text);
  if(indexed.size<totalPages&&!allowPartial) throw problem(409,'INDEX_INCOMPLETE','全文索引尚未完成（'+indexed.size+'/'+totalPages+' 页）。请等索引就绪再发送；未向模型发送请求。');
  if(page && page>totalPages) throw problem(400,'INVALID_PAGE','当前阅读页超出了本篇文献的页数。未向模型发送请求。');
  const rows=[...indexed].filter(([,s])=>/\S/u.test(s)).sort((a,b)=>a[0]-b[0]);
  if(!rows.length) throw problem(422,'NO_PAPER_TEXT','没有可供模型查阅的已索引正文；扫描文献请先做 OCR。未向模型发送请求。');
  const meta={title:String(title||'').slice(0,500),totalPages,indexedPages:indexed.size,readablePages:rows.length};
  const evidence=[], spans=new Map(), usedPages=new Set(), calls=new Set();
  let left=PER_QUESTION, wholeRequested=false;
  function remember(n,excerpt,at) {
    usedPages.add(n);
    evidence.push({page:n,excerpt});
    if(at!=null) spans.set(n,merge(spans.get(n)||[],at,at+excerpt.length));
  }
  // The user's quote is a focus, not a retrieval constraint. Only grant it a
  // citable page if it can be located in the index (PDF spacing may differ).
  let focus;
  if(quote){
    const collapse=s=>s.replace(/\s+/gu,' ').trim(), needle=collapse(quote);
    const candidates=page?[[page,indexed.get(page)||'']]:rows;
    const match=candidates.find(([,t])=>t.includes(quote)||collapse(t).includes(needle));
    focus={...(match?{page:match[0]}:{}),excerpt:quote};
    if(match){const at=match[1].indexOf(quote);remember(match[0],quote,at<0?null:at);}
  }
  const initial=(question)=>({question,paper:meta,...(page?{readingPage:page}:{}),...(focus?{focus}:{})});
  function firstMissing(lo,hi) {
    for(const [n,text] of rows){
      if(n<lo||n>hi)continue;
      const covered=spans.get(n)?.[0],at=covered?.[0]===0?covered[1]:0;
      if(at<text.length)return cursor(n,hi,at);
    }
    return null;
  }
  // Charge the actual JSON-escaped excerpt plus row metadata. The cursor is
  // always an original UTF-16 offset; never trim, normalize, or split a pair.
  function part(n,text,start,target,budget) {
    const row=end=>({page:n,offset:start,excerpt:text.slice(start,end)});
    let end=safeEnd(text,Math.min(target,start+budget));
    if(end<=start)return null;
    let r=row(end),cost=JSON.stringify(r).length+1;
    if(cost>budget){
      let low=start, high=end;
      while(low<high){const mid=Math.ceil((low+high)/2);if(JSON.stringify(row(mid)).length+1<=budget)low=mid;else high=mid-1;}
      end=safeEnd(text,low); if(end<=start)return null;
      r=row(end);cost=JSON.stringify(r).length+1;
    }
    return {row:r,end,cost};
  }
  function read(a){
    if(!ownOnly(a,['start_page','end_page','offset']))return invalid('INVALID_ARGUMENTS','Only start_page, optional end_page and offset are allowed.');
    const lo=a.start_page,hi=a.end_page===undefined?lo:a.end_page,off=a.offset===undefined?0:a.offset;
    if(!Number.isSafeInteger(lo)||!Number.isSafeInteger(hi)||lo<1||lo>hi||hi>totalPages||!Number.isSafeInteger(off)||off<0)return invalid('INVALID_RANGE','Use a valid inclusive range within this paper (1..'+totalPages+').');
    const startText=indexed.get(lo);
    if(off && (!startText||off>startText.length||off!==safeEnd(startText,off)))return invalid('INVALID_OFFSET','Use the exact next cursor from the previous result.');
    if(lo===1&&hi===totalPages&&off===0)wholeRequested=true;
    const key=JSON.stringify(['read',lo,hi,off]);
    if(calls.has(key))return invalid('ALREADY_REQUESTED','This range/cursor was already requested; use its earlier output or next cursor.');
    calls.add(key);
    let budget=Math.min(left,PER_READ), next=null, readable=0, indexedCount=0;
    for(const n of indexed.keys())if(n>=lo&&n<=hi)indexedCount++;
    const sources=[];
    for(const [n,text] of rows){
      if(n<lo||n>hi)continue;
      readable++;
      if(next)continue;
      const at=n===lo?off:0;
      if(at===text.length)continue;
      const p=sources.length<PAGE_BATCH?part(n,text,at,text.length,budget):null;
      if(!p){next=cursor(n,hi,at);continue;}
      budget-=p.cost;left-=p.cost;sources.push(p.row);remember(n,p.row.excerpt,at);
      if(p.end<text.length)next=cursor(n,hi,p.end);
    }
    const unavailable={notIndexed:hi-lo+1-indexedCount,withoutText:indexedCount-readable};
    return {...(!readable?{error:'NO_PAGE_TEXT',message:'There is no indexed readable text in this range. Do not invent missing pages.'}:{}),sources,range:{start_page:lo,end_page:hi},unavailable,next};
  }
  function search(a){
    if(!ownOnly(a,['query'])||typeof a.query!=='string'||!a.query.trim()||a.query.trim().length>MAX_QUERY)return invalid('INVALID_ARGUMENTS','Use only a nonempty short query (up to '+MAX_QUERY+' characters).');
    const q=norm(a.query.trim()),terms=termsFor(q), key=JSON.stringify(['search',q]);
    if(calls.has(key))return invalid('ALREADY_REQUESTED','This search was already returned. Use the earlier result, rephrase, or read a page.');
    calls.add(key);
    // Score overlapping exact-text windows so a hit near the end of a long
    // page does not produce an irrelevant preview from its beginning.
    const candidates=[];
    for(const [n,text] of rows){
      let best=null;
      for(let at=0;at<text.length;){
        const end=safeEnd(text,Math.min(text.length,at+780)),window=norm(text.slice(at,end));
        const score=(window.includes(q)?150:0)+relevance(window,terms);
        if(score>0&&(!best||score>best.score))best={n,text,at,end,score};
        if(end===text.length)break;
        // Overlap covers a search phrase crossing the window boundary.
        at=safeEnd(text,end-MAX_QUERY);
      }
      if(best){candidates.push(best);candidates.sort((a,b)=>b.score-a.score||a.n-b.n);if(candidates.length>4)candidates.pop();}
    }
    const sources=[];
    for(const r of candidates){const p=part(r.n,r.text,r.at,r.end,left);if(!p)break;left-=p.cost;sources.push(p.row);remember(r.n,p.row.excerpt,r.at);}
    return {sources,...(!sources.length?{message:'No matching readable passages returned. Try keywords in the paper’s language or read any page directly.'}:{})};
  }
  return {initial,
    run(name,args){return name==='read_pages'?read(args):name==='search_paper'?search(args):invalid('UNKNOWN_TOOL','Only search_paper and read_pages on the current paper exist.');},
    exhausted:()=>left<96,
    finish(protocol,requests,limited,question,answer){
      const completePages=rows.filter(([n,t])=>{const s=spans.get(n);return s?.length===1&&s[0][0]===0&&s[0][1]===t.length;}).length;
      const fullTextRead=indexed.size===totalPages&&completePages===rows.length;
      const nextRead=limited&&wholeRequested?firstMissing(1,totalPages):null;
      // The live model got verbatim tool output. Preserve one small, useful
      // original excerpt for each actual source page, not an additional copy
      // of a 100k-character transcript on every GET of chat history.
      const terms=termsFor((question||'')+' '+(answer||'').slice(0,2000)),previews=new Map();
      for(const {page,excerpt} of evidence){
        for(let at=0;at<excerpt.length;){
          const end=safeEnd(excerpt,Math.min(excerpt.length,at+650)),piece=excerpt.slice(at,end),score=relevance(norm(piece),terms);
          if(!previews.has(page)||score>previews.get(page).score)previews.set(page,{score,excerpt:piece});
          if(end===excerpt.length)break;
          at=safeEnd(excerpt,end-100);
        }
      }
      const sourcePages=[...usedPages].sort((a,b)=>a-b);
      return {sources:sourcePages.map(page=>({page,excerpt:previews.get(page).excerpt})),coverage:{mode:'auto',protocol,requests,totalPages,indexedPages:indexed.size,readablePages:rows.length,sourcePages,completePages,fullTextRead,limited,canContinueFullRead:Boolean(nextRead),...(nextRead?{nextRead}:{})}};
    },
  };
}
module.exports={makeReader,definitions};
