// Video scene detection with ffmpeg (local, free): per-frame scene-change scores, cut picking, short-shot merging,
// thumbnails, and matching the cuts to a storyboard's scene starts.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MIN_SHOT = 1.5; // seconds; shorter shots are merged into a neighbour
export const MATCH_WINDOW = 2.5; // seconds between a storyboard scene start and a cut
const THRESHOLDS = [0.06, 0.08, 0.1, 0.15, 0.2, 0.3, 0.4];
const round3 = (n) => Math.round(n * 1000) / 1000;

function runFfmpeg(args, onLine) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { reject(e); return; }
    let buf = '';
    let tail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      buf += d;
      let k;
      while ((k = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, k); buf = buf.slice(k + 1); if (onLine) onLine(line); tail = (tail + line + '\n').slice(-2000); }
    });
    child.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('ffmpeg is not installed on this computer, so scenes cannot be found automatically. Install it with “brew install ffmpeg”.') : e));
    child.on('close', (code) => {
      if (buf && onLine) onLine(buf);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg could not read this video (exit ${code}). ${tail.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)}`));
    });
  });
}

// Scene-change score of every frame (0 = same picture, 1 = completely different).
export async function frameScores(filePath) {
  const frames = [];
  let cur = null;
  await runFfmpeg(['-hide_banner', '-nostats', '-loglevel', 'info', '-i', filePath, '-an', '-sn', '-dn', '-vf', "scale=160:-2,select='gte(scene\\,0)',metadata=print", '-f', 'null', '-'], (line) => {
    let m;
    if ((m = /frame:(\d+)\s+pts:\S+\s+pts_time:([\d.]+)/.exec(line))) cur = { n: Number(m[1]), t: Number(m[2]), s: 0 };
    else if ((m = /lavfi\.scene_score=([\d.]+)/.exec(line)) && cur) { cur.s = Number(m[1]); frames.push(cur); cur = null; }
  });
  if (!frames.length) throw new Error('No video frames could be read from this file.');
  return frames;
}

// Pick cuts: local peaks above a threshold, at most one per second; raise the threshold for busy footage.
export function pickScenes(frames, duration, { minShot = MIN_SHOT } = {}) {
  const end = duration || frames[frames.length - 1].t;
  let result = null;
  for (const T of THRESHOLDS) {
    const peaks = [];
    let close = 0; // picture changes less than a second apart count as one cut (a very short shot or a flash)
    for (let i = 1; i < frames.length; i++) {
      const f = frames[i];
      if (f.s < T || f.s < frames[i - 1].s || (frames[i + 1] && f.s < frames[i + 1].s)) continue;
      const last = peaks[peaks.length - 1];
      if (last && f.t - last.t < 1) { close++; if (f.s > last.s) peaks[peaks.length - 1] = f; } else peaks.push(f);
    }
    const bounds = [{ t: 0, s: Infinity }, ...peaks.filter((p) => p.t > 0.04 && p.t < end - 0.04), { t: end, s: Infinity }];
    let merged = close;
    for (;;) {
      let idx = -1;
      for (let i = 0; i < bounds.length - 1; i++) if (bounds[i + 1].t - bounds[i].t < minShot) { idx = i; break; }
      if (idx < 0 || bounds.length <= 2) break;
      // drop the weaker of the two cuts around the short shot (never the start or the end of the video)
      const left = idx;
      const right = idx + 1;
      const drop = left === 0 ? right : right === bounds.length - 1 ? left : bounds[left].s <= bounds[right].s ? left : right;
      bounds.splice(drop, 1);
      merged++;
    }
    const scenes = [];
    for (let i = 0; i < bounds.length - 1; i++) scenes.push({ start: round3(bounds[i].t), end: round3(bounds[i + 1].t), score: i === 0 ? null : round3(bounds[i].s) });
    result = { threshold: T, cuts: peaks.length + close, merged, scenes };
    if (scenes.length <= Math.max(2, end / 2.5)) break;
  }
  return result;
}

// One small JPEG per scene, taken just after the cut, in a single ffmpeg pass.
export async function sceneThumbnails(filePath, frames, scenes, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const picks = scenes.slice(0, 400).map((s) => {
    const at = s.start + Math.min(0.5, (s.end - s.start) / 2);
    let best = frames[0];
    for (const f of frames) { if (Math.abs(f.t - at) < Math.abs(best.t - at)) best = f; if (f.t > at + 1) break; }
    return best.n;
  });
  const uniq = [...new Set(picks)].sort((a, b) => a - b);
  const expr = uniq.map((n) => `eq(n\\,${n})`).join('+');
  await runFfmpeg(['-hide_banner', '-nostats', '-loglevel', 'error', '-i', filePath, '-an', '-sn', '-dn', '-vf', `select='${expr}',scale=320:-2`, '-fps_mode', 'vfr', '-q:v', '5', '-f', 'image2', path.join(outDir, 'thumb-%04d.jpg')]);
  const files = fs.readdirSync(outDir).filter((f) => /^thumb-\d+\.jpg$/.test(f)).sort();
  const byFrame = new Map(uniq.map((n, i) => [n, files[i] ? path.join(outDir, files[i]) : null]));
  return picks.map((n) => byFrame.get(n) || null);
}

// Match storyboard scene starts to the nearest cut within the window, in order, each cut used once.
export function matchStoryboard(sbRows, scenes, { window = MATCH_WINDOW } = {}) {
  const starts = scenes.map((s) => s.start);
  // Scenes timed by ear have no cut of their own (they start mid-shot), so they are not matched.
  const rows = sbRows.filter((r) => r.start_s != null && r.timing_source !== 'ear').sort((a, b) => a.start_s - b.start_s);
  const keptEar = sbRows.filter((r) => r.start_s != null && r.timing_source === 'ear').length;
  const items = [];
  let j = 0;
  for (const r of rows) {
    let best = -1;
    let bd = Infinity;
    for (let k = j; k < starts.length; k++) {
      const d = Math.abs(starts[k] - r.start_s);
      if (d < bd) { bd = d; best = k; }
      if (starts[k] > r.start_s + window) break;
    }
    if (best >= 0 && bd <= window) { items.push({ row_id: r.id, scene_no: r.scene_no, planned: r.start_s, cut: starts[best], delta: round3(starts[best] - r.start_s) }); j = best + 1; }
    else items.push({ row_id: r.id, scene_no: r.scene_no, planned: r.start_s, cut: null, delta: null });
  }
  const m = items.filter((i) => i.cut != null);
  const abs = m.map((i) => Math.abs(i.delta)).sort((a, b) => a - b);
  return {
    total: items.length, matched: m.length, kept_ear: keptEar, moved: m.filter((i) => Math.abs(i.delta) > 0.2).length,
    median_offset: abs.length ? round3(abs[Math.floor(abs.length / 2)]) : null, max_offset: abs.length ? round3(abs[abs.length - 1]) : null, items,
  };
}
