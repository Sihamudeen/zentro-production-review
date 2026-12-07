// Timecode parsing and formatting shared by the browser app and the server importers.
// Seconds are stored as REAL values with millisecond precision.

const DASHES = /\s*(?:–|—|‒|−|-{1,2}|\bto\b|~|→)\s*/i;

export function round3(n) { return Math.round(n * 1000) / 1000; }

// Parse a single time. Returns { value, issue } where value is seconds or null.
export function parseTime(input, { fps = 25 } = {}) {
  if (input === null || input === undefined) return { value: null, issue: 'missing' };
  if (typeof input === 'number') return Number.isFinite(input) && input >= 0 ? { value: round3(input) } : { value: null, issue: 'invalid' };
  let s = String(input).trim().replace(/ /g, ' ');
  if (!s) return { value: null, issue: 'missing' };
  if (/^(?:\?+|tbc|tbd|n\/a|—|-)$/i.test(s)) return { value: null, issue: 'missing' };
  s = s.replace(/^@/, '');
  let m;
  // 1m05s / 65s / 1m / 1.5s
  if ((m = /^(?:(\d+)\s*h\s*)?(?:(\d+)\s*m(?:in)?\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec)?)?$/i.exec(s)) && (m[1] || m[2] || m[3])) {
    return { value: round3((+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0))) };
  }
  // plain number = seconds
  if (/^\d+(?:\.\d+)?$/.test(s)) return { value: round3(parseFloat(s)) };
  // colon forms
  const parts = s.split(':');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p, k) => (k === parts.length - 1 ? /^\d+(?:[.,]\d+)?$/ : /^\d+$/).test(p))) {
    const nums = parts.map((p) => parseFloat(p.replace(',', '.')));
    if (parts.length === 2) {
      const [mm, ss] = nums;
      if (ss >= 60) return { value: null, issue: 'invalid' };
      return { value: round3(mm * 60 + ss) };
    }
    if (parts.length === 3) {
      const [a, b, c] = nums;
      if (b >= 60 || c >= 60) return { value: null, issue: 'invalid' };
      return { value: round3(a * 3600 + b * 60 + c) };
    }
    // HH:MM:SS:FF — frame-based timecode, interpreted at the given fps and flagged for review
    const [h, mi, se, fr] = nums;
    if (mi >= 60 || se >= 60 || fr >= fps) return { value: null, issue: 'invalid' };
    return { value: round3(h * 3600 + mi * 60 + se + fr / fps), issue: 'ambiguous' };
  }
  return { value: null, issue: 'invalid' };
}

// Parse a range such as "0:00–0:04", "00:31 - 00:46", "1:05". Returns { start, end, issues: [] }.
export function parseRange(input, opts) {
  const issues = [];
  if (input === null || input === undefined || String(input).trim() === '') {
    return { start: null, end: null, issues: ['missing start', 'missing end'] };
  }
  const s = String(input).trim();
  const pieces = s.split(DASHES).filter((p) => p !== '');
  if (pieces.length === 1) {
    const a = parseTime(pieces[0], opts);
    if (a.value === null) issues.push(a.issue === 'missing' ? 'missing start' : 'unreadable start');
    else if (a.issue === 'ambiguous') issues.push('start read as frame timecode');
    issues.push('missing end');
    return { start: a.value, end: null, issues };
  }
  if (pieces.length > 2) issues.push('ambiguous range');
  const a = parseTime(pieces[0], opts);
  const b = parseTime(pieces[pieces.length - 1], opts);
  if (a.value === null) issues.push(a.issue === 'missing' ? 'missing start' : 'unreadable start');
  if (b.value === null) issues.push(b.issue === 'missing' ? 'missing end' : 'unreadable end');
  if (a.issue === 'ambiguous' || b.issue === 'ambiguous') issues.push('read as frame timecode');
  if (a.value !== null && b.value !== null && b.value <= a.value) issues.push('end is not after start');
  return { start: a.value, end: b.value, issues };
}

// Excel stores times as fractions of a day.
export function excelTime(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return { value: null, issue: 'invalid' };
  if (n < 1) return { value: round3(n * 86400) };
  return { value: round3(n), issue: 'ambiguous' };
}

export function formatTime(sec, { precise = false } = {}) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  const neg = sec < 0;
  let t = Math.abs(sec);
  if (precise === 'auto') precise = Math.abs(t - Math.round(t)) > 0.001;
  if (!precise) t = Math.floor(t + 1e-6);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t - h * 3600 - m * 60;
  const ss = precise ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0');
  const body = h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  return (neg ? '-' : '') + body;
}

export function formatRange(start, end, opts) {
  if (start === null || start === undefined) return '—';
  if (end === null || end === undefined) return formatTime(start, opts);
  return `${formatTime(start, opts)}–${formatTime(end, opts)}`;
}

// Validate a comment range against a clip length. Returns an error message or null.
export function validateRange(start, end, duration) {
  if (start === null || start === undefined || !Number.isFinite(start)) return 'Enter a start time.';
  if (start < 0) return 'Start time cannot be negative.';
  const tol = 0.05;
  if (Number.isFinite(duration) && duration > 0 && start > duration + tol) return `Start is after the end of the clip (${formatTime(duration, { precise: true })}).`;
  if (end !== null && end !== undefined) {
    if (!Number.isFinite(end)) return 'End time is not a valid time.';
    if (end <= start) return 'End time must be after the start time.';
    if (Number.isFinite(duration) && duration > 0 && end > duration + tol) return `End is after the end of the clip (${formatTime(duration, { precise: true })}).`;
  }
  return null;
}
