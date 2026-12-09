import { makeDemoPdf } from './demo.mjs';
import { titleFromText } from './paper-title.mjs';
import { transportControls } from './model-transport.mjs';
import { chatOptions, effortLabel } from './chat-options.mjs';
import { MAX_FIGURE_URL } from './figure-capture.mjs';
const $ = id => document.getElementById(id);
const escapeSeg = encodeURIComponent;
const paperPath = id => '/api/papers/' + escapeSeg(id);
let papers=[], current=null, reader=null, annotations=[], messages=[], selection=null, chatQuote=null, figureDraft=null, editingNote=null, area=false, seq=0, pageTimer=0, pendingPage=null, toastTimer=0, settings={}, busyChats=new Set();
let textIndex=null;
let checkedSettings=false;
let pendingFullRead=null;
let resumeCancelButton=null;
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
const defaultFigureQuestion='请解释这张图表。';
const textPlaceholder=$('question').placeholder;
function latestReply(){if(messages.length&&!$('chatPane').hidden)requestAnimationFrame(()=>{const box=$('history');box.scrollTop=box.scrollHeight;});}
function setTab(name,loadModels=true){const n=name==='notes';$('notesPane').hidden=!n;$('chatPane').hidden=n;$('notesTab').setAttribute('aria-selected',String(n));$('chatTab').setAttribute('aria-selected',String(!n));choices.show(!n,loadModels);if(!n)latestReply();}
function syncSend(){
 const picker=$('chatScope'),busy=!!current&&busyChats.has(current.id),selected=!!chatQuote?.quote;
 if(!picker.value)picker.value='auto';
 const scope=picker.value,limited=scope==='related',automatic=scope==='auto',resume=!!pendingFullRead&&pendingFullRead.id===current?.id;
 // A quote/page is a reading anchor, not consent to expand (or narrow) the
 // selected permission. New auto requests must never reach an old service.
 const capable=limited||(automatic?settings.agenticPaperChat===true:settings.documentChat===true&&(!resume||settings.agenticPaperChat===true));
 const phase=textIndex?.phase,total=textIndex?.total||0,indexed=textIndex?.indexed||0;
 const needsUnmark=scope==='thorough'&&selected&&!resume;
 const partial=!!current&&capable&&!limited&&!needsUnmark&&phase==='partial'&&indexed>0;
 const allow=$('allowPartialIndex');if(!partial)allow.checked=false;
 allow.disabled=busy;$('partialIndexRow').hidden=!partial;
 if(resumeCancelButton)resumeCancelButton.disabled=busy;
 const unsupportedFigure=!!figureDraft&&settings.figureChat!==true;
 const gate=unsupportedFigure||!capable||needsUnmark||(!limited&&phase!=='ready'&&!(partial&&allow.checked));
 picker.disabled=!current||busy;
 const draftLabel=figureDraft?.kind==='formula'?'公式':'图片';
 $('limitedScope').textContent=figureDraft?(selected?'仅发送所选'+draftLabel+'和选段':'仅发送所选'+draftLabel):selected?'仅发送这段选中文字':'仅发送当前页及相关片段';
 $('question').placeholder=figureDraft?'可输入具体问题，或直接按 Enter 发送「'+(figureDraft.kind==='formula'?'请解释这个公式。':defaultFigureQuestion)+'」':textPlaceholder;
 const prepared=phase==='partial'?'已有 '+indexed+'/'+total+' 页完成索引，其余页不可查。':'';
 const readyInfo=automatic?(selected?'选段是提问起点，模型也可查阅本篇其他页。':chatQuote?'以标记页为起点，模型也可查阅本篇其他页。':'模型可自行在本篇搜索、翻页取证，不受当前页限制。')+'可能产生多次模型请求。':resume?'点击发送后会重新从头阅读，长文先确认预计请求次数。':'将使用全部可读正文；长文会先确认分段请求次数。';
 $('scopeStatus').textContent=!current?'请先打开文献。'
   :unsupportedFigure?(checkedSettings?'当前服务不支持图片提问。请重新启动 PaperDesk 并刷新页面。':'正在确认本机服务是否支持图片提问…')
   :limited&&figureDraft?'只发送问题、所选'+draftLabel+(selected?'和选段':'')+'，不查阅其他原文。'
   :limited?(selected?'只发送你的问题和这段选中文字，不查其他原文。':'只发送本页和少量相关摘录，模型不能追加查阅。')
   :!checkedSettings?'正在确认本机服务的查阅能力…'
   :!capable?'当前服务不支持'+(automatic?'模型按需查阅':'逐段通读')+'。请停止并重新启动 PaperDesk，然后刷新本页。'
   :needsUnmark?'要围绕这个选段查阅全篇，请选“由模型按需查阅”；要逐段通读，请先移除标记。'
   :phase==='failed'||(phase==='partial'&&!indexed)?'未能建立可用的论文索引。请重新打开文献重试；图片扫描件需先做 OCR。'
   :!['ready','partial'].includes(phase)?'正在本机准备全文索引'+(total?'（'+indexed+'/'+total+' 页）':'')+'，就绪后可发送。'
   :prepared+readyInfo;
 if(figureDraft&&!limited&&!unsupportedFigure&&phase!=='ready')$('scopeStatus').textContent+=' 如要立即问图，请选「'+$('limitedScope').textContent+'」。';
 $('send').disabled=!current||busy||gate||!choices.canSend();$('send').textContent=busy?(automatic?'正在查阅并回答…':'正在回答…'):'发送问题';
}
function coverageCaption(c){
 if(c.mode==='image')return '本次分析所选图表，未查阅其他页正文。';
 if(c.mode==='auto'){
   const count=Array.isArray(c.sourcePages)?c.sourcePages.length:c.sourcePages;
   const sent=c.fullTextRead===true?'已向模型提供全部可读正文（'+c.readablePages+' 页）':count?'本次提供了来自 '+count+' 页的原文'+(c.completePages>0?'，其中 '+c.completePages+' 页提供了整页文字':'片段'):'本次没有可核对页码的原文';
   const index=c.indexedPages<c.totalPages?'；仅 '+c.indexedPages+'/'+c.totalPages+' 页已索引':'';
   const blank=c.readablePages<c.indexedPages?'；'+(c.indexedPages-c.readablePages)+' 个已索引页无可读文字':'';
   const limit=c.limited?(c.fullTextRead?'；已到本次查阅上限':'；已到本次查阅上限，未能通读全文'):'';
   return '按需查阅 · '+sent+' · '+c.requests+' 次模型请求'+(c.protocol==='text'?'（文本指令兼容模式）':'')+index+blank+limit;
 }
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
function clearFigure(){figureDraft=null;renderChat();}
function prepareFigure(figure){
 if(!current||!figure?.dataUrl||typeof figure.dataUrl!=='string'||!/^data:image\/(?:png|jpeg);base64,/i.test(figure.dataUrl))return;
 // Keep the selected image local until the user explicitly sends the question.
 // The server validates the same shape and will never store the data URL in
 // the paper history.
 if(settings.figureChat===false){hint('当前服务不支持图像提问，请重启 PaperDesk 后刷新。');return;}
 if(figure.dataUrl.length>MAX_FIGURE_URL||figure.width>2400||figure.height>2400){hint('图像太大，请缩小框选区域后重试。');return;}
 const kind=figure.kind==='formula'?'formula':'figure';
 figureDraft={page:Number(figure.page)||filePage(),index:Number(figure.index)||1,kind,rect:figure.rect||null,width:Number(figure.width)||0,height:Number(figure.height)||0,dataUrl:figure.dataUrl};
 setTab('chat',false);renderChat();$('question').focus();hint((kind==='formula'?'公式':'图表')+'已加入待发送区。可输入问题，或直接按 Enter 请模型解释。');
}
function resetComposer(){selection=null;editingNote=null;area=false;reader?.setAreaMode?.(false);$('area').setAttribute('aria-pressed','false');$('composer').hidden=true;$('noteBody').value='';$('noteColor').value='yellow';reader?.clearSelection?.();}
// A reader selection is only a focus for the next action.  It must not
// unexpectedly replace the panel the reader is using (for example, selecting
// text while asking a question should leave the Q&A pane open).  Explicit
// note actions still use the default switchTab=true to open the composer.
function showSelection(sel,edit=null,switchTab=true){if(!sel||!current)return;if(switchTab)setTab('notes');selection={page:sel.page,quote:sel.quote||'',rects:sel.rects||[],kind:sel.kind};editingNote=edit;area=false;reader?.setAreaMode?.(false);$('area').setAttribute('aria-pressed','false');$('composer').hidden=false;$('selCaption').textContent='第 '+sel.page+' 页 · '+(edit?'编辑批注':sel.quote?'选段':sel.rects?.length?'框选区域':'页边笔记');$('selText').textContent=sel.quote||'';$('selText').hidden=!sel.quote;$('noteBody').value=edit?.note||'';$('noteColor').value=edit?.color||'yellow';$('askSelection').textContent=sel.quote?'问这段':sel.rects?.length?'问这张图':'结合本页提问';$('askSelection').disabled=false;}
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
function clearFullRead({restoreScope=true,restoreDraft=false}={}){
 const setup=pendingFullRead;if(!setup)return;
 pendingFullRead=null;
 if(restoreScope)$('chatScope').value=setup.priorScope;
 if(restoreDraft){$('question').value=setup.draft;chatQuote=setup.priorAnchor;figureDraft=setup.priorFigure;}
}
function prepareFullRead(id,user){
 if(current?.id!==id||user?.role!=='user'||!user.content||busyChats.has(id))return;
 if(settings.agenticPaperChat!==true||settings.documentChat!==true){hint('逐段通读需要新版服务，请重启 PaperDesk 后刷新。');return;}
 const prior=pendingFullRead;
 pendingFullRead={id,priorScope:prior?.priorScope||$('chatScope').value,draft:prior?prior.draft:$('question').value,priorAnchor:prior?prior.priorAnchor:chatQuote,priorFigure:prior?prior.priorFigure:figureDraft};
 figureDraft=null; // Restoring a past question is not consent to send a draft image.
 chatQuote=Number.isSafeInteger(user.page)&&user.page>0?{page:user.page,quote:typeof user.quote==='string'?user.quote:''}:null;
 $('chatScope').value='thorough';$('question').value=user.content;$('allowPartialIndex').checked=false;
 inlineError('chatError');renderChat();$('question').focus();
 hint('已填入原问题。'+(user.figure?'如需结合原图，请重新点选。':'')+'发送后才会发起通读，长文会先显示预计请求次数。');
}
function renderChat(){const box=$('history');box.replaceChildren();if(!messages.length)box.append(el('p','可试问：“作者用哪个实验验证了这个结论？”','quiet'));
 for(const [i,m] of messages.entries()){const as=m.role==='assistant', item=el('article',null,'message '+(as?'assistant':'user'));item.append(el('strong',as?'论文助手':'我'));if(as&&m.model)item.append(el('small',m.model+' · '+effortLabel(m.effort||'auto'),'replyModel'));const p=el('p');if(as)appendAnswer(p,String(m.content||''),m.sources||[]);else p.textContent=m.content||'';item.append(p);
 if(!as&&m.figure)item.append(button('已附图表 · 第 '+m.figure.page+' 页','cite',()=>goPage(m.figure.page)));
 if(as&&m.coverage)item.append(el('strong',coverageCaption(m.coverage),'replyScope'));
 if(as&&m.sources?.length){const det=el('details'),sum=el('summary',m.sources.some(s=>s.kind==='figure')?'核对本次使用的材料':m.coverage?.mode==='thorough'?'核对分段笔记引用的原文':m.coverage?.mode==='auto'?'查看模型查阅过的页码和逐页摘录':'查看本次发给模型的原文');det.append(sum);for(const s of m.sources){const b=button('第 '+s.page+' 页'+(s.kind==='figure'?' · 所选图表':''),'cite',()=>goPage(s.page));det.append(b);if(s.excerpt)det.append(el('blockquote',s.excerpt));}item.append(det);}
 const previous=messages[i-1],id=current?.id;
 if(as&&id&&previous?.role==='user'&&m.coverage?.mode==='auto'&&m.coverage.canContinueFullRead===true&&m.coverage.fullTextRead!==true){
   item.append(button('用这个问题继续逐段通读','smallBtn continueRead',()=>prepareFullRead(id,previous)));
 }
 box.append(item);}
 resumeCancelButton=null;syncSend();
 const badge=$('quoteBadge');badge.hidden=!chatQuote&&!figureDraft&&!pendingFullRead;badge.replaceChildren();
 if(chatQuote)badge.append(el('p',chatQuote.quote?'提问起点 · 第 '+chatQuote.page+' 页选段：'+chatQuote.quote.slice(0,70):'提问起点 · 第 '+chatQuote.page+' 页','muted small'));
 if(figureDraft){
   const label=figureDraft.kind==='formula'?'公式':'图表',row=el('div',null,'figureDraftRow'),img=el('img',null,'figureDraftPreview');img.src=figureDraft.dataUrl;img.alt='待发送的论文'+label+' · 第 '+figureDraft.page+' 页';row.append(img,el('span','待发送'+label+' · 第 '+figureDraft.page+' 页','muted small'),button('移除图片','smallBtn',clearFigure));badge.append(row);
 }
 if(pendingFullRead){resumeCancelButton=button('取消这次通读','smallBtn',()=>{if(!busyChats.has(current?.id)){clearFullRead({restoreDraft:true});renderChat();}});resumeCancelButton.disabled=busyChats.has(current?.id);badge.append(resumeCancelButton);}
 else if(chatQuote)badge.append(button('移除标记','smallBtn',()=>{chatQuote=null;renderChat();}));}
function updateControls(){for(const id of ['pageNote','exportBtn','question'])$(id).disabled=!current;$('area').disabled=!current||current.kind==='text';inlineError('chatError');renderChat();latestReply();}
function resetView(){clearTimeout(pageTimer);pendingPage=null;const old=reader;reader=null;current=null;seq++;try{old?.destroy();}catch{}clearFullRead();$('question').value='';annotations=[];messages=[];chatQuote=null;figureDraft=null;resetComposer();$('welcome').hidden=false;$('document').hidden=true;$('reader').replaceChildren();drawPapers();renderNotes();updateControls();try{localStorage.removeItem('paperdesk.last');}catch{}}
async function openPaper(id){if(!id)return;if(current?.id===id&&reader?.pageCount)return;const token=++seq,state=await api(paperPath(id)+'/state');if(seq!==token)return;
 flushPage();try{reader?.destroy();}catch{}reader=null;clearFullRead();$('question').value='';$('reader').replaceChildren();current=state.paper||papers.find(p=>p.id===id);if(!current)throw Error('无法读取论文条目');annotations=state.annotations||[];messages=state.messages||[];chatQuote=null;resetComposer();
 $('allowPartialIndex').checked=false;figureDraft=null;
 textIndex={phase:current.kind==='text'?(state.pageCount&&state.indexedPages?.length<state.pageCount?'partial':'ready'):'loading',indexed:state.indexedPages?.length||0,total:state.pageCount||0};
 $('welcome').hidden=true;$('document').hidden=false;$('docTitle').textContent=current.title;$('docType').textContent=current.kind==='text'?'TEXT / MARKDOWN':(current.sourceUrl?'IMPORTED PDF':'ORIGINAL PDF');
 const source=$('sourceLink');source.hidden=true;source.removeAttribute('href');if(current.sourceUrl){try{const u=new URL(current.sourceUrl);if(['https:','http:'].includes(u.protocol)&&!u.username&&!u.password){source.href=u.href;source.hidden=false;}}catch{}}
 drawPapers();renderNotes();updateControls();try{localStorage.setItem('paperdesk.last',id);}catch{}
 if(current.kind==='text'){
   try{const textState=await api(paperPath(id)+'/text');if(seq!==token)return;reader=textReader(textState.pages||[],state.lastPage||current.lastPage||1,(page,total)=>{if(seq!==token)return;current.lastPage=page;current.pageCount=total;clearTimeout(pageTimer);pendingPage={id,page,total};pageTimer=setTimeout(flushPage,160);},s=>{if(seq===token)showSelection(s,null,false);});reader.setAnnotations(annotations);
     if(current.titleSource==='filename')await saveDetectedTitle(id,titleFromText(textState.pages?.[0]?.text||'')).catch(()=>{});
   }catch(e){if(seq===token)hint('文本未能打开：'+(e.message||e),8000);}return;
 }
 const {PdfReader}=await import('./reader.mjs');if(seq!==token)return;
 const viewer=new PdfReader($('reader'),{
 onPage:(page,total)=>{if(seq!==token)return;current.lastPage=page;current.pageCount=total;clearTimeout(pageTimer);pendingPage={id,page,total};pageTimer=setTimeout(flushPage,160);},
 onSelection:s=>{if(seq===token&&s)showSelection(s,null,false);},onAnnotationClick:a=>{if(seq===token)focusNote(a);},onFigure:f=>{if(seq===token)prepareFigure(f);},
 onAreaMode:mode=>{if(seq===token){area=mode==='note';$('area').setAttribute('aria-pressed',String(area));}},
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
$('askSelection').onclick=()=>{
 if(!selection)return;
 clearFullRead({restoreDraft:true});
 const selected=selection;
 if(!selected.quote&&selected.rects?.length){
   const crop=reader?.captureFigure?.(selected);
   if(!crop){hint('无法截取该区域，请回到该页并用“框图提问”重新选择局部图表。');return;}
   chatQuote=null;prepareFigure({...crop,page:selected.page,rect:selected.rects[0],index:1});return;
 }
 chatQuote={page:selected.page,quote:selected.quote};setTab('chat');renderChat();$('question').focus();
};
$('chatScope').onchange=()=>{clearFullRead({restoreScope:false});$('allowPartialIndex').checked=false;renderChat();};
$('allowPartialIndex').onchange=syncSend;
$('exportBtn').onclick=()=>{if(!current)return;const a=document.createElement('a');a.href=paperPath(current.id)+'/export';a.download=current.title+'.md';a.click();};
$('send').onclick=guarded(async()=>{if(!current||$('send').disabled||!choices.canSend())return;const id=current.id,figure=figureDraft,draft=$('question').value.trim(),q=draft||(figure?(figure.kind==='formula'?'请解释这个公式。':defaultFigureQuestion):'');if(!q){inlineError('chatError','请先输入问题。');$('question').focus();return;}if(busyChats.has(id))return;const quote=chatQuote,requested=choices.selection();busyChats.add(id);inlineError('chatError');syncSend();
 const scope=$('chatScope').value,revision=settings.connectionRevision,resume=scope==='thorough'&&pendingFullRead?.id===id?pendingFullRead:null;
 const wireFigure=figure?(({kind,...rest})=>rest)(figure):null;
 const payload={question:q,page:quote?.page||figure?.page||(resume?undefined:filePage()),quote:resume?'':quote?.quote||'',scope,expectedPages:textIndex?.total||undefined,allowPartial:textIndex?.phase==='partial'&&$('allowPartialIndex').checked,...requested,...(wireFigure?{figure:wireFigure}:{})};
 if(resume&&quote?.quote)payload.readFocus={page:quote.page,quote:quote.quote};
 const send=extra=>api(paperPath(id)+'/chat',{method:'POST',json:{...payload,...extra}});
 try{let res;try{res=await send();}catch(err){
   if(err.code!=='CONFIRM_FULL_READ'||!Number.isSafeInteger(err.requests))throw err;
   if(current?.id!==id||settings.connectionRevision!==revision||(resume&&pendingFullRead!==resume)||!window.confirm(err.message))return;
   res=await send({confirmRequests:err.requests});
 }
 if(current?.id===id){
   messages=res.messages||[...messages,{role:'user',content:q,page:payload.page,quote:quote?.quote,...(figure?{figure:{page:figure.page}}:{})},{role:'assistant',content:res.answer,sources:res.sources,coverage:res.coverage,...requested}];
   const edited=$('question').value.trim()!==draft, changedFigure=figureDraft!==figure;
   if(!changedFigure)figureDraft=null;
   if(resume&&pendingFullRead===resume){clearFullRead({restoreDraft:!edited&&!changedFigure});if((edited||changedFigure)&&chatQuote===quote)chatQuote=null;}
   else if(!resume){if(chatQuote===quote)chatQuote=null;if(!edited)$('question').value='';}
   latestReply();
 }}catch(err){if(current?.id===id)inlineError('chatError',err.message);}finally{busyChats.delete(id);if(current?.id===id){$('allowPartialIndex').checked=false;renderChat();}}});
// Enter submits the question; Shift+Enter keeps the usual multi-line editing
// affordance.  IME candidate confirmation also produces an Enter keydown on
// some browsers, so never submit while composition is active (keyCode 229 is
// retained for older WebKit/embedded browser implementations).
let questionComposing=false;
$('question').addEventListener('compositionstart',()=>{questionComposing=true;});
$('question').addEventListener('compositionend',()=>{questionComposing=false;});
$('question').addEventListener('compositioncancel',()=>{questionComposing=false;});
$('question').onkeydown=e=>{
 const composing=questionComposing||e.isComposing||e.keyCode===229;
 if(e.key==='Enter'&&!e.shiftKey&&!e.altKey&&!e.defaultPrevented&&!composing&&!$('send').disabled){
   e.preventDefault();
   if(!e.repeat)$('send').click();
 }
};
const transport=transportControls({api,selection:()=>choices.selection()});
const isLegacy=s=>s.keyStorage==='session'&&!s.connectionRevision;
function useSettings(s,reset=false){
  checkedSettings=true;settings=s;transport.banner(s);choices.configure(isLegacy(s)?{...s,configured:false}:s,reset);syncSend();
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
