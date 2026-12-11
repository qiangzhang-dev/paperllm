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

function detectFormulas(items, scale = 1) {
  const bounds = (x, y, w, h) => ({
    left: 30 + x * scale, right: 30 + (x + w) * scale,
    top: -120 + y * scale, bottom: -120 + (y + h) * scale,
    width: w * scale, height: h * scale,
  });
  const sheet = { getBoundingClientRect: () => bounds(0, 0, 800, 1000) };
  const spans = items.map(([textContent, x, y, w, h]) => ({
    textContent, getBoundingClientRect: () => bounds(x, y, w, h),
  }));
  return import('../public/figure-capture.mjs').then(({ formulaRects }) =>
    formulaRects({ querySelectorAll: () => spans }, sheet));
}

// Check the corners of every text span. A crop that contains the center of
// a superscript or limit can still cut its final character in half.
function encloses(rect, [, x, y, w, h]) {
  return rect.x * 800 <= x && (rect.x + rect.w) * 800 >= x + w &&
    rect.y * 1000 <= y && (rect.y + rect.h) * 1000 >= y + h;
}

test('nested fractions, summation limits and scripts form one crop in visual order at any zoom', async () => {
  const terms = [
    ['A', 124, 158, 11, 16], ['ij', 136, 164, 9, 11], ['= exp', 153, 158, 42, 16],
    ['(', 195, 147, 9, 25], ['−', 205, 158, 11, 16],
    ['1', 222, 146, 9, 14], ['−', 234, 146, 10, 14],
    ['h', 253, 137, 8, 12], ['(j)', 261, 135, 10, 9],
    ['∥h∥', 245, 150, 36, 11], ['σ', 244, 170, 9, 15], [')', 284, 148, 9, 24],
    ['+', 303, 158, 10, 16], ['∑', 320, 149, 18, 26], ['N', 325, 137, 9, 11],
    ['j=1', 318, 177, 22, 11], ['D', 345, 158, 11, 16], ['−1/2', 356, 152, 22, 11],
  ];
  const prose = [['The preceding sentence.', 120, 111, 235, 16], ['where σ is the scale.', 120, 202, 230, 16]];
  const rects = await detectFormulas([...terms, ...prose]);
  assert.equal(rects.length, 1);
  for (const item of terms) assert.ok(encloses(rects[0], item), item[0]);
  assert.ok(rects[0].y * 1000 > 127 && (rects[0].y + rects[0].h) * 1000 < 202);
  for (const zoom of [.5, 2]) {
    assert.deepEqual(await detectFormulas([...prose, ...terms].reverse(), zoom), rects);
  }
});

test('neighboring numbered equations keep their own scripts, numbers and columns', async () => {
  const equations = [
    [['x', 120, 300, 10, 16], ['i', 131, 308, 6, 10], ['= a + b', 145, 300, 55, 16], ['(1)', 330, 300, 20, 16]],
    [['y', 120, 325, 10, 16], ['j', 131, 333, 6, 10], ['= c + d', 145, 325, 55, 16], ['(2)', 330, 325, 20, 16]],
    [['p = q', 420, 300, 60, 16], ['2', 482, 294, 7, 10], ['(3)', 682, 300, 20, 16]],
  ];
  const rects = await detectFormulas(equations.flat().reverse());
  assert.equal(rects.length, equations.length);
  for (const equation of equations) {
    assert.equal(rects.filter(r => equation.every(t => encloses(r, t))).length, 1);
  }
  assert.ok(rects.every(r => r.x > .5 || r.x + r.w < .5));
});

test('inline formulas stop at intervening prose and do not expose a dangling equality', async () => {
  const first = ['loss', 122, 500, 31, 16], second = ['rate', 270, 500, 30, 16];
  const rows = [
    ['We use', 64, 500, 54, 16], first, ['= 0', 159, 500, 23, 16],
    ['and then', 188, 500, 71, 16], second, ['= 1', 304, 500, 27, 16],
    ['with', 335, 500, 32, 16], ['N =', 620, 560, 31, 16],
  ];
  const rects = await detectFormulas(rows);
  assert.equal(rects.length, 2);
  assert.ok(encloses(rects[0], first) && encloses(rects[1], second));
  assert.ok((rects[0].x + rects[0].w) * 800 < 188 && rects[1].x * 800 > 259);
});

test('a split function argument and its scripts share one inline target across text-layer font metrics', async () => {
  const { pointInImage } = await import('../public/figure-capture.mjs');
  // PDF.js emits the function, its limit, the variable name and its subscript
  // separately. Different browser fonts give the same function different widths.
  for (const [fn, width, argument] of [['(arg max', 56, 'gap'], ['(arg max', 60, 'gap'], ['(arg min', 56, 'loss']]) {
    const operands = [['K', 131, 514, 10, 15], ['= max', 148, 514, 43, 15], ['2,', 198, 514, 12, 15],
      [fn, 212, 514, width, 15], ['i', 252, 527, 4, 10], [argument, 270, 514, 23, 15],
      ['i', 293, 521, 3, 11], [') + 1', 298, 514, 30, 15]];
    const rows = [
      ['The preceding line of prose.', 96, 495, 300, 15], ['set as', 96, 514, 32, 15],
      ...operands, ['\u0000', 191, 502, 10, 15], ['\u0001', 327, 502, 10, 15],
      ['to ensure', 338, 514, 65, 15], ['clear separation.', 96, 540, 260, 15],
    ];
    const rects = await detectFormulas(rows);
    assert.equal(rects.length, 1, fn + ' ' + argument + ', width ' + width);
    const [r] = rects;
    assert.ok(operands.every(op => encloses(r, op)));
    assert.ok(pointInImage(r, 334 / 800, 520 / 1000), 'painted closing delimiter');
    assert.ok(r.y * 1000 >= 510 && (r.y + r.h) * 1000 <= 540);
    assert.ok(r.x * 800 >= 128 && (r.x + r.w) * 800 <= 338.001);
  }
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
