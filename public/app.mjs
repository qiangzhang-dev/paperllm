import { makeDemoPdf } from './demo.mjs';
import { titleFromText } from './paper-title.mjs';
import { transportControls } from './model-transport.mjs';
import { chatOptions, effortLabel } from './chat-options.mjs';
const $ = id => document.getElementById(id);
const escapeSeg = encodeURIComponent;
const paperPath = id => '/api/papers/' + escapeSeg(id);
let papers=[], current=null, reader=null, annotations=[], messages=[], selection=null, chatQuote=null, editingNote=null, area=false, seq=0, pageTimer=0, pendingPage=null, toastTimer=0, settings={}, busyChats=new Set();
let textIndex=null;
let scopeAfterFocus=null;
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=String(text);if(cls)e.className=cls;return e;};
function button(text,cls,fn){const e=el('button',text,cls);e.type='button';e.addEventListener('click',fn);return e;}
function hint(msg,time=4200){if(!msg)return;$('toast').textContent=msg;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>{$('toast').hidden=true;},time);}
function guarded(fn){return (...args)=>Promise.resolve().then(()=>fn(...args)).catch(err=>hint(err.message||String(err),7000));}
async function api(path,{method='GET',json,body,headers={},keepalive=false,signal}={}){
  const opts={method,headers:{...headers},cache:'no-store',keepalive,signal};
  // An old tab must not send an excerpt, probe, or new key to a connection
  // that has been replaced in a different tab since this one was rendered.
  if(settings.connectionRevision && (/^\/api\/(?:models(?:\?|$)|settings\/test$|papers\/[^/]+\/chat$)/.test(path)||(path==='/api/settings'&&method==='PUT')))opts.headers['X-PaperDesk-Connection']=settings.connectionRevision;
  if(json!==undefined){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(json);}else if(body!==undefined)opts.body=body;
  const res=await fetch(path,opts), type=res.headers.get('content-type')||'';
  const data=type.includes('json')?await res.json():await res.text();
  if(!res.ok)throw Object.assign(new Error(typeof data?.error==='string'?data.error:data?.error?.message||data?.message||('请求失败（'+res.status+'）')),{code:data?.code,status:res.status,requests:data?.requests});
  return data;
}
const choices=chatOptions({api,onChange:syncSend});
function latestReply(){if(messages.length&&!$('chatPane').hidden)requestAnimationFrame(()=>{const box=$('history');box.scrollTop=box.scrollHeight;});}
function setTab(name){const n=name==='notes';$('notesPane').hidden=!n;$('chatPane').hidden=n;$('notesTab').setAttribute('aria-selected',String(n));$('chatTab').setAttribute('aria-selected',String(!n));choices.show(!n);if(!n)latestReply();}
function syncSend(){
 const scope=$('chatScope'),busy=current&&busyChats.has(current.id),focused=!!chatQuote,selected=!!chatQuote?.quote;
 if(focused){if(scopeAfterFocus===null)scopeAfterFocus=scope.value||'document';scope.value='related';}
 else if(scopeAfterFocus!==null){scope.value=scopeAfterFocus;scopeAfterFocus=null;}
 const whole=scope.value!=='related'&&!focused;
 scope.disabled=!current||busy||focused;
 const phase=textIndex?.phase,total=textIndex?.total||0,indexed=textIndex?.indexed||0;
 const gate=whole&&(!settings.documentChat||!['ready','partial'].includes(phase));
 $('scopeStatus').textContent=!current?'请先打开文献。':selected?'仅发送引用选段；其他正文不会发送。'
   :focused?'以引用页为重点，只发送本页及少量相关原文，不发送图片。取消引用可恢复整篇问答。'
   :!whole?'仅发送当前页及少量相关片段；不发送全文。'
   :!settings.documentChat?'全文问答需要新版服务；请重启 PaperDesk，或改选“当前页及相关片段”。'
   :phase==='failed'?'全文索引不可用。可重新打开文献重试，或改选“当前页及相关片段”。'
   :!['ready','partial'].includes(phase)?'正在本机准备全文索引'+(total?'（'+indexed+'/'+total+' 页）':'')+'；就绪后可发送。'
   :(phase==='partial'?'部分页面提取失败（已索引 '+indexed+'/'+total+' 页），仅可使用可读文字。':'已索引 '+indexed+' 页。')+(scope.value==='thorough'?'将使用全部可读文字；长文会先确认分段请求次数。':'短文发送完整文字；长文跨页检索或取样。如需逐字覆盖，请选“逐段通读”。');
 $('send').disabled=!current||busy||gate||!choices.canSend();$('send').textContent=busy?'正在回答…':'发送问题';
}
function coverageCaption(c){
 if(c.indexedPages<c.totalPages)return '仅基于部分索引 · 已索引 '+c.indexedPages+'/'+c.totalPages+' 页，其中 '+c.readablePages+' 页有可读文字；本次使用 '+c.sourcePages+' 页'+(c.mode==='thorough'?'（逐段阅读，'+c.requests+' 次模型请求）':c.mode==='overview'||c.mode==='retrieved'?'（摘录）':'')+'。未索引的页面不在本次回答范围内。';
 const prefix={full:'已发送全部可读正文',thorough:'已逐段阅读全部可读正文',overview:'全文分段取样（非逐字全文）',retrieved:'全文检索摘录（非逐字全文）',pages:'已发送指定页的可读正文'}[c.mode];
 return prefix?prefix+' · '+(c.mode==='thorough'?'分段覆盖 ':'本次发送 ')+c.sourcePages+'/'+c.readablePages+' 个可读页'+(c.readablePages<c.totalPages?'（文献共 '+c.totalPages+' 页）':'')+(c.mode==='thorough'?' · '+c.requests+' 次模型请求':''):'';
}
function inlineError(id,message=''){const e=$(id);e.textContent=message;e.hidden=!message;}
function drawPapers(){const box=$('papers');box.replaceChildren();$('count').textContent=papers.length;const q=$('filter').value.toLocaleLowerCase().trim(), found=papers.filter(p=>(p.title+' '+(p.tags||[]).join(' ')).toLocaleLowerCase().includes(q));
 for(const p of found){const b=button('', 'paperRow'+(current?.id===p.id?' current':''),guarded(()=>openPaper(p.id)));b.dataset.paperId=p.id;b.setAttribute('aria-current',current?.id===p.id?'true':'false');const kind=p.kind==='text'?'文本':(p.sourceUrl?'链接 PDF':'PDF');b.append(el('strong',p.title||'未命名论文'),el('small',(p.tags||[]).length?p.tags.join(' · '):(kind+(p.pageCount?' · '+p.pageCount+' 页':''))));box.append(b);}
 if(!found.length)box.append(el('p',q?'没有匹配的论文。':'你的文献将出现在这里。','quiet'));}
