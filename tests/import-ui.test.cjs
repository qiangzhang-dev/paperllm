'use strict';
// Drive the shipped browser module with a small DOM test double, but let the
// form submissions, reader loads, progress, notes, and exports hit a real
// PaperDesk HTTP server and a fresh on-disk library. No browser dependencies.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {setTimeout:sleep}=require('node:timers/promises');
const {createServer}=require('../server.cjs');
class Element{
  constructor(tag){this.tagName=tag;this.hidden=false;this.disabled=false;this.value='';this.dataset={};this.listeners=new Map();this.children=[];this.attrs={};this.classList={add(){},remove(){}};}
  get textContent(){return this.children.map(c=>typeof c==='string'?c:c.textContent).join('');}
  set textContent(v){this.children=[String(v)];}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  setAttribute(k,v){this.attrs[k]=v;}
  removeAttribute(k){delete this.attrs[k];delete this[k];}
  after(){} before(){} remove(){} focus(){} contains(){return false;}
  showModal(){this.open=true;} close(){this.open=false;}
  querySelector(){return new Element('div');}
  addEventListener(type,cb){this.listeners.set(type,[...(this.listeners.get(type)||[]),cb]);}
  async fire(type){const e={preventDefault(){},target:this};await this['on'+type]?.(e);for(const cb of this.listeners.get(type)||[])await cb(e);}
  async click(){if(!this.disabled)await this.fire('click');}
}
function find(root,predicate){if(!root||typeof root!=='object')return null;if(predicate(root))return root;for(const c of root.children||[]){const n=find(c,predicate);if(n)return n;}return null;}
function tempGlobal(t,k,v){const prev=Object.getOwnPropertyDescriptor(globalThis,k);Object.defineProperty(globalThis,k,{value:v,configurable:true,writable:true});t.after(()=>prev?Object.defineProperty(globalThis,k,prev):delete globalThis[k]);}
async function harness(t,{remoteText='mock remote text',remoteReply,modelOrigin}={}){
 const html=await fs.readFile(path.join(__dirname,'../public/index.html'),'utf8'),ids=new Map();
 for(const m of html.matchAll(/<(\w+)\b([^>]*?\bid="([^"]+)"[^>]*)>/g)){assert.ok(!ids.has(m[3]));const n=new Element(m[1]);n.hidden=/\bhidden\b/.test(m[2]);n.disabled=/\bdisabled\b/.test(m[2]);ids.set(m[3],n);}
 const $=id=>{const n=ids.get(id);assert.ok(n,'missing element '+id);return n;};
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'paperdesk-import-ui-'));
 const calls=[],remote=[],storage=new Map(),texts=new Map();
 const server=createServer({dataDir:dir,remoteImportOptions:{
   lookup:async()=>[{address:'93.184.216.34',family:4}],
   fetchImpl:async (url,opts)=>{remote.push(String(url));return remoteReply?remoteReply(url,opts):new Response(remoteText,{headers:{'content-type':'text/plain; charset=utf-8'}});}
 }});
 await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
 t.after(async()=>{const closed=new Promise(r=>server.close(r));server.closeAllConnections();await closed;await fs.rm(dir,{recursive:true,force:true});});
 const origin='http://127.0.0.1:'+server.address().port,nativeFetch=globalThis.fetch;
 tempGlobal(t,'fetch',(route,opts)=>{
   // The browser and local app share this process: only the explicitly started
   // loopback model may receive a provider request from the actual server.
   if(modelOrigin&&String(route).startsWith(modelOrigin+'/v1/'))return nativeFetch(route,opts);
   assert.match(route,/^\/api\//);calls.push([opts?.method||'GET',route]);return nativeFetch(origin+route,opts);
 });
 tempGlobal(t,'document',{getElementById:$,createElement:tag=>new Element(tag),createTextNode:s=>s,addEventListener:(k,cb)=>texts.set(k,cb),querySelectorAll:()=>[],body:new Element('body')});
 tempGlobal(t,'window',{addEventListener(){},getSelection(){return null;}});
 tempGlobal(t,'localStorage',{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,String(v)),removeItem:k=>storage.delete(k)});
 tempGlobal(t,'requestAnimationFrame',cb=>cb());
 // The toast timeout only affects presentation. Keep short progress autosaves real.
 const tt=globalThis.setTimeout;const timers=new Set();
 tempGlobal(t,'setTimeout',(cb,ms,...args)=>{const timer=tt(cb,ms,...args);timers.add(timer);return timer;});
 t.after(()=>{for(const timer of timers)clearTimeout(timer);});
 await import('../public/app.mjs?fixture='+Date.now());await until(()=>!!$('papers').children.length);
 return {$,store:server.paperStore,calls,remote,origin,nativeFetch};
}
async function until(fn){for(let i=0;i<200;i++){if(await fn())return;await sleep(12);}assert.fail('condition did not become true');}

