// PaperDesk: offline, continuous-page PDF reader. Rectangles are fractions of
// the visible page, so resizing and drawing never change stored positions.
import { getDocument, GlobalWorkerOptions, PasswordResponses, TextLayer, OPS } from './vendor/pdfjs/pdf.min.mjs';
import { titleFromPdf } from './paper-title.mjs';
import { imageRects, vectorRects, figureTargets, cropCanvas, pointInImage, captionKind } from './figure-capture.mjs';
import { FormulaDetector, pageTargets } from './formula-detection.mjs';
const assets = new URL('./vendor/pdfjs/', import.meta.url);
GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', assets).href;
function loadPdf(url, extra = {}) {
  return getDocument({url,cMapUrl:new URL('cmaps/',assets).href,cMapPacked:true,standardFontDataUrl:new URL('standard_fonts/',assets).href,
    wasmUrl:new URL('wasm/',assets).href,iccUrl:new URL('iccs/',assets).href,isEvalSupported:false,enableXfa:false,useWorkerFetch:true,...extra});
}
// For batch members which aren't being opened, read from the already saved
// local copy. Never prompt for a password or fail an import over its title.
export async function unopenedPdfTitle(url, filename) {
  const task = loadPdf(url, {disableAutoFetch:true,disableStream:true});
  try { return await titleFromPdf(await task.promise, filename); }
  catch { return ''; }
  finally { await task.destroy().catch(()=>{}); }
}
const CSS_UNITS = 96/72, GUTTER = 16, MAX_PIXELS = 12_000_000;
const colors = {yellow:'#f6ca55',amber:'#f6ca55',green:'#65bc89',mint:'#65bc89',teal:'#5bbcb7',blue:'#68aaee',purple:'#a792dc',pink:'#eb94aa',rose:'#eb94aa',orange:'#f2a168'};
const icons = { back:'m14 5-7 7 7 7', next:'m10 5 7 7-7 7', plus:'M5 12h14M12 5v14', minus:'M5 12h14', fit:'M3 5v14m18-14v14M5 12h14m-4-4 4 4-4 4m-6-8-4 4 4 4', find:'M20 20l-4.5-4.5M17 10.5A6.5 6.5 0 1 1 4 10.5a6.5 6.5 0 0 1 13 0', x:'m6 6 12 12M18 6 6 18' };
function el(tag,cls,txt) {const e=document.createElement(tag); if(cls)e.className=cls; if(txt!=null)e.textContent=txt; return e;}
function button(label,icon,fn) {
  const b=el('button','pd-r-button'); b.type='button'; b.title=label; b.setAttribute('aria-label',label);
  const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path');
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true'); path.setAttribute('d',icons[icon]); svg.append(path); b.append(svg); b.addEventListener('click',fn); return b;
}
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n)), delay=(ms=0)=>new Promise(r=>setTimeout(r,ms)), err=e=>String(e?.message||e||'未知错误');
const norm=v=>String(v??'').toLocaleLowerCase().replace(/\s+/g,' ').trim();
const sheetFor=n=>(n?.nodeType===1?n:n?.parentElement)?.closest('.pd-r-sheet');
function pageText(items){const out=[];for(const i of items)if(typeof i.str==='string')out.push(i.str,i.hasEOL?'\n':' ');return out.join('').replace(/[^\S\n]+/g,' ').replace(/ *\n */g,'\n').trim();}
function rect(x1,y1,x2,y2,b){
  const x=clamp((Math.min(x1,x2)-b.left)/b.width,0,1), y=clamp((Math.min(y1,y2)-b.top)/b.height,0,1);
  return {x,y,w:clamp((Math.max(x1,x2)-b.left)/b.width,0,1)-x,h:clamp((Math.max(y1,y2)-b.top)/b.height,0,1)-y};
}
function showRect(n,r){for(const [p,k] of [['left','x'],['top','y'],['width','w'],['height','h']])n.style[p]=r[k]*100+'%';}
function figureCaptions(text,sheet,items=[]){
  const page=sheet.getBoundingClientRect(),lines=[];
  // PDF.js may expose a caption as several spans (for example `Figure` and
  // `2:` in separate text items) or as one span that wraps at the column
  // edge. Group by baseline and column, then retain the caption's actual
  // bounding box so vector matching can run even when no span alone matches.
  for(const span of text.querySelectorAll('span[role=presentation]')){
    const value=span.textContent?.trim(),b=span.getBoundingClientRect();
    if(!value||b.width<1||b.height<1)continue;
    let line=lines.find(q=>Math.abs(q.top-b.top)<Math.max(3,b.height*.35)&&
      b.left<=q.right+Math.max(18,b.height*2)&&Math.abs(q.column-(b.left-page.left)/page.width)<.08);
    if(!line){line={text:value,left:b.left,right:b.right,top:b.top,bottom:b.bottom,column:(b.left-page.left)/page.width};lines.push(line);}
    else {line.text+=(b.left>line.right?' ':'')+value;line.left=Math.min(line.left,b.left);line.right=Math.max(line.right,b.right);line.top=Math.min(line.top,b.top);line.bottom=Math.max(line.bottom,b.bottom);}
  }
  // If a line starts with a split label, append immediately following spans
  // on the same baseline before applying captionKind. This also handles
  // `Figure` + `3:` where PDF.js returns two text items.
  const sorted=lines.sort((a,b)=>a.top-b.top||a.left-b.left);
  for(let i=0;i<sorted.length;i++){
    if(captionKind(sorted[i].text)||!/^\s*(fig(?:ure)?\.?|table|图|表)\s*$/i.test(sorted[i].text))continue;
    const next=sorted[i+1];if(next&&Math.abs(next.top-sorted[i].top)<Math.max(3,(next.bottom-next.top)*.35)&&next.left<=sorted[i].right+24){
      sorted[i].text+=' '+next.text;sorted[i].right=Math.max(sorted[i].right,next.right);sorted[i].bottom=Math.max(sorted[i].bottom,next.bottom);
    }
  }
  return sorted.flatMap(line=>{
    const kind=captionKind(line.text);if(!kind)return [];
    return [{...rect(line.left,line.top,line.right,line.bottom,page),kind}];
  }).slice(0,72);
}
function rectList(raw,sheet){
  const b=sheet.getBoundingClientRect(); if(!b.width||!b.height)return [];
  const boxes=raw.filter(r=>r.width>.4&&r.height>.4&&r.right>b.left&&r.left<b.right&&r.bottom>b.top&&r.top<b.bottom);
  boxes.sort((a,c)=>Math.abs(a.top-c.top)<1?a.left-c.left:a.top-c.top); const lines=[];
  for(const r of boxes){const p=lines.at(-1),t=Math.max(1.1,r.height*.15);
    if(p&&Math.abs(p.top-r.top)<t&&Math.abs(p.bottom-r.bottom)<t&&r.left<=p.right+Math.min(4,r.height*.35)&&r.right>=p.left-1){
      p.left=Math.min(p.left,r.left);p.right=Math.max(p.right,r.right);p.top=Math.min(p.top,r.top);p.bottom=Math.max(p.bottom,r.bottom);
    }else lines.push({left:r.left,right:r.right,top:r.top,bottom:r.bottom});
  }
  return lines.map(r=>rect(r.left,r.top,r.right,r.bottom,b)).filter(r=>r.w>0&&r.h>0);
}
export class PdfReader {
  constructor(host,hooks={}){
    this.host=host;this.hooks=hooks;this.zoom='fit';this.current=null;this.num=0;this.annotations=[];this.selected=null;this.areaMode=false;this.areaPurpose='note';this.gesture=this.pendingClick=null;
    this.root=el('div','pd-reader'); this.bar=el('div','pd-r-bar');this.bar.setAttribute('role','toolbar');this.bar.setAttribute('aria-label','PDF 阅读工具');
    this.prev=button('上一页','back',()=>this.goToPage(this.num-1));this.next=button('下一页','next',()=>this.goToPage(this.num+1));
    this.pageBox=el('input','pd-r-page-number');this.pageBox.type='text';this.pageBox.inputMode='numeric';this.pageBox.autocomplete='off';this.pageBox.setAttribute('aria-label','跳转到页码');this.pageBox.title='输入页码，回车跳转';
    this.pageBox.addEventListener('focus',()=>this.pageBox.select());
    const commit=()=>{const n=Number(this.pageBox.value.trim());if(Number.isInteger(n)&&n>=1)this.goToPage(n);this._controls();};
    this.pageBox.addEventListener('change',commit);this.pageBox.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();commit();this.scroller.focus({preventScroll:true});}});
    this.total=el('span','pd-r-total','/ —');const pg=el('div','pd-r-group');pg.append(this.prev,this.pageBox,this.total,this.next);
    this.less=button('缩小','minus',()=>this._stepZoom(-1));this.more=button('放大','plus',()=>this._stepZoom(1));this.fit=button('适合页宽','fit',()=>this.setZoom('fit'));
    this.zoomLabel=el('output','pd-r-zoom','适宽');this.zoomLabel.setAttribute('aria-label','缩放比例');const zg=el('div','pd-r-group');zg.append(this.less,this.zoomLabel,this.more,this.fit);
    this.searchToggle=button('查找文内文字（Ctrl+F）','find',()=>this._showFind(this.findBar.hidden));
    this.figureSelect=el('button','pd-r-button pd-r-figure-select','框图提问');this.figureSelect.type='button';this.figureSelect.title='框图提问';this.figureSelect.setAttribute('aria-label','框图提问');this.figureSelect.setAttribute('aria-pressed','false');
    this.figureSelect.addEventListener('click',()=>this.setAreaMode(!this.areaMode||this.areaPurpose!=='figure','figure'));
    this.formulaStatus=el('span','pd-r-formula-status','定位公式中…');this.formulaStatus.hidden=true;
    this.formulaRetry=el('button','pd-r-button pd-r-formula-retry','重试公式检测');this.formulaRetry.type='button';this.formulaRetry.hidden=true;
    this.formulaRetry.onclick=()=>{const s=this.current;if(s){s.formulaError=false;void this._scanFormulas(s);}};
    this.bar.append(pg,el('span','pd-r-sep'),zg,el('span','pd-r-spacer'),this.formulaStatus,this.formulaRetry,this.searchToggle,this.figureSelect);
    this.findBar=el('form','pd-r-find');this.findBar.hidden=true;
    this.findInput=el('input','pd-r-find-input');this.findInput.type='search';this.findInput.autocomplete='off';this.findInput.placeholder='搜索整篇论文…';this.findInput.setAttribute('aria-label','文内搜索');
    this.findCount=el('output','pd-r-find-count');this.findCount.setAttribute('aria-live','polite');
    this.findBar.append(this.findInput,this.findCount,button('上一个匹配页','back',()=>this._findStep(-1)),button('下一个匹配页','next',()=>this._findStep(1)),button('关闭查找','x',()=>this._showFind(false)));
    this.findBar.addEventListener('submit',e=>{e.preventDefault();this._findStep(1);});this.findVersion=0;this.query='';this.hitPages=[];this.hitIndex=-1;
    this.findInput.addEventListener('input',()=>{clearTimeout(this.findTimer);this.findVersion++;this.findTimer=setTimeout(()=>this._search(),200);});
    this.scroller=el('div','pd-r-scroll');this.scroller.tabIndex=0;this.scroller.setAttribute('role','region');this.scroller.setAttribute('aria-label','PDF 原文，连续翻页');
    this.sheets=el('div','pd-r-sheets');this.empty=el('div','pd-r-empty','打开一篇 PDF，开始阅读。');this.scroller.append(this.sheets,this.empty);
    this.root.append(this.bar,this.findBar,this.scroller);host.replaceChildren(this.root);
    this.scroller.addEventListener('scroll',()=>this._schedule(),{passive:true});
    this.scroller.addEventListener('pointerleave',()=>this._hover(null));
    for(const [name,fn] of [['pointerdown','_press'],['pointermove','_move'],['pointerup','_release']])this.scroller.addEventListener(name,e=>this[fn](e));
    this.scroller.addEventListener('pointercancel',()=>{this.gesture=this.pendingClick=null;this._drawDraft();});
    this.docUp=e=>{if(!this.root.contains(e.target)&&this.pendingClick){this.pendingClick=null;setTimeout(()=>this._readSelection(),0);}}; document.addEventListener('pointerup',this.docUp);
    this.root.addEventListener('keyup',e=>{if(e.shiftKey&&e.key.startsWith('Arrow'))this._readSelection();});this.root.addEventListener('keydown',e=>this._key(e));
    this.oldWidth=0;this.observer=new ResizeObserver(()=>{const w=this.scroller.clientWidth;if(w&&this.current?.doc&&this.oldWidth!==w&&this.zoom==='fit')this._resizePages();else this._schedule();this.oldWidth=w;});
    this.observer.observe(this.scroller);this._controls();
  }
  get page(){return this.num;}
  get pageCount(){return this.current?.doc?.numPages||0;}
  _status(m){this.hooks.onStatus?.(m);}
  _controls(){
    const n=this.num,c=this.pageCount;this.prev.disabled=n<=1;this.next.disabled=!c||n>=c;this.pageBox.disabled=!c;
    this.fit.disabled=this.less.disabled=this.more.disabled=this.searchToggle.disabled=this.figureSelect.disabled=!c;this.pageBox.value=n?String(n):'—';this.total.textContent='/ '+(c||'—');
    this.zoomLabel.textContent=this.zoom==='fit'?'适宽':Math.round(this.zoom*100)+'%';this.fit.setAttribute('aria-pressed',String(this.zoom==='fit'));this.figureSelect.setAttribute('aria-pressed',String(this.areaMode&&this.areaPurpose==='figure'));
  }
  _key(e){
    if((e.ctrlKey||e.metaKey)&&!e.altKey&&e.key.toLowerCase()==='f'&&this.pageCount){e.preventDefault();this._showFind(true);return;}
    if(e.key==='Escape'){if(!this.findBar.hidden)this._showFind(false);else if(this.areaMode)this.setAreaMode(false);else this.clearSelection();return;}
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.target.closest('button,input,textarea,select,[contenteditable=true]'))return;
    const target={ArrowLeft:this.num-1,ArrowRight:this.num+1,Home:1,End:this.pageCount}[e.key];if(target!=null){e.preventDefault();this.goToPage(target);}
  }
  async open({id,url,page=1,annotations=[],indexedPages=[]}){
    this.close();
    const s=this.current={id,slots:[],wanted:[],mounted:new Set(),plain:new Map(),loadingText:new Map(),running:0,indexed:new Set(indexedPages),doc:null};
    this.annotations=Array.isArray(annotations)?annotations:[];this.empty.hidden=false;this.empty.textContent='正在打开 PDF…';
    try {
      s.loader=loadPdf(url);
      s.loader.onPassword=(unlock,reason)=>this._askPassword(s,unlock,reason);
      const doc=await s.loader.promise;if(this.current!==s)return;s.doc=doc;
      const initial=clamp(Math.floor(Number(page))||1,1,doc.numPages),p=await doc.getPage(initial);
      if(this.current!==s)return;
      const base=p.getViewport({scale:1}),f=document.createDocumentFragment();
      for(let n=1;n<=doc.numPages;n++){
        const sheet=el('section','pd-r-sheet');sheet.dataset.page=String(n);sheet.setAttribute('aria-label','PDF 第 '+n+' 页');
        const ph=el('span','pd-r-placeholder','第 '+n+' 页');sheet.append(ph);f.append(sheet);
        const slot={n,sheet,ph,bw:base.width,bh:base.height,ver:0,state:'blank'};s.slots.push(slot);this._size(slot);
      }
      this.empty.hidden=true;this.sheets.replaceChildren(f);
      this.goToPage(initial);this._sync(s);if(s.slots[initial-1].pending)await s.slots[initial-1].pending;
      if(this.current!==s)return;void this._index(s,initial);return doc.numPages;
    }catch(e){
      if(this.current!==s)return;this.close();this.empty.textContent='无法打开 PDF：'+err(e);this._status(this.empty.textContent);throw e;
    }
  }
  async readTitle(filename) {
    const s=this.current;
    if (!s?.doc) return '';
    const candidate=await titleFromPdf(s.doc, filename);
    return s===this.current ? candidate : '';
  }
  _askPassword(s,unlock,reason){
    if(this.current!==s)return;this._dropPassword();
    const shade=el('div','pd-r-password'),form=el('form','pd-r-password-card');
    form.setAttribute('role','dialog');form.setAttribute('aria-modal','true');form.setAttribute('aria-label','解锁 PDF');
    const title=el('strong','',reason===PasswordResponses.INCORRECT_PASSWORD?'密码不正确，请重试':'这篇 PDF 需要密码');
    const desc=el('span','','密码仅用于本次在浏览器内解锁，不会保存在文献库。'),field=el('input');field.type='password';field.autocomplete='off';field.placeholder='PDF 打开密码';field.setAttribute('aria-label','PDF 打开密码');
    const actions=el('div'),cancel=el('button','','取消'),submit=el('button','','解锁');cancel.type='button';submit.type='submit';actions.append(cancel,submit);
    cancel.addEventListener('click',()=>{this._dropPassword();unlock(new Error('已取消输入 PDF 密码'));});
    form.addEventListener('submit',e=>{e.preventDefault();const v=field.value;this._dropPassword();unlock(v);});
    form.append(title,desc,field,actions);shade.append(form);this.root.append(shade);this.password=shade;field.focus();
  }
  _dropPassword(){this.password?.remove();this.password=null;}
  close(){
    const s=this.current;this.current=null;this._dropPassword();cancelAnimationFrame(this.raf);this.raf=null;
    clearTimeout(this.findTimer);this.findVersion++;this.query='';this.hitPages=[];this.hitIndex=-1;this.findBar.hidden=true;this.findInput.value='';this.searchToggle.setAttribute('aria-expanded','false');
    this.formulaStatus.hidden=this.formulaRetry.hidden=true;
    if(s){s.formulaRender?.cancel();s.detector?.close();for(const slot of s.mounted)this._dispose(slot);if(s.loader)s.loader.destroy().catch(()=>{});}
    this.clearSelection();this.setAreaMode(false);this.num=0;this.zoom='fit';this.annotations=[];this.sheets.replaceChildren();this.empty.hidden=false;this.empty.textContent='打开一篇 PDF，开始阅读。';
    this.scroller.scrollTo(0,0);this._controls();
  }
  destroy(){this.close();this.observer.disconnect();document.removeEventListener('pointerup',this.docUp);this.root.remove();}
  _size(slot){
    const avail=Math.max(40,this.scroller.clientWidth-GUTTER*2);
    const scale=this.zoom==='fit'?avail/slot.bw:this.zoom*CSS_UNITS;slot.scale=Math.min(scale,48_000/Math.max(slot.bh,slot.bw));
    slot.sheet.style.width=Math.max(1,slot.bw*slot.scale)+'px';slot.sheet.style.height=Math.max(1,slot.bh*slot.scale)+'px';
  }
  _at(y,slots=this.current?.slots){
    if(!slots?.length)return null;let a=0,b=slots.length-1;
    while(a<b){const m=(a+b+1)>>1;if(slots[m].sheet.offsetTop<=y)a=m;else b=m-1;}return slots[a];
  }
  _anchor(){const y=this.scroller.scrollTop,s=this._at(y+2);return s?{n:s.n,frac:(y-s.sheet.offsetTop)/Math.max(1,s.sheet.offsetHeight)}:null;}
  _restore(a){const s=a&&this.current?.slots[a.n-1];if(s)this.scroller.scrollTop=s.sheet.offsetTop+s.sheet.offsetHeight*a.frac;}
  _resizePages(){
    const s=this.current;if(!s?.slots.length)return;
    const a=this._anchor();for(const slot of s.mounted)this._dispose(slot);s.mounted.clear();for(const slot of s.slots)this._size(slot);this._restore(a);this._schedule();
  }
  _stepZoom(d){
    const s=this.current?.slots[this.num-1];if(!s)return;const val=this.zoom==='fit'?s.scale/CSS_UNITS:this.zoom;
    const stops=[.25,.35,.5,.67,.8,1,1.15,1.33,1.5,1.75,2,2.5,3,4];this.setZoom(d>0?(stops.find(v=>v>val+.006)||4):(stops.findLast(v=>v<val-.006)||.25));
  }
  setZoom(factor){
    const v=factor==='fit'?'fit':clamp(Number(factor),.25,4);if((v!=='fit'&&!Number.isFinite(v))||v===this.zoom)return;this.zoom=v;this._controls();this._resizePages();
  }
  _page(n){if(this.num===n)return;this.num=n;this._controls();this.hooks.onPage?.(n,this.pageCount);}
  goToPage(n){
    const s=this.current;if(!s?.slots.length||!Number.isFinite(Number(n)))return;n=clamp(Math.trunc(Number(n)),1,this.pageCount);
    this._page(n);this.scroller.scrollTop=Math.max(0,s.slots[n-1].sheet.offsetTop-GUTTER);this._schedule();
  }
  goToAnnotation(a){
    if(!a)return;this.goToPage(a.page);const s=this.current?.slots[a.page-1],r=a.rects?.[0];if(!s||!r)return;
    this.scroller.scrollTop=Math.max(0,s.sheet.offsetTop+r.y*s.sheet.offsetHeight-this.scroller.clientHeight*.28);
    const x=s.sheet.offsetLeft+(r.x+r.w/2)*s.sheet.offsetWidth;if(x<this.scroller.scrollLeft||x>this.scroller.scrollLeft+this.scroller.clientWidth)this.scroller.scrollLeft=x-this.scroller.clientWidth/2;this._schedule();
  }
  _schedule(){if(this.raf||!this.current?.slots.length)return;this.raf=requestAnimationFrame(()=>{this.raf=null;this._sync(this.current);});}
  _sync(s){
    if(!s?.slots.length||s!==this.current||!this.scroller.clientHeight)return;
    const y=this.scroller.scrollTop,h=this.scroller.clientHeight,first=this._at(y+2,s.slots).n,last=this._at(y+h-2,s.slots).n;
    let best=first,area=-1;
    for(let n=first;n<=last;n++){const d=s.slots[n-1].sheet,v=Math.max(0,Math.min(y+h,d.offsetTop+d.offsetHeight)-Math.max(y,d.offsetTop));if(v>area||(v===area&&n===this.num)){best=n;area=v;}}
    this._page(best);const wanted=[];for(let n=Math.max(1,first-1);n<=Math.min(this.pageCount,last+1);n++)wanted.push(s.slots[n-1]);
    wanted.sort((a,b)=>Number(b.n===best)-Number(a.n===best)||Number(b.n>=first&&b.n<=last)-Number(a.n>=first&&a.n<=last)||Math.abs(a.n-best)-Math.abs(b.n-best));
    const keep=new Set(wanted);for(const slot of s.mounted)if(!keep.has(slot)){this._dispose(slot);s.mounted.delete(slot);}
    s.wanted=wanted;this._pump(s);void this._scanFormulas(s);
  }
  _dispose(slot){
    slot.ver++;slot.rtask?.cancel();slot.textTask?.cancel();slot.rtask=slot.textTask=null;
    if(this.hoverButton?.parentElement===slot.figures)this._hover(null);
    slot.canvas=slot.text=slot.marks=slot.draft=slot.search=slot.figures=null;slot.figureRects=[];slot.figureKinds=[];slot.state='blank';
    slot.sheet.replaceChildren(slot.ph);slot.ph.textContent='第 '+slot.n+' 页';slot.sheet.removeAttribute('data-ready');
    delete slot.sheet.dataset.formulas;
  }
  _pump(s){
    if(this.current!==s)return;
    for(const slot of s.wanted){
      if(s.running>=2)return;if(slot.state!=='blank')continue;
      slot.state='loading';s.mounted.add(slot);s.running++;const ver=++slot.ver;
      slot.pending=this._paint(s,slot,ver).catch(e=>{
        if(this.current!==s||slot.ver!==ver)return;slot.state='failed';slot.sheet.replaceChildren(slot.ph);slot.ph.textContent='第 '+slot.n+' 页绘制失败：'+err(e);this._status(slot.ph.textContent);
      }).finally(()=>{s.running--;if(this.current===s)this._pump(s);});
    }
  }
  async _paint(s,slot,ver){
    const live=()=>this.current===s&&slot.ver===ver,p=await s.doc.getPage(slot.n);if(!live())return;
    const base=p.getViewport({scale:1});
    if(Math.abs(slot.bw-base.width)>.01||Math.abs(slot.bh-base.height)>.01){const a=this._anchor();slot.bw=base.width;slot.bh=base.height;this._size(slot);this._restore(a);this._schedule();}
    const v=p.getViewport({scale:slot.scale}),dpr=Math.min(window.devicePixelRatio||1,2.5,Math.sqrt(MAX_PIXELS/(v.width*v.height)),12288/Math.max(v.width,v.height));
    const canvas=slot.canvas=el('canvas','pd-r-canvas');canvas.setAttribute('aria-hidden','true');canvas.width=Math.max(1,Math.floor(v.width*dpr));canvas.height=Math.max(1,Math.floor(v.height*dpr));
    const text=slot.text=el('div','pd-r-text textLayer');text.style.setProperty('--total-scale-factor',String(v.scale*(p.userUnit||1)));
    slot.marks=el('div','pd-r-marks');slot.search=el('div','pd-r-search-marks');slot.draft=el('div','pd-r-draft');
    // Buttons supply keyboard focus; pointer hit-testing does not cover the
    // selectable text layer with a transparent click interceptor.
    slot.figures=el('div','pd-r-figures');
    slot.sheet.replaceChildren(canvas,slot.marks,slot.search,text,slot.draft,slot.figures);this._marks(slot);this._drawDraft(slot);
    // Geometry is only needed on the first render of a page. We still fetch
    // text on that visit even when the page has no numbered caption: vector
    // plots and tables without a reliable text label can use conservative
    // caption-free detection in vectorRects.
    const cached=slot.figureCache,content=!cached?await p.getTextContent().catch(()=>null):null;if(!live())return;
    if(content&&!s.plain.has(slot.n))s.plain.set(slot.n,pageText(content.items));
    const hasCaptionHint=!!content?.items.some(i=>captionKind(i.str)||/^\s*(fig(?:ure)?\.?|table|图|表)\s*$/i.test(i.str||''));
    const task=slot.rtask=p.render({canvasContext:canvas.getContext('2d',{alpha:false}),viewport:v,transform:[canvas.width/v.width,0,0,canvas.height/v.height,0,0],background:'#ffffff',recordImages:!cached,recordOperations:!cached});
    await task.promise;if(!live())return;slot.rtask=null;slot.sheet.dataset.ready='canvas';
    // Cached chart bounds are page-relative and include both raster and vector figures.
    let figures=cached||imageRects(p.imageCoordinates);
    this._figures(slot,pageTargets(figures,slot.formulas));
    try {
      const t=slot.textTask=new TextLayer({textContentSource:content||p.streamTextContent(),container:text,viewport:v});
      await t.render();if(!live())return;slot.textTask=null;this._drawSearch(slot);
      if(!cached&&p.recordedBBoxes){try{
          const caps=figureCaptions(text,slot.sheet,content?.items);
          const list=await p.getOperatorList();if(!live())return;
          const vectors=vectorRects(p.recordedBBoxes,list,caps,OPS);
          if(vectors.length||(!hasCaptionHint&&figures.length===0))figures=figureTargets(figures,vectors);
      }catch{/* unsupported operator metadata: manual 框图提问 remains available */}}
    }catch(e){if(!live())return;text.replaceChildren();this._status('第 '+slot.n+' 页文字层不可用；仍可阅读原页和框选批注。');}
    if(!live())return;
    slot.figureCache=figures;
    this._figures(slot,pageTargets(figures,slot.formulas));
    slot.sheet.dataset.ready='true';slot.state='ready';
    if(slot.formulas)slot.sheet.dataset.formulas='ready';
    void this._scanFormulas(s);
  }
  async _scanFormulas(s) {
    if (this.current !== s) return;
    this.formulaStatus.hidden = !!s.formulaError || !!s.slots[this.num-1]?.formulas;
    this.formulaRetry.hidden = !s.formulaError;
    if (s.formulaBusy || s.formulaError) return;
    const slot = s.wanted.find(page => !page.formulas && page.state !== 'failed');
    if (slot?.state !== 'ready') return;
    s.formulaBusy = true;
    try {
      // A fixed-size PDF render makes small scripts independent of display zoom
      // and device pixel ratio. Only one extra page canvas is live at a time.
      const page = await s.doc.getPage(slot.n);
      if (this.current !== s) return;
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(1152 / base.width, 2304 / base.height) });
      const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const task = s.formulaRender = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }),
        viewport, transform: [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0], background: '#fff' });
      await task.promise;
      s.formulaRender = null;
      if (this.current !== s) return;
      s.detector ??= new FormulaDetector();
      slot.formulas = await s.detector.detect(canvas.transferToImageBitmap());
      if (this.current === s && slot.state === 'ready') {
        this._figures(slot, pageTargets(slot.figureCache, slot.formulas));
        slot.sheet.dataset.formulas = 'ready';
      }
    } catch (e) {
      if (this.current === s) {
        s.detector?.close();s.detector = null;s.formulaError = true;
        this._status('公式检测暂不可用，可手动框选或重试。' + err(e));
      }
    } finally {
      s.formulaBusy = false;s.formulaRender = null;
      if (this.current === s) void this._scanFormulas(s);
    }
  }
  _figures(slot, targets){
    if(!slot?.figures)return;
    if(this.hoverButton?.parentElement===slot.figures)this._hover(null);
    const focusIndex=Array.prototype.indexOf.call(slot.figures.children,document.activeElement);
    slot.figures.replaceChildren();
    slot.figureRects=targets.map(v=>v.rect);slot.figureKinds=targets.map(v=>v.kind);
    for(const [index,r] of slot.figureRects.entries()){
      const kind=slot.figureKinds[index],label=kind==='formula'?'公式':'图像';
      const b=el('button','pd-r-figure'); b.type='button';b.dataset.kind=kind;b.dataset.hint=kind==='formula'?'点公式预览':'点图提问'; b.setAttribute('aria-label','准备分析第 '+slot.n+' 页'+label+' '+(index+1));
      showRect(b,r); b.addEventListener('click',e=>{if(!e.detail&&!this.areaMode&&slot.figures?.contains(b))this._activateFigure(slot,index);});slot.figures.append(b);
    }
    if(focusIndex>=0)slot.figures.children[focusIndex]?.focus({preventScroll:true});
  }
  // An offscreen/partially drawn canvas cannot supply a faithful crop.
  captureFigure(selection){
    const page=Number(selection?.page), rect=selection?.rects?.[0], slot=this.current?.slots?.[page-1];
    if(!slot?.canvas||!slot.sheet.dataset.ready||!rect)return null;
    return cropCanvas(slot.canvas,rect);
  }
  async getPageText(n){
    const s=this.current;n=Number(n);if(!s?.doc||!Number.isInteger(n)||n<1||n>s.doc.numPages)return '';
    if(s.plain.has(n))return s.plain.get(n);if(s.loadingText.has(n))return s.loadingText.get(n);
    const task=(async()=>{const p=await s.doc.getPage(n),v=pageText((await p.getTextContent()).items);if(this.current===s)s.plain.set(n,v);return v;})().finally(()=>s.loadingText.delete(n));
    s.loadingText.set(n,task);return task;
  }
  async _index(s,first){
    if(!this.hooks.onIndexed)return;
    const queue=[first,...s.slots.map(p=>p.n).filter(n=>n!==first)].filter(n=>!s.indexed.has(n));
    let batch=[],size=0,failures=0;
    const progress=phase=>{if(this.current===s)this.hooks.onIndexProgress?.({phase,indexed:s.indexed.size,total:s.doc.numPages});};
    const flush=async()=>{if(!batch.length||this.current!==s)return;const rows=batch;batch=[];size=0;await this.hooks.onIndexed(rows,s.id);for(const r of rows)s.indexed.add(r.page);progress('indexing');};
    progress('indexing');
    try{
      for(let i=0;i<queue.length&&this.current===s;i++){
        const n=queue[i];let value;try{value=await this.getPageText(n);}catch{failures++;continue;}if(this.current!==s)return;
        batch.push({page:n,text:value});size+=value.length;if(i===0||batch.length>=8||size>=120_000)await flush();if(i%3===0)await delay(8);
      }
      await flush();progress(failures?'partial':'ready');if(failures&&this.current===s)this._status(failures+' 页文字提取失败，可正常阅读原页。');
    }catch(e){progress('failed');if(this.current===s)this._status('无法保存全文索引；再次打开会重试：'+err(e));}
  }
  setAnnotations(list){this.annotations=Array.isArray(list)?list:[];if(this.current)for(const s of this.current.mounted)this._marks(s);}
  _marks(slot){
    if(!slot?.marks)return;const f=document.createDocumentFragment();
    for(const a of this.annotations){
      if(Number(a.page)!==slot.n)continue;
      const color=colors[a.color]||(/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(a.color||'')?a.color:colors.yellow);
      for(const [i,r] of (a.rects||[]).entries()){
        if(!(r.w>0&&r.h>0))continue;const region=a.kind==='area'||a.type==='area'||!a.quote;
        const m=el(i?'span':'button','pd-r-mark'+(region?' pd-r-region':''));m.style.setProperty('--mark',color);showRect(m,r);
        if(!i){m.type='button';m.setAttribute('aria-label','查看第 '+slot.n+' 页批注：'+String(a.note||a.quote||'框选'));m.addEventListener('click',()=>this.hooks.onAnnotationClick?.(a));}
        m.dataset.annotationId=a.id||'';f.append(m);
      }
    }
    slot.marks.replaceChildren(f);
  }
  setAreaMode(on,purpose='note'){
    this.areaMode=!!on;this.areaPurpose=this.areaMode?(purpose==='figure'?'figure':'note'):'note';
    this.root.classList.toggle('pd-r-area-mode',this.areaMode);this._hover(null);
    this.figureSelect?.setAttribute('aria-pressed',String(this.areaMode&&this.areaPurpose==='figure'));
    this.hooks.onAreaMode?.(this.areaMode?this.areaPurpose:null);
    if(this.areaMode&&this.areaPurpose==='figure')this._status('拖出要提问的图表范围，松开后预览。按 Esc 取消。');
    this.gesture=this.pendingClick=null;this._drawDraft();
  }
  clearSelection(){
    const sel=window.getSelection();if(sel&&this.root.contains(sel.anchorNode))sel.removeAllRanges();
    const change=this.selected!=null;this.selected=null;this.gesture=this.pendingClick=null;this._drawDraft();if(change)this.hooks.onSelection?.(null);
  }
  _select(v){this.selected=v;this._drawDraft();this.hooks.onSelection?.(v);}
  _drawDraft(only){
    const slots=only?[only]:this.current?.mounted||[];
    const sel=this.gesture?.rect?{page:this.gesture.slot.n,rects:[this.gesture.rect],kind:'area'}:this.selected;
    for(const s of slots){if(!s.draft)continue;s.draft.replaceChildren();if(sel?.page!==s.n)continue;
      for(const r of sel.rects){const d=el('span',sel.kind==='area'?'pd-r-draft-area':'pd-r-draft-text');showRect(d,r);s.draft.append(d);}
    }
  }
  _press(e){
    if(e.button!==0||!e.isPrimary)return;const n=sheetFor(e.target),s=this.current?.slots[Number(n?.dataset.page)-1];if(!s||!this.sheets.contains(n))return;
    if(this.areaMode){e.preventDefault();this.clearSelection();this.gesture={pid:e.pointerId,x:e.clientX,y:e.clientY,slot:s,rect:null,purpose:this.areaPurpose};n.setPointerCapture(e.pointerId);}
    else this.pendingClick={x:e.clientX,y:e.clientY,slot:s,ver:s.ver,pid:e.pointerId};
  }
  _hover(b){
    if(b===this.hoverButton)return;
    if(this.hoverButton){this.hoverButton.classList.remove('pd-r-figure-hot');sheetFor(this.hoverButton)?.classList.remove('pd-r-over-figure');}
    this.hoverButton=b;
    if(b){b.classList.add('pd-r-figure-hot');sheetFor(b)?.classList.add('pd-r-over-figure');}
  }
  _figureIndex(slot,x,y){
    const b=slot?.sheet.getBoundingClientRect();if(!b?.width||!b.height)return -1;
    return (slot.figureRects||[]).findLastIndex(r=>pointInImage(r,(x-b.left)/b.width,(y-b.top)/b.height));
  }
  _move(e){
    const g=this.gesture;
    if(g){if(g.pid===e.pointerId){g.rect=rect(g.x,g.y,e.clientX,e.clientY,g.slot.sheet.getBoundingClientRect());this._drawDraft(g.slot);}return;}
    const click=this.pendingClick;if(click?.pid===e.pointerId&&Math.hypot(click.x-e.clientX,click.y-e.clientY)>4)click.dragged=true;
    if(this.areaMode||e.buttons||e.pointerType==='touch'){this._hover(null);return;}
    const slot=this.current?.slots[Number(sheetFor(e.target)?.dataset.page)-1];
    const i=this._figureIndex(slot,e.clientX,e.clientY);this._hover(slot?.figures?.children[i]||null);
  }
  _release(e){
    const g=this.gesture;
    if(g&&g.pid===e.pointerId){
      e.preventDefault();this._move(e);this.gesture=null;if(g.slot.sheet.hasPointerCapture(e.pointerId))g.slot.sheet.releasePointerCapture(e.pointerId);
      if(g.rect&&Math.abs(e.clientX-g.x)>=4&&Math.abs(e.clientY-g.y)>=4){
        if(g.purpose==='figure'){
          const crop=this.captureFigure({page:g.slot.n,rects:[g.rect]});this.setAreaMode(false);
          if(crop)this.hooks.onFigure?.({page:g.slot.n,rect:g.rect,...crop,index:1});
          else this._status('无法读取此图像，请在已加载的 PDF 页面上重试。');
        }else this._select({page:g.slot.n,rects:[g.rect],quote:'',kind:'area'});
      }else this._drawDraft();return;
    }
    const click=this.pendingClick;if(!click||click.pid!==e.pointerId)return;this.pendingClick=null;const session=this.current;
    setTimeout(()=>{
      if(this.current!==session||click.slot.ver!==click.ver||this._readSelection())return;const {slot}=click;if(click.dragged||Math.hypot(click.x-e.clientX,click.y-e.clientY)>4)return;
      this.clearSelection();const b=slot.sheet.getBoundingClientRect(),x=(e.clientX-b.left)/b.width,y=(e.clientY-b.top)/b.height;
      const hit=this.annotations.findLast(a=>Number(a.page)===slot.n&&a.rects?.some(r=>x>=r.x&&x<=r.x+r.w&&y>=r.y&&y<=r.y+r.h));
      if(hit){this.hooks.onAnnotationClick?.(hit);return;}
      const index=this._figureIndex(slot,e.clientX,e.clientY);if(index>=0)this._activateFigure(slot,index);
    },0);
  }
  _activateFigure(slot,index){
    const r=slot?.figureRects?.[index];if(!slot||!r)return;
    const crop=cropCanvas(slot.canvas,r);
    if(!crop){this._status('无法读取此图像，请使用“框图提问”手动框选。');return;}
    this.hooks.onFigure?.({page:slot.n,rect:r,...crop,index:index+1,kind:slot.figureKinds?.[index]||'figure'});
  }
  _readSelection(){
    const sel=window.getSelection();if(!sel?.rangeCount||sel.isCollapsed)return false;
    const range=sel.getRangeAt(0),a=sheetFor(range.startContainer),z=sheetFor(range.endContainer);if(!a||!z||!this.sheets.contains(a)||!this.sheets.contains(z))return false;
    if(a!==z){if(this.selected)this._select(null);this._status('划词批注按页保存，请在同一页内选择文字。');return true;}
    const slot=this.current?.slots[Number(a.dataset.page)-1],quote=sel.toString().trim();
    if(!slot?.text||!quote||!slot.text.contains(range.startContainer)||!slot.text.contains(range.endContainer))return false;
    const walker=document.createTreeWalker(slot.text,NodeFilter.SHOW_TEXT),raw=[];let n;
    // Collect selected text nodes rather than including a containing DIV's box.
    while((n=walker.nextNode())){if(!range.intersectsNode(n)||!n.length)continue;
      const part=document.createRange();part.setStart(n,n===range.startContainer?range.startOffset:0);part.setEnd(n,n===range.endContainer?range.endOffset:n.length);
      if(!part.collapsed)raw.push(...part.getClientRects());
    }
    const rects=rectList(raw,a);if(!rects.length)return false;
    if(rects.length>200||quote.length>10000){if(this.selected)this._select(null);this._status('选区超过单条批注容量，请缩小为一个段落后重试。');return true;}
    this._select({page:slot.n,quote,rects,kind:'text'});return true;
  }
  _showFind(open){
    this.findBar.hidden=!open;this.searchToggle.setAttribute('aria-expanded',String(open));
    if(open){this.findInput.focus();this.findInput.select();}else{this.findVersion++;clearTimeout(this.findTimer);this.query='';this.findInput.value='';this.hitPages=[];this.hitIndex=-1;this.findCount.textContent='';this.scroller.focus({preventScroll:true});}
    for(const s of this.current?.mounted||[])this._drawSearch(s);this._schedule();
  }
  async _search(){
    const q=norm(this.findInput.value),s=this.current,version=++this.findVersion;this.query=q;this.hitPages=[];this.hitIndex=-1;this.searchPending=true;
    for(const slot of s?.mounted||[])this._drawSearch(slot);
    if(!s?.doc||!q){this.searchPending=false;this.findCount.textContent='';return;}this.findCount.textContent='查找中…';
    for(const slot of s.slots){if(this.current!==s||this.findVersion!==version)return;
      let t;try{t=await this.getPageText(slot.n);}catch{continue;}if(this.current!==s||this.findVersion!==version)return;
      if(norm(t).includes(q)){this.hitPages.push(slot.n);this._findLabel(true);}if(slot.n%4===0)await delay(2);
    }
    if(this.current!==s||this.findVersion!==version)return;this.searchPending=false;
    if(this.hitIndex===-1&&this.hitPages.length){const near=this.hitPages.findIndex(n=>n>=this.num);this.hitIndex=near<0?0:near;this.goToPage(this.hitPages[this.hitIndex]);}this._findLabel(false);
  }
  _findLabel(pending){this.findCount.textContent=this.hitPages.length?((this.hitIndex>=0?this.hitIndex+1+' / ':'')+this.hitPages.length+' 匹配页'+(pending?'…':'')):(pending?'查找中…':'无匹配页');}
  _findStep(d){
    if(norm(this.findInput.value)!==this.query){clearTimeout(this.findTimer);void this._search();return;}if(!this.hitPages.length)return;
    this.hitIndex=(this.hitIndex+d+this.hitPages.length)%this.hitPages.length;this.goToPage(this.hitPages[this.hitIndex]);this._findLabel(this.searchPending);
  }
  _drawSearch(slot){
    if(!slot.search||!slot.text)return;slot.search.replaceChildren();const q=this.query;if(!q)return;const raw=[];
    for(const span of slot.text.querySelectorAll('span[role=presentation]')){const node=span.firstChild;if(node?.nodeType!==Node.TEXT_NODE)continue;
      const lower=node.textContent.toLocaleLowerCase();let pos=0;
      while((pos=lower.indexOf(q,pos))!==-1&&raw.length<180){
        if(pos+q.length>node.length)break;const r=document.createRange();r.setStart(node,pos);r.setEnd(node,pos+q.length);raw.push(...r.getClientRects());pos+=q.length;
      }
      if(raw.length>=180)break;
    }
    for(const r of rectList(raw,slot.sheet)){const m=el('span');showRect(m,r);slot.search.append(m);}
  }
}