async function loadPapers(){papers=(await api('/api/papers')).papers||[];drawPapers();}
// The server conditionally accepts a suggestion only if the current name
// still came from a filename. Keep manual edits and reading progress intact
// if replies to a rename, navigation and background extraction cross.
async function saveDetectedTitle(id, title) {
 if(!title)return;
 const {paper}=await api(paperPath(id),{method:'PATCH',json:{detectedTitle:title}});
 for(const entry of [papers.find(p=>p.id===id),current]){
   if(entry?.id!==id || entry.titleSource!=='filename')continue;
   entry.title=paper.title;entry.titleSource=paper.titleSource;
 }
 if(current?.id===id)$('docTitle').textContent=current.title;
 drawPapers();
}
async function identifyUnopened(pdfs) {
 if(!pdfs.length)return;
 const {unopenedPdfTitle}=await import('./reader.mjs');
 for(const p of pdfs){
   try{await saveDetectedTitle(p.id,await unopenedPdfTitle(paperPath(p.id)+'/pdf',p.filename));}
   catch{/* The next open can retry; the saved PDF is already available. */}
 }
}
function flushPage(keepalive=false){clearTimeout(pageTimer);const p=pendingPage;pendingPage=null;if(p)api(paperPath(p.id),{method:'PATCH',json:{lastPage:p.page,pageCount:p.total},keepalive}).catch(e=>{if(current?.id===p.id)hint('阅读进度未保存：'+e.message);});}
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')flushPage(true);});
window.addEventListener('pagehide',()=>flushPage(true));
function filePage(){return reader?.page||current?.lastPage||1;}
function resetComposer(){selection=null;editingNote=null;area=false;reader?.setAreaMode?.(false);$('area').setAttribute('aria-pressed','false');$('composer').hidden=true;$('noteBody').value='';$('noteColor').value='yellow';reader?.clearSelection?.();}
function showSelection(sel,edit=null){if(!sel||!current)return;setTab('notes');selection={page:sel.page,quote:sel.quote||'',rects:sel.rects||[],kind:sel.kind};editingNote=edit;area=false;reader?.setAreaMode?.(false);$('area').setAttribute('aria-pressed','false');$('composer').hidden=false;$('selCaption').textContent='第 '+sel.page+' 页 · '+(edit?'编辑批注':sel.quote?'选段':sel.rects?.length?'框选区域':'页边笔记');$('selText').textContent=sel.quote||'';$('selText').hidden=!sel.quote;$('noteBody').value=edit?.note||'';$('noteColor').value=edit?.color||'yellow';$('askSelection').textContent=sel.quote?'问这段':'结合本页提问';$('askSelection').disabled=false;}
function goPage(n){const page=Number(n);if(reader&&Number.isInteger(page)&&page>=1&&page<=reader.pageCount)reader.goToPage(page);}

