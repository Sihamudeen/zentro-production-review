// XLSX storyboard importer. Reads the workbook directly (no external dependency):
// finds the storyboard sheet by its header row, reads scene rows, timecodes, dialogue,
// and the scene images anchored to each row. A "Dialogue" sheet with start/end columns and
// a "Review Notes" sheet are used when present.
import path from 'node:path';
import { readZip } from '../lib/zip.js';
import { decodeEntities } from '../lib/html.js';
import { parseRange, parseTime, excelTime } from '../../public/js/timecode.js';
import { rangeIssues, checkTimeline, parseDialogueText, cleanCell, issue, WARN } from './common.js';

const xmlText = (s) => decodeEntities(s.replace(/<[^>]+>/g, ''));

function attr(tag, name) {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? decodeEntities(m[1]) : null;
}

function colIndex(ref) {
  const letters = /^[A-Z]+/.exec(ref)[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function relsMap(zip, relsPath) {
  const xml = zip.text(relsPath);
  const map = {};
  if (!xml) return map;
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) map[attr(m[0], 'Id')] = attr(m[0], 'Target');
  return map;
}

const resolve = (base, target) => (target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(base), target)));

function readSharedStrings(zip) {
  const xml = zip.text('xl/sharedStrings.xml');
  if (!xml) return [];
  const out = [];
  for (const si of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    // concatenate <t> runs, ignore phonetic runs
    const body = si[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
    let s = '';
    for (const t of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t\s*\/>/g)) s += t[1] ? decodeEntities(t[1]) : '';
    out.push(s);
  }
  return out;
}

function readSheet(zip, sheetPath, shared) {
  const xml = zip.text(sheetPath) || '';
  const rows = new Map(); // rowNumber -> array of values
  for (const rm of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const r = parseInt(attr(rm[1], 'r'), 10);
    const vals = [];
    for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(cm[1], 'r');
      const t = attr(cm[1], 't');
      const inner = cm[2] || '';
      let v = null;
      const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
      if (t === 's' && vm) v = shared[parseInt(vm[1], 10)] ?? '';
      else if (t === 'inlineStr') v = xmlText((/<is>([\s\S]*?)<\/is>/.exec(inner) || [, ''])[1]);
      else if (t === 'str' || t === 'e') v = vm ? decodeEntities(vm[1]) : '';
      else if (t === 'b') v = vm ? vm[1] === '1' : null;
      else if (vm) v = Number(vm[1]);
      if (v !== null && ref) vals[colIndex(ref)] = v;
    }
    rows.set(r, vals);
  }
  return { rows };
}

function sheetImages(zip, sheetPath) {
  const rels = relsMap(zip, resolve(sheetPath, `_rels/${path.posix.basename(sheetPath)}.rels`));
  const images = [];
  for (const target of Object.values(rels)) {
    if (!/drawings\/.*\.xml$/.test(target)) continue;
    const drawingPath = resolve(sheetPath, target);
    const xml = zip.text(drawingPath);
    if (!xml) continue;
    const drels = relsMap(zip, resolve(drawingPath, `_rels/${path.posix.basename(drawingPath)}.rels`));
    for (const a of xml.matchAll(/<xdr:(?:twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/xdr:(?:twoCellAnchor|oneCellAnchor)>/g)) {
      const from = /<xdr:from>[\s\S]*?<xdr:col>(\d+)<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>/.exec(a[0]);
      const embed = /r:embed="([^"]+)"/.exec(a[0]);
      if (!from || !embed || !drels[embed[1]]) continue;
      const mediaPath = resolve(drawingPath, drels[embed[1]]);
      const buf = zip.get(mediaPath);
      if (!buf) continue;
      const ext = path.posix.extname(mediaPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.gif' ? 'image/gif' : null;
      if (!mime) continue;
      const descr = attr(/<xdr:cNvPr\b[^>]*>/.exec(a[0])?.[0] || '', 'descr') || '';
      images.push({ row: parseInt(from[2], 10) + 1, col: parseInt(from[1], 10), buffer: buf, mime, ext: ext === '.jpeg' ? '.jpg' : ext, caption: descr });
    }
  }
  return images;
}

