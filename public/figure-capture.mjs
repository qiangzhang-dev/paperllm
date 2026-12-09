// Local geometry only. All rectangles use fractions of the rendered page.
const MAX_TARGETS=72, MAX_PATHS=12000, MAX_OPERATIONS=240000;
export const MAX_FIGURE_URL=4*1024*1024;
const clamp=n=>Math.max(0,Math.min(1,n)), round=n=>Math.round(n*1e6)/1e6;
function box(x,y,right,bottom) {
  if(![x,y,right,bottom].every(Number.isFinite))return null;
  const l=clamp(x),t=clamp(y),w=clamp(right)-l,h=clamp(bottom)-t;
  if(w<=0||h<=0)return null;
  return {x:round(l),y:round(t),w:round(w),h:round(h)};
}
const nearFull=r=>r.w*r.h>.82||(r.w>=.9&&r.h>=.9);
const same=(a,b)=>['x','y','w','h'].every(k=>Math.abs(a[k]-b[k])<.002);
export function pointInImage(r,x,y) {
  return !!r&&x>=r.x&&x<=r.x+r.w&&y>=r.y&&y<=r.y+r.h;
}
export function imageRects(raw) {
  const out=[];
  // PDF.js records one origin and two adjacent corners. On rotated or
  // sheared images the fourth corner can supply either extreme.
  for(let i=0;i+5<(raw?.length||0)&&out.length<MAX_TARGETS;i+=6) {
    const x=raw[i],y=raw[i+1],x1=raw[i+2],y1=raw[i+3],x2=raw[i+4],y2=raw[i+5];
    const xs=[x,x1,x2,x1+x2-x],ys=[y,y1,y2,y1+y2-y];
    const r=box(Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys));
    // Reject small decorative sprites and complete scanned pages. Draw a
    // manual region on a scan instead of preparing the entire page.
    if(r&&r.w>=.025&&r.h>=.015&&r.w*r.h>=.001&&!nearFull(r)&&!out.some(q=>same(q,r)))out.push(r);
  }
  return out;
}
export function captionKind(text) {
  const m=/^\s*(fig(?:ure)?\.?|table|图|表)\s*(?:[A-Z]?\d+|[IVX]+\b|[一二三四五六七八九十]+)/i.exec(text||'');
  return m?(/^(?:table|表)$/i.test(m[1])?'table':'figure'):null;
}

