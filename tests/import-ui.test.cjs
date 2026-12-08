'use strict';
// Drive the shipped browser module with a small DOM test double, but let the
// form submissions, reader loads, progress, notes, and exports hit a real
// PaperDesk HTTP server and a fresh on-disk library. No browser dependencies.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {setTimeout:sleep}=require('node:timers/promises');
const {createServer}=require('../server.cjs');
const {readTurn,toolCall,finalText}=require('./model-wire.cjs');
class Element{
  constructor(tag){this.tagName=tag;this.hidden=false;this.disabled=false;this.value='';this.dataset={};this.listeners=new Map();this.children=[];this.attrs={};this.classList={add(){},remove(){}};}
  get textContent(){return this.children.map(c=>typeof c==='string'?c:c.textContent).join('');}
  set textContent(v){this.children=[String(v)];}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  setAttribute(k,v){this.attrs[k]=v;}
  removeAttribute(k){delete this.attrs[k];delete this[k];}
  after(){} before(){} remove(){} focus(){} contains(node){return this===node||this.children.some(c=>c?.contains?.(node));}
  showModal(){this.open=true;} close(){this.open=false;}
  querySelector(){return new Element('div');}
  addEventListener(type,cb){this.listeners.set(type,[...(this.listeners.get(type)||[]),cb]);}
  async fire(type,detail={}){const e={preventDefault(){},target:this,...detail};await this['on'+type]?.(e);for(const cb of this.listeners.get(type)||[])await cb(e);}
  async click(){if(!this.disabled)await this.fire('click');}
}
function find(root,predicate){if(!root||typeof root!=='object')return null;if(predicate(root))return root;for(const c of root.children||[]){const n=find(c,predicate);if(n)return n;}return null;}
function tempGlobal(t,k,v){const prev=Object.getOwnPropertyDescriptor(globalThis,k);Object.defineProperty(globalThis,k,{value:v,configurable:true,writable:true});t.after(()=>prev?Object.defineProperty(globalThis,k,prev):delete globalThis[k]);}
async function harness(t,{remoteText='mock remote text',remoteReply,modelOrigin,settingsView}={}){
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
 tempGlobal(t,'fetch',async(route,opts)=>{
   // The browser and local app share this process: only the explicitly started
   // loopback model may receive a provider request from the actual server.
   if(modelOrigin&&String(route).startsWith(modelOrigin+'/v1/'))return nativeFetch(route,opts);
   assert.match(route,/^\/api\//);calls.push([opts?.method||'GET',route,...(/\/chat$/.test(route)?[JSON.parse(opts.body)]:[])]);
   const response=await nativeFetch(origin+route,opts);
   return settingsView&&response.ok&&route==='/api/settings'?Response.json(settingsView(await response.json())):response;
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

test('the ordinary composer and “ask this selection” let the model consult an unvisited page; a restrictive opt-in only sends the quote',async t=>{
 const title='Seven Observations on Rainfall', pageMarkers=Array.from({length:7},(_,i)=>`Observation-${i+1}: sample group ${String.fromCharCode(65+i)}`);
 const pages=pageMarkers.map((line,i)=>(i===0?'# '+title+'\n\n':'')+line+(i===6?'\nFinal measurement: 317 mm.':''));
 const seen=[];
 const model=require('node:http').createServer(async(req,res)=>{
   res.setHeader('content-type','application/json');
   if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'fixture-reader'}]}));
   if(req.url!=='/v1/chat/completions'){res.statusCode=404;return res.end('{}');}
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8')), {userText,outputs}=readTurn(body,false), input=JSON.parse(userText);
   seen.push({body,input,outputs});
   if(body.tools?.length&&!outputs.length)return res.end(JSON.stringify(toolCall(false,'last-sheet','read_pages',{start_page:input.paper.totalPages})));
   const result=outputs.at(-1)?.value?.sources?.find(x=>x.excerpt.includes('Final measurement:'));
   const n=result&&/Final measurement: (\d+) mm/.exec(result.excerpt)?.[1];
   res.end(JSON.stringify(finalText(false,n?`${n} mm [p.${result.page}]`:input.evidence?.[0]?'Selected text [p.'+input.evidence[0].page+']':'No measurement supplied.')));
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
 assert.equal($('chatScope').value,'auto');
 $('question').value='最终观测到的降雨量是多少？';await $('send').click();
 assert.equal(seen.length,2,$('chatError').textContent);
 assert.equal(seen[0].input.paper.totalPages,7);assert.equal(seen[0].input.readingPage,1);
 for(const marker of pageMarkers)assert.ok(!JSON.stringify(seen[0].body).includes(marker),'unsolicited '+marker);
 assert.deepEqual(seen[1].outputs[0].value.sources.map(s=>s.page),[7]);
 assert.match($('history').textContent,/317 mm/);assert.match($('history').textContent,/第 7 页/);
 const pageBody=find($('reader'),e=>e.className==='textPageBody');
 assert.match(pageBody.textContent,/Observation-1:/);
 // Use the production text-reader selection listener and the same sidebar
 // button as a mouse selection, rather than injecting a chat payload.
 const quote='sample group A',selected={isCollapsed:false,rangeCount:1,anchorNode:pageBody,
   getRangeAt:()=>({startContainer:pageBody,endContainer:pageBody}),toString:()=>quote,removeAllRanges(){}};
 window.getSelection=()=>selected;
 const scroller=find($('reader'),e=>e.className==='textReader');
 async function focusQuote(){
   await scroller.fire('keyup',{shiftKey:true});assert.equal($('selText').textContent,quote);
   await $('askSelection').click();assert.equal($('chatScope').disabled,false);
 }
 await focusQuote();assert.equal($('chatScope').value,'auto');
 $('question').value='这段提到的观测最后得到什么数值？';await $('send').click();
 assert.equal(seen.length,4,$('chatError').textContent);
 assert.equal(seen[2].input.focus.excerpt,quote);assert.equal(seen[2].input.focus.page,1);
 assert.ok(!JSON.stringify(seen[2].body).includes(pageMarkers[0]),'a selection is a focus, not the entire current page');
 assert.ok(!JSON.stringify(seen[2].body).includes('317 mm'));
 assert.deepEqual(seen[3].outputs[0].value.sources.map(s=>s.page),[7]);
 assert.match(pageBody.textContent,/Observation-1:/);
 await focusQuote();$('chatScope').value='related';await $('chatScope').fire('change');
 $('question').value='翻译这段。';await $('send').click();
 assert.equal(seen.length,5,$('chatError').textContent);
 assert.deepEqual(seen.at(-1).input,{question:'翻译这段。',evidence:[{page:1,excerpt:quote}]});
 assert.equal(seen.at(-1).body.tools,undefined);assert.ok(!JSON.stringify(seen).includes('ONLY_IN_ANOTHER_PAPER_X41'));
 const cite=find($('history'),e=>e.tagName==='button'&&e.textContent==='第 7 页');assert.ok(cite);await cite.click();
 assert.match(pageBody.textContent,/Final measurement: 317 mm/);
});

test('selecting text does not change the active panel; explicit note actions still open the composer',async t=>{
 const {$}=await harness(t);
 await $('importBtn').click();$('pasteBody').value='A selectable sentence on the first page.';await $('pasteBody').fire('input');$('pasteTitle').value='Selection panel';await $('pasteForm').fire('submit');
 await $('chatTab').click();assert.equal($('chatPane').hidden,false);assert.equal($('notesPane').hidden,true);
 const pageBody=find($('reader'),e=>e.className==='textPageBody');
 const quote='selectable sentence',selected={isCollapsed:false,rangeCount:1,anchorNode:pageBody,
   getRangeAt:()=>({startContainer:pageBody,endContainer:pageBody}),toString:()=>quote,removeAllRanges(){}};
 window.getSelection=()=>selected;
 const scroller=find($('reader'),e=>e.className==='textReader');
 await scroller.fire('keyup',{shiftKey:true});
 assert.equal($('selText').textContent,quote);
 assert.equal($('chatPane').hidden,false,'a text selection must leave the active Q&A panel open');
 assert.equal($('notesPane').hidden,true,'a text selection must not switch to the notes panel');
 await $('pageNote').click();
 assert.equal($('chatPane').hidden,true,'the explicit page-note action may switch panels');
 assert.equal($('notesPane').hidden,false);
 assert.equal($('composer').hidden,false);
});

test('question Enter sends, Shift+Enter stays multiline, and IME composition Enter only confirms the candidate',async t=>{
 const {$}=await harness(t);
 // Isolate the keyboard contract from the network/send implementation.  The
 // production handler must invoke the same send button as a mouse click.
 $('send').disabled=false;
 let sends=0;$('send').click=()=>{sends++;};
 const key=(extra={})=>{let prevented=false;
   $('question').onkeydown({key:'Enter',shiftKey:false,altKey:false,ctrlKey:false,metaKey:false,
     isComposing:false,keyCode:13,preventDefault(){prevented=true;},...extra});
   return prevented;
 };
 assert.equal(key(),true);assert.equal(sends,1,'plain Enter submits');
 assert.equal(key({shiftKey:true}),false);assert.equal(sends,1,'Shift+Enter inserts a newline');
 await $('question').fire('compositionstart');
 assert.equal(key(),false);assert.equal(sends,1,'Enter during an active IME composition confirms the candidate');
 await $('question').fire('compositionend');
 assert.equal(key(),true);assert.equal(sends,2,'Enter after composition submits');
 await $('question').fire('compositionstart');await $('question').fire('compositioncancel');
 assert.equal(key(),true);assert.equal(sends,3,'a cancelled IME composition restores Enter sending');
 assert.equal(key({isComposing:true}),false);assert.equal(sends,3,'browser composition flag is respected');
 assert.equal(key({keyCode:229}),false);assert.equal(sends,3,'legacy WebKit IME keyCode is respected');
 assert.equal(key({repeat:true}),true);assert.equal(sends,3,'holding Enter cannot send twice');
 assert.equal(key({defaultPrevented:true}),false);assert.equal(sends,3,'respect other handlers');
 $('send').disabled=true;assert.equal(key(),false);assert.equal(sends,3,'a disabled sender leaves Enter available for normal textarea editing');
});

test('continue a limited full-paper request: prefill the original question and focus, respect cancellation and obtain confirmation before sending the long text',async t=>{
 let count=0;
 const focused='local selection to preserve',original='请结合这个选段解释整篇的依据。',privateOther='CANNOT_SEND_ANOTHER_PAPER';
 const model=require('node:http').createServer(async(req,res)=>{
   res.setHeader('content-type','application/json');
   if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'fixture-reader'}]}));
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8')),input=JSON.parse(body.messages.at(-1).content);
   const source=input.evidence[0];count++;
   const content=input.section?JSON.stringify([{page:source.page,quote:source.excerpt.slice(0,25),note:'fixture note'}]):'Confirmed. [p.'+source.page+']';
   res.end(JSON.stringify(finalText(false,content)));
 });
 await new Promise((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve));
 t.after(()=>{const done=new Promise(r=>model.close(r));model.closeAllConnections();return done;});
 const modelOrigin='http://127.0.0.1:'+model.address().port;
 const {$,store,calls}=await harness(t,{modelOrigin});
 async function paste(title,text){
   await $('importBtn').click();$('pasteBody').value=text;await $('pasteBody').fire('input');$('pasteTitle').value=title;await $('pasteForm').fire('submit');
 }
 await paste('Primary',focused+'\n'+'neutral detail. '.repeat(4100));
 const [paper]=await store.listPapers();
 // Persisted history is the UI input. Exercise resume after switching away
 // and back, not a shortcut tightly coupled to the retrieval model mock.
 await store.appendMessages(paper.id,[
   {role:'user',content:original,page:1,quote:focused},{role:'assistant',content:'Unfinished.',sources:[],
    coverage:{mode:'auto',requests:6,totalPages:paper.pageCount,indexedPages:paper.pageCount,readablePages:paper.pageCount,
      sourcePages:[1],fullTextRead:false,limited:true,canContinueFullRead:true}},
 ]);
 await paste('Separate',privateOther);await find($('papers'),e=>e.dataset.paperId===paper.id).click();
 await $('settingsBtn').click();$('baseUrl').value=modelOrigin+'/v1';$('apiStyle').value='chat';await $('settingsForm').fire('submit');
 await $('chatTab').click();await until(()=>$('chatModel').value==='id:fixture-reader');
 const resume=()=>find($('history'),e=>e.tagName==='button'&&e.className?.includes('continueRead'));
 const chats=()=>calls.filter(([,route])=>route.endsWith('/chat'));
 $('question').value='unsent draft';await resume().click();assert.equal(chats().length,0);
 assert.equal($('question').value,original);assert.equal($('chatScope').value,'thorough');assert.match($('quoteBadge').textContent,/local selection to preserve/);
 await find($('quoteBadge'),e=>e.tagName==='button'&&e.textContent.includes('取消')).click();
 assert.equal($('question').value,'unsent draft');assert.equal($('chatScope').value,'auto');assert.equal(chats().length,0);
 await resume().click();let confirmed=0;window.confirm=()=>{confirmed++;return false;};await $('send').click();
 assert.equal(confirmed,1,$('chatError').textContent);assert.equal(count,0);assert.equal(chats().length,1);
 const request=chats()[0][2];assert.equal(request.question,original);assert.equal(request.scope,'thorough');
 assert.equal(request.quote,'');assert.deepEqual(request.readFocus,{page:1,quote:focused});
 window.confirm=()=>{confirmed++;return true;};await $('send').click();
 assert.equal(confirmed,2,$('chatError').textContent);assert.equal(count,chats().at(-1)[2].confirmRequests);
 assert.ok(count>1);assert.equal($('chatScope').value,'auto');assert.equal($('quoteBadge').hidden,true);
 assert.ok(!JSON.stringify(chats()).includes(privateOther));assert.match($('history').textContent,/Confirmed\./);
});