const HEADERS = {
  scene: /^scene\s*(no\.?|number|#)?$/i,
  timecode: /^(timecode|time ?code|time|timing|tc)$/i,
  start: /^(start|in|start time|tc in)$/i,
  end: /^(end|out|end time|tc out)$/i,
  titleCamera: /scene\s*\/\s*camera|^title$|scene (title|name)|^shot title$/i,
  frame: /frame|image|thumbnail|picture|still/i,
  shot: /shot|action|visual|description/i,
  screen: /screen|on-?screen|graphic|board/i,
  dialogue: /dialogue|script|voice|^vo$|spoken|lines?$/i,
  animation: /animation|sound|sfx|audio|music/i,
  speaker: /^(speaker|character|who)$/i,
  reviewer: /^(reviewer|author|name)$/i,
  comment: /^(comment|feedback|note|notes)$/i,
  status: /^status$/i,
  followup: /follow-?up|action owner|next step/i,
};

function mapHeader(vals) {
  const map = {};
  vals.forEach((v, idx) => {
    if (typeof v !== 'string') return;
    const h = v.trim();
    if (!h) return;
    // order matters: specific matches first
    for (const key of ['scene', 'timecode', 'start', 'end', 'speaker', 'reviewer', 'comment', 'status', 'followup', 'titleCamera', 'frame', 'dialogue', 'animation', 'screen', 'shot']) {
      if (map[key] === undefined && HEADERS[key].test(h)) { map[key] = idx; break; }
    }
    if (/scene title/i.test(h)) map.sceneTitle = idx;
  });
  return map;
}

function findHeader(sheet) {
  for (const [r, vals] of [...sheet.rows.entries()].sort((a, b) => a[0] - b[0]).slice(0, 30)) {
    const m = mapHeader(vals);
    if (m.scene !== undefined && (m.timecode !== undefined || m.start !== undefined || m.comment !== undefined)) return { row: r, map: m };
  }
  return null;
}

function cellTime(v) {
  if (typeof v === 'number') return excelTime(v);
  return parseTime(v);
}

// Every sheet as a plain table (for the generic importer when the workbook is not the known storyboard layout).
// Cells keep their type: numbers stay numbers (Excel times are fractions of a day).
export function readWorkbookTables(buf) {
  const zip = readZip(buf);
  if (!zip.has('xl/workbook.xml')) throw new Error('This file is not an Excel workbook (xl/workbook.xml is missing).');
  const shared = readSharedStrings(zip);
  const wb = zip.text('xl/workbook.xml');
  const wbRels = relsMap(zip, 'xl/_rels/workbook.xml.rels');
  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: attr(m[0], 'name'), path: resolve('xl/workbook.xml', wbRels[attr(m[0], 'r:id')] || '') }));
  return sheets.map((sh) => {
    const data = readSheet(zip, sh.path, shared);
    const images = sheetImages(zip, sh.path);
    const rows = [...data.rows.entries()].sort((a, b) => a[0] - b[0]).map(([r, vals]) => ({
      r, cells: Array.from(vals, (v) => (v === undefined || v === null ? '' : typeof v === 'boolean' ? String(v) : v)),
      images: images.filter((im) => im.row === r).map((im, k) => ({ buffer: im.buffer, mime: im.mime, ext: im.ext, caption: im.caption, primary: k === 0 })),
    }));
    return { name: sh.name, rows };
  });
}

