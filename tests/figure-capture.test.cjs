'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('PDF.js image coordinates become bounded clickable figure rectangles', async () => {
  const { imageRects, pointInImage } = await import('../public/figure-capture.mjs');
  const raw = [
    .10, .20, .50, .20, .10, .60,
    0, 0, -.2, 0, 0, .2, // outside the page after clipping
    .70, .75, .95, .75, .70, .95,
  ];
  const rects = imageRects(raw);
  assert.deepEqual(rects, [
    { x: .1, y: .2, w: .4, h: .4 },
    { x: .7, y: .75, w: .25, h: .2 },
  ]);
  assert.equal(pointInImage(rects[0], .2, .3), true);
  assert.equal(pointInImage(rects[0], .6, .3), false);
  assert.deepEqual(imageRects([0, 0, 1, 0, 0, 1]), []);
  assert.deepEqual(imageRects([.2,.2,.4,.3,.3,.5]),[{x:.2,y:.2,w:.3,h:.4}]); // fourth corner (.5,.6)
});

test('malformed image coordinate records never create a target', async () => {
  const { imageRects } = await import('../public/figure-capture.mjs');
  assert.deepEqual(imageRects(null), []);
  assert.deepEqual(imageRects([NaN, 0, 1, 0, 0, 1]), []);
  assert.deepEqual(imageRects([0, 0, .001, 0, 0, .001]), []);
});

test('formula text lines become bounded clickable targets without tagging prose', async () => {
  const { formulaRects } = await import('../public/figure-capture.mjs');
  const sheet={getBoundingClientRect:()=>({left:0,top:0,right:1000,bottom:1400,width:1000,height:1400})};
  const spans=[
    {textContent:'x',getBoundingClientRect:()=>({left:380,top:400,right:392,bottom:424,width:12,height:24})},
    {textContent:'=',getBoundingClientRect:()=>({left:400,top:400,right:416,bottom:424,width:16,height:24})},
    {textContent:'f(y)',getBoundingClientRect:()=>({left:424,top:400,right:480,bottom:424,width:56,height:24})},
    {textContent:'The value is x = 4 in this sentence and should remain ordinary prose.',getBoundingClientRect:()=>({left:80,top:500,right:720,bottom:520,width:640,height:20})},
    {textContent:'The result = 4.',getBoundingClientRect:()=>({left:80,top:540,right:220,bottom:560,width:140,height:20})},
  ];
  const rects=formulaRects({querySelectorAll:()=>spans},sheet);
  assert.equal(rects.length,1);
  assert.ok(rects[0].x>.35&&rects[0].x<.4);
  assert.ok(rects[0].w>.09&&rects[0].w<.13);
  assert.ok(rects[0].h>.015&&rects[0].h<.03);
});

test('symbol-only display formulas such as a plus b are clickable', async () => {
  const { formulaRects } = await import('../public/figure-capture.mjs');
  const sheet={getBoundingClientRect:()=>({left:0,top:0,right:1000,bottom:1400,width:1000,height:1400})};
  const spans=[
    {textContent:'a + b',getBoundingClientRect:()=>({left:420,top:700,right:490,bottom:724,width:70,height:24})},
  ];
  const rects=formulaRects({querySelectorAll:()=>spans},sheet);
  assert.equal(rects.length,1);
  assert.ok(rects[0].w>.06&&rects[0].h>.01);
});

const ops={stroke:20,fill:22,clip:29,constructPath:91,rawFillPath:94,beginAnnotation:80,endAnnotation:81};
function vectorFixture(rows) {
  return [{length:rows.length,minX:i=>rows[i][2],minY:i=>rows[i][3],maxX:i=>rows[i][4],maxY:i=>rows[i][5],isEmpty:()=>false},
    {fnArray:rows.map(r=>r[0]),argsArray:rows.map(r=>[r[1]])}];
}
test('a captioned vector diagram is one target and text, clip, state and far-away paths are not', async () => {
  const { vectorRects,captionKind } = await import('../public/figure-capture.mjs');
  const fixture=vectorFixture([[91,22,.1,.22,.28,.4],[91,20,.27,.29,.49,.30],[91,22,.49,.23,.63,.38],
    [44,null,.01,.03,.9,.67],[10,null,.01,.25,.9,.66],[91,29,.01,.24,.9,.58],[91,22,.08,.83,.67,.98],[91,22,0,0,1,1]]);
  const caps=[{x:.1,y:.419,w:.52,h:.02,kind:captionKind('Figure 1. A framework')}];
  assert.deepEqual(vectorRects(...fixture,caps,ops),[{x:.1,y:.22,w:.53,h:.18}]);
  assert.deepEqual(vectorRects(...fixture,[],ops),[]);
  assert.deepEqual(vectorRects(fixture[0]),[]); // no operator identity: do not guess
  assert.deepEqual(vectorRects(...vectorFixture([[44,null,.1,.22,.63,.4],[10,null,.1,.22,.63,.4],[91,29,.1,.22,.63,.4]]),caps,ops),[]);
  assert.equal(captionKind('表 2：效果对比'),'table');
  assert.equal(captionKind('The results are reported in Figure 1.'),null);
});

test('mixed pages keep distinct raster and vector targets without creating another target for a raster border',async()=>{
  const {figureTargets}=await import('../public/figure-capture.mjs');
  const raster={x:.1,y:.2,w:.28,h:.18},vector={x:.56,y:.57,w:.25,h:.20};
  assert.deepEqual(figureTargets([raster],[{...raster,x:.098},vector]),[raster,vector]);
});

test('only pixels inside the selected rectangle are cropped; use lossless PNG or bounded JPEG', async () => {
  const { cropCanvas,MAX_FIGURE_URL } = await import('../public/figure-capture.mjs');
  const previous = globalThis.document;
  const calls=[];let bigPng=false;
  const output = { width: 0, height: 0, getContext: () => ({ fillStyle: '', fillRect() {}, drawImage(...args){calls.push(args.slice(1,5));} }), toDataURL(type) { return 'data:'+type+';base64,'+(bigPng&&type==='image/png'?'a'.repeat(MAX_FIGURE_URL):'fixture'); } };
  globalThis.document = { createElement: tag => { assert.equal(tag, 'canvas'); return output; } };
  try {
    const canvas={width:6000,height:4000},r={x:.20001,y:.10005,w:.5,h:.4};
    const png=cropCanvas(canvas,r);assert.match(png.dataUrl,/^data:image\/png;base64,/);
    assert.deepEqual(calls[0],[1201,401,2999,1599]);assert.equal(png.width,2400);assert.ok(png.height<=2400);
    bigPng=true;const jpg=cropCanvas(canvas,r);assert.match(jpg.dataUrl,/^data:image\/jpeg;base64,/);assert.deepEqual(calls[1],calls[0]);
    assert.equal(cropCanvas(canvas,{x:0,y:0,w:1,h:1}),null);
    assert.equal(cropCanvas(canvas,{x:0,y:NaN,w:1,h:.4}),null);
    assert.equal(cropCanvas(null,r),null);
  } finally { globalThis.document = previous; }
});
