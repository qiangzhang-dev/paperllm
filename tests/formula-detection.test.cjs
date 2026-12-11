'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { gunzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');

const detection = import('../public/formula-detection.mjs');

test('detector input preserves aspect ratio, uses stride padding and bounds tall pages', async () => {
  const { formulaInputSize } = await detection;
  assert.deepEqual(formulaInputSize(768, 1086), { w: 768, h: 1086, pw: 768, ph: 1088, left: 0, top: 1 });
  assert.deepEqual(formulaInputSize(32, 6144), { w: 8, h: 1536, pw: 32, ph: 1536, left: 12, top: 0 });
});

test('YOLO output excludes low scores and padding, and suppresses duplicates within a class', async () => {
  const { decodeFormulaBoxes } = await detection;
  const input = { w: 160, h: 100, left: 0, top: 14 };
  const rows = [
    [40, 44, 20, 10, .91, .1], [41, 44, 20, 10, .87, .1],
    [100, 84, 26, 15, .1, .5], [75, 77, 12, 10, .41, .49],
    [0, 13, 10, 8, .9, .1], [60, 4, 10, 4, .95, .1],
  ];
  const tensor = Float32Array.from(rows[0].flatMap((_, channel) => rows.map(r => r[channel])));
  const boxes = decodeFormulaBoxes(tensor, [1, 6, rows.length], input);
  assert.equal(boxes.length, 3);
  assert.deepEqual(boxes[0], { x: 0, y: 0, w: 7 / 160, h: 5 / 100 });
  assert.ok(Math.abs(boxes[1].x - 28 / 160) < 1e-6 && Math.abs(boxes[1].y - 23 / 100) < 1e-6);
  assert.ok(boxes[2].y > .5);
  assert.throws(() => decodeFormulaBoxes(tensor, [1, 4, 9], input), /格式/);
});

test('a formula candidate inside a scatter plot leaves the plot clickable', async () => {
  const { pageTargets } = await detection;
  const plot = { x: .1, y: .1, w: .8, h: .45 };
  const points = { x: .18, y: .19, w: .03, h: .02 };
  const equation = { x: .2, y: .65, w: .3, h: .04 };
  assert.deepEqual(pageTargets([plot], [points, equation]), [
    { rect: plot, kind: 'figure' }, { rect: equation, kind: 'formula' },
  ]);
});

const weights = path.join(process.env.PAPERDESK_DATA || path.join(__dirname, '../data'), 'models/pix2text-mfd-1.5.onnx');
test('real Pix2Text includes the closing delimiter and limit but leaves the citation list selectable', {
  skip: !fs.existsSync(weights) && 'Run after the local reader has installed the formula model',
}, async () => {
  const { formulaInputSize, decodeFormulaBoxes } = await detection;
  const { pointInImage } = await import('../public/figure-capture.mjs');
  const ort = await import('../public/vendor/onnxruntime/ort.wasm.min.mjs');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = pathToFileURL(path.join(__dirname, '../public/vendor/onnxruntime') + path.sep).href;
  const model = fs.readFileSync(weights);
  assert.equal(createHash('sha256').update(model).digest('hex'), '40d4fc852d99bcbf25a9478897d2f49fbbb8f7fdd6569c088cd1c31386293bd7');
  // Original typeset test page. P5 stores one grayscale byte per pixel.
  const width = 768, height = 1088, count = width * height;
  const pgm = gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures/formula-selection.pgm.gz')));
  const header = Buffer.from('P5\n768 1088\n255\n');
  assert.deepEqual(pgm.subarray(0, header.length), header);
  assert.equal(pgm.length, header.length + count);
  const rgb = new Float32Array(3 * count);
  for (let i = 0; i < count; i++) rgb[i] = rgb[i + count] = rgb[i + 2 * count] = pgm[header.length + i] / 255;
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
  const tensor = new ort.Tensor('float32', rgb, [1, 3, height, width]);
  try {
    const { output0 } = await session.run({ images: tensor });
    const boxes = decodeFormulaBoxes(output0.data, output0.dims, formulaInputSize(width, height));
    output0.dispose();
    const covers = (r, x, y) => pointInImage(r, x / width, y / height);
    assert.ok(boxes.some(r => covers(r, 151, 192) && covers(r, 261, 201) && covers(r, 336, 191)
      && !covers(r, 139, 192) && !covers(r, 347, 192)), 'one tight box covers K, the lower i and the final bracket');
    assert.ok(boxes.every(r => r.y * height > 372 || (r.y + r.h) * height < 338), 'citation paragraph has no formula overlay');
  } finally {
    tensor.dispose();
    await session.release();
  }
});