// Equations in PDFs are often ordinary text glyphs rather than embedded
// images or painted vector paths.  Build a conservative target from the
// rendered text line so the same local-canvas crop/preview flow used by
// figures can prepare a formula without sending anything to the model yet.
// `text` and `sheet` are deliberately DOM-shaped arguments instead of a
// browser-specific dependency, which keeps this detector unit-testable.
export function formulaRects(text,sheet) {
  const page=sheet?.getBoundingClientRect?.();
  if(!page?.width||!page.height||!text?.querySelectorAll)return [];
  const lines=[];
  for(const span of text.querySelectorAll('span[role=presentation]')) {
    const value=String(span.textContent||'').trim(),b=span.getBoundingClientRect?.();
    if(!value||!b?.width||!b.height||b.right<=page.left||b.left>=page.right||b.bottom<=page.top||b.top>=page.bottom)continue;
    // Use the same-baseline grouping as caption detection, but keep the
    // horizontal gap bounded so two prose columns cannot become one formula.
    const line=lines.find(q=>Math.abs(q.top-b.top)<Math.max(3,b.height*.4)&&
      b.left<=q.right+Math.max(16,b.height*2)&&Math.abs(q.column-(b.left-page.left)/page.width)<.1);
    if(!line)lines.push({text:value,left:b.left,right:b.right,top:b.top,bottom:b.bottom,column:(b.left-page.left)/page.width});
    else {line.text+=(b.left>line.right?' ':'')+value;line.left=Math.min(line.left,b.left);line.right=Math.max(line.right,b.right);line.top=Math.min(line.top,b.top);line.bottom=Math.max(line.bottom,b.bottom);}
  }
  const math=/[=<>≤≥≠≈≡∼∝±×÷·⋅∑∏∫√∞∂∇∀∃∈∉⊂⊆⊃⊇∪∩→←↔↦]/u;
  const greek=/[α-ωΑ-Ω]/u;
  const superscript=/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁽⁾ⁱⁿ]/u;
  const shortVariable=/\b[A-Za-z]\b/u, symbolicOperator=/[+\-−*/^_]/u;
  const proseWord=/^(?:the|a|an|this|that|these|those|we|there|it|if|when|for|in|on|and|or|of|to|is|are|was|were|be|been|with|from|as|by|value|result|results|where|which|into|than|then)$/iu;
  const words=s=>s.replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(/\s+/u).filter(Boolean);
  const out=[];
  for(const line of lines) {
    const value=line.text.replace(/\s+/gu,' ').trim();if(!value)continue;
    if(/^\s*(?:fig(?:ure)?\.?|table|图|表)\b/i.test(value))continue;
    const ws=words(value);if(ws.some(w=>w.length>1&&proseWord.test(w)))continue;
    const hasRelation=math.test(value),hasMathGlyph=greek.test(value)||superscript.test(value)||/[\\^_{}]/u.test(value),symbolic=shortVariable.test(value)||symbolicOperator.test(value)||/[()[\]]/.test(value);
    // A relation plus a short symbolic line catches `x = f(y)` and numbered
    // display equations, while the glyph branch catches integral/summation
    // formulas that have no ASCII relation. Long prose with an incidental
    // equality is intentionally ignored.
    if(!((hasRelation&&(hasMathGlyph||symbolic)&&(ws.length<=14)) ||
      (hasMathGlyph&&ws.length<=14) ||
      (!hasRelation&&symbolic&&ws.length<=10&&value.length<=80)))continue;
    const padX=Math.min(page.width*.012,Math.max(3,(line.bottom-line.top)*.45));
    const padY=Math.min(page.height*.008,Math.max(2,(line.bottom-line.top)*.25));
    const left=Math.max(page.left,line.left-padX),top=Math.max(page.top,line.top-padY),right=Math.min(page.right,line.right+padX),bottom=Math.min(page.bottom,line.bottom+padY);
    const r={x:Math.max(0,Math.min(1,(left-page.left)/page.width)),y:Math.max(0,Math.min(1,(top-page.top)/page.height)),w:Math.max(0,Math.min(1,(right-page.left)/page.width)-Math.max(0,Math.min(1,(left-page.left)/page.width))),h:Math.max(0,Math.min(1,(bottom-page.top)/page.height)-Math.max(0,Math.min(1,(top-page.top)/page.height)))};
    if(r.w>=.025&&r.h>=.008&&!out.some(q=>Math.abs(q.x-r.x)<.004&&Math.abs(q.y-r.y)<.004&&Math.abs(q.w-r.w)<.008&&Math.abs(q.h-r.h)<.008))out.push(r);
  }
  return out.slice(0,MAX_TARGETS);
}
// Keep separate charts on mixed raster/vector pages. A near-identical PDF
// border around a raster is the same figure, not another attachment target.
export function figureTargets(images,vectors) {
  const extra=vectors.filter(r=>!images.some(q=>Math.abs(q.x-r.x)<.015&&Math.abs(q.y-r.y)<.015&&Math.abs(q.w-r.w)<.03&&Math.abs(q.h-r.h)<.03));
  return [...images,...extra].slice(0,MAX_TARGETS);
}
function join(a,b) {
  return box(Math.min(a.x,b.x),Math.min(a.y,b.y),Math.max(a.x+a.w,b.x+b.w),Math.max(a.y+a.h,b.y+b.h));
}
// A PDF does not label every vector figure as an object. Combine adjacent
// painted paths, but offer a one-click target only when a numbered figure
// or table caption supports it. Text/scoping/clip/dependency boxes are NOT
// drawn shapes. When geometry is absent or unusually complex, use manual
// selection rather than guessing a chunk of the page from its caption.
export function vectorRects(boxes,list,captions,ops) {
  // `recordOperations` is useful for captioned vector figures, but a PDF may
  // have no extractable caption (or may split it into several text spans).
  // In that case we still inspect a conservative set of connected painted
  // paths.  Keep the old argument order for callers and tests.
  if(!boxes||!list?.fnArray||!ops||!Number.isInteger(boxes.length)||
     list.fnArray.length>MAX_OPERATIONS)return [];
  const paints=new Set([ops.stroke,ops.closeStroke,ops.fill,ops.eoFill,ops.fillStroke,
    ops.eoFillStroke,ops.closeFillStroke,ops.closeEOFillStroke]);
  const isPaint=(op,args)=>op===ops.rawFillPath||
    (op===ops.constructPath&&paints.has(args?.[0]))||paints.has(op);
  const parts=[];let inAnnotation=false;const duplicateKeys=new Set();
  const n=Math.min(boxes.length,list.fnArray.length);
  for(let i=0;i<n;i++) {
    const op=list.fnArray[i];
    if(op===ops.beginAnnotation){inAnnotation=true;continue;}
    if(op===ops.endAnnotation){inAnnotation=false;continue;}
    if(inAnnotation||!isPaint(op,list.argsArray?.[i])||
       (typeof boxes.isEmpty==='function'&&boxes.isEmpty(i)))continue;
    const r=box(boxes.minX(i),boxes.minY(i),boxes.maxX(i),boxes.maxY(i));
    // A full-page path is normally a background, clipping artifact, or scan.
    // Tiny paths are retained when they can form a chart/diagram component.
    if(!r||nearFull(r)||(r.w<.006&&r.h<.006))continue;
    // The same paint can be exposed once as constructPath and once as its
    // stroke/fill operation.  Collapse exact/near duplicate rectangles early.
    const duplicateKey=[Math.round(r.x/.002),Math.round(r.y/.002),Math.round(r.w/.002),Math.round(r.h/.002)].join(',');
    if(duplicateKeys.has(duplicateKey))continue;
    duplicateKeys.add(duplicateKey);
    parts.push({rect:r,op});
    // Do not let malformed operator streams make the reader quadratic.  The
    // spatial grouping below is linear-ish and can safely handle dense plots.
    if(parts.length>=MAX_PATHS)break;
  }
  if(!parts.length)return [];

  // Union nearby paths using a small spatial hash instead of the former
  // all-pairs scan.  This keeps pages with thousands of bars/line segments
  // responsive while preserving the old gap and anti-diagonal rules.
  const count=parts.length,parent=new Int32Array(count);parent.fill(-1);
  const find=i=>{let p=i;while(parent[p]>=0)p=parent[p];while(i!==p){const q=parent[i];parent[i]=p;i=q;}return p;};
  const union=(a,b)=>{a=find(a);b=find(b);if(a===b)return;if(parent[a]>parent[b]){const t=a;a=b;b=t;}parent[a]+=parent[b];parent[b]=a;};
  const cell=.04,grid=new Map(),key=(x,y)=>x+','+y;
  const add=(k,i)=>{let v=grid.get(k);if(v===undefined)grid.set(k,[i]);else v.push(i);};
  for(let i=0;i<count;i++){
    const a=parts[i].rect;
    const x0=Math.floor((a.x-.055)/cell),x1=Math.floor((a.x+a.w+.055)/cell);
    const y0=Math.floor((a.y-.035)/cell),y1=Math.floor((a.y+a.h+.035)/cell);
    // A very long axis can otherwise occupy every cell on a page.  It is
    // allowed to connect nearby paths, but does not need to be indexed over
    // more than the page's bounded 26x26 grid.
    for(let x=Math.max(-2,x0);x<=Math.min(26,x1);x++)for(let y=Math.max(-2,y0);y<=Math.min(26,y1);y++)add(key(x,y),i);
  }
  const seenPairs=new Set(); let pairBudget=Math.min(2_000_000,Math.max(350_000,count*count*3));
  outer: for(const ids of grid.values())for(let ai=0;ai<ids.length;ai++)for(let bi=ai+1;bi<ids.length;bi++){
    if(pairBudget--<=0)break outer;
    const a=ids[ai],b=ids[bi],pair=a<b?a+','+b:b+','+a;if(seenPairs.has(pair))continue;seenPairs.add(pair);
    const ar=parts[a].rect,br=parts[b].rect;
    const dx=Math.max(0,ar.x-br.x-br.w,br.x-ar.x-ar.w),dy=Math.max(0,ar.y-br.y-br.h,br.y-ar.y-ar.h);
    // Prefer components aligned in at least one direction over a diagonal
    // jump into another text column.
    if(dx<=.055&&dy<=.035&&!(dx>.012&&dy>.012))union(a,b);
  }
  const groups=new Map();
  for(let i=0;i<count;i++){
    const root=find(i),r=parts[i].rect,g=groups.get(root);
    if(g){g.rect=join(g.rect,r);g.count++;g.area+=r.w*r.h;g.maxW=Math.max(g.maxW,r.w);g.maxH=Math.max(g.maxH,r.h);g.xBins.add(Math.floor((r.x+r.w/2)/.04));g.yBins.add(Math.floor((r.y+r.h/2)/.04));g.members.push(r);}
    else groups.set(root,{rect:{...r},count:1,area:r.w*r.h,maxW:r.w,maxH:r.h,members:[r],xBins:new Set([Math.floor((r.x+r.w/2)/.04)]),yBins:new Set([Math.floor((r.y+r.h/2)/.04)])});
  }
  const candidates=[];
  for(const g of groups.values()){
    const r=g.rect,area=r.w*r.h,fill=g.area/Math.max(area,1e-6),spread=g.xBins.size>=2&&g.yBins.size>=2;
    if(r.w<.07||r.h<.032||area<.005||nearFull(r))continue;
    // With a caption, retain the permissive historic threshold: a 3-path
    // framework diagram is valid. Without one, require spatial structure so
    // ordinary underlines, glyph outlines, and page rules are not targets.
    if(!captions?.length){
      // Four or more non-trivial painted components spanning a meaningful
      // two-dimensional region are enough for a framework/flow diagram. A
      // one-dimensional run (text underline, axis, rule) remains excluded.
      const broad=g.count>=4&&spread;
      const dense=g.count>=12&&spread&&Math.min(r.w,r.h)>=.045;
      const hasSubstantialPath=g.maxW>=.025||g.maxH>=.025;
      if(!(broad||dense)||(!hasSubstantialPath&&g.count<16)||fill<.0008)continue;
    }
    candidates.push(g);
  }
  if(!candidates.length)return [];
  const out=[];
  const caps=Array.isArray(captions)?captions:[];
  if(!caps.length){
    // Prefer larger, denser components and cap the result so a page full of
    // independent decorations cannot create dozens of transparent buttons.
    candidates.sort((a,b)=>(b.rect.w*b.rect.h-a.rect.w*a.rect.h)||(b.count-a.count));
    for(const g of candidates){if(!out.some(r=>same(r,g.rect)))out.push(g.rect);if(out.length>=MAX_TARGETS)break;}
    return out;
  }
  const horizontalOverlap=(a,b)=>Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x);
  const boundedJoin=rows=>rows.length?rows.reduce((a,b)=>join(a,b)):null;
  function tableRegion(c,members){
    const nearX=m=>horizontalOverlap(c,m)>=-.02;
    const rows=members.filter(nearX);
    const clusters=(items,ascending)=>{
      const sorted=items.slice().sort((a,b)=>ascending?a.y-b.y:b.y-a.y),out=[];
      for(const m of sorted){
        const prev=out.at(-1);
        if(prev){
          const gap=ascending?m.y-(prev.bottom):prev.top-(m.y+m.h);
          if(gap<=.04){prev.rows.push(m);prev.top=Math.min(prev.top,m.y);prev.bottom=Math.max(prev.bottom,m.y+m.h);prev.left=Math.min(prev.left,m.x);prev.right=Math.max(prev.right,m.x+m.w);continue;}
        }
        out.push({rows:[m],top:m.y,bottom:m.y+m.h,left:m.x,right:m.x+m.w});
      }
      return out;
    };
    const variants=[];
    // In the papers tested here table captions are normally below the grid.
    // Use a strict boundary so the first prose line after the caption is not
    // mistaken for the table. Fall back to below-caption tables for layouts
    // that place the title above the grid.
    for(const side of ['above','below']){
      const items=side==='above'?rows.filter(m=>m.y+m.h<=c.y+.006):rows.filter(m=>m.y>=c.y+c.h+.006);
      for(const cluster of clusters(items,side==='above')){
        const edge=side==='above'?c.y-cluster.bottom:cluster.top-(c.y+c.h);
        if(edge<-.04||edge>.18)continue;
        const r=boundedJoin(cluster.rows);if(r)variants.push({r,edge:Math.max(0,edge),size:cluster.rows.length,side});
      }
    }
    const above=variants.filter(v=>v.side==='above').sort((a,b)=>a.edge-b.edge||b.size-a.size);
    const below=variants.filter(v=>v.side==='below').sort((a,b)=>a.edge-b.edge||b.size-a.size);
    return (above[0]||below[0])?.r||null;
  }
  for(const c of caps.slice(0,MAX_TARGETS)) {
    let best=null,score=Infinity;
    for(const g of candidates) {
      const r=g.rect,overlap=horizontalOverlap(c,r);
      if(overlap<Math.min(.025,r.w*.25,c.w*.25))continue;
      const variants=[{r,penalty:c.kind==='table'?.30:0}];
      if(c.kind==='table'){
        // A table title may be above or below the painted grid. Split a
        // component that also contains a neighbouring rule/body object so it
        // cannot swallow the entire page when the title is on the other side.
        const tight=tableRegion(c,g.members);
        if(tight)variants.push({r:tight,penalty:0});
      }
      for(const v of variants){
        const vr=v.r,above=c.y-(vr.y+vr.h),below=vr.y-(c.y+c.h);
        const primary=c.kind==='table'?below:above,other=c.kind==='table'?above:below;
        // Captions generally sit below figures and either above or below
        // tables. Permit modest overlap caused by a PDF's shared text box.
        const d=primary>=-.04&&primary<=.25?Math.max(0,primary)+v.penalty:
          other>=-.04&&other<=.12?.09+Math.max(0,other)+v.penalty:Infinity;
        if(d<score){score=d;best={g,rect:vr};}
      }
    }
    if(!best)continue;
    const region=best.rect;
    // A single horizontal rule is not a useful table preview. Require a
    // minimally two-dimensional crop after the table-specific split.
    if(c.kind==='table'&&(region.w*region.h<.004||region.h<.02))continue;
    if(region&&!out.some(r=>same(r,region)))out.push(region);
  }
  return out;
}

