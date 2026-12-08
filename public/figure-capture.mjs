// Local geometry only. All rectangles use fractions of the rendered page.
const MAX_TARGETS=72, MAX_PATHS=800;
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
  if(!boxes||!list?.fnArray||!captions?.length||!ops||!Number.isInteger(boxes.length)||list.fnArray.length>80000)return [];
  const paints=new Set([ops.stroke,ops.closeStroke,ops.fill,ops.eoFill,ops.fillStroke,ops.eoFillStroke,ops.closeFillStroke,ops.closeEOFillStroke]);
  const parts=[];let inAnnotation=false;
  for(let i=0,n=Math.min(boxes.length,list.fnArray.length);i<n;i++) {
    const op=list.fnArray[i];
    if(op===ops.beginAnnotation){inAnnotation=true;continue;}
    if(op===ops.endAnnotation){inAnnotation=false;continue;}
    if(inAnnotation||!(op===ops.rawFillPath||(op===ops.constructPath&&paints.has(list.argsArray?.[i]?.[0])))||boxes.isEmpty(i))continue;
    const r=box(boxes.minX(i),boxes.minY(i),boxes.maxX(i),boxes.maxY(i));
    if(!r||nearFull(r)||(r.w<.013&&r.h<.013))continue;
    parts.push(r);if(parts.length>MAX_PATHS)return [];
  }
  const groups=[];
  // Connected shapes such as bars, branches, axes, and borders belong to
  // one region. Bound the graph by MAX_PATHS so malformed pages stay usable.
  const seen=new Uint8Array(parts.length);
  for(let i=0;i<parts.length;i++) {
    if(seen[i])continue;
    const queue=[i];seen[i]=1;let region=parts[i];
    for(let q=0;q<queue.length;q++) {
      const a=parts[queue[q]];
      for(let k=0;k<parts.length;k++) {
        if(seen[k])continue;const b=parts[k];
        const dx=Math.max(0,a.x-b.x-b.w,b.x-a.x-a.w),dy=Math.max(0,a.y-b.y-b.h,b.y-a.y-a.h);
        // Prefer components aligned in at least one direction over a
        // diagonal jump into the other text column.
        if(dx>.055||dy>.035||(dx>.012&&dy>.012))continue;
        seen[k]=1;queue.push(k);region=join(region,b);
      }
    }
    if(region.w>=.07&&region.h>=.032&&region.w*region.h>=.005&&!nearFull(region))groups.push(region);
  }
  const out=[];
  for(const c of captions.slice(0,MAX_TARGETS)) {
    let best=null,score=Infinity;
    for(const g of groups) {
      const overlap=Math.min(c.x+c.w,g.x+g.w)-Math.max(c.x,g.x);
      if(overlap<Math.min(.025,g.w*.25,c.w*.25))continue;
      const above=c.y-(g.y+g.h),below=g.y-(c.y+c.h);
      const primary=c.kind==='table'?below:above,other=c.kind==='table'?above:below;
      // Captions normally sit below figures and above tables. Permit the
      // opposite order only at a shorter distance and at lower priority.
      const d=primary>=-.012&&primary<=.085?Math.max(0,primary):other>=-.012&&other<=.047?.09+Math.max(0,other):Infinity;
      if(d<score){score=d;best=g;}
    }
    if(best&&!out.some(r=>same(r,best)))out.push(best);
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
