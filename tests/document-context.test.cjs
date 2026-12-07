'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {documentContext, makeBatches, EVIDENCE_LIMIT} = require('../lib/document-context.cjs');
const join = rows => rows.map(r=>r.excerpt).join('');
const prepare = (rows,question,extra={}) => documentContext(rows,{question,totalPages:rows.length,page:1,...extra});

test('single-call paper scope includes exact text of unvisited pages, preserving line breaks and physical numbering',()=>{
  const rows = [{page:5,text:'Result: 17 🦋.'},{page:2,text:''},{page:1,text:' Abstract\n第二行'},{page:3,text:'\n'},{page:4,text:'Methods'}];
  const plan = prepare(rows,'What did it find?');
  assert.equal(plan.coverage.mode,'full');
  assert.equal(plan.coverage.readablePages,3);
  assert.deepEqual(plan.sources,[1,4,5].map(n=>({page:n,excerpt:rows.find(r=>r.page===n).text})));
  assert.equal(prepare(rows,'Read all',{thorough:true}).batches,undefined);
  assert.throws(()=>prepare(rows,'第二页讲什么？'),{code:'NO_PAGE_TEXT'});
});

test('never sends a partial index as a complete document; a known partial extraction is explicitly counted',()=>{
  const rows=[{page:3,text:'Results'},{page:4,text:''}];
  assert.throws(()=>prepare(rows,'Overview',{totalPages:4}),{code:'INDEX_INCOMPLETE'});
  const p=prepare(rows,'Overview',{totalPages:4,allowPartial:true});
  assert.deepEqual(p.coverage,{mode:'full',sourcePages:1,readablePages:1,totalPages:4,indexedPages:2,requests:1});
  assert.throws(()=>prepare(rows,'比较第2、3页',{totalPages:4,allowPartial:true}),e=>e.code==='NO_PAGE_TEXT'&&e.message.includes('第 2 页'));
  assert.throws(()=>prepare([{page:1,text:' \n'}],'Summary'),{code:'NO_PAPER_TEXT'});
});

test('long document questions can request other pages (including ranges), the last page, and terms deep inside dense pages',()=>{
  const rows=Array.from({length:41},(_,i)=>({page:i+1,text:'Page '+(i+1)+'. '+'Ordinary prose. '.repeat(150)}));
  rows[26].text+='Under the fennec condition the exact value is 19.';
  for(const [q,pages] of [['总结第十七页',[17]],['第4页到第6页有什么证据？',[4,5,6]],['Compare pages 17–18',[17,18]],['What appears on the last page?',[41]],
    ['Compare pages 2 and 10',[2,10]],['比较第2、10页',[2,10]],['比较第二页和第十页',[2,10]],['Compare pp. 2, 7–9, and 18',[2,7,8,9,18]],['比较第2、10至12及第16页的指标',[2,10,11,12,16]]]){
    const p=prepare(rows,q);assert.equal(p.coverage.mode,'pages');assert.deepEqual(p.sources.map(r=>r.page),pages);
    assert.deepEqual(p.sources.map(r=>r.excerpt),pages.map(n=>rows[n-1].text));
  }
  let p=prepare(rows,'What was the value under the fennec condition?');
  assert.ok(p.sources.some(r=>r.page===27&&r.excerpt.includes('exact value is 19')));
  // A dense logical page must be searched past the old 120,000-char cap.
  p=prepare([{page:1,text:'ordinary '.repeat(17000)+'lateUniqueKeyword: 42.'}], 'What is the lateUniqueKeyword?');
  assert.ok(join(p.sources).includes('lateUniqueKeyword: 42.'));
  assert.ok(JSON.stringify(p.sources).length<=EVIDENCE_LIMIT);
  assert.throws(()=>prepare(rows,'Compare page 2 and page 42'),e=>e.code==='NO_PAGE_TEXT'&&e.message.includes('42'));
  rows[9].text='  ';
  assert.throws(()=>prepare(rows,'对比第二、十页'),e=>e.code==='NO_PAGE_TEXT'&&e.message.includes('第 10 页'));
  rows[1].text='General analysis. '.repeat(8000);rows[9].text='General analysis. '.repeat(8000);
  p=prepare(rows,'结合全文比较第2、10页。');
  assert.ok(p.sources.some(r=>r.page===2)&&p.sources.some(r=>r.page===10),'both targeted pages must survive chunk selection even when each exceeds the budget');
});