// Plain text stays text: do not interpret imported Markdown, tags or links
// as HTML. Mount only the visible logical page even for a large document.
function textReader(pages,initial,onPage,onSelection){
 const pane=el('div',null,'textReaderPane'),bar=el('div',null,'textPageBar');
 const scroller=el('div',null,'textReader'),sheet=el('section',null,'textPage'),heading=el('h3',null,'textPageTitle'),body=el('pre',null,'textPageBody');
 const pageInput=el('input'),count=el('span','/ '+pages.length),prev=button('上一页','',()=>goToPage(num-1)),next=button('下一页','',()=>goToPage(num+1));
 let num=0,list=[],closed=false;
 pageInput.type='number';pageInput.min='1';pageInput.max=String(pages.length);pageInput.setAttribute('aria-label','跳转到文本页码');
 pageInput.onchange=()=>goToPage(Number(pageInput.value));pageInput.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();goToPage(Number(pageInput.value));scroller.focus();}};
 bar.setAttribute('role','toolbar');bar.setAttribute('aria-label','文本翻页');bar.append(prev,pageInput,count,next);
 scroller.tabIndex=0;scroller.setAttribute('role','region');scroller.setAttribute('aria-label','文本原文');
 sheet.append(heading,body);scroller.append(sheet);pane.append(bar,scroller);$('reader').replaceChildren(pane);
 function clearSelection(){const sel=window.getSelection();if(sel&&body.contains(sel.anchorNode))sel.removeAllRanges();}
 function select(){const sel=window.getSelection();if(!sel||sel.isCollapsed||!sel.rangeCount)return;
   const r=sel.getRangeAt(0);if(!body.contains(r.startContainer)||!body.contains(r.endContainer))return;
   const quote=sel.toString().trim();if(!quote)return;if(quote.length>10000){hint('选段超过 10000 字，请缩小后再试。');return;}
   onSelection({page:num,quote,rects:[],kind:'text'});}
 body.addEventListener('pointerup',()=>setTimeout(()=>{if(!closed)select();},0));
 scroller.addEventListener('keyup',e=>{if(e.shiftKey)select();});
 scroller.addEventListener('keydown',e=>{if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;if(e.key==='ArrowLeft'){e.preventDefault();goToPage(num-1);}else if(e.key==='ArrowRight'){e.preventDefault();goToPage(num+1);}});
 const colors=['yellow','green','blue','pink'];
 function clearMarks(){for(const c of colors)globalThis.CSS?.highlights?.delete('pd-text-'+c);}
 function marks(){clearMarks();if(!body.firstChild||!globalThis.CSS?.highlights||!globalThis.Highlight)return;
   const groups=new Map(),value=body.firstChild.textContent;
   for(const a of list){if(a.page!==num||!a.quote)continue;const at=value.indexOf(a.quote);
     // Duplicated quotes have no reliable anchor in a legacy annotation;
     // retain its page and text in the sidebar rather than guessing a span.
     if(at<0||value.indexOf(a.quote,at+1)>=0)continue;
     const range=new Range();range.setStart(body.firstChild,at);range.setEnd(body.firstChild,at+a.quote.length);
     const color=colors.includes(a.color)?a.color:'yellow';if(!groups.has(color))groups.set(color,new Highlight());groups.get(color).add(range);}
   for(const [color,h] of groups)CSS.highlights.set('pd-text-'+color,h);}
 function goToPage(value){if(closed||!pages.length)return;const n=Math.max(1,Math.min(pages.length,Math.trunc(value)||1));pageInput.value=String(n);
   if(num===n)return;clearSelection();num=n;sheet.dataset.page=String(n);
   heading.textContent='第 '+n+' 页';body.textContent=pages[n-1].text;prev.disabled=n===1;next.disabled=n===pages.length;scroller.scrollTop=0;marks();onPage(n,pages.length);}
 const viewer={get page(){return num;},get pageCount(){return pages.length;},goToPage,clearSelection,setAreaMode(){},
   setAnnotations(items){list=items||[];marks();},goToAnnotation(a){goToPage(a.page);const value=body.textContent,at=a.quote?value.indexOf(a.quote):-1;
     if(at<0||value.indexOf(a.quote,at+1)>=0||!body.firstChild)return;
     const r=new Range();r.setStart(body.firstChild,at);r.setEnd(body.firstChild,at+a.quote.length);
     scroller.scrollTop+=r.getBoundingClientRect().top-scroller.getBoundingClientRect().top-36;},
   destroy(){closed=true;clearMarks();pane.remove();}};
 goToPage(initial);return viewer;
}
function renderNotes(){const box=$('annotations');box.replaceChildren();$('noteCount').textContent=annotations.length;
 if(!annotations.length){box.append(el('p',current?'这篇论文还没有批注。':'导入或打开论文后即可标注。','quiet'));return;}
 for(const a of [...annotations].sort((x,y)=>x.page-y.page||String(x.createdAt).localeCompare(String(y.createdAt)))){
  const card=el('article',null,'card');card.dataset.note=a.id;const row=el('div',null,'cardTop');
  row.append(button('第 '+a.page+' 页','link',()=>reader?.goToAnnotation?reader.goToAnnotation(a):goPage(a.page)),el('span',''),button('编辑','smallBtn',()=>{if(reader?.goToAnnotation)reader.goToAnnotation(a);else goPage(a.page);showSelection(a,a);}),
    button('删除','smallBtn',guarded(async()=>{if(!confirm('删除这条批注？'))return;const id=current.id;await api(paperPath(id)+'/annotations/'+escapeSeg(a.id),{method:'DELETE'});if(current?.id===id){annotations=annotations.filter(x=>x.id!==a.id);reader.setAnnotations(annotations);renderNotes();if(editingNote?.id===a.id)resetComposer();}})));
  card.append(row);if(a.quote)card.append(el('blockquote',a.quote));if(a.note)card.append(el('p',a.note));if(!a.quote&&!a.note)card.append(el('p','已标记的区域'));box.append(card);
 }}