export function importStoryboardXlsx(buf) {
  const zip = readZip(buf);
  if (!zip.has('xl/workbook.xml')) throw new Error('This file is not an Excel workbook (xl/workbook.xml is missing).');
  const shared = readSharedStrings(zip);
  const wb = zip.text('xl/workbook.xml');
  const wbRels = relsMap(zip, 'xl/_rels/workbook.xml.rels');
  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: attr(m[0], 'name'), path: resolve('xl/workbook.xml', wbRels[attr(m[0], 'r:id')] || '') }));
  const warnings = [];
  let story = null;
  let dialogue = null;
  let review = null;
  for (const sh of sheets) {
    const data = readSheet(zip, sh.path, shared);
    const head = findHeader(data);
    if (!head) continue;
    const m = head.map;
    const ctx = { ...sh, data, head };
    if (!story && (m.timecode !== undefined || m.start !== undefined) && (m.dialogue !== undefined || m.shot !== undefined || m.frame !== undefined || m.titleCamera !== undefined) && m.speaker === undefined) story = ctx;
    else if (!dialogue && m.speaker !== undefined && (m.start !== undefined || m.timecode !== undefined)) dialogue = ctx;
    else if (!review && m.comment !== undefined) review = ctx;
  }
  if (!story) throw new Error('No storyboard sheet found. The workbook needs a header row with "Scene" and "Timecode" (or "Start"/"End") columns.');

  // dialogue sheet lines grouped by scene
  const dialogueByScene = new Map();
  if (dialogue) {
    const m = dialogue.head.map;
    for (const [r, v] of dialogue.data.rows) {
      if (r <= dialogue.head.row) continue;
      const sc = typeof v[m.scene] === 'number' ? v[m.scene] : parseInt(v[m.scene], 10);
      if (!Number.isFinite(sc)) continue;
      let start; let end;
      if (m.start !== undefined) { start = cellTime(v[m.start]); end = cellTime(v[m.end]); }
      else { const rr = parseRange(v[m.timecode]); start = { value: rr.start }; end = { value: rr.end }; }
      const line = { speaker: cleanCell(v[m.speaker]), text: cleanCell(v[m.dialogue]), start_s: start.value ?? null, end_s: end.value ?? null };
      if (!dialogueByScene.has(sc)) dialogueByScene.set(sc, []);
      dialogueByScene.get(sc).push(line);
    }
  }

  const images = sheetImages(zip, story.path);
  const m = story.head.map;
  const rows = [];
  for (const [r, v] of [...story.data.rows.entries()].sort((a, b) => a[0] - b[0])) {
    if (r <= story.head.row) continue;
    const scRaw = v[m.scene];
    const sceneNo = typeof scRaw === 'number' ? scRaw : parseInt(String(scRaw ?? '').replace(/\D+/g, ''), 10);
    if (!Number.isFinite(sceneNo)) continue;
    let start = null; let end = null; let issues = [];
    if (m.timecode !== undefined) {
      const raw = v[m.timecode];
      if (typeof raw === 'number') { const t = excelTime(raw); start = t.value; issues.push(issue(WARN, 'ambiguous', 'Timecode cell holds a single number; end time needed')); }
      else { const rr = parseRange(raw); start = rr.start; end = rr.end; issues = rangeIssues(rr, raw); }
    } else {
      const a = cellTime(v[m.start]); const b = cellTime(v[m.end]);
      start = a.value ?? null; end = b.value ?? null;
    }
    const tc = cleanCell(v[m.titleCamera]);
    const [titlePart, ...cameraParts] = tc.split(/\n\s*\n/);
    const cellLines = parseDialogueText(cleanCell(v[m.dialogue])).map(({ rawTime, timeIssues, ...l }) => l);
    const sheetLines = dialogueByScene.get(sceneNo);
    const lines = sheetLines && sheetLines.length ? sheetLines : cellLines;
    if (sheetLines && cellLines.length && sheetLines.length !== cellLines.length) {
      issues.push(issue(WARN, 'dialogue_mismatch', `Dialogue sheet has ${sheetLines.length} line(s); the storyboard cell has ${cellLines.length}`));
    }
    const rowImages = images.filter((im) => im.row === r).map((im, k) => ({ ...im, name: `scene-${String(sceneNo).padStart(2, '0')}-xlsx-${k + 1}${im.ext}`, primary: k === 0 }));
    rows.push({
      row_type: 'scene',
      scene_no: sceneNo,
      title: (titlePart || '').trim() || (m.sceneTitle !== undefined ? cleanCell(v[m.sceneTitle]) : ''),
      camera: cameraParts.join('\n').trim(),
      shot: cleanCell(v[m.shot]),
      screen: cleanCell(v[m.screen]),
      animation: cleanCell(v[m.animation]),
      lines,
      body: lines.map((l) => `${l.speaker}: ${l.text}`).join('\n'),
      start_s: start,
      end_s: end,
      images: rowImages,
      issues,
    });
  }
  checkTimeline(rows, { label: (row) => `scene ${row.scene_no}` });

  const comments = [];
  if (review) {
    const rm = review.head.map;
    for (const [r, v] of review.data.rows) {
      if (r <= review.head.row) continue;
      const body = cleanCell(v[rm.comment]);
      if (!body) continue;
      const sc = typeof v[rm.scene] === 'number' ? v[rm.scene] : parseInt(v[rm.scene], 10);
      const t = rm.timecode !== undefined ? (typeof v[rm.timecode] === 'number' ? excelTime(v[rm.timecode]) : parseRange(v[rm.timecode])) : null;
      const status = String(v[rm.status] || '').toLowerCase();
      const follow = cleanCell(v[rm.followup]);
      comments.push({
        scene_no: Number.isFinite(sc) ? sc : null,
        author: cleanCell(v[rm.reviewer]).slice(0, 80) || 'Workbook reviewer',
        body: follow ? `${body}\n\nFollow-up: ${follow}` : body,
        start_s: t ? (t.value ?? t.start ?? null) : null,
        end_s: t && t.end !== undefined ? t.end : null,
        status: /done|closed|resolved/.test(status) ? 'done' : /progress/.test(status) ? 'in_progress' : 'open',
      });
    }
  }
  const title = cleanCell(story.data.rows.get(1)?.[0]) || '';
  if (!images.length) warnings.push('No scene images were found in the storyboard sheet.');
  return { layout: 'xlsx', format: 'xlsx-storyboard', title, rows, comments, warnings, sheets: { storyboard: story.name, dialogue: dialogue?.name || null, review: review?.name || null } };
}
