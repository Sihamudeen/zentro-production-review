// Generic splitter: turns document blocks (see documents.js) into script lines or storyboard scenes.
// It always gives a best-effort result when the file has text, for the team to check in the import review:
//  - script/storyboard tables are read by their column names (#, Time, Character, Line, Shot, Visual, Sound…);
//  - repeated cards in HTML pages become scenes;
//  - otherwise timecoded lines, "SPEAKER: line" lines, scene headings and finally plain paragraphs are used.
// Times are taken from the file where present (0:12, 00:00:12, [0:12–0:18]); missing times are estimated from
// the word count at about 150 words a minute and marked timing_source = 'estimated'.
import { parseTime, excelTime, round3, formatTime } from '../../public/js/timecode.js';
import { checkTimeline, issue, WARN } from './common.js';
import { TC, RANGE_RE, clean, stripMarkdown } from './documents.js';

export const WORDS_PER_MINUTE = 150;
const round1 = (n) => Math.round(n * 10) / 10;
export const wordCount = (s) => (String(s || '').match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) || []).length;
export const speechSeconds = (s) => Math.max(1.5, round1((wordCount(s) / WORDS_PER_MINUTE) * 60));

const LEAD_TIME_RE = new RegExp(String.raw`^\s*[\[(]?\s*(${TC})(?:\s*(?:-->|–|—|‒|−|-|to|→)\s*(${TC}))?\s*[\])]?\s*(?:[-–—:|·]\s*)?(.*)$`, 'i');
const SPEAKER_RE = /^\s*\**\s*([\p{Lu}][\p{L}\p{M}'’.\- ]{0,30}?)\s*(\([^)]{1,40}\))?\s*\**\s*[:：]\s*\**\s*(.+)$/u;
const NOT_SPEAKERS = new Set(['note', 'notes', 'course', 'format', 'status', 'reference', 'length', 'idea', 'characters', 'character', 'covers', 'sound', 'music', 'sfx', 'shot', 'camera', 'on-screen', 'on screen', 'visual', 'visuals', 'location', 'time', 'duration', 'title', 'scene', 'video', 'module', 'lesson', 'tip', 'todo', 'compliance', 'voices', 'voice', 'lip-sync', 'inserts', 'hash visuals', 'learner level', 'for tayla', 'open', 'action', 'audio', 'graphics', 'graphic', 'screen', 'description', 'goal', 'goals', 'outcome', 'outcomes', 'summary', 'source', 'date', 'version', 'author', 'owner', 'runtime', 'setting', 'mood', 'style', 'transition', 'cut', 'fade', 'example', 'question', 'answer', 'q', 'a', 'step', 'warning', 'important', 'build', 'the swap book', 'the elephant', 'later lessons']);
const SCENE_RE = /^(?:scene|sc\.?|beat|shot|frame|panel|slide|board)\s*#?\s*(\d{1,3})\b\s*[.:·\-–—)]*\s*(.*)$/i;
const SLUG_RE = /^(INT|EXT|INT\/EXT|I\/E|EST)[.\s]/;

// ---------- column names ----------
const COLS = [
  ['no', /^(#|no|nr|num|number|scene|scene ?(#|no|number)|beat|beat ?(#|no)|shot ?(#|no)|sc|seq|item)$/],
  ['end', /^(end|out|end ?time|tc ?out|time ?out|to)$/],
  ['time', /^(time|times|timecode|time ?code|tc|tc ?in|start|start ?time|in|timing|time ?in|when|at|from|time ?range)$/],
  ['duration', /^(dur|duration|length|len|secs?|seconds)$/],
  ['title', /^(title|scene ?title|beat ?title|name|heading|scene ?name|beat ?name|moment)$/],
  ['screen', /^(on ?screen|on-screen|screen|graphics?|infographics?|text on screen|super|supers|lower third|captions?|ost|on screen text|on ?screen ?\/ ?infographic)\b/],
  ['line', /^(lines?|dialogue|dialog|script|words|vo|v\.o\.?|voice ?over|voiceover|narration|spoken|text|copy|speech|says?|spoken words|audio ?\/ ?vo)\b/],
  ['speaker', /^(character|speaker|who|voice|talent|narrator|role|speaking|presenter)$/],
  ['cast', /^(characters|cast|in shot|on camera|people)$/],
  ['visual', /^(visuals?|visual and action|visual ?\/ ?action|action|description|picture|what we see|scene description|shot description|image description|animation|motion|what (it|we) shows?)\b/],
  ['shot', /^(shot|shot ?type|shot ?size|camera|framing|angle|lens|camera ?\/ ?shot|camera ?move(ment)?)\b/],
  ['location', /^(location|setting|place|set|background|environment|scene location)\b/],
  ['sound', /^(sound|sfx|music|audio|sound ?\/ ?music|sound effects|fx)\b/],
  ['frame', /^(frame|board|panel|keyframe|image|thumbnail|still|frame ?ref|ref|reference|asset)\b/],
  ['notes', /^(notes?|comments?|direction|directions|remarks)\b/],
];
const normHead = (h) => clean(stripMarkdown(String(h ?? ''))).toLowerCase().replace(/[.:*]+$/g, '').replace(/\s+/g, ' ').trim();
export function mapColumns(head) {
  const map = {};
  head.forEach((h, i) => {
    const n = normHead(h);
    if (!n) return;
    for (const [key, re] of COLS) {
      if (map[key] === undefined && re.test(n)) { map[key] = i; return; }
    }
  });
  // "Audio" holds the spoken words when there is no other dialogue column.
  if (map.line === undefined && map.sound !== undefined && /^audio\b/.test(normHead(head[map.sound]))) { map.line = map.sound; delete map.sound; }
  return map;
}
const tableKind = (map) => ({
  script: map.line !== undefined,
  storyboard: map.visual !== undefined || map.shot !== undefined || map.location !== undefined || map.frame !== undefined || (map.no !== undefined && (map.time !== undefined || map.title !== undefined || map.screen !== undefined)) || (map.line !== undefined && map.no !== undefined),
});

// ---------- small text helpers ----------
const cellText = (v) => (typeof v === 'number' ? String(v) : clean(stripMarkdown(v)));
const isEmptyCell = (v) => { const s = cellText(v); return !s || /^[—–-]+$/.test(s); };
function unquote(s) {
  const t = clean(s);
  const m = /^["“”«‘'](.*)["“”»’']$/s.exec(t);
  return m && !/["“”]/.test(m[1].replace(/["“”][^"“”]*["“”]/g, '')) ? m[1].trim() : t;
}
const cleanSpeaker = (s) => clean(stripMarkdown(s)).replace(/[:：]$/, '').trim();
function timeCell(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    const t = v < 1 ? excelTime(v) : { value: round3(v) };
    return t.value == null ? null : { start: t.value, end: null };
  }
  const s = cellText(v).replace(/-->/g, '–');
  if (!s || /^[—–-]+$/.test(s)) return null;
  const m = RANGE_RE.exec(s);
  if (m) {
    const a = parseTime(m[1]).value;
    const b = m[2] ? parseTime(m[2]).value : null;
    if (a != null) return { start: a, end: b != null && b > a ? b : null };
  }
  const t = parseTime(s.replace(/^[[(]|[\])]$/g, ''));
  return t.value != null ? { start: t.value, end: null } : { bad: s };
}
const sceneNoOf = (v) => { const m = /^\s*(\d{1,4})/.exec(cellText(v)); return m ? Number(m[1]) : null; };

// ---------- parts (Video 1 / Video 2 in one document) ----------
const PART_RE = /\b(video|lesson|episode|clip|part|chapter|film)\s*#?\s*(\d{1,3})\b/i;
function partOf(headings) {
  for (let i = headings.length - 1; i >= 0; i--) {
    const m = PART_RE.exec(headings[i]);
    if (m) return { key: `${m[1].toLowerCase()} ${Number(m[2])}`, n: Number(m[2]), label: headings[i] };
  }
  return { key: '', n: null, label: '' };
}
// Walk the blocks once, remembering the headings above each block.
function annotate(blocks) {
  const stack = [];
  const out = [];
  for (const b of blocks) {
    if (b.t === 'h') {
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
      stack.push({ level: b.level, text: b.text });
    }
    const headings = stack.map((s) => s.text);
    out.push({ ...b, headings, part: partOf(b.t === 'h' ? headings.slice(0, -1).concat(b.text) : headings), section: headings[headings.length - 1] || '' });
  }
  return out;
}
// Choose which part to import. Returns { units, parts, chosen }.
function choosePart(units, { lessonPosition, part }) {
  const keys = [];
  for (const u of units) if (u.part.key && !keys.some((k) => k.key === u.part.key)) keys.push(u.part);
  if (keys.length <= 1) return { units, parts: keys.map((k) => ({ key: k.key, label: k.label })), chosen: keys[0]?.key || '' };
  const chosen = keys.find((k) => k.key === part) || keys.find((k) => k.n === lessonPosition) || keys[0];
  return { units: units.filter((u) => u.part.key === chosen.key), parts: keys.map((k) => ({ key: k.key, label: k.label })), chosen: chosen.key, auto: !part };
}
function partWarning(sel, what, lessonPosition) {
  if (sel.parts.length <= 1) return null;
  const chosen = sel.parts.find((p) => p.key === sel.chosen);
  const others = sel.parts.filter((p) => p.key !== sel.chosen).map((p) => `“${p.label}”`).join(', ');
  const why = sel.auto ? (chosen && PART_RE.exec(chosen.label)?.[2] && Number(PART_RE.exec(chosen.label)[2]) === lessonPosition ? ` because this is lesson ${lessonPosition}` : ' (the first one)') : '';
  return `This file has ${sel.parts.length} ${what}s. Imported “${chosen?.label}”${why}. Not imported: ${others}. Use “Import another part” below to switch, or upload the file into the other lesson.`;
}

// ---------- timing ----------
// Keeps times from the file; fills the gaps from word-count estimates, fitted between the next known times.
export function fillTimes(items, estimate) {
  const n = items.length;
  if (!n) return;
  const anchors = [];
  if (items[0].start_s == null) anchors.push({ from: 0, t: 0 });
  items.forEach((r, i) => { if (r.start_s != null) anchors.push({ from: i, t: r.start_s }); });
  for (let a = 0; a < anchors.length; a++) {
    const seg = anchors[a];
    const next = anchors[a + 1];
    const to = next ? next.from : n;
    const est = [];
    for (let i = seg.from; i < to; i++) est.push(estimate(items[i]));
    const total = est.reduce((x, y) => x + y, 0);
    const scale = next && total > 0 && next.t > seg.t ? (next.t - seg.t) / total : 1;
    let t = seg.t;
    for (let i = seg.from, j = 0; i < to; i++, j++) {
      const r = items[i];
      if (r.start_s == null) { r.start_s = round1(t); r.estimated = true; }
      let end;
      if (r.end_s != null && r.end_s > r.start_s) end = r.end_s;
      else if (i === to - 1 && next && next.t > r.start_s) end = next.t;
      else { end = r.start_s + est[j] * scale; r.estimated = true; }
      r.end_s = round3(Math.max(end, r.start_s + 0.1));
      t = r.end_s;
    }
  }
  for (const r of items) {
    if (r.estimated) r.timing_source = 'estimated';
    delete r.estimated;
  }
}
// When nothing in the file had a time, spread the estimate over the lesson's video if the lengths are close.
function fitToVideo(items, videoDuration, warnings, what) {
  if (!items.length || !videoDuration || items.some((r) => r.timing_source !== 'estimated')) return;
  const end = Math.max(...items.map((r) => r.end_s));
  const ratio = videoDuration / end;
  if (!(ratio > 0.5 && ratio < 2)) return;
  for (const r of items) {
    r.start_s = round1(r.start_s * ratio);
    r.end_s = round1(r.end_s * ratio);
    for (const l of r.lines || []) { if (l.start_s != null) l.start_s = round1(l.start_s * ratio); if (l.end_s != null) l.end_s = round1(l.end_s * ratio); }
  }
  items[items.length - 1].end_s = round3(videoDuration);
  warnings.push(`The file has no times, so the ${what} times were estimated from the word count (about ${WORDS_PER_MINUTE} words a minute) and spread over the current video (${formatTime(videoDuration, { precise: true })}). They are marked “Estimated”: check them against the cut.`);
}

// ---------- dialogue lines in free text ----------
// Reads lines such as "0:12 KIP: Hello", "[0:12–0:18] Hello", "KIP: Hello", and screenplay "KIP" / "Hello".
function textLines(units) {
  const out = [];
  const speakerCounts = new Map();
  const candidates = [];
  let pendingTime = null;
  let pendingSpeaker = null;
  let sceneNo = null;
  let section = '';
  const push = (o) => { candidates.push({ section, scene_no: sceneNo, part: o.part, ...o }); };
  for (const u of units) {
    if (u.t === 'h') {
      section = u.text;
      const m = SCENE_RE.exec(u.text);
      if (m) sceneNo = Number(m[1]);
      pendingSpeaker = null; pendingTime = null;
      continue;
    }
    if (u.t !== 'p') continue;
    const lines = u.text.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      let m;
      if (/^\d{1,5}$/.test(line)) continue; // subtitle index
      if ((m = SCENE_RE.exec(line)) && line.length <= 80 && !SPEAKER_RE.test(line)) { sceneNo = Number(m[1]); section = line; continue; }
      if ((m = LEAD_TIME_RE.exec(line))) {
        const start = parseTime(m[1]).value;
        const end = m[2] ? parseTime(m[2]).value : null;
        const rest = m[3].trim();
        if (start != null) {
          if (!rest) { pendingTime = { start, end }; continue; }
          const sp = SPEAKER_RE.exec(rest);
          if (sp && isSpeaker(sp[1])) { push({ kind: 'timed', speaker: cleanSpeaker(sp[1] + (sp[2] ? ` ${sp[2]}` : '')), body: sp[3], start_s: start, end_s: end, part: u.part }); speakerCounts.set(sp[1], (speakerCounts.get(sp[1]) || 0) + 1); }
          else push({ kind: 'timed', speaker: '', body: rest, start_s: start, end_s: end, part: u.part });
          pendingSpeaker = null;
          continue;
        }
      }
      if ((m = SPEAKER_RE.exec(line)) && isSpeaker(m[1])) {
        speakerCounts.set(m[1], (speakerCounts.get(m[1]) || 0) + 1);
        push({ kind: 'speaker', speaker: cleanSpeaker(m[1] + (m[2] ? ` ${m[2]}` : '')), rawSpeaker: m[1], body: m[3], start_s: pendingTime?.start ?? null, end_s: pendingTime?.end ?? null, part: u.part });
        pendingTime = null; pendingSpeaker = null;
        continue;
      }
      if (isScreenplayName(line)) { pendingSpeaker = line.replace(/\s*\((?:V\.?O\.?|O\.?S\.?|CONT'?D|O\.?C\.?)\)\s*$/i, ''); continue; }
      if (pendingSpeaker || pendingTime) {
        push({ kind: pendingTime ? 'timed' : 'screenplay', speaker: pendingSpeaker || '', body: line, start_s: pendingTime?.start ?? null, end_s: pendingTime?.end ?? null, part: u.part });
        pendingSpeaker = null; pendingTime = null;
        continue;
      }
      push({ kind: 'plain', speaker: '', body: line, start_s: null, end_s: null, part: u.part });
    }
  }
  // "Name: text" counts as dialogue when the name is used at least twice or is written in capitals.
  for (const c of candidates) {
    if (c.kind === 'speaker' && !((speakerCounts.get(c.rawSpeaker) || 0) >= 2 || /^[^a-z]+$/.test(c.rawSpeaker))) { c.kind = 'plain'; c.body = `${c.rawSpeaker}: ${c.body}`; c.speaker = ''; }
  }
  const structured = candidates.filter((c) => c.kind !== 'plain');
  if (structured.length >= 2) {
    for (const c of structured) out.push(c);
    return { lines: out, mode: 'dialogue', dropped: candidates.length - structured.length };
  }
  return { lines: candidates, mode: 'paragraphs', dropped: 0 };
}
function isSpeaker(name) {
  const n = name.trim().toLowerCase();
  if (!n || n.length > 30 || NOT_SPEAKERS.has(n) || n.split(/\s+/).length > 4) return false;
  if (/^(https?|www)\b/.test(n) || /\d/.test(n)) return false;
  return true;
}
function isScreenplayName(line) {
  const base = line.replace(/\s*\([^)]{1,20}\)\s*$/, '');
  return base.length >= 2 && base.length <= 30 && /^[\p{Lu}][\p{Lu}\p{M}'’.\- ]*$/u.test(base) && base.split(/\s+/).length <= 4 && !SLUG_RE.test(base) && !NOT_SPEAKERS.has(base.toLowerCase());
}

// ---------- tables → script lines / scenes ----------
function scriptRowsFromTable(tu) {
  const map = mapColumns(tu.head);
  const rows = [];
  let lastNo = null;
  for (const r of tu.rows) {
    const c = (k) => (map[k] === undefined ? '' : r.cells[map[k]]);
    if (r.cells.every(isEmptyCell)) continue;
    const no = sceneNoOf(c('no'));
    if (no != null) lastNo = no;
    const body = unquote(cellText(c('line')));
    if (!body || /^[—–-]+$/.test(body)) continue;
    const t = timeCell(c('time'));
    const e = timeCell(c('end'));
    const issues = [];
    if (t?.bad) issues.push(issue(WARN, 'time_unreadable', `Time “${t.bad.slice(0, 30)}” could not be read, so it was estimated`));
    rows.push({
      row_type: 'line', section: tu.section, scene_no: lastNo, speaker: cleanSpeaker(c('speaker')), body,
      start_s: t?.start ?? null, end_s: e?.start ?? t?.end ?? null, screen: isEmptyCell(c('screen')) ? null : cellText(c('screen')), issues,
    });
  }
  return rows;
}
function scenesFromTable(tu) {
  const map = mapColumns(tu.head);
  const scenes = [];
  for (const r of tu.rows) {
    const c = (k) => (map[k] === undefined ? '' : r.cells[map[k]]);
    if (r.cells.every(isEmptyCell)) continue;
    const no = sceneNoOf(c('no'));
    const t = timeCell(c('time'));
    const e = timeCell(c('end'));
    const lineText = map.line !== undefined ? unquote(cellText(c('line'))) : '';
    const line = lineText && !/^[—–-]+$/.test(lineText) ? { speaker: cleanSpeaker(c('speaker')), text: lineText, start_s: t?.start ?? null, end_s: null } : null;
    const prev = scenes[scenes.length - 1];
    if (no == null && prev && map.no !== undefined) {
      // continuation row (empty #): more dialogue or notes for the scene above
      if (line) prev.lines.push(line);
      if (!isEmptyCell(c('screen'))) prev.screen = [prev.screen, cellText(c('screen'))].filter(Boolean).join('\n');
      prev.images.push(...r.images);
      continue;
    }
    const visual = isEmptyCell(c('visual')) ? '' : cellText(c('visual'));
    const cast = isEmptyCell(c('cast')) ? '' : cellText(c('cast'));
    const frame = isEmptyCell(c('frame')) ? '' : cellText(c('frame'));
    const location = isEmptyCell(c('location')) ? '' : cellText(c('location'));
    const title = cellText(c('title')) || frame || location || shortTitle(visual) || shortTitle(lineText) || `Scene ${no ?? scenes.length + 1}`;
    const issues = [];
    if (t?.bad) issues.push(issue(WARN, 'time_unreadable', `Time “${t.bad.slice(0, 30)}” could not be read, so it was estimated`));
    scenes.push({
      row_type: 'scene', scene_no: no ?? scenes.length + 1, section: tu.section, title,
      camera: [location && title !== location ? location : '', isEmptyCell(c('shot')) ? '' : cellText(c('shot'))].filter(Boolean).join(' · '),
      shot: [cast ? `Characters: ${cast}` : '', visual, isEmptyCell(c('notes')) ? '' : `Notes: ${cellText(c('notes'))}`].filter(Boolean).join('\n'),
      screen: isEmptyCell(c('screen')) ? '' : cellText(c('screen')),
      animation: isEmptyCell(c('sound')) ? '' : cellText(c('sound')),
      lines: line ? [line] : [],
      start_s: t?.start ?? null, end_s: e?.start ?? t?.end ?? null,
      images: r.images.map((im, k) => ({ ...im, primary: k === 0 })), issues,
      frameRef: frame,
    });
  }
  return scenes;
}
function shortTitle(s) {
  const t = clean(s).split('\n')[0];
  if (!t) return '';
  const first = t.split(/(?<=[.!?…])\s/)[0];
  const words = first.split(/\s+/);
  return words.length <= 9 ? first.replace(/[.]$/, '') : `${words.slice(0, 8).join(' ')}…`;
}

// ---------- HTML cards → scenes ----------
const FIELD_KEYS = [
  ['screen', /on[- ]?screen|screen|graphic|caption|super|lower third|infographic/i],
  ['animation', /sound|sfx|music|audio|anim|motion|transition/i],
  ['camera', /camera|lens|angle|framing|location|setting|place/i],
  ['shot', /shot|visual|action|description|what we see|picture|scene/i],
  ['time', /^(time|timecode|tc|timing)$/i],
  ['dialogue', /dialogue|^vo$|voice|script|^lines?$|narration/i],
  ['title', /^(title|beat|moment)$/i],
];
const fieldKey = (k) => (FIELD_KEYS.find(([, re]) => re.test(k)) || [null])[0];
function sceneFromGroup(g, k) {
  const blocks = g.blocks;
  const el = g.el;
  const textLinesArr = blocks.filter((b) => b.t === 'p').flatMap((b) => b.text.split('\n')).map((s) => s.trim()).filter(Boolean);
  const heading = blocks.find((b) => b.t === 'h');
  let start = null; let end = null;
  for (const l of textLinesArr.slice(0, 6).concat(heading ? [heading.text] : [])) {
    const m = RANGE_RE.exec(l);
    if (m) { start = parseTime(m[1]).value; end = m[2] ? parseTime(m[2]).value : null; if (start != null) break; }
  }
  let no = null;
  for (const a of ['data-scene', 'data-beat', 'data-index', 'data-n', 'data-no']) if (el.attrs[a] && /^\d+$/.test(el.attrs[a])) { no = Number(el.attrs[a]); break; }
  if (no == null && el.attrs.id && /(\d{1,3})$/.test(el.attrs.id)) no = Number(/(\d{1,3})$/.exec(el.attrs.id)[1]);
  if (no == null) for (const l of textLinesArr.slice(0, 4)) { const m = /^(?:scene|beat|shot|sc\.?)?\s*#?\s*(\d{1,3})(?:\b|(?=\D))/i.exec(l); if (m && !new RegExp(`^${TC}`).test(l)) { no = Number(m[1]); break; } }
  if (no == null && heading) { const m = SCENE_RE.exec(heading.text); if (m) no = Number(m[1]); }
  const fields = {};
  const extra = [];
  for (const b of blocks.filter((x) => x.t === 'field')) {
    const key = fieldKey(b.key);
    const v = b.value && !/^[—–-]+$/.test(b.value) ? b.value : '';
    if (!v) continue;
    if (key === 'time') { const t = timeCell(v); if (t && !t.bad && start == null) { start = t.start; end = t.end; } continue; }
    if (key && key !== 'dialogue') fields[key] = [fields[key], v].filter(Boolean).join('\n');
    else extra.push(`${b.key}: ${v}`);
  }
  // dialogue: a short name line followed by a quoted line, or "NAME: text"
  const lines = [];
  const ps = blocks.filter((b) => b.t === 'p').map((b) => b.text);
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i];
    const nextP = ps[i + 1];
    if (nextP && p.length <= 40 && p.split(/\s+/).length <= 4 && /^["“‘«]/.test(nextP) && !RANGE_RE.test(p)) { lines.push({ speaker: cleanSpeaker(p), text: unquote(nextP), start_s: null, end_s: null }); i++; continue; }
    const sp = SPEAKER_RE.exec(p);
    if (sp && isSpeaker(sp[1]) && /^[^a-z]+$/.test(sp[1])) lines.push({ speaker: cleanSpeaker(sp[1]), text: unquote(sp[3]), start_s: null, end_s: null });
  }
  const used = new Set(lines.flatMap((l) => [l.speaker, l.text]));
  const leftovers = ps.filter((p) => !used.has(cleanSpeaker(p)) && !used.has(unquote(p)) && !RANGE_RE.test(p) && !/^\d{1,3}$/.test(p) && p !== heading?.text);
  const images = blocks.filter((b) => b.t === 'img').map((b, j) => ({ ...b.image, primary: j === 0 }));
  return {
    row_type: 'scene', scene_no: no ?? k + 1, title: heading?.text || shortTitle(leftovers[0] || lines[0]?.text || '') || `Scene ${no ?? k + 1}`,
    camera: fields.camera || '', shot: [fields.shot, ...extra, ...(fields.shot ? [] : leftovers)].filter(Boolean).join('\n'), screen: fields.screen || '', animation: fields.animation || '',
    lines, start_s: start, end_s: end, images, issues: [], source_ref: el.attrs.id || null,
  };
}

// ---------- text → scenes ----------
function scenesFromText(allUnits) {
  // A paragraph whose lines include "Scene 3 …" or "INT. …" is split so each marker starts its own unit.
  const units = [];
  for (const u of allUnits) {
    if (u.t !== 'p' || !u.text.includes('\n')) { units.push(u); continue; }
    let buf = [];
    const flush = () => { if (buf.length) units.push({ ...u, text: buf.join('\n') }); buf = []; };
    for (const line of u.text.split('\n')) {
      if (line.length <= 100 && (SCENE_RE.test(line) || SLUG_RE.test(line))) { flush(); units.push({ ...u, text: line }); }
      else buf.push(line);
    }
    flush();
  }
  const timedHeading = (t) => LEAD_TIME_RE.test(t) || new RegExp(String.raw`${TC}\s*(?:-->|–|—|-|to)\s*${TC}`).test(t);
  const markers = units.filter((u) => (u.t === 'h' && (SCENE_RE.test(u.text) || SLUG_RE.test(u.text) || timedHeading(u.text))) || (u.t === 'p' && u.text.length <= 100 && !u.text.includes('\n') && (SCENE_RE.test(u.text) || SLUG_RE.test(u.text))));
  let starts;
  let method;
  if (markers.length >= 2) { starts = new Set(markers); method = 'scene headings'; }
  else {
    // the heading level that has the most content under it
    const byLevel = new Map();
    for (const u of units) if (u.t === 'h') byLevel.set(u.level, (byLevel.get(u.level) || 0) + 1);
    const levels = [...byLevel.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[0] - a[0]);
    const lvl = levels.find(([level]) => units.some((u, i) => u.t === 'h' && u.level === level && units[i + 1] && units[i + 1].t !== 'h'))?.[0];
    if (lvl != null) { starts = new Set(units.filter((u) => u.t === 'h' && u.level === lvl)); method = 'headings'; }
  }
  const scenes = [];
  if (starts) {
    let cur = null;
    for (const u of units) {
      if (starts.has(u)) {
        const m = SCENE_RE.exec(u.text);
        const t = RANGE_RE.exec(u.text);
        cur = { row_type: 'scene', scene_no: m ? Number(m[1]) : scenes.length + 1, title: clean((m ? m[2] : u.text).replace(RANGE_RE, '').replace(/^[\s·:\-–—|]+|[\s·:\-–—|]+$/g, '')) || u.text, section: u.headings.slice(-2, -1)[0] || '', camera: '', shot: '', screen: '', animation: '', lines: [], start_s: t ? parseTime(t[1]).value : null, end_s: t && t[2] ? parseTime(t[2]).value : null, images: [], issues: [], body: [] };
        scenes.push(cur);
        continue;
      }
      if (!cur) continue;
      if (u.t === 'h') { cur.body.push(u.text); continue; }
      addContent(cur, u);
    }
  } else {
    method = 'paragraphs';
    for (const u of units) {
      if (u.t === 'p' && wordCount(u.text) >= 3) {
        const cur = { row_type: 'scene', scene_no: scenes.length + 1, title: shortTitle(u.text), section: u.section, camera: '', shot: '', screen: '', animation: '', lines: [], start_s: null, end_s: null, images: [], issues: [], body: [] };
        addContent(cur, u);
        scenes.push(cur);
      } else if (u.t === 'img' && scenes.length) scenes[scenes.length - 1].images.push({ ...u.image, primary: !scenes[scenes.length - 1].images.length });
    }
  }
  for (const s of scenes) {
    s.shot = [s.shot, ...s.body].filter(Boolean).join('\n');
    delete s.body;
  }
  return { scenes: scenes.slice(0, 500), method };
}
function addContent(scene, u) {
  if (u.t === 'img') { scene.images.push({ ...u.image, primary: !scene.images.length }); return; }
  if (u.t === 'field') { const k = fieldKey(u.key); if (k && k !== 'time' && k !== 'dialogue') scene[k] = [scene[k], u.value].filter(Boolean).join('\n'); else scene.body.push(`${u.key}: ${u.value}`); return; }
  if (u.t === 'table') { scene.body.push(...u.rows.map((r) => r.cells.map(cellText).filter(Boolean).join(' · '))); return; }
  if (u.t !== 'p') return;
  for (const line of u.text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    let m;
    if ((m = LEAD_TIME_RE.exec(line)) && m[3] && parseTime(m[1]).value != null) {
      const sp = SPEAKER_RE.exec(m[3]);
      if (scene.start_s == null) { scene.start_s = parseTime(m[1]).value; if (m[2] && !sp) scene.end_s = parseTime(m[2]).value; }
      if (sp && isSpeaker(sp[1])) { scene.lines.push({ speaker: cleanSpeaker(sp[1]), text: unquote(sp[3]), start_s: parseTime(m[1]).value, end_s: m[2] ? parseTime(m[2]).value : null }); continue; }
      scene.body.push(m[3]);
      continue;
    }
    if ((m = LEAD_TIME_RE.exec(line)) && !m[3] && scene.start_s == null) { scene.start_s = parseTime(m[1]).value; scene.end_s = m[2] ? parseTime(m[2]).value : null; continue; }
    if ((m = /^\s*\**([A-Za-z][A-Za-z /-]{1,24}?)\**\s*[:：]\s*(.+)$/.exec(line)) && fieldKey(m[1]) && !isScreenplayName(m[1]) && fieldKey(m[1]) !== 'dialogue') {
      const k = fieldKey(m[1]);
      if (k === 'time') { const t = timeCell(m[2]); if (t && !t.bad && scene.start_s == null) { scene.start_s = t.start; scene.end_s = t.end; } }
      else if (k === 'title') scene.title = m[2];
      else scene[k] = [scene[k], m[2]].filter(Boolean).join('\n');
      continue;
    }
    if ((m = SPEAKER_RE.exec(line)) && isSpeaker(m[1])) { scene.lines.push({ speaker: cleanSpeaker(m[1] + (m[2] ? ` ${m[2]}` : '')), text: unquote(m[3]), start_s: null, end_s: null }); continue; }
    scene.body.push(line);
  }
}

// ---------- scene timing ----------
const sceneEstimate = (s) => {
  const spoken = (s.lines || []).reduce((a, l) => a + speechSeconds(l.text), 0);
  return Math.max(3, spoken || 4);
};
function finishScenes(scenes, { videoDuration, warnings }) {
  fillTimes(scenes, sceneEstimate);
  fitToVideo(scenes, videoDuration, warnings, 'scene');
  for (const s of scenes) {
    // dialogue lines without times share the scene's time by word count
    const ls = s.lines || [];
    if (ls.length && ls.some((l) => l.start_s == null)) {
      if (ls[0].start_s == null) ls[0].start_s = s.start_s;
      const tmp = ls.map((l) => ({ start_s: l.start_s, end_s: l.end_s, text: l.text }));
      tmp.push({ start_s: s.end_s, end_s: s.end_s, text: '' });
      fillTimes(tmp, (l) => speechSeconds(l.text));
      ls.forEach((l, i) => { l.start_s = round1(tmp[i].start_s); l.end_s = round1(Math.min(tmp[i].end_s, s.end_s)); });
    } else if (ls.length) {
      ls.forEach((l, i) => { if (l.end_s == null) l.end_s = i + 1 < ls.length ? ls[i + 1].start_s : s.end_s; });
    }
    s.body = ls.map((l) => `${l.speaker ? `${l.speaker}: ` : ''}${l.text}`).join('\n');
  }
  const est = scenes.filter((s) => s.timing_source === 'estimated').length;
  if (est && est < scenes.length) warnings.push(`${est} of ${scenes.length} scenes had no time (or no end) in the file; their times were estimated from the word count and are marked “Estimated”.`);
  else if (est && !warnings.some((w) => w.includes('no times'))) warnings.push(`The file has no times, so scene times were estimated from the dialogue length (about ${WORDS_PER_MINUTE} words a minute; about 4 seconds for a scene without dialogue). They are marked “Estimated”.`);
}

// ---------- public: storyboard ----------
export function extractStoryboard(doc, { lessonPosition = null, videoDuration = null, part = null } = {}) {
  const warnings = [];
  const units = annotate(doc.blocks);
  let scenes = [];
  let method = '';
  let sel = { parts: [], chosen: '' };

  // 1. repeated cards in an HTML page
  const groups = units.filter((u) => u.t === 'group');
  if (groups.length >= 2) {
    sel = choosePart(groups, { lessonPosition, part });
    scenes = sel.units.map((g, k) => sceneFromGroup(g, k));
    method = `${scenes.length} repeated scene cards in the page`;
  }
  // 2. tables with storyboard or script columns
  if (!scenes.length) {
    const tables = units.filter((u) => u.t === 'table' && u.rows.length);
    // Prefer tables with picture columns (visual, shot, location, frame); among those, numbered or timed ones
    // (an infographics list or a cast list is not a scene list).
    const strong = tables.filter((t) => { const m = mapColumns(t.head); return m.visual !== undefined || m.shot !== undefined || m.location !== undefined || m.frame !== undefined; });
    let sbTables = strong.length ? strong : tables.filter((t) => tableKind(mapColumns(t.head)).storyboard);
    const numbered = sbTables.filter((t) => { const m = mapColumns(t.head); return m.no !== undefined || m.time !== undefined; });
    if (numbered.length) sbTables = numbered;
    if (sbTables.length) {
      sel = choosePart(sbTables, { lessonPosition, part });
      for (const t of sel.units) scenes.push(...scenesFromTable(t));
      method = `${sel.units.length === 1 ? 'a table' : `${sel.units.length} tables`} with columns ${sel.units[0].head.filter(Boolean).join(', ')}`;
      // Times and dialogue from a script table for the same part, matched by scene number.
      const scriptTables = tables.filter((t) => tableKind(mapColumns(t.head)).script && !sel.units.includes(t) && (!sel.chosen || t.part.key === sel.chosen));
      if (scriptTables.length && scenes.every((s) => s.start_s == null || !s.lines.length)) {
        const lines = scriptTables.flatMap((t) => scriptRowsFromTable(t));
        let borrowedTimes = 0; let borrowedLines = 0;
        for (const s of scenes) {
          const ls = lines.filter((l) => l.scene_no === s.scene_no);
          if (!ls.length) continue;
          if (s.start_s == null && ls[0].start_s != null) { s.start_s = ls[0].start_s; borrowedTimes++; }
          if (!s.lines.length) { s.lines = ls.map((l) => ({ speaker: l.speaker, text: l.body, start_s: l.start_s, end_s: l.end_s })); borrowedLines++; }
          if (!s.screen && ls.some((l) => l.screen)) s.screen = ls.map((l) => l.screen).filter(Boolean).join('\n');
        }
        if (borrowedTimes || borrowedLines) warnings.push(`Scene times and dialogue come from the script table “${scriptTables[0].section}” in the same file, matched by scene number (${borrowedTimes} times, ${borrowedLines} scenes with dialogue).`);
      }
    }
  }
  // 3. scene headings, other headings, then paragraphs
  if (!scenes.length) {
    const textUnits = units.filter((u) => u.t !== 'group');
    sel = choosePart(textUnits.filter((u) => u.t !== 'h' || true), { lessonPosition, part });
    const r = scenesFromText(sel.units);
    scenes = r.scenes;
    method = r.method;
    if (r.method === 'paragraphs' && scenes.length) warnings.push('No scene headings, tables or numbered scenes were found, so each paragraph became one scene. Merge or remove rows below before confirming.');
  }
  const pw = partWarning(sel, 'storyboard', lessonPosition);
  if (pw) warnings.unshift(pw);
  // renumber duplicates so every scene has its own number
  const seen = new Set();
  scenes.forEach((s, k) => { if (s.scene_no == null || seen.has(s.scene_no)) s.scene_no = Math.max(k + 1, ...[...seen].map((n) => n + 1)); seen.add(s.scene_no); });
  finishScenes(scenes, { videoDuration, warnings });
  checkTimeline(scenes, { duration: null, label: (r) => `scene ${r.scene_no}` });
  const imgs = scenes.reduce((a, s) => a + s.images.length, 0);
  if (!imgs && doc.missingImages?.length) warnings.push(`${doc.missingImages.length} image(s) are linked from the file by path and are not inside it. Add frames with “Add frame images (.zip)”.`);
  return { rows: scenes, warnings, method, parts: sel.parts, part: sel.chosen, images: imgs };
}

// ---------- public: script ----------
export function extractScript(doc, { lessonPosition = null, videoDuration = null, part = null } = {}) {
  const warnings = [];
  const units = annotate(doc.blocks);
  let rows = [];
  let method = '';
  let sel = { parts: [], chosen: '' };

  // 1. tables with a dialogue column
  const scriptTables = units.filter((u) => u.t === 'table' && u.rows.length && tableKind(mapColumns(u.head)).script);
  if (scriptTables.length) {
    sel = choosePart(scriptTables, { lessonPosition, part });
    for (const t of sel.units) rows.push(...scriptRowsFromTable(t));
    method = `${sel.units.length === 1 ? 'a table' : `${sel.units.length} tables`} with columns ${sel.units[0].head.filter(Boolean).join(', ')}`;
  }
  // 2. HTML scene cards with dialogue
  if (!rows.length) {
    const groups = units.filter((u) => u.t === 'group');
    if (groups.length >= 2) {
      sel = choosePart(groups, { lessonPosition, part });
      const scenes = sel.units.map((g, k) => sceneFromGroup(g, k));
      for (const s of scenes) {
        s.lines.forEach((l, i) => rows.push({ row_type: 'line', section: s.title, scene_no: s.scene_no, speaker: l.speaker, body: l.text, start_s: i === 0 ? s.start_s : null, end_s: null, issues: [], sceneEnd: s.end_s }));
      }
      // the last line of each scene ends where the scene ends
      for (let i = 0; i < rows.length; i++) if (rows[i].sceneEnd != null && (i + 1 === rows.length || rows[i + 1].scene_no !== rows[i].scene_no)) rows[i].end_s = rows[i].sceneEnd;
      rows.forEach((r) => delete r.sceneEnd);
      if (rows.length) method = `dialogue in ${scenes.length} scene cards`;
    }
  }
  // 3. timecoded / "SPEAKER: line" text, else paragraphs
  if (!rows.length) {
    const textUnits = units.filter((u) => u.t === 'p' || u.t === 'h');
    const all = textLines(textUnits);
    // split into parts at headings naming a video/lesson, or where times start again from zero
    let partNo = 0; let last = -1;
    for (const l of all.lines) {
      if (l.start_s != null) { if (l.start_s < last - 1) partNo++; last = l.start_s; }
      l.part = l.part?.key ? l.part : { key: partNo ? `restart ${partNo}` : '', n: partNo + 1, label: partNo ? `Times restarting at ${formatTime(l.start_s)} (block ${partNo + 1})` : '' };
    }
    if (all.lines.some((l) => l.part.key.startsWith('restart')) && !all.lines.some((l) => l.part.key && !l.part.key.startsWith('restart'))) {
      for (const l of all.lines) if (!l.part.key) l.part = { key: 'restart 0', n: 1, label: 'Times starting at 0:00 (block 1)' };
    }
    sel = choosePart(all.lines, { lessonPosition, part });
    rows = sel.units.map((l) => ({ row_type: 'line', section: l.section, scene_no: l.scene_no, speaker: l.speaker, body: unquote(l.body), start_s: l.start_s, end_s: l.end_s, issues: [] }));
    method = all.mode === 'dialogue' ? 'timecoded or “Name: line” text' : 'paragraphs';
    if (all.mode === 'dialogue' && all.dropped) warnings.push(`${all.dropped} other paragraph(s) (headings, notes, descriptions) were left out because they are not dialogue lines.`);
    if (all.mode === 'paragraphs' && rows.length) warnings.push('No speaker names, timecodes or script tables were found, so each paragraph became one line. Add speakers and remove non-script rows below before confirming.');
  }
  const pw = partWarning(sel, 'script', lessonPosition);
  if (pw) warnings.unshift(pw);
  fillTimes(rows, (r) => speechSeconds(r.body));
  fitToVideo(rows, videoDuration, warnings, 'line');
  const est = rows.filter((r) => r.timing_source === 'estimated').length;
  if (est && est < rows.length) warnings.push(`${est} of ${rows.length} lines had no time (or no end) in the file; their times were estimated from the word count (about ${WORDS_PER_MINUTE} words a minute) and are marked “Estimated”.`);
  else if (est && !warnings.some((w) => w.includes('no times'))) warnings.push(`The file has no times, so line times were estimated from the word count (about ${WORDS_PER_MINUTE} words a minute). They are marked “Estimated”.`);
  checkTimeline(rows, { label: (r, k) => `line ${k + 1}` });
  return { rows, warnings, method, parts: sel.parts, part: sel.chosen };
}