test('a newer reader never posts automatic or focused-auto questions to a server without on-demand reading capability',async t=>{
 const model=require('node:http').createServer((req,res)=>{
   res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({data:[{id:'fixture-reader'}]}));
 });
 await new Promise((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve));
 t.after(()=>{const ended=new Promise(r=>model.close(r));model.closeAllConnections();return ended;});
 const modelOrigin='http://127.0.0.1:'+model.address().port;
 const {$,calls}=await harness(t,{modelOrigin,settingsView:s=>{const {agenticPaperChat,...legacy}=s;return legacy;}});
 await $('welcomeImport').click();$('pasteBody').value='An indexed but private page.';await $('pasteBody').fire('input');await $('pasteForm').fire('submit');
 await $('settingsBtn').click();$('baseUrl').value=modelOrigin+'/v1';$('apiStyle').value='chat';await $('settingsForm').fire('submit');
 await $('chatTab').click();await until(()=>$('chatModel').value==='id:fixture-reader');
 const blocked=async()=>{
   assert.equal($('chatScope').value,'auto');assert.equal($('send').disabled,true);assert.match($('scopeStatus').textContent,/不支持|重启/);
   $('question').value='Read it';await $('send').fire('click');assert.ok(!calls.some(([,route])=>route.endsWith('/chat')));
 };
 await blocked();await $('pageNote').click();await $('askSelection').click();await blocked();
});
