import * as ort from './vendor/onnxruntime/ort.wasm.min.mjs';
import { formulaInputSize, decodeFormulaBoxes } from './formula-detection.mjs';

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL('./vendor/onnxruntime/', import.meta.url).href;
const modelUrl = new URL('/api/models/pix2text-mfd-1.5-40d4fc85.onnx', import.meta.url);
let session;

async function loadSession() {
  const response = await fetch(modelUrl);
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '无法加载本地公式模型');
  return ort.InferenceSession.create(new Uint8Array(await response.arrayBuffer()), { executionProviders: ['wasm'] });
}

function pageTensor(bitmap, size) {
  const canvas = new OffscreenCanvas(size.pw, size.ph);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#727272';
  ctx.fillRect(0, 0, size.pw, size.ph);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, size.left, size.top, size.w, size.h);
  const rgba = ctx.getImageData(0, 0, size.pw, size.ph).data;
  const pixels = size.pw * size.ph, rgb = new Float32Array(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    rgb[i] = rgba[4 * i] / 255;
    rgb[pixels + i] = rgba[4 * i + 1] / 255;
    rgb[2 * pixels + i] = rgba[4 * i + 2] / 255;
  }
  return new ort.Tensor('float32', rgb, [1, 3, size.ph, size.pw]);
}

self.onmessage = async ({ data: bitmap }) => {
  let tensor, output;
  try {
    const size = formulaInputSize(bitmap.width, bitmap.height);
    session ??= await loadSession();
    tensor = pageTensor(bitmap, size);
    ({ output0: output } = await session.run({ images: tensor }));
    self.postMessage({ rects: decodeFormulaBoxes(output.data, output.dims, size) });
  } catch (e) {
    self.postMessage({ error: e.message || '公式检测失败' });
  } finally {
    bitmap.close();
    tensor?.dispose();
    output?.dispose();
  }
};
