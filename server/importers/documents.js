// Document readers for the generic importer. Each one turns a file into the same simple list of blocks:
//   { t: 'h', level, text }                       heading
//   { t: 'p', text }                              paragraph (may hold several lines separated by \n)
//   { t: 'table', head: [..], rows: [{ cells: [..], images: [..] }] }
//   { t: 'img', image: { buffer, mime, ext, caption } }
//   { t: 'field', key, value }                    "Shot: wide" style label/value pairs (HTML <dl>)
//   { t: 'group', blocks, el }                    one repeated card/section in an HTML page (a scene candidate)
// Nothing in a document is executed; HTML is parsed into a tree and only text and raster data: images are read.
import path from 'node:path';
import { execFile } from 'node:child_process';
import { readZip } from '../lib/zip.js';
import { parseHTML, walk, cleanText, text as nodeText } from '../lib/html.js';
import { decodeDataUri } from './common.js';
import { readWorkbookTables } from './xlsx-import.js';

export const TC = String.raw`\d{1,2}(?::\d{2}){1,3}(?:[.,]\d{1,3})?`;
export const RANGE_RE = new RegExp(String.raw`(${TC})(?:\s*(?:-->|–|—|‒|−|-|to|→)\s*(${TC}))?`, 'i');

export const clean = (s) => String(s ?? '').replace(/ /g, ' ').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

// ---------- .docx ----------
const kids = (el) => (el.children || []).filter((c) => c.tag);
const child = (el, tag) => kids(el).find((c) => c.tag === tag) || null;
const val = (el) => (el ? el.attrs['w:val'] ?? null : null);
const isOn = (el) => !!el && !['0', 'false', 'off'].includes(String(val(el) ?? 'true').toLowerCase());

function docxRels(zip) {
  const xml = zip.text('word/_rels/document.xml.rels') || '';
  const map = {};
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]*)"/.exec(m[0]);
    const target = /\bTarget="([^"]*)"/.exec(m[0]);
    if (id && target) map[id[1]] = target[1];
  }
  return map;
}
function docxStyles(zip) {
  const xml = zip.text('word/styles.xml') || '';
  const map = {};
  for (const m of xml.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const name = /<w:name w:val="([^"]+)"/.exec(m[2]);
    const outline = /<w:outlineLvl w:val="(\d)"/.exec(m[2]);
    map[m[1]] = { name: (name ? name[1] : m[1]).toLowerCase(), outline: outline ? Number(outline[1]) : null };
  }
  return map;
}
function headingLevelFromStyle(styleId, styles) {
  if (!styleId) return null;
  const st = styles[styleId] || { name: styleId.toLowerCase(), outline: null };
  let m;
  if ((m = /^(?:heading|überschrift|titre|kop|titolo|encabezado)\s*(\d)$/.exec(st.name)) || (m = /^heading(\d)$/i.exec(styleId))) return Math.min(6, Number(m[1]));
  if (st.name === 'title' || /^title$/i.test(styleId)) return 1;
  if (st.name === 'subtitle' || /^subtitle$/i.test(styleId)) return 2;
  if (st.outline != null && st.outline < 6) return st.outline + 1;
  return null;
}