test('long overviews are marked as excerpts and span front, middle and end with a strict serialized budget',()=>{
  const rows=Array.from({length:100},(_,i)=>({page:i+1,text:('A paragraph numbered '+(i+1)+'\n"quoted" \u0001. ').repeat(185)}));
  const p=prepare(rows,'Give an overview of the whole paper.');
  assert.equal(p.coverage.mode,'overview');assert.equal(p.sources[0].page,1);assert.equal(p.sources.at(-1).page,100);
  assert.ok(p.sources.some(r=>r.page>=42&&r.page<=58));assert.ok(p.coverage.sourcePages>10);
  assert.ok(JSON.stringify(p.sources).length<=EVIDENCE_LIMIT);
});

test('thorough partition has no gaps/overlap or split surrogate pairs; budgets include escaped content and metadata',()=>{
  const originals=[{page:1,excerpt:('边\n 🦋 quotation " ').repeat(100)},{page:5,excerpt:'\u0001\t\\'.repeat(180)}];
  const limit=550,batches=makeBatches(originals,limit,30);
  assert.ok(batches.length>2);
  assert.ok(batches.every(r=>JSON.stringify(r).length<=limit));
  assert.ok(batches.flat().every(r=>r.excerpt.isWellFormed()));
  for(const r of originals)assert.equal(join(batches.flat().filter(x=>x.page===r.page)),r.excerpt);
  assert.throws(()=>makeBatches(originals,limit,2),{code:'READ_TOO_LONG'});
  assert.throws(()=>prepare([{page:1,text:'long'.repeat(150000)}],'read all',{thorough:true}),{code:'READ_TOO_LONG'});
});

test('the PDF reader indexes an unseen results page and announces readiness only after the local write completes',async t=>{
  // The production PDF.js text path needs only these browser primitives in
  // the Node test worker. No canvas, tab navigation, or outside PDF needed.
  function shim(obj,key,value){
    if(key in obj)return;Object.defineProperty(obj,key,{value,configurable:true});t.after(()=>{delete obj[key];});
  }
  shim(globalThis,'DOMMatrix',class {});
  shim(Uint8Array.prototype,'toHex',function(){return Buffer.from(this).toString('hex');});
  shim(Map.prototype,'getOrInsertComputed',function(key,init){if(!this.has(key))this.set(key,init(key));return this.get(key);});
  const {PdfReader}=await import('../public/reader.mjs');
  const {getDocument}=await import('../public/vendor/pdfjs/pdf.min.mjs');
  const {makeDemoPdf}=await import('../public/demo.mjs');
  const task=getDocument({data:makeDemoPdf(),isEvalSupported:false,enableXfa:false,verbosity:0});
  t.after(()=>task.destroy());
  const doc=await task.promise,reader=Object.create(PdfReader.prototype);
  const state=reader.current={id:'pdf-fixture',doc,slots:[{n:1},{n:2}],plain:new Map(),loadingText:new Map(),indexed:new Set()};
  const written=[],progress=[];
  const waiting=Promise.withResolvers(), release=Promise.withResolvers();
  reader.hooks={
    async onIndexed(rows){
      if(rows.some(r=>r.page===2)){waiting.resolve();await release.promise;}
      written.push(...rows);
    },
    onIndexProgress:p=>progress.push(p)
  };
  reader.num=1;
  const indexing=reader._index(state,1); await waiting.promise;
  assert.equal(progress.at(-1).phase,'indexing');assert.equal(progress.at(-1).indexed,1);release.resolve();
  await indexing;
  assert.deepEqual(progress.at(-1),{phase:'ready',indexed:2,total:2}); assert.equal(reader.num,1);
  const plan=prepare(written,'What was observed in condition B?');
  assert.equal(plan.coverage.mode,'full');assert.match(plan.sources.find(r=>r.page===2).excerpt,/Condition B: 16 correct answers out of 20/);
});