function focusNote(a){if(!a?.id)return;setTab('notes');const node=[...$('annotations').children].find(c=>c.dataset.note===a.id);if(node){node.scrollIntoView({block:'nearest'});node.classList.add('noteFocus');setTimeout(()=>node.classList.remove('noteFocus'),1000);}}
function appendAnswer(node,txt,sources=[]){const known=new Set(sources.map(s=>Number(s.page)));const r=/\[p\.(\d+)\]/gi;let start=0;let m;while((m=r.exec(txt))){node.append(document.createTextNode(txt.slice(start,m.index)));const page=Number(m[1]);if(known.has(page)){node.append(button('第 '+page+' 页','cite',()=>goPage(page)));}else node.append(document.createTextNode(m[0]));start=r.lastIndex;}node.append(document.createTextNode(txt.slice(start)));}
function renderChat(){const box=$('history');box.replaceChildren();if(!messages.length)box.append(el('p','可试问：“核心方法是什么？实验对照在哪一页？”','quiet'));
 for(const m of messages){const as=m.role==='assistant', item=el('article',null,'message '+(as?'assistant':'user'));item.append(el('strong',as?'论文助手':'我'));if(as&&m.model)item.append(el('small',m.model+' · '+effortLabel(m.effort||'auto'),'replyModel'));const p=el('p');if(as)appendAnswer(p,String(m.content||''),m.sources||[]);else p.textContent=m.content||'';item.append(p);
 if(as&&m.coverage)item.append(el('strong',coverageCaption(m.coverage),'replyScope'));
 if(as&&m.sources?.length){const det=el('details'),sum=el('summary',m.coverage?.mode==='thorough'?'核对分段笔记引用的原文':'查看本次使用的原文');det.append(sum);for(const s of m.sources){const b=button('第 '+s.page+' 页','cite',()=>goPage(s.page));det.append(b,el('blockquote',s.excerpt||''));}item.append(det);}box.append(item);}
 syncSend();
 const badge=$('quoteBadge');badge.hidden=!chatQuote;badge.replaceChildren();if(chatQuote){badge.append(el('p',chatQuote.quote?'仅引用第 '+chatQuote.page+' 页选段：'+chatQuote.quote.slice(0,70):'阅读位置：第 '+chatQuote.page+' 页（不发送框选图片）。','muted small'),button('取消引用','smallBtn',()=>{chatQuote=null;renderChat();}));}}