// Read one <w:p>: text, how much of it is bold, its font size, alignment, style and images.
function readParagraph(p, ctx) {
  const pPr = child(p, 'w:ppr');
  const styleId = val(pPr && child(pPr, 'w:pstyle'));
  const outline = val(pPr && child(pPr, 'w:outlinelvl'));
  const jc = val(pPr && child(pPr, 'w:jc')) || '';
  const list = !!(pPr && child(pPr, 'w:numpr'));
  let textOut = '';
  let bold = 0;
  let chars = 0;
  const sizes = new Map();
  const images = [];
  const visit = (node, runBold, runSize) => {
    for (const c of node.children || []) {
      if (!c.tag) continue;
      if (c.tag === 'w:ppr' || c.tag === 'w:rpr' || c.tag === 'w:instrtext' || c.tag === 'w:deltext' || c.tag === 'w:del') continue;
      if (c.tag === 'w:r') {
        const rPr = child(c, 'w:rpr');
        const b = rPr ? (child(rPr, 'w:b') ? isOn(child(rPr, 'w:b')) : runBold) : runBold;
        const sz = rPr && child(rPr, 'w:sz') ? Number(val(child(rPr, 'w:sz'))) : runSize;
        visit(c, b, sz);
        continue;
      }
      if (c.tag === 'w:t') {
        const t = (c.children[0] && c.children[0].text) || '';
        textOut += t;
        chars += t.length;
        if (runBold) bold += t.length;
        if (runSize) sizes.set(runSize, (sizes.get(runSize) || 0) + t.length);
        continue;
      }
      if (c.tag === 'w:tab') { textOut += '\t'; continue; }
      if (c.tag === 'w:br' || c.tag === 'w:cr') { textOut += '\n'; continue; }
      if (c.tag === 'w:nobreakhyphen') { textOut += '-'; continue; }
      if (c.tag === 'a:blip' || c.tag === 'v:imagedata') {
        const rid = c.attrs['r:embed'] || c.attrs['r:id'];
        const img = rid ? ctx.image(rid) : null;
        if (img) images.push(img);
        continue;
      }
      visit(c, runBold, runSize);
    }
  };
  visit(p, false, null);
  let size = null;
  let best = -1;
  for (const [s, n] of sizes) if (n > best) { best = n; size = s; }
  return {
    text: textOut.replace(/ /g, ' '), boldFrac: chars ? bold / chars : 0, size, jc, list, images,
    styleLevel: headingLevelFromStyle(styleId, ctx.styles) ?? (outline != null && Number(outline) < 6 ? Number(outline) + 1 : null),
  };
}

function readTable(tbl, ctx) {
  const rows = [];
  for (const tr of kids(tbl).filter((c) => c.tag === 'w:tr')) {
    const cells = [];
    const images = [];
    for (const tc of kids(tr).filter((c) => c.tag === 'w:tc' || c.tag === 'w:sdt')) {
      const paras = [];
      walk(tc, (n) => {
        if (n.tag === 'w:p') { const r = readParagraph(n, ctx); paras.push(r.text); images.push(...r.images); return 'skip'; }
        return undefined;
      });
      cells.push(clean(paras.join('\n')));
    }
    rows.push({ cells, images });
  }
  if (!rows.length) return null;
  const [head, ...body] = rows;
  return { t: 'table', head: head.cells, rows: body };
}

