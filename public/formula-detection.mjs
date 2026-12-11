// Pix2Text-MFD-1.5 uses dynamic RGB inputs, padded to its 32-pixel stride.
// Limit extreme aspect ratios before allocating the tensor.
export function formulaInputSize(width, height) {
  const scale = Math.min(768 / width, 1536 / height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const pw = Math.ceil(w / 32) * 32, ph = Math.ceil(h / 32) * 32;
  return { w, h, pw, ph, left: Math.floor((pw - w) / 2), top: Math.floor((ph - h) / 2) };
}

function intersection(a, b) {
  return Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
}

export function decodeFormulaBoxes(data, dims, input) {
  const [batch, channels, count] = dims;
  if (batch !== 1 || channels !== 6 || data.length !== channels * count) throw new Error('公式模型输出格式不符');
  const candidates = [];
  const clamp = v => Math.max(0, Math.min(1, v));
  for (let i = 0; i < count; i++) {
    const inline = data[4 * count + i], display = data[5 * count + i];
    const score = Math.max(inline, display);
    if (!(score >= 0.50)) continue;
    const cx = data[i] - input.left, cy = data[count + i] - input.top;
    const halfW = data[2 * count + i] / 2, halfH = data[3 * count + i] / 2;
    const x = clamp((cx - halfW) / input.w), y = clamp((cy - halfH) / input.h);
    const w = clamp((cx + halfW) / input.w) - x, h = clamp((cy + halfH) / input.h) - y;
    if (w > 0 && h > 0) candidates.push({ rect: { x, y, w, h }, score, inline: inline >= display });
  }
  const kept = [];
  for (const box of candidates.sort((a, b) => b.score - a.score)) {
    const r = box.rect;
    const duplicate = kept.some(other => {
      if (other.inline !== box.inline) return false;
      const b = other.rect, overlap = intersection(b, r);
      return overlap > .45 * (b.w * b.h + r.w * r.h - overlap);
    });
    if (!duplicate) kept.push(box);
  }
  // Keep antialiased strokes at delimiters and limits inside the preview.
  // The margin is in detector pixels, independent of the reader's zoom.
  return kept.map(({ rect }) => {
    const x = clamp(rect.x - 2 / input.w), y = clamp(rect.y - 2 / input.h);
    return { x, y, w: clamp(rect.x + rect.w + 2 / input.w) - x,
      h: clamp(rect.y + rect.h + 2 / input.h) - y };
  }).sort((a, b) => a.y - b.y || a.x - b.x);
}

export function pageTargets(figures, formulas = []) {
  // Chart labels and scatter points can look mathematical to the detector.
  const targets = figures.map(rect => ({ rect, kind: 'figure' }));
  for (const rect of formulas) {
    if (!figures.some(f => intersection(f, rect) >= .65 * rect.w * rect.h)) targets.push({ rect, kind: 'formula' });
  }
  return targets;
}

// The reader sends one page at a time, prioritising the current viewport.
export class FormulaDetector {
  constructor() {
    this.worker = new Worker(new URL('./formula-worker.mjs', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      const pending = this.pending;
      this.pending = null;
      if (data.error) pending?.reject(new Error(data.error));
      else pending?.resolve(data.rects);
    };
    this.worker.onerror = event => {
      event.preventDefault();
      this.close(new Error(event.message || '公式检测进程启动失败'));
    };
  }
  detect(bitmap) {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      try { this.worker.postMessage(bitmap, [bitmap]); }
      catch (error) { bitmap.close(); this.pending = null; reject(error); }
    });
  }
  close(reason = new Error('已关闭公式检测')) {
    this.worker.terminate();
    this.pending?.reject(reason);
    this.pending = null;
  }
}