test('closing a pending URL import cancels the server transfer, leaves no library entry and restores the button',async t=>{
 let cancelled=false;
 const {$,remote,store}=await harness(t,{remoteReply:()=>new Response(new ReadableStream({start(c){c.enqueue(Buffer.from('start'));},cancel(){cancelled=true;}}),{headers:{'content-type':'text/plain'}})});
 await $('welcomeImport').click();$('importUrl').value='https://publisher.example/slow.txt';
 const pending=$('importForm').fire('submit');await until(()=>remote.length===1);
 assert.equal($('importUrlSubmit').disabled,true);$('importMenu').close();await $('importMenu').fire('close');await pending;
 await until(()=>cancelled);assert.equal($('importUrlSubmit').disabled,false);assert.equal($('importError').textContent,'');
 assert.equal((await store.listPapers()).length,0);assert.deepEqual(remote,['https://publisher.example/slow.txt']);
});

test('file and paste controls upload local text, render literal pages, and preserve page notes, history context and export routes',async t=>{
 const {$,store,calls,remote,origin,nativeFetch}=await harness(t);
 await $('welcomeImport').click();assert.equal($('importMenu').open,true);
 let picker=false;$('textFile').onclick=()=>{picker=true;};await $('chooseText').click();assert.ok(picker);assert.equal($('importMenu').open,false);
 $('textFile').files=[new File(['一页文档\f第二页 <b>不是 HTML 标记</b>'], '中文文件.md',{type:'text/markdown'})];
 await $('textFile').fire('change');assert.equal($('docTitle').textContent,'中文文件');assert.equal($('area').disabled,true);
 const pane=$('reader'),pageBody=()=>find(pane,e=>e.className==='textPageBody');
 assert.equal(pageBody().textContent,'一页文档');const next=find(pane,e=>e.tagName==='button'&&e.textContent==='下一页');
 await next.click();assert.equal(pageBody().textContent,'第二页 <b>不是 HTML 标记</b>');assert.equal(next.disabled,true);
 await $('pageNote').click();$('noteBody').value='第二页笔记';await $('saveNote').click();
 const [paper]=await store.listPapers();assert.equal(paper.kind,'text');await until(async()=>(await store.getPaper(paper.id)).lastPage===2);
 const [note]=await store.getAnnotations(paper.id);assert.equal(note.page,2);assert.equal(note.note,'第二页笔记');
 const md=await (await nativeFetch(origin+'/api/papers/'+paper.id+'/export')).text();assert.match(md,/第二页笔记/);
 await $('importBtn').click();$('pasteBody').value='   \n';await $('pasteBody').fire('input');assert.equal($('pasteSubmit').disabled,true);
 const literal='  # 标题\n<script>not interpreted</script> & raw  ';$('pasteBody').value=literal;await $('pasteBody').fire('input');
 $('pasteTitle').value='粘贴验收';assert.equal($('pasteSubmit').disabled,false);await $('pasteForm').fire('submit');
 assert.equal($('docTitle').textContent,'粘贴验收');assert.equal(pageBody().textContent,literal);
 assert.equal($('importMenu').open,false);assert.equal($('pasteBody').value,'');assert.equal($('pasteSubmit').disabled,true);
 assert.equal((await store.listPapers()).length,2);
 assert.equal(calls.filter(([m,route])=>m==='POST'&&route==='/api/papers/text').length,2);
 assert.ok(!calls.some(([,route])=>/\/pdf$|\/chat$|\/models/.test(route)),'plain text does not call PDF.js or any model');
 await $('importBtn').click();$('importUrl').value='https://example.test/readme.txt';$('importUrlTitle').value='链接验收';await $('importForm').fire('submit');
 assert.equal($('docTitle').textContent,'链接验收');assert.equal($('importMenu').open,false);
 const all=await store.listPapers(),linked=all.find(p=>p.title==='链接验收');assert.ok(linked);assert.equal(linked.sourceUrl,'https://example.test/readme.txt');assert.deepEqual(remote,['https://example.test/readme.txt']);
});