// Crop the original canvas, never a screenshot of the annotation/UI layers.
// Round edges inward: an explicit selection must not gain pixels outside it.
export function cropCanvas(canvas,r) {
  if(!canvas?.width||!canvas.height||!r||![r.x,r.y,r.w,r.h].every(Number.isFinite)||
     r.x<0||r.y<0||r.w<=0||r.h<=0||r.x+r.w>1.00001||r.y+r.h>1.00001||(r.w>=.98&&r.h>=.98))return null;
  const sx=Math.ceil(r.x*canvas.width-1e-8),sy=Math.ceil(r.y*canvas.height-1e-8);
  const sw=Math.min(canvas.width,Math.floor((r.x+r.w)*canvas.width+1e-8))-sx;
  const sh=Math.min(canvas.height,Math.floor((r.y+r.h)*canvas.height+1e-8))-sy;
  if(sw<1||sh<1)return null;
  try{
    const out=document.createElement('canvas'),ctx=out.getContext('2d',{alpha:false});if(!ctx)return null;
    let scale=Math.min(1,2400/Math.max(sw,sh));
    for(let attempt=0;attempt<6;attempt++){
      out.width=Math.max(1,Math.round(sw*scale));out.height=Math.max(1,Math.round(sh*scale));
      ctx.fillStyle='#fff';ctx.fillRect(0,0,out.width,out.height);
      ctx.drawImage(canvas,sx,sy,sw,sh,0,0,out.width,out.height);
      // Prefer lossless labels; use full-resolution JPEG before downsampling.
      for(const [type,quality] of (attempt===0?[['image/png'],['image/jpeg',.92]]:[['image/jpeg',.84]])){
        const dataUrl=out.toDataURL(type,quality);
        if(dataUrl.startsWith('data:'+type+';base64,')&&dataUrl.length<=MAX_FIGURE_URL)return {dataUrl,width:out.width,height:out.height};
      }
      scale*=.72;
    }
  }catch{/* An unavailable, tainted or exhausted canvas is not a text attachment. */}
  return null;
}
