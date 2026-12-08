'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const ops = {
  stroke: 20, fill: 22, clip: 29, constructPath: 91, rawFillPath: 94,
  beginAnnotation: 80, endAnnotation: 81,
};

function vectorFixture(rows) {
  return [
    {
      length: rows.length,
      minX: i => rows[i][2], minY: i => rows[i][3],
      maxX: i => rows[i][4], maxY: i => rows[i][5],
      isEmpty: () => false,
    },
    { fnArray: rows.map(r => r[0]), argsArray: rows.map(r => [r[1]]) },
  ];
}

test('caption-free connected vector plots produce a conservative target', async () => {
  const { vectorRects } = await import('../public/figure-capture.mjs');
  const rows = [
    [91, 22, .16, .22, .28, .40],
    [91, 20, .27, .29, .49, .30],
    [91, 22, .49, .23, .63, .38],
    [91, 22, .22, .37, .43, .39],
    // A lone page rule and a tiny glyph must not become targets.
    [91, 22, .08, .80, .12, .801],
    [91, 22, .02, .03, .021, .035],
  ];
  assert.deepEqual(vectorRects(...vectorFixture(rows), [], ops), [
    { x: .16, y: .22, w: .47, h: .18 },
  ]);
});

test('dense vector plots are retained beyond the old 800-path cutoff', async () => {
  const { vectorRects } = await import('../public/figure-capture.mjs');
  const rows = [];
  // 30x30 bars/segments in a chart-like region. The old implementation
  // returned [] as soon as the path count exceeded 800.
  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 30; x++) {
      const left = .16 + x * .011, top = .20 + y * .010;
      rows.push([91, 22, left, top, left + .008, top + .007]);
    }
  }
  const out = vectorRects(...vectorFixture(rows), [], ops);
  assert.equal(out.length, 1);
  assert.ok(out[0].x <= .16 && out[0].y <= .20);
  assert.ok(out[0].x + out[0].w >= .16 + 29 * .011 + .008);
  assert.ok(out[0].y + out[0].h >= .20 + 29 * .010 + .007);
});

test('caption-free text-like isolated paths remain unclickable', async () => {
  const { vectorRects } = await import('../public/figure-capture.mjs');
  const rows = Array.from({ length: 20 }, (_, i) => {
    const x = .08 + (i % 2) * .02, y = .12 + Math.floor(i / 2) * .025;
    return [91, 22, x, y, x + .03, y + .008];
  });
  assert.deepEqual(vectorRects(...vectorFixture(rows), [], ops), []);
});

