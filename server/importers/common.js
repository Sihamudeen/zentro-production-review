import { parseRange, formatTime } from '../../public/js/timecode.js';

export const ERROR = 'error';
export const WARN = 'warn';

export function issue(level, code, message) { return { level, code, message }; }

export function decodeDataUri(uri) {
  const m = /^data:([a-z0-9.+\/-]+)?(;base64)?,(.*)$/is.exec(uri || '');
  if (!m) return null;
  const mime = (m[1] || 'application/octet-stream').toLowerCase();
  if (!/^image\/(png|jpe?g|gif|webp)$/.test(mime)) return null; // only raster images; never SVG/HTML
  const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
  return { mime, buffer: buf, ext: mime === 'image/png' ? '.png' : mime === 'image/gif' ? '.gif' : mime === 'image/webp' ? '.webp' : '.jpg' };
}

// Parse-time problems only; missing/ordering issues are computed by checkTimeline.
export function rangeIssues(parsed, raw = '') {
  const out = [];
  const shown = raw ? ` ("${String(raw).slice(0, 40)}")` : '';
  for (const p of parsed.issues) {
    if (p === 'unreadable start') out.push(issue(ERROR, 'bad_start', `Start time could not be read${shown}`));
    else if (p === 'unreadable end') out.push(issue(ERROR, 'bad_end', `End time could not be read${shown}`));
    else if (p === 'ambiguous range') out.push(issue(ERROR, 'ambiguous', `Timecode has more than two times${shown}`));
    else if (p === 'read as frame timecode' || p === 'start read as frame timecode') out.push(issue(WARN, 'ambiguous', `Frame timecode read at 25 fps${shown}; check it`));
  }
  return out;
}

export const PARSE_CODES = new Set(['bad_start', 'bad_end', 'ambiguous']);
const COMPUTED = new Set(['overlap', 'gap', 'beyond_clip', 'missing_start', 'missing_end', 'end_before_start', 'line_outside']);

// Parse a dialogue block such as "00:00–00:02  KIP\nHey, are you ready?\n\n00:02–00:04  Toshi\nWelcome".
export function parseDialogueText(textValue) {
  const lines = [];
  if (!textValue) return lines;
  const blocks = String(textValue).replace(/\r/g, '').split(/\n\s*\n/);
  for (const block of blocks) {
    const b = block.trim();
    if (!b) continue;
    const [head, ...rest] = b.split('\n');
    const m = /^\s*([\d:.,]+\s*(?:–|—|-|to)\s*[\d:.,]+|[\d:.,]+)\s+(.+?)\s*$/.exec(head);
    if (m && rest.length) {
      const r = parseRange(m[1]);
      lines.push({ speaker: m[2].trim(), text: rest.join('\n').trim(), start_s: r.start, end_s: r.end, rawTime: m[1], timeIssues: r.issues });
    } else if (m && !rest.length) {
      // "00:00–00:02 KIP: text" on one line
      const mm = /^(.+?):\s+(.+)$/.exec(m[2]);
      const r = parseRange(m[1]);
      lines.push({ speaker: mm ? mm[1] : '', text: mm ? mm[2] : m[2], start_s: r.start, end_s: r.end, rawTime: m[1], timeIssues: r.issues });
    } else {
      lines.push({ speaker: '', text: b, start_s: null, end_s: null, rawTime: '', timeIssues: ['missing start', 'missing end'] });
    }
  }
  return lines;
}

// Compute ordering issues across a timeline of rows (scenes or script lines).
export function checkTimeline(rows, { duration = null, label = (r, k) => `Row ${k + 1}` } = {}) {
  let prev = null;
  rows.forEach((r, k) => {
    r.issues = (r.issues || []).filter((i) => !COMPUTED.has(i.code));
    if (r.row_type === 'section') return;
    const has = (c) => r.issues.some((i) => i.code === c);
    if ((r.start_s === null || r.start_s === undefined) && !has('bad_start')) r.issues.push(issue(ERROR, 'missing_start', 'Start time is missing'));
    if ((r.end_s === null || r.end_s === undefined) && !has('bad_end')) r.issues.push(issue(ERROR, 'missing_end', 'End time is missing'));
    if (r.start_s != null && r.end_s != null && r.end_s <= r.start_s) r.issues.push(issue(ERROR, 'end_before_start', 'End is not after start'));
    if (duration && r.end_s != null && r.end_s > duration + 0.05) r.issues.push(issue(WARN, 'beyond_clip', `Ends after the clip length (${formatTime(duration)})`));
    if (prev && r.start_s != null && prev.end_s != null) {
      if (r.start_s < prev.end_s - 0.05) r.issues.push(issue(ERROR, 'overlap', `Starts before ${label(prev, k - 1)} ends (${formatTime(prev.end_s)})`));
      else if (r.start_s > prev.end_s + 0.05) r.issues.push(issue(WARN, 'gap', `${formatTime(r.start_s - prev.end_s)} gap after ${label(prev, k - 1)}`));
    }
    if (Array.isArray(r.lines) && r.start_s != null && r.end_s != null) {
      const outside = r.lines.filter((l) => l.start_s != null && l.end_s != null && (l.start_s < r.start_s - 0.05 || l.end_s > r.end_s + 0.05));
      if (outside.length) r.issues.push(issue(WARN, 'line_outside', `${outside.length} dialogue line(s) fall outside the scene range`));
    }
    if (r.start_s != null || r.end_s != null) prev = r;
  });
  return rows;
}

export function cleanCell(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/ /g, ' ').replace(/[ \t]+\n/g, '\n').trim();
}