function updateControls(){for(const id of ['pageNote','exportBtn','question'])$(id).disabled=!current;$('area').disabled=!current||current.kind==='text';inlineError('chatError');renderChat();latestReply();}
function resetView(){clearTimeout(pageTimer);pendingPage=null;const old=reader;reader=null;current=null;seq++;try{old?.destroy();}catch{}$('question').value='';annotations=[];messages=[];chatQuote=null;resetComposer();$('welcome').hidden=false;$('document').hidden=true;$('reader').replaceChildren();drawPapers();renderNotes();updateControls();try{localStorage.removeItem('paperdesk.last');}catch{}}
async function openPaper(id){if(!id)return;if(current?.id===id&&reader?.pageCount)return;const token=++seq,state=await api(paperPath(id)+'/state');if(seq!==token)return;
 flushPage();try{reader?.destroy();}catch{}reader=null;$('question').value='';$('reader').replaceChildren();current=state.paper||papers.find(p=>p.id===id);if(!current)throw Error('无法读取论文条目');annotations=state.annotations||[];messages=state.messages||[];chatQuote=null;resetComposer();
 textIndex={phase:current.kind==='text'?'ready':'loading',indexed:state.indexedPages?.length||0,total:state.pageCount||0};
 $('welcome').hidden=true;$('document').hidden=false;$('docTitle').textContent=current.title;$('docType').textContent=current.kind==='text'?'TEXT / MARKDOWN':(current.sourceUrl?'IMPORTED PDF':'ORIGINAL PDF');
 const source=$('sourceLink');source.hidden=true;source.removeAttribute('href');if(current.sourceUrl){try{const u=new URL(current.sourceUrl);if(['https:','http:'].includes(u.protocol)&&!u.username&&!u.password){source.href=u.href;source.hidden=false;}}catch{}}
 drawPapers();renderNotes();updateControls();try{localStorage.setItem('paperdesk.last',id);}catch{}
 if(current.kind==='text'){
   try{const textState=await api(paperPath(id)+'/text');if(seq!==token)return;reader=textReader(textState.pages||[],state.lastPage||current.lastPage||1,(page,total)=>{if(seq!==token)return;current.lastPage=page;current.pageCount=total;clearTimeout(pageTimer);pendingPage={id,page,total};pageTimer=setTimeout(flushPage,160);},s=>{if(seq===token)showSelection(s);});reader.setAnnotations(annotations);
     if(current.titleSource==='filename')await saveDetectedTitle(id,titleFromText(textState.pages?.[0]?.text||'')).catch(()=>{});
   }catch(e){if(seq===token)hint('文本未能打开：'+(e.message||e),8000);}return;
 }
 const {PdfReader}=await import('./reader.mjs');if(seq!==token)return;
 const viewer=new PdfReader($('reader'),{
 onPage:(page,total)=>{if(seq!==token)return;current.lastPage=page;current.pageCount=total;clearTimeout(pageTimer);pendingPage={id,page,total};pageTimer=setTimeout(flushPage,160);},
 onSelection:s=>{if(seq===token&&s)showSelection(s);},onAnnotationClick:a=>{if(seq===token)focusNote(a);},
 onIndexed:async pages=>{if(Array.isArray(pages)&&pages.length)await api(paperPath(id)+'/text',{method:'POST',json:{pages}});},
 onIndexProgress:progress=>{if(seq===token){textIndex=progress;syncSend();}},
 onStatus:m=>{if(seq===token&&m)hint(String(m),6500);}});
 reader=viewer;try{await viewer.open({id,url:paperPath(id)+'/pdf',page:state.lastPage||current.lastPage||1,annotations,indexedPages:Array.isArray(state.indexedPages)?state.indexedPages:[]});
   if(seq===token&&current.titleSource==='filename')await saveDetectedTitle(id,await viewer.readTitle(current.filename)).catch(()=>{});
 }catch(e){if(seq===token){textIndex.phase='failed';syncSend();hint('原文未能打开：'+(e.message||e),8000);}}}
