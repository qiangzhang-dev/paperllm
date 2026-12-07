'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {createStore} = require('../lib/store.cjs');
const {importRemote} = require('../server.cjs');
const feature = import('../public/paper-title.mjs');

async function storeFixture(t) {
  const root=path.resolve(os.tmpdir()), dir=await fs.mkdtemp(path.join(root, 'paperdesk-title-'));
  t.after(async()=>{
    if(path.dirname(dir)===root && path.basename(dir).startsWith('paperdesk-title-'))
      await fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  return createStore({dataDir:dir});
}

test('text imports choose the real document heading and keep explicit titles, bytes and filenames', async t=>{
  const store=await storeFixture(t);
  for(const [name,body,expected,source] of [
    ['camera-ready.md','\uFEFF  # 双阶段语音模型的评测 ###\n\n正文','双阶段语音模型的评测','document'],
    ['readme.txt','Offline Language Models\r\n\r\nThis work compares two local models.','Offline Language Models','document'],
    ['paste.txt','---\ntitle: "A study of local inference"\nauthors: A\n---\n\n# Other heading','A study of local inference','document'],
    ['paste.md','Methods for Paper Reading\n=========================\n\nBody','Methods for Paper Reading','document'],
    ['raw.txt','This is just an untitled paragraph.\n\nNext paragraph.','raw','filename'],
    ['scan.txt','一页文档\f第二页','scan','filename'],
    ['code.md','```js\n# This line is not a title\n```','code','filename'],
    ['generic.md','# Manuscript\n\nActual body','generic','filename']
  ]) {
    const p=await store.createTextPaper({filename:name,text:body});
    assert.equal(p.title,expected); assert.equal(p.titleSource,source); assert.equal(p.filename,name);
    assert.equal(await fs.readFile(store.textFilePath(p.id),'utf8'),body);
  }
  const explicit=await store.createTextPaper({filename:'paper.txt',title:'我的读书笔记',sourceTitle:'Publisher name',text:'# Local title'});
  assert.equal(explicit.title,'我的读书笔记'); assert.equal(explicit.titleSource,'provided');
});

test('real bundled PDF.js extracts metadata, rejects placeholder/file metadata and reads the first-page title', async t=>{
  // The shipped build targets browsers. Node's test worker only uses the
  // text/metadata APIs; no DOM, canvas, network or system PDF tool is needed.
  function shim(target,k,v){
    if(target[k]!==undefined)return;
    Object.defineProperty(target,k,{configurable:true,value:v});
    t.after(()=>{delete target[k];});
  }
  shim(globalThis,'DOMMatrix',class {});
  shim(Uint8Array.prototype,'toHex',function(){return Buffer.from(this).toString('hex');});
  shim(Map.prototype,'getOrInsertComputed',function(k,make){if(!this.has(k))this.set(k,make(k));return this.get(k);});
  const pdf=await import('../public/vendor/pdfjs/pdf.min.mjs');
  pdf.GlobalWorkerOptions.workerSrc=require('node:url').pathToFileURL(path.join(__dirname,'../public/vendor/pdfjs/pdf.worker.min.mjs')).href;
  const {makeDemoPdf}=await import('../public/demo.mjs'),{titleFromPdf}=await feature;
  function withTitle(value) {
    const raw=Buffer.from(makeDemoPdf()).toString('ascii');
    if(!value)return Buffer.from(raw,'ascii');
    // Valid incremental update: retain the original demo and append an Info
    // dictionary with a UTF-16BE title. The test never depends on local PDFs.
    const n=8,prev=Number(/startxref\s+(\d+)/.exec(raw)[1]);
    const utf16=Buffer.from(value,'utf16le').swap16().toString('hex');
    const obj=n+' 0 obj\n<< /Title <FEFF'+utf16+'> >>\nendobj\n';
    return Buffer.from(raw+obj+'xref\n'+n+' 1\n'+String(raw.length).padStart(10,'0')+' 00000 n \ntrailer\n<< /Size 9 /Root 1 0 R /Info 8 0 R /Prev '+prev+' >>\nstartxref\n'+(raw.length+obj.length)+'\n%%EOF\n','ascii');
  }
  for(const [meta,expected] of [['通过元数据识别的中文标题','通过元数据识别的中文标题'],['Untitled','PaperDesk Reading Tour'],
    ['Paper Title','PaperDesk Reading Tour'],['12345.pdf','PaperDesk Reading Tour'],['', 'PaperDesk Reading Tour']]){
    const task=pdf.getDocument({data:new Uint8Array(withTitle(meta)),isEvalSupported:false,enableXfa:false,useSystemFonts:true,verbosity:0});
    try{assert.equal(await titleFromPdf(await task.promise,'12345.pdf'),expected);}
    finally{await task.destroy();}
  }
});

test('first-page layout joins wrapped titles, skips a prominent proceedings banner and normal-size body',async()=>{
  const {titleFromLayout,titleFromPdf}=await feature;
  const viewport={width:600,height:800,convertToViewportPoint:(x,y)=>[x,800-y]};
  const line=(str,size,top,left=55)=>({str,transform:[size,0,0,size,left,800-top],width:str.length*size*.44});
  const data=[line('Proceedings of the Example Conference',35,22),line('A Robust Method for',22,120),
    line('Long Document Reasoning',22,146),line('Alice and Bob',11,180),line('Abstract',11,212),line('This study uses a fully local reader.',11,229)];
  assert.equal(titleFromLayout(data,viewport),'A Robust Method for Long Document Reasoning');
  assert.equal(titleFromLayout([...data.slice(0,1),line('基于语音的',22,120),line('交互评测方法',22,145),...data.slice(3)],viewport),'基于语音的交互评测方法');
  assert.equal(titleFromLayout([line('Body paragraph',10,45),line('A second body line',10,63)],viewport),'');
  assert.equal(titleFromLayout([],viewport),'');
  const doc={getMetadata:async()=>({metadata:{get:()=>'A Multilingual XMP Title'},info:{Title:'main.docx'}}),
    getPage(){throw new Error('No page access needed for useful metadata');}};
  assert.equal(await titleFromPdf(doc,'download.pdf'),'A Multilingual XMP Title');
  assert.equal(await titleFromPdf(doc,'A Multilingual XMP Title.pdf'),'A Multilingual XMP Title');
  assert.equal(await titleFromPdf({getPage(){throw new Error('Unreadable scan');}},'scan.pdf'),'');
});

test('suggestions persist across restarts without overwriting manual titles or altering legacy files',async t=>{
  const store=await storeFixture(t); const bytes=Buffer.from('%PDF-1.4\nfixture\n%%EOF');
  const p=await store.createPaper({filename:'2304.00001.pdf',buffer:bytes});
  assert.equal(p.title,'2304.00001'); assert.equal(p.titleSource,'filename');
  const auto=await store.updatePaper(p.id,{detectedTitle:'A Study of Local Speech Models'});
  assert.equal(auto.titleSource,'document'); assert.equal(auto.filename,'2304.00001.pdf');
  // Reopening from a different store must see the same persisted manual name,
  // even if a stale tab sends another metadata suggestion after the rename.
  await Promise.all([store.updatePaper(p.id,{title:'2304.00001'}),store.updatePaper(p.id,{detectedTitle:'Wrong New Name'})]);
  const restarted=createStore({dataDir:store.dataDir}),saved=await restarted.getPaper(p.id);
  assert.equal(saved.title,'2304.00001'); assert.equal(saved.titleSource,'provided');
  assert.deepEqual(await fs.readFile(store.pdfPath(p.id)),bytes);
  // Simulate the old metadata schema: only a filename-derived title may be upgraded.
  for(const [oldName,want] of [['2304.00001','Recognized Old Paper'],['My curated entry','My curated entry']]){
    const legacy={...saved,title:oldName}; delete legacy.titleSource;
    await fs.writeFile(store.metaPath(p.id),JSON.stringify(legacy),'utf8');
    const result=await store.updatePaper(p.id,{detectedTitle:'Recognized Old Paper'});
    assert.equal(result.title,want);assert.equal(result.id,p.id);
  }
});

test('URL imports retain a cited or user-entered title; direct links are eligible for document detection',async t=>{
  const store=await storeFixture(t);
  const lookup=async()=>[{address:'93.184.216.34',family:4}];
  const fetchImpl=async url=>{
    if(String(url).endsWith('.pdf'))return new Response('%PDF-1.4\nfixture\n%%EOF',{headers:{'content-type':'application/pdf'}});
    return new Response('<html><head><meta name="citation_pdf_url" content="/download.pdf"><meta name="citation_title" content="A Study of Local Papers"></head><body></body></html>',{headers:{'content-type':'text/html'}});
  };
  for(const [url,title,expected,source] of [
    ['article',undefined,'A Study of Local Papers','web'],['article','Local notes','Local notes','provided'],
    ['download.pdf',undefined,'download','filename']]){
    const p=await importRemote(store,'https://example.invalid/'+url,{lookup,fetchImpl,title});
    assert.equal(p.title,expected);assert.equal(p.titleSource,source);
    const result=await store.updatePaper(p.id,{detectedTitle:'Paper PDF Title'});
    assert.equal(result.title,source==='filename'?'Paper PDF Title':expected);
  }
});