test('link import uses the paper heading and the ordinary chat composer reads all seven short pages while the reader stays on page one',async t=>{
 const title='Seven Observations on Rainfall', pageMarkers=Array.from({length:7},(_,i)=>`Observation-${i+1}: sample group ${String.fromCharCode(65+i)}`);
 const pages=pageMarkers.map((line,i)=>(i===0?'# '+title+'\n\n':'')+line+(i===6?'\nFinal measurement: 317 mm.':''));
 const seen=[];
 const model=require('node:http').createServer(async(req,res)=>{
   res.setHeader('content-type','application/json');
   if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'fixture-reader'}]}));
   if(req.url!=='/v1/chat/completions'){res.statusCode=404;return res.end('{}');}
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8')), input=JSON.parse(body.messages.at(-1).content);
   seen.push(input);const result=input.evidence.find(x=>x.excerpt.includes('Final measurement:'));
   const n=result&&/Final measurement: (\d+) mm/.exec(result.excerpt)?.[1];
   res.end(JSON.stringify({choices:[{message:{content:n?`${n} mm [p.${result.page}]`:'No measurement supplied.'}}]}));
 });
 await new Promise((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve));
 t.after(()=>{const closed=new Promise(resolve=>model.close(resolve));model.closeAllConnections();return closed;});
 const modelOrigin='http://127.0.0.1:'+model.address().port;
 const {$,store,remote}=await harness(t,{remoteText:pages.join('\f'),modelOrigin});
 await store.createTextPaper({filename:'different-document.txt',text:'ONLY_IN_ANOTHER_PAPER_X41'});
 await $('welcomeImport').click();$('importUrl').value='https://publisher.example/archive/2024-07.md';await $('importForm').fire('submit');
 assert.deepEqual(remote,['https://publisher.example/archive/2024-07.md']);assert.equal($('docTitle').textContent,title);
 assert.match($('papers').textContent,new RegExp(title));assert.match(find($('reader'),e=>e.className==='textPageBody').textContent,/Observation-1:/);
 await $('settingsBtn').click();$('baseUrl').value=modelOrigin+'/v1';$('apiStyle').value='chat';await $('settingsForm').fire('submit');
 await $('chatTab').click();await until(()=>$('chatModel').value==='id:fixture-reader');
 $('question').value='请概括这篇文献。';await $('send').click();
 assert.equal(seen.length,1,$('chatError').textContent);const evidence=seen[0].evidence;
 for(const [i,marker] of pageMarkers.entries())assert.ok(evidence.some(x=>x.page===i+1&&x.excerpt.includes(marker)),'missing original page '+(i+1));
 assert.ok(!JSON.stringify(seen[0]).includes('ONLY_IN_ANOTHER_PAPER_X41'));
 assert.match($('history').textContent,/317 mm/);assert.match($('history').textContent,/第 7 页/);
 assert.match(find($('reader'),e=>e.className==='textPageBody').textContent,/Observation-1:/);
 const cite=find($('history'),e=>e.tagName==='button'&&e.textContent==='第 7 页');assert.ok(cite);await cite.click();
 assert.match(find($('reader'),e=>e.className==='textPageBody').textContent,/Final measurement: 317 mm/);
 // An explicit "ask about this page" anchor has no text quote (page note or
 // PDF region). It must still constrain scope, even with the default picker.
 await $('pageNote').click();await $('askSelection').click();
 assert.equal($('chatScope').value,'related');assert.equal($('chatScope').disabled,true);
 $('question').value='这张图是什么意思？';await $('send').click();
 assert.equal(seen.length,2);assert.equal(seen[1].coverage,undefined);
 assert.equal(seen[1].evidence[0].page,7);assert.ok(seen[1].evidence.length<=4);assert.equal($('chatScope').value,'document');
});