async function upload(files){
 let opened=null,imported=0;const errors=[],pdfs=[];
 for(const f of files){try{
   const pdf=/\.pdf$/i.test(f.name), md=/\.(?:md|markdown)$/i.test(f.name);
   if(!pdf&&!md&&!/\.txt$/i.test(f.name))throw Error('请选择 PDF、TXT 或 Markdown 文件。');
   if(f.size>(pdf?250:25)*1024*1024)throw Error('文件超过 '+(pdf?250:25)+' MiB 上限。');
   const res=await api(pdf?'/api/papers':'/api/papers/text',{method:'POST',headers:{'Content-Type':pdf?'application/pdf':md?'text/markdown':'text/plain','X-Filename':encodeURIComponent(f.name)},body:f});opened=res.paper.id;imported++;
   if(pdf&&res.paper.titleSource==='filename')pdfs.push(res.paper);
 }catch(e){errors.push(f.name+'：'+e.message);}}
 if(opened){$('filter').value='';await loadPapers();void identifyUnopened(pdfs.filter(p=>p.id!==opened)).catch(()=>{});await openPaper(opened);}
 if(imported||errors.length)hint('已导入 '+imported+' 篇'+(errors.length?'；'+errors.join('；'):'。'),errors.length?7500:2800);
}
function openImportMenu(){inlineError('importError');inlineError('pasteError');$('importMenu').showModal();}
$('importBtn').onclick=$('welcomeImport').onclick=openImportMenu;
$('choosePdf').onclick=()=>{$('importMenu').close();$('file').click();};$('chooseText').onclick=()=>{$('importMenu').close();$('textFile').click();};
$('file').onchange=guarded(async e=>{const files=[...e.target.files];e.target.value='';await upload(files);});
$('textFile').onchange=$('file').onchange;
$('pasteBody').oninput=()=>{$('pasteSubmit').disabled=!$('pasteBody').value.trim();};
$('pasteForm').onsubmit=async e=>{e.preventDefault();
 const body=$('pasteBody'),btn=$('pasteSubmit'),value=body.value,title=$('pasteTitle').value.trim();if(!value.trim()||btn.disabled)return;
 if(new Blob([value]).size>25*1024*1024){inlineError('pasteError','文本超过 25 MiB 上限。');return;}
 btn.disabled=true;body.readOnly=true;btn.textContent='正在导入…';inlineError('pasteError');
 try{const res=await api('/api/papers/text',{method:'POST',json:{filename:'已粘贴文本.txt',text:value,title:title||undefined}});
   body.value='';$('pasteTitle').value='';$('pasteBox').open=false;$('importMenu').close();$('filter').value='';await loadPapers();await openPaper(res.paper.id);hint('文本已导入本机。');
 }catch(err){inlineError('pasteError',err.message);}finally{body.readOnly=false;btn.disabled=!body.value.trim();btn.textContent='导入这段文本';}};
let urlImport=null;
// Closing the dialog (button or Escape) also disconnects the server-side
// download, rather than silently opening a finished paper minutes later.
$('importMenu').addEventListener('close',()=>urlImport?.abort());
$('importForm').onsubmit=async e=>{e.preventDefault();const url=$('importUrl').value.trim();if(!url){inlineError('importError','请先输入公开文献链接。');return;}
 let parsed;try{parsed=new URL(url);if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password)throw Error();}catch{inlineError('importError','请输入不含账号密码的公开 HTTP(S) 链接。');return;}
 const btn=$('importUrlSubmit');if(btn.disabled)return;const ctl=urlImport=new AbortController();btn.disabled=true;btn.textContent='正在下载…';inlineError('importError');
 try{const res=await api('/api/papers/import-url',{method:'POST',signal:ctl.signal,json:{url:parsed.href,title:$('importUrlTitle').value.trim()||undefined}});if(ctl.signal.aborted)return;urlImport=null;$('importUrl').value='';$('importUrlTitle').value='';$('importMenu').close();$('filter').value='';await loadPapers();await openPaper(res.paper.id);hint('已从链接导入文献。');}catch(err){if(!ctl.signal.aborted)inlineError('importError',err.message);}finally{urlImport=null;btn.disabled=false;btn.textContent='从链接导入';}};