// Some converters (for example macOS TextEdit) write each table cell as its own paragraph.
// A run of short, fully bold, equally styled paragraphs followed by same-size cells is read back as a table.
function rebuildFlatTables(items) {
  const out = [];
  let i = 0;
  const headerish = (p) => p.kind === 'p' && p.boldFrac > 0.95 && p.text.trim() && p.text.trim().length <= 40 && p.text.trim().split(/\s+/).length <= 6 && !p.list && !p.styleLevel;
  while (i < items.length) {
    const p = items[i];
    if (headerish(p)) {
      let k = i;
      while (k < items.length && headerish(items[k]) && items[k].size === p.size && items[k].jc === p.jc) k++;
      const n = k - i;
      if (n >= 2) {
        let e = k;
        while (e < items.length && items[e].kind === 'p' && items[e].size === p.size && !items[e].styleLevel) e++;
        const cellsTotal = e - k;
        const rowsN = Math.floor(cellsTotal / n);
        if (rowsN >= 1) {
          const head = items.slice(i, k).map((x) => clean(x.text));
          const rows = [];
          for (let r = 0; r < rowsN; r++) {
            const part = items.slice(k + r * n, k + (r + 1) * n);
            const cells = part.map((x) => clean(x.text));
            if (cells.every((c, j) => c === head[j])) continue; // repeated header row
            rows.push({ cells, images: part.flatMap((x) => x.images) });
          }
          if (plausibleTable(head, rows)) {
            out.push({ kind: 'table', block: { t: 'table', head, rows } });
            i = k + rowsN * n;
            continue;
          }
        }
      }
    }
    out.push(p);
    i++;
  }
  return out;
}
// Guard against reading ordinary bold labels as a table: number and time columns must hold numbers and times.
function plausibleTable(head, rows) {
  if (!rows.length) return false;
  for (let c = 0; c < head.length; c++) {
    const h = head[c].toLowerCase();
    const vals = rows.map((r) => r.cells[c]).filter((v) => v && v !== '—' && v !== '-');
    if (!vals.length) continue;
    if (/^(#|no\.?|scene|beat|shot ?#)$/.test(h) && vals.filter((v) => /^\d{1,3}[a-z]?\b/i.test(v)).length < vals.length * 0.8) return false;
    if (/^(time|timecode|tc|start)$/.test(h) && vals.filter((v) => RANGE_RE.test(v) || /^\d+(\.\d+)?\s*s?$/.test(v)).length < vals.length * 0.8) return false;
  }
  return true;
}

export function docxToBlocks(buf) {
  let zip;
  try { zip = readZip(buf); } catch { throw new Error('This .docx file could not be opened (it is not a valid Word document). Save it again from Word or Pages as .docx, or export it as PDF.'); }
  const xml = zip.text('word/document.xml');
  if (!xml) throw new Error('This file has no Word document body (word/document.xml is missing). Save it again as .docx.');
  const rels = docxRels(zip);
  const styles = docxStyles(zip);
  const images = new Map();
  const ctx = {
    styles,
    image(rid) {
      if (images.has(rid)) return images.get(rid);
      const target = rels[rid];
      let img = null;
      if (target && !/^https?:/i.test(target)) {
        const p = path.posix.normalize(path.posix.join('word', target));
        const ext = path.posix.extname(p).toLowerCase();
        const buffer = IMAGE_MIME[ext] ? zip.get(p) : null;
        if (buffer) img = { buffer, mime: IMAGE_MIME[ext], ext: ext === '.jpeg' ? '.jpg' : ext, caption: path.posix.basename(p) };
      }
      images.set(rid, img);
      return img;
    },
  };
  const root = parseHTML(xml);
  let body = null;
  walk(root, (n) => { if (n.tag === 'w:body') { body = n; return false; } return undefined; });
  if (!body) throw new Error('This Word document has no body.');
  const items = [];
  const visitBody = (node) => {
    for (const c of kids(node)) {
      if (c.tag === 'w:p') items.push({ kind: 'p', ...readParagraph(c, ctx) });
      else if (c.tag === 'w:tbl') { const t = readTable(c, ctx); if (t) items.push({ kind: 'table', block: t }); }
      else if (c.tag === 'w:sdt' || c.tag === 'w:sdtcontent' || c.tag === 'w:customxml') visitBody(c);
    }
  };
  visitBody(body);
  const merged = rebuildFlatTables(items);
  // Body text size: the most common size among plain (not bold) paragraphs.
  const sizeChars = new Map();
  for (const p of merged) if (p.kind === 'p' && p.size && p.boldFrac < 0.5) sizeChars.set(p.size, (sizeChars.get(p.size) || 0) + p.text.length);
  const bodySize = [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const headingSizes = [...new Set(merged.filter((p) => p.kind === 'p' && !p.styleLevel && isVisualHeading(p, bodySize)).map((p) => p.size))].sort((a, b) => b - a);
  const blocks = [];
  for (const p of merged) {
    if (p.kind === 'table') { blocks.push(p.block); continue; }
    const t = clean(p.text.replace(/^\t?[•◦▪‣·-]\t/, "").replace(/^\t(\d+)\t/, "$1. "));
    if (t) {
      if (p.styleLevel) blocks.push({ t: 'h', level: p.styleLevel, text: t });
      else if (isVisualHeading(p, bodySize)) blocks.push({ t: 'h', level: Math.min(6, headingSizes.indexOf(p.size) + 1), text: t });
      else blocks.push({ t: "p", text: t });
    }
    for (const img of p.images) blocks.push({ t: 'img', image: img });
  }
  const title = blocks.find((b) => b.t === 'h')?.text || '';
  return { blocks, title };
}
function isVisualHeading(p, bodySize) {
  const t = clean(p.text);
  return !!t && p.boldFrac > 0.9 && t.length <= 150 && !p.list && !/^\t?[•◦▪‣]/.test(p.text) && p.size && bodySize && p.size > bodySize;
}

// ---------- Markdown ----------
export function stripMarkdown(s) {
  return String(s ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, '$1$2')
    .replace(/(^|[^_\w])_([^_\n]+)_(?=[^_\w]|$)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\\([|*_`#[\]()\\-])/g, '$1');
}
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (s[i] === '|') { cells.push(cur); cur = ''; continue; }
    cur += s[i];
  }
  cells.push(cur);
  return cells.map((c) => clean(stripMarkdown(c)));
}
export function markdownToBlocks(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  const missingImages = [];
  let para = [];
  const flush = () => { const t = clean(para.join('\n')); if (t) blocks.push({ t: 'p', text: t }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { // fenced block: keep its text as a paragraph
      flush();
      const fence = line.trim().slice(0, 3);
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) body.push(lines[i]);
      const t = clean(body.join('\n'));
      if (t) blocks.push({ t: 'p', text: t });
      continue;
    }
    let m;
    if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) { flush(); blocks.push({ t: 'h', level: m[1].length, text: clean(stripMarkdown(m[2])) }); continue; }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flush();
      const head = splitRow(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) {
        const cells = splitRow(lines[i]);
        rows.push({ cells, images: [] });
      }
      i--;
      blocks.push({ t: 'table', head, rows });
      continue;
    }
    if (/^\s*$/.test(line)) { flush(); continue; }
    if (/^\s{0,3}(=+|-+)\s*$/.test(line) && para.length === 1) { // setext heading
      blocks.push({ t: 'h', level: line.trim()[0] === '=' ? 1 : 2, text: clean(stripMarkdown(para[0])) });
      para = [];
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); continue; } // horizontal rule
    for (const im of line.matchAll(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g)) {
      const decoded = decodeDataUri(im[2]);
      if (decoded) { flush(); blocks.push({ t: 'img', image: { ...decoded, caption: im[1] } }); }
      else missingImages.push(im[2]);
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (item) { flush(); para.push(stripMarkdown(item[1])); flush(); continue; }
    para.push(stripMarkdown(quote ? quote[1] : line));
  }
  flush();
  const title = blocks.find((b) => b.t === 'h')?.text || '';
  return { blocks, title, missingImages };
}

// ---------- plain text (and subtitles) ----------
export function textToBlocks(src) {
  const text = String(src).replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/^WEBVTT[^\n]*\n/, '');
  const blocks = [];
  for (const chunk of text.split(/\n\s*\n/)) {
    const t = clean(chunk);
    if (!t) continue;
    const lines = t.split('\n');
    // A short line in capitals or a "Scene 3" line on its own reads as a heading.
    if (lines.length === 1 && t.length <= 80 && (/^(scene|beat|shot|part|video|lesson|section|chapter)\b/i.test(t) || (/^[^a-z]*[A-Z][^a-z]*$/.test(t) && t.split(/\s+/).length <= 8 && !/[.!?…"”]$/.test(t)))) {
      blocks.push({ t: 'h', level: 2, text: t });
    } else blocks.push({ t: 'p', text: t });
  }
  return { blocks, title: '' };
}

// ---------- PDF (text layer only) ----------
// macOS: the built-in PDFKit through osascript. Elsewhere: pdftotext when it is installed.
const PDFKIT_JXA = `ObjC.import('PDFKit');
function run(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!doc || doc.isNil()) return 'ERROR';
  const out = [];
  for (let i = 0; i < doc.pageCount; i++) { const s = doc.pageAtIndex(i).string; out.push(s && !s.isNil() ? ObjC.unwrap(s) : ''); }
  return JSON.stringify(out);
}`;
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60000, maxBuffer: 64 * 1024 * 1024, ...opts }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}
export async function pdfText(filePath) {
  if (process.platform === 'darwin') {
    const r = await run('osascript', ['-l', 'JavaScript', '-e', PDFKIT_JXA, filePath]);
    if (!r.err && r.stdout.trim().startsWith('[')) {
      try { return JSON.parse(r.stdout.trim()).join('\n\n'); } catch { /* fall through */ }
    }
  }
  const r = await run('pdftotext', ['-layout', '-enc', 'UTF-8', filePath, '-']);
  if (!r.err) return r.stdout;
  if (r.err.code === 'ENOENT') throw new Error('PDF text cannot be read on this computer (PDFKit and pdftotext are not available). Upload the document as .docx, .md or .txt instead.');
  throw new Error('This PDF could not be opened. It may be damaged or password-protected.');
}
export async function pdfToBlocks(filePath) {
  const raw = await pdfText(filePath);
  // PDF text comes line by line; keep each line, and treat page breaks and blank lines as paragraph breaks.
  // PDF text often runs separate script lines together; start a new line before timecodes, "NAME:" and "Scene N".
  const textOut = raw.replace(/\f/g, '\n\n').replace(/[ \t]{3,}/g, '  ')
    .replace(/[ \t]+(?=[[(]\d{1,2}(?::\d{2}){1,2}(?:[.,]\d+)?(?:\s*[–—-]\s*\d{1,2}(?::\d{2}){1,2}(?:[.,]\d+)?)?[\])])/g, '\n')
    .replace(/[ \t]+(?=\d{1,2}(?::\d{2}){1,2}(?:[.,]\d+)?\s+[\p{Lu}][\p{Lu}\p{L} .'’-]{0,24}:\s)/gu, '\n')
    .replace(/(?<=[.!?…”"])[ \t]+(?=[\p{Lu}][\p{Lu} .'’-]{1,24}:\s)/gu, '\n')
    .replace(/(?<=[.!?…”"])[ \t]+(?=(?:scene|beat|shot)\s*\d)/gi, '\n');
  const { blocks } = textToBlocks(textOut);
  return { blocks, title: '' };
}

// ---------- HTML (any layout) ----------
const SKIP_TAGS = new Set(['script', 'style', 'svg', 'noscript', 'template', 'head', 'button', 'nav', 'select', 'option', 'iframe', 'object', 'canvas', 'video', 'audio', 'math', 'form', 'input', 'textarea']);
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'li', 'ul', 'ol', 'blockquote', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'pre', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'body', 'html', 'hr', 'br', 'tr', 'td', 'th', 'details', 'summary', 'img']);
const hasBlockChild = (el) => (el.children || []).some((c) => c.tag && BLOCK_TAGS.has(c.tag) && c.tag !== 'br');
function textOf(el) { return clean(cleanText(el, { blocks: true })); }

// Repeated cards (the same tag and class at least twice, most of them holding a timecode or a heading) are scenes.
export function findRepeatedGroups(root) {
  const bySig = new Map();
  const depth = new Map();
  const visit = (node, d) => {
    for (const c of node.children || []) {
      if (!c.tag || SKIP_TAGS.has(c.tag)) continue;
      if (['div', 'section', 'article', 'li', 'figure', 'aside'].includes(c.tag) && (c.attrs.class || c.tag !== 'div')) {
        const sig = `${c.tag}.${String(c.attrs.class || '').trim().split(/\s+/).filter((x) => !/^(on|active|current|is-|has-)/.test(x)).sort().join('.')}`;
        if (!bySig.has(sig)) { bySig.set(sig, []); depth.set(sig, d); }
        bySig.get(sig).push(c);
      }
      visit(c, d + 1);
    }
  };
  visit(root, 0);
  let best = null;
  for (const [sig, els] of bySig) {
    if (els.length < 2) continue;
    const outer = els.filter((e) => !els.some((o) => o !== e && isAncestor(o, e)));
    if (outer.length < 2) continue;
    let timed = 0;
    let headed = 0;
    for (const e of outer) {
      const t = textOf(e);
      if (RANGE_RE.test(t)) timed++;
      let h = false;
      walk(e, (n) => { if (/^h[1-6]$/.test(n.tag || '')) { h = true; return false; } return undefined; });
      if (h) headed++;
    }
    const ok = (timed >= 2 && timed >= outer.length * 0.5) || (headed >= 3 && headed >= outer.length * 0.8);
    if (!ok) continue;
    const score = [timed, headed, outer.length, -depth.get(sig)];
    if (!best || compareScore(score, best.score) > 0) best = { sig, els: outer, score };
  }
  return best ? best.els : [];
}
const compareScore = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
function isAncestor(a, b) { for (let n = b.parent; n; n = n.parent) if (n === a) return true; return false; }

export function htmlNodeBlocks(node, { groups = new Set() } = {}) {
  const blocks = [];
  const inline = [];
  const flushInline = () => { const t = clean(inline.join('')); if (t) blocks.push({ t: 'p', text: t }); inline.length = 0; };
  const visit = (el) => {
    for (const c of el.children || []) {
      if (c.text !== undefined) { inline.push(c.text); continue; }
      if (!c.tag || SKIP_TAGS.has(c.tag)) continue;
      if (groups.has(c)) { flushInline(); blocks.push({ t: 'group', el: c, blocks: htmlNodeBlocks(c) }); continue; }
      if (/^h[1-6]$/.test(c.tag)) { flushInline(); const t = textOf(c); if (t) blocks.push({ t: 'h', level: Number(c.tag[1]), text: t }); continue; }
      if (c.tag === 'br') { inline.push('\n'); continue; }
      if (c.tag === 'img') {
        const img = decodeDataUri(c.attrs.src);
        if (img) { flushInline(); blocks.push({ t: 'img', image: { ...img, caption: c.attrs.alt || c.attrs.title || '' } }); }
        continue;
      }
      if (c.tag === 'table') { flushInline(); const t = htmlTable(c); if (t) blocks.push(t); continue; }
      if (c.tag === 'dl') {
        flushInline();
        let key = null;
        for (const d of c.children || []) {
          if (d.tag === 'dt') key = textOf(d);
          else if (d.tag === 'dd') { const v = textOf(d); if (key) blocks.push({ t: 'field', key, value: v }); else if (v) blocks.push({ t: 'p', text: v }); }
          else if (d.tag === 'div') { const dt = (d.children || []).find((x) => x.tag === 'dt'); const dd = (d.children || []).find((x) => x.tag === 'dd'); if (dt && dd) blocks.push({ t: 'field', key: textOf(dt), value: textOf(dd) }); }
        }
        continue;
      }
      if (BLOCK_TAGS.has(c.tag)) {
        flushInline();
        if (!hasBlockChild(c) && !['ul', 'ol', 'figure', 'details'].includes(c.tag)) {
          const t = textOf(c);
          if (t) blocks.push({ t: 'p', text: t });
          walkImages(c, blocks);
        } else visit(c);
        flushInline();
        continue;
      }
      visit(c); // inline element (span, b, em, a…): its text joins the current paragraph
    }
  };
  visit(node);
  flushInline();
  return blocks;
}
function walkImages(el, blocks) {
  walk(el, (n) => {
    if (n.tag === 'img') { const img = decodeDataUri(n.attrs.src); if (img) blocks.push({ t: 'img', image: { ...img, caption: n.attrs.alt || '' } }); }
    return SKIP_TAGS.has(n.tag) ? 'skip' : undefined;
  });
}
function htmlTable(table) {
  const trs = [];
  walk(table, (n) => { if (n.tag === 'table' && n !== table) return 'skip'; if (n.tag === 'tr') trs.push(n); return undefined; });
  const rows = trs.map((tr) => {
    const images = [];
    const cells = (tr.children || []).filter((c) => c.tag === 'td' || c.tag === 'th').map((c) => {
      walkImages(c, { push: (b) => images.push(b.image) });
      return textOf(c);
    });
    return { cells, images, th: (tr.children || []).some((c) => c.tag === 'th') };
  }).filter((r) => r.cells.length);
  if (!rows.length) return null;
  const [head, ...body] = rows;
  return { t: 'table', head: head.cells, rows: body.map(({ cells, images }) => ({ cells, images })) };
}

export function htmlToBlocks(html) {
  const root = typeof html === 'string' ? parseHTML(html) : html;
  const groups = new Set(findRepeatedGroups(root));
  let body = null;
  walk(root, (n) => { if (n.tag === 'body') { body = n; return false; } return undefined; });
  const blocks = htmlNodeBlocks(body || root, { groups });
  let title = '';
  walk(root, (n) => { if (n.tag === 'title') { title = clean(nodeText(n)); return false; } return undefined; });
  const h1 = blocks.find((b) => b.t === 'h');
  return { blocks, title: h1?.text || title };
}

// ---------- XLSX (any layout) ----------
export function xlsxToBlocks(buf) {
  const sheets = readWorkbookTables(buf);
  const blocks = [];
  for (const sh of sheets) {
    const rows = sh.rows.filter((r) => r.cells.some((c) => String(c).trim() !== ''));
    if (!rows.length) continue;
    blocks.push({ t: 'h', level: 2, text: sh.name });
    // The header is the first row with at least two text cells.
    const hi = rows.findIndex((r) => r.cells.filter((c) => typeof c === 'string' && c.trim()).length >= 2);
    const head = (rows[hi >= 0 ? hi : 0].cells || []).map((c) => clean(String(c)));
    blocks.push({ t: 'table', head, rows: rows.slice((hi >= 0 ? hi : 0) + 1).map((r) => ({ cells: r.cells.map((c) => (typeof c === 'number' ? c : clean(String(c)))), images: r.images })) });
  }
  return { blocks, title: sheets[0]?.name || '' };
}

// ---------- entry point ----------
export const DOCUMENT_TYPES = ['.docx', '.md', '.markdown', '.txt', '.text', '.pdf', '.html', '.htm', '.xlsx', '.srt', '.vtt'];
export async function readDocument({ buffer, ext, filePath }) {
  ext = String(ext || '').toLowerCase();
  if (ext === '.docx') return { format: 'docx', ...docxToBlocks(buffer) };
  if (ext === '.md' || ext === '.markdown') return { format: 'markdown', ...markdownToBlocks(buffer.toString('utf8')) };
  if (ext === '.txt' || ext === '.text' || ext === '.srt' || ext === '.vtt') return { format: ext === '.srt' || ext === '.vtt' ? 'subtitles' : 'text', ...textToBlocks(buffer.toString('utf8')) };
  if (ext === '.pdf') {
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('This file is not a PDF (it does not start with %PDF).');
    return { format: 'pdf', ...(await pdfToBlocks(filePath)) };
  }
  if (ext === '.html' || ext === '.htm') return { format: 'html', ...htmlToBlocks(buffer.toString('utf8')) };
  if (ext === '.xlsx') return { format: 'xlsx', ...xlsxToBlocks(buffer) };
  throw new Error(`Files of type ${ext || '(none)'} cannot be read. Use ${DOCUMENT_TYPES.join(', ')}.`);
}
export const hasText = (doc) => doc.blocks.some((b) => (b.t === 'p' || b.t === 'h') ? b.text.trim() : b.t === 'table' ? b.rows.length || b.head.some(Boolean) : b.t === 'group' || b.t === 'field');
