// Offline, conservative suggestions only. A missing title is preferable to
// renaming a paper after its abstract, publisher banner, or source filename.
const section = /^(?:abstract|introduction|keywords?|contents|references|摘要|关键词|引言|目录)(?:$|\s*[:：.—–-])/iu;
const placeholder = /^(?:untitled(?: document)?|unknown|none|null|document|paper|manuscript|article|main|download|full[ -]?text|final(?: version)?|title(?: of (?:the )?paper)?|(?:paper|article) title|template|未命名(?:文档)?|无标题|论文标题|正文|全文)(?:[ _-]*\d+)?$/iu;
const sourceFile = /\.(?:pdf|docx?|pptx?|tex|dvi|ps|indd|md|txt)$/iu;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function usefulTitle(raw) {
  if (typeof raw !== 'string' || raw.length > 1200 || /[\x00-\x08\x0e-\x1f\uFFFD]/u.test(raw)) return '';
  const s = raw.replace(/\s+/gu, ' ').trim();
  if (s.length < 2 || s.length > 400 || !/\p{L}/u.test(s) || section.test(s) || placeholder.test(s) ||
      sourceFile.test(s) || /^(?:https?:\/\/|doi\s*:|10\.\d{4,9}\/|arxiv\s*:|microsoft (?:word|powerpoint)\s*[-:])/iu.test(s) ||
      /^(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-f\d]{16,}(?:-[a-f\d]+)*)$/iu.test(s)) return '';
  return s;
}