$('demo').onclick=guarded(async()=>{const sample='PaperDesk Reading Tour.pdf';const existing=papers.find(p=>p.title==='PaperDesk Reading Tour'||p.filename===sample);if(existing){await openPaper(existing.id);return;}await upload([new File([makeDemoPdf()],sample,{type:'application/pdf'})]);});
let enters=0;document.addEventListener('dragover',e=>{if(e.dataTransfer?.types?.includes('Files'))e.preventDefault();});document.addEventListener('dragenter',e=>{if(e.dataTransfer?.types?.includes('Files')){enters++;document.body.classList.add('dragging');}});document.addEventListener('dragleave',()=>{if(--enters<=0){enters=0;document.body.classList.remove('dragging');}});document.addEventListener('drop',e=>{if(e.dataTransfer?.files?.length){e.preventDefault();document.body.classList.remove('dragging');enters=0;guarded(upload)(e.dataTransfer.files);}});
$('filter').oninput=drawPapers;$('notesTab').onclick=()=>setTab('notes');$('chatTab').onclick=()=>setTab('chat');
$('pageNote').onclick=()=>{showSelection({page:filePage(),rects:[],quote:''});$('noteBody').focus();};
$('area').onclick=()=>{if(!reader)return;area=!area;reader.setAreaMode(area);$('area').setAttribute('aria-pressed',String(area));hint(area?'请在当前 PDF 页上拖出一个矩形。':'已取消框选');};
$('cancelNote').onclick=resetComposer;$('saveNote').onclick=guarded(async()=>{if(!current||!selection)return;const id=current.id,selected=selection;const note=$('noteBody').value.trim();if(!note&&!selected.quote&&!selected.rects.length)throw Error('请先写下这条页边笔记。');
 const body={...selected,note,color:$('noteColor').value}, path=paperPath(id)+'/annotations'+(editingNote?'/'+escapeSeg(editingNote.id):'');const res=await api(path,{method:editingNote?'PATCH':'POST',json:body});if(current?.id!==id)return;const a=res.annotation;
 annotations=[...annotations.filter(x=>x.id!==a.id),a];reader.setAnnotations(annotations);resetComposer();renderNotes();hint('已保存到本机。');});
$('askSelection').onclick=()=>{if(!selection)return;chatQuote={page:selection.page,quote:selection.quote};setTab('chat');renderChat();$('question').focus();};
$('chatScope').onchange=syncSend;
$('exportBtn').onclick=()=>{if(!current)return;const a=document.createElement('a');a.href=paperPath(current.id)+'/export';a.download=current.title+'.md';a.click();};
$('send').onclick=guarded(async()=>{if(!current||!choices.canSend())return;const id=current.id,q=$('question').value.trim();if(!q){inlineError('chatError','请先输入问题。');$('question').focus();return;}if(busyChats.has(id))return;const quote=chatQuote,requested=choices.selection();busyChats.add(id);inlineError('chatError');syncSend();
 const scope=quote?'related':$('chatScope').value||'document',revision=settings.connectionRevision;
 const payload={question:q,page:quote?.page||filePage(),quote:quote?.quote||'',scope,expectedPages:textIndex?.total||undefined,allowPartial:textIndex?.phase==='partial',...requested};
 const send=extra=>api(paperPath(id)+'/chat',{method:'POST',json:{...payload,...extra}});
 try{let res;try{res=await send();}catch(err){
   if(err.code!=='CONFIRM_FULL_READ'||!Number.isSafeInteger(err.requests))throw err;
   if(current?.id!==id||settings.connectionRevision!==revision||!window.confirm(err.message))return;
   res=await send({confirmRequests:err.requests});
 }
 if(current?.id===id){messages=res.messages||[...messages,{role:'user',content:q},{role:'assistant',content:res.answer,sources:res.sources,coverage:res.coverage,...requested}];if(chatQuote===quote)chatQuote=null;if($('question').value.trim()===q)$('question').value='';latestReply();}}catch(err){if(current?.id===id)inlineError('chatError',err.message);}finally{busyChats.delete(id);if(current?.id===id)renderChat();}});
