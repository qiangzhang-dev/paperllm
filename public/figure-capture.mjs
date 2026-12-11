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

// PDF.js positions scripts, fraction terms and large delimiters independently.
// Use local glyph heights for all joins so a zoom or a change of page width
// does not change which parts of an expression are clickable.
const mathOperator = /[=<>≤≥≠≈≡∼∝±+−×÷·⋅∑∏∫√∞∂∇∀∃∈∉⊂⊆⊃⊇∪∩→←↔↦∥*/^_{}⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻α-ωΑ-Ω]/u;
const relation = /[=<>≤≥≠≈≡∝↔]/u;
const proseWord = /\b(?:the|an|this|that|these|those|we|there|it|if|when|for|in|on|and|or|of|to|is|are|was|were|be|been|with|from|as|by|where|which|into|than|then|here)\b/iu;
const mathFunction = /^(?:arg|min|max|log|ln|exp|sin|cos|tan|cot|lim|sup|inf|det|diag|tr|mod|gcd|sgn|sum|prod|argmin|argmax|softmax)$/iu;
const equationNumber = /^\(\s*\d+(?:\s*\.\s*\d+)*\s*[a-z]?\s*\)$/iu;

function mathPart(value) {
  if (proseWord.test(value) || captionKind(value)) return false;
  const symbolic = mathOperator.test(value) || /\p{L}\s*\(/u.test(value);
  // "Precision = Correct / Predicted" contains named operands separated by
  // operators. A sequence of ordinary words belongs to the surrounding text.
  const phrases = value.match(/\p{L}{3,}(?:\s+\p{L}{3,})*/gu) || [];
  return phrases.every(phrase => {
    const names = phrase.split(/\s+/u).filter(w => !mathFunction.test(w) && !/^[A-Z]+$/u.test(w));
    return !names.length || (symbolic && names.length === 1);
  });
}

function extendBounds(target, part) {
  target.left = Math.min(target.left, part.left);
  target.right = Math.max(target.right, part.right);
  target.top = Math.min(target.top, part.top);
  target.bottom = Math.max(target.bottom, part.bottom);
}

// Build horizontal runs in visual order. A prose span ends the current run,
// even when the next piece of mathematics is only a few pixels away.
function formulaRuns(glyphs, pageWidth) {
  glyphs.sort((a, b) => a.cy - b.cy || a.left - b.left);
  const bands = [];
  for (const glyph of glyphs) {
    let band = bands.at(-1);
    if (!band || glyph.cy - band.cy > .33 * Math.min(glyph.em, band.em)) {
      band = { cy: glyph.cy, em: glyph.em, glyphs: [] };
      bands.push(band);
    }
    band.glyphs.push(glyph);
  }

  const runs = [];
  for (const band of bands) {
    const row = band.glyphs.sort((a, b) => a.left - b.left);
    let run;
    for (const [i, glyph] of row.entries()) {
      const prev = row[i - 1], next = row[i + 1];
      // PDF.js can put "(arg max", "gap", and the subscript on separate spans.
      // Join a function to its named argument on the baseline, even if the
      // subscript is too far away to connect the two by geometry.
      const beforeRelation = next && next.left - glyph.right < glyph.em && relation.test(next.value[0]);
      const afterOperator = prev && glyph.left - prev.right < glyph.em &&
        (relation.test(prev.value.at(-1)) || (prev.math && mathFunction.test(prev.value.match(/\p{L}+$/u)?.[0] || '')));
      const namedOperand = (beforeRelation || afterOperator) && /^\p{L}+$/u.test(glyph.value) && !proseWord.test(glyph.value);
      if (!glyph.math && !namedOperand) {
        if (run && glyph.left - run.right < glyph.em * .7) run.inline = true;
        run = null;
        continue;
      }
      glyph.math = true;
      const gap = Math.min(pageWidth * .035, glyph.em * 1.55);
      if (!run || glyph.left - run.right > gap) {
        const previous = run;
        run = { ...glyph, band, previous, value: '', inline: !!prev && !prev.math && glyph.left - prev.right < glyph.em * .7 };
        if (previous) previous.next = run;
        runs.push(run);
      }
      extendBounds(run, glyph);
      run.em = Math.max(run.em, glyph.em);
      run.value += (run.value ? ' ' : '') + glyph.value;
    }
  }
  // A margin number can be far from its equation. Associate it along the
  // unobstructed baseline, but keep the whitespace out of vertical joins.
  return runs.filter(run => {
    if (run.inline || !equationNumber.test(run.value)) return true;
    const body = [run.previous, run.next].find(other => other && !other.inline &&
      !equationNumber.test(other.value) &&
      Math.max(run.left - other.right, other.left - run.right) <= Math.min(pageWidth * .3, run.em * 15));
    if (!body) return true;
    body.number = run;
    return false;
  }).sort((a, b) => a.top - b.top || a.left - b.left);
}

function component(run) {
  let root = run;
  while (root.parent) root = root.parent;
  if (root !== run) run.parent = root;
  return root;
}

function formulaGroups(runs) {
  // Two independent equalities on adjacent baselines remain separate. A
  // smaller equality under a summation sign is a limit, not another row.
  for (const run of runs) {
    const pos = run.value.search(relation);
    if (pos > 0 && /[\p{L}\p{N}]/u.test(run.value.slice(0, pos))) run.anchor = run;
  }
  for (const [i, a] of runs.entries()) {
    for (let j = i + 1; j < runs.length; j++) {
      const b = runs[j];
      if (b.top - a.bottom > a.em * .72) break;
      if (a.band === b.band || (equationNumber.test(a.value) && equationNumber.test(b.value))) continue;
      const em = Math.max(a.em, b.em), dy = Math.abs(a.cy - b.cy);
      const dx = Math.max(0, a.left - b.right, b.left - a.right);
      if (dx > em * (dy < em * .65 ? 1.55 : .72)) continue;
      if ((a.inline || b.inline) && dy > em * .85 && Math.min(a.em, b.em) > em * .8) continue;
      const first = component(a), second = component(b);
      if (first === second) continue;
      const p = first.anchor, q = second.anchor;
      if (p && q && Math.abs(p.cy - q.cy) > Math.max(p.em, q.em) * .75 &&
          Math.min(p.em, q.em) > Math.max(p.em, q.em) * .82) continue;
      second.parent = first;
      if (q && (!p || q.em > p.em)) first.anchor = q;
    }
  }

  const groups = new Map();
  for (const run of runs) {
    const key = component(run);
    let group = groups.get(key);
    if (!group) {
      group = { ...run, terms: [], minEm: run.em, contentTop: Infinity, contentBottom: -Infinity };
      groups.set(key, group);
    }
    extendBounds(group, run);
    if (run.number) extendBounds(group, run.number);
    group.em = Math.max(group.em, run.em);
    group.minEm = Math.min(group.minEm, run.em);
    group.inline ||= run.inline;
    if (/[^\s\u0000-\u001f]/u.test(run.value)) {
      group.contentTop = Math.min(group.contentTop, run.top);
      group.contentBottom = Math.max(group.contentBottom, run.bottom);
    }
    group.terms.push(run.value);
  }
  return [...groups.values()];
}

function formulaBox(group, page, prose) {
  const padX = group.em * .35, padY = group.em * .20;
  let left = group.left - padX, right = group.right + padX;
  let top = group.top - padY, bottom = group.bottom + padY;
  // The text layer can place an unmapped TeX delimiter above its painted
  // position. In a paragraph, use the surrounding words to bound the crop
  // while preserving every operand, superscript and limit.
  if (group.inline) for (const word of prose) {
    if (word.cy >= group.contentTop && word.cy <= group.contentBottom) {
      if (word.left < group.left) left = Math.min(group.left, Math.max(left, word.right));
      if (word.right > group.right) right = Math.max(group.right, Math.min(right, word.left));
    } else if (word.right > group.left && word.left < group.right) {
      if (word.cy < group.contentTop) top = Math.min(group.contentTop, Math.max(top, word.bottom));
      if (word.cy > group.contentBottom) bottom = Math.max(group.contentBottom, Math.min(bottom, word.top));
    }
  }
  return box((left - page.left) / page.width, (top - page.top) / page.height,
    (right - page.left) / page.width, (bottom - page.top) / page.height);
}

export function formulaRects(text, sheet) {
  const page = sheet?.getBoundingClientRect?.();
  if (!page?.width || !page.height || !text?.querySelectorAll) return [];
  const glyphs = [];
  for (const span of text.querySelectorAll('span[role=presentation]')) {
    const value = span.textContent?.trim(), b = span.getBoundingClientRect?.();
    if (!value || !b?.width || !b.height || b.right <= page.left || b.left >= page.right ||
        b.bottom <= page.top || b.top >= page.bottom) continue;
    glyphs.push({ value, math: mathPart(value), left: b.left, right: b.right, top: b.top,
      bottom: b.bottom, cy: (b.top + b.bottom) / 2, em: b.height });
  }

  const groups = formulaGroups(formulaRuns(glyphs, page.width));
  const prose = glyphs.filter(g => !g.math);
  const out = [];
  for (const group of groups) {
    const value = group.terms.join(' ');
    if (!/[\p{L}\p{N}]/u.test(value) || equationNumber.test(value)) continue;
    if (group.terms.length === 1 && relation.test(value.at(-1))) continue;
    if (!mathOperator.test(value) && !/[\p{L}\p{N})]\s*-\s*[\p{L}\p{N}(]|\([^)]*[\p{L}\p{N}][^)]*\)/u.test(value) &&
        group.minEm > group.em * .82) continue;
    const r = formulaBox(group, page, prose);
    if (r && r.w >= .025 && r.h >= .008) out.push(r);
    if (out.length === MAX_TARGETS) break;
  }
  return out;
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