export function titleFromText(text) {
  // Inspect only the opening, never turn a code example or a heading well
  // inside the body into a document title.
  const lines = text.slice(0, 16000).replace(/^\uFEFF/u, '').split('\f', 1)[0].trimStart().split(/\r\n?|\n/u, 40);
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((s, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(s));
    if (end < 0) return '';
    const field = lines.slice(1, end).find(s => /^title\s*:/i.test(s));
    const title = usefulTitle(field?.replace(/^title\s*:\s*/i, '').replace(/^(['"])(.*)\1\s*$/, '$2'));
    if (title) return title;
    lines.splice(0, end + 1);
    while (lines.length && !lines[0].trim()) lines.shift();
  }
  const first = (lines[0] || '').trim(), second = (lines[1] || '').trim();
  const heading = /^#\s+(.+?)(?:\s+#+)?$/u.exec(first);
  if (heading) return usefulTitle(heading[1]);
  if (/^={2,}$/u.test(second)) return usefulTitle(first);
  // For plain text require a separate title-shaped line and actual body.
  // One unlabeled paragraph remains a document with its original filename.
  if (!lines.slice(1).some(s => s.trim()) || first.length > 180 ||
      /^[#>*|`~<{\[-]/u.test(first) || /[。！？.!;；]$/u.test(first) ||
      second && !section.test(second) && !/[。！？.!?]$/u.test(second)) return '';
  return usefulTitle(first);
}

// PDF.js supplies baseline coordinates in PDF space. Transform them to the
// *displayed* page so side stamps, e.g. vertical arXiv IDs, are not headings.
function firstPageLines(items, viewport) {
  const pieces = [];
  for (const item of items.slice(0, 4000)) {
    if (typeof item.str !== 'string' || !item.str.trim() || !Array.isArray(item.transform)) continue;
    const [a,b,c,d,x,y] = item.transform, project = (x,y) => viewport.convertToViewportPoint(x,y);
    const [left,top] = project(x,y), [endX,endY] = project(x+a,y+b), [upX,upY] = project(x+c,y+d);
    const size = Math.hypot(upX-left,upY-top), scale = Math.hypot(endX-left,endY-top) / (Math.hypot(a,b) || 1);
    if (!(size > 0) || !Number.isFinite(scale) || !Number.isFinite(top+left) || Math.abs(endY-top) > Math.abs(endX-left)*0.35 ||
        top < 0 || top > viewport.height || left < -size || left > viewport.width) continue;
    pieces.push({text:item.str, x:left, right:left+Math.abs(item.width || 0)*scale, y:top, size});
  }
  pieces.sort((a,b) => a.y-b.y || a.x-b.x);
  const rows = [];
  for (const p of pieces) {
    let row = rows.at(-1);
    if (!row || Math.abs(p.y-row.y) > Math.min(p.size,row.size)*0.25) {
      row = {y:p.y, size:p.size, pieces:[]}; rows.push(row);
    }
    row.pieces.push(p); row.size = Math.max(row.size,p.size);
  }
  for (const r of rows) {
    r.pieces.sort((a,b) => a.x-b.x);
    let text = '', right = null;
    for (const p of r.pieces) {
      if (p.text.length + text.length > 1200) { text = ''; break; }
      if (right !== null && p.x-right > r.size*0.13 && !(cjk.test(text.at(-1)) && cjk.test(p.text[0]))) text += ' ';
      text += p.text; right = p.right;
    }
    r.text = text.replace(/\s+/gu,' ').trim();
    r.left = r.pieces[0].x; r.right = right;
  }
  return rows;
}

const banner = /^(?:proceedings of\b|published (?:in|as|at)\b|(?:accepted|submitted|under review) (?:to|at|as|for|by)\b|research article$|original (?:research|article)$|open access$|copyright\b|©|ieee transactions\b|journal of\b|(?:neurips|icml|iclr|emnlp|acl|cvpr)\s*['’]?\d{2,4}\b)/iu;
function headline(s) {
  return usefulTitle(s) && !banner.test(s) && !/^[\d.]+\s|@|^\p{L}+ University\b|^Department of\b/iu.test(s);
}

export function titleFromLayout(items, viewport) {
  const rows = firstPageLines(items, viewport);
  const abs = rows.findIndex(r => section.test(r.text));
  const front = rows.slice(0, abs < 0 ? rows.length : abs).filter(r => r.y < viewport.height*0.65);
  const candidates = front.filter(r => headline(r.text));
  if (!candidates.length) return '';
  const peak = Math.max(...candidates.map(r => r.size));
  const row = candidates.find(r => r.size >= peak*0.97);
  const rest = rows.filter(r => r.y > row.y + row.size*2 && r.text.length > 5).map(r => r.size).sort((a,b) => a-b);
  const body = rest[Math.floor(rest.length/2)];
  // Do not promote the first paragraph on a bare/scanned text page. A
  // solitary heading without a body must occupy appreciable space itself.
  if (body ? row.size < body*1.14 : row.size < viewport.height*0.022) return '';
  let text = row.text, prev = row;
  for (const next of front.slice(front.indexOf(row)+1,front.indexOf(row)+5)) {
    if (next.size < row.size*0.91 || next.size > row.size*1.09 || next.y-prev.y > row.size*1.65 ||
        !headline(next.text) || (Math.abs(next.left-prev.left) > viewport.width*0.14 &&
        Math.abs((next.left+next.right-prev.left-prev.right)/2) > viewport.width*0.12)) break;
    text += (text.endsWith('-') || cjk.test(text.at(-1)) && cjk.test(next.text[0]) ? '' : ' ') + next.text;
    prev = next;
  }
  return usefulTitle(text);
}

export async function titleFromPdf(doc, filename) {
  const basename = String(filename || '').replace(/\.pdf$/iu, '').trim();
  try {
    const {metadata, info} = await doc.getMetadata();
    for (const raw of [metadata?.get('dc:title'), info?.Title].flat()) {
      const title = usefulTitle(raw);
      // A title-shaped filename is not in itself grounds to discard the
      // matching metadata and replace it with a different layout guess.
      if (title && (title.toLowerCase() !== basename.toLowerCase() || /\s/u.test(title) || cjk.test(title))) return title;
    }
  } catch { /* Malformed or absent metadata is not a failed import. */ }
  try {
    const page = await doc.getPage(1);
    return titleFromLayout((await page.getTextContent()).items, page.getViewport({scale:1}));
  } catch { return ''; }
}