$('question').onkeydown=e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();$('send').click();}};
const transport=transportControls({api,selection:()=>choices.selection()});
const isLegacy=s=>s.keyStorage==='session'&&!s.connectionRevision;
function useSettings(s,reset=false){
  settings=s;transport.banner(s);choices.configure(isLegacy(s)?{...s,configured:false}:s,reset);
  if(isLegacy(s)){$('modelStatus').textContent='当前服务仍是旧版，升级后即可切换。';$('chatConnect').textContent='升级连接';$('chatConnect').hidden=false;}
}
$('settingsBtn').onclick=guarded(async()=>{
  const s=await api('/api/settings');useSettings(s);
  if(isLegacy(s)){
    const canUpgrade=s.hasKey&&location.port==='3218';
    $('upgradeInfo').textContent=canUpgrade?'当前旧版只在内存里保留 Key。为保住正在用的连接，请先在本机升级页输入一次 Key；加密保存后仅重启 PaperDesk。':'当前仍在运行旧服务。请停止并重新启动 PaperDesk，再保存连接；不需要重启电脑。';
    $('upgradeHelp').textContent=canUpgrade?'原地址和接口类型会沿用。如果升级页已关闭，可双击程序目录中的 Start-PaperDesk-Upgrade.cmd 重新打开。':'';
    $('upgradeLink').hidden=!canUpgrade;$('upgrade').showModal();return;
  }
  $('apiStyle').value=s.apiStyle==='responses'?'responses':'chat';$('baseUrl').value=s.baseUrl||'';$('key').value='';$('clearKey').checked=false;inlineError('connectionError');transport.open(s);$('settings').showModal();
});
$('settingsForm').onsubmit=async e=>{
 e.preventDefault();if($('saveConnection').disabled)return;
 let body;try{
   body={apiStyle:$('apiStyle').value,baseUrl:$('baseUrl').value.trim(),clearKey:$('clearKey').checked};transport.apply(body);
   if($('key').value&&!body.clearKey)body.apiKey=$('key').value;
   $('saveConnection').disabled=true;inlineError('connectionError');
   const next=await api('/api/settings',{method:'PUT',json:body});
   $('key').value='';$('settings').close();useSettings(next,true);
   hint(body.clearKey?'已清除原连接的 Key。':next.configured?'连接已保存；到论文问答栏选模型即可。':'地址已保存；使用远程模型前请补充 Key。');
 }catch(err){inlineError('connectionError',err.message);}finally{$('saveConnection').disabled=false;}
};
$('settings').addEventListener('close',()=>{$('key').value='';});
$('editPaper').onclick=()=>{if(!current)return;const field=$('newTitle');field.value=field.dataset.originalTitle=current.title;$('newTags').value=(current.tags||[]).join(', ');$('edit').showModal();};
$('editForm').onsubmit=e=>{e.preventDefault();guarded(async()=>{if(!current)return;const id=current.id,field=$('newTitle'),title=field.value.trim();const r=await api(paperPath(id),{method:'PATCH',json:{title:title!==field.dataset.originalTitle?title:undefined,tags:$('newTags').value.split(/[,，]/).map(t=>t.trim()).filter(Boolean)}});if(current?.id===id){current=r.paper;$('docTitle').textContent=current.title;}$('edit').close();await loadPapers();hint('条目已更新。');})();};
$('removePaper').onclick=guarded(async()=>{if(!current||!confirm('删除本机这篇论文、批注及问答记录？'))return;const id=current.id;await api(paperPath(id),{method:'DELETE'});$('edit').close();resetView();await loadPapers();if(papers.length)await openPaper(papers[0].id);});
for(const b of document.querySelectorAll('[data-close]'))b.onclick=() => $(b.dataset.close).close();
async function init(){updateControls();renderNotes();api('/api/settings').then(s=>{if(!settings.apiStyle)useSettings(s);}).catch(()=>{if(!settings.apiStyle){useSettings({});hint('连接设置暂时无法读取，可点「API 连接」重试。');}});await loadPapers();let last;try{last=localStorage.getItem('paperdesk.last');}catch{}if(papers.length){const p=papers.find(p=>p.id===last)||papers[0];await openPaper(p.id);}}
guarded(init)();
