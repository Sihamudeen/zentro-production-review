// Importers for the HTML layouts the Pocketfolio team already uses:
//  - "visual-storyboard": Video 1 visual storyboards (article.shot with header.slate "NN / total" and <time>)
//  - "storyboard": illustrated / draft review storyboards (article.scene with .scene-head)
//  - "learning-script": Video learning scripts (article.scene with .fnum and .ln2 lines)
//  - "roadmap": course roadmap with table.vtable lesson scripts (#script1, #script2, ...)
import { parseHTML, qsa, qs, cleanText, rawText, hasClass, nextSibling, walk } from '../lib/html.js';
import { parseRange, parseTime, formatTime, formatRange } from '../../public/js/timecode.js';
import { decodeDataUri, rangeIssues, checkTimeline, parseDialogueText } from './common.js';

export function detectHtmlLayout(root) {
  const shots = qsa(root, 'article.shot');
  if (shots.length && shots.some((s) => qs(s, 'header.slate'))) return 'visual-storyboard';
  const scenes = qsa(root, 'article.scene');
  if (scenes.length && scenes.some((s) => qs(s, '.scene-head'))) return 'storyboard';
  if (scenes.length && scenes.some((s) => qs(s, '.fnum'))) return 'learning-script';
  if (qsa(root, 'table.vtable').length) return 'roadmap';
  return null;
}

function speakerName(s) {
  const t = cleanText(s);
  return t.replace(/:$/, '');
}

// ---------- storyboard layout ----------
function parseStoryboardLayout(root) {
  const rows = [];
  const warnings = [];
  for (const art of qsa(root, 'article.scene')) {
    const head = qs(art, '.scene-head');
    if (!head) continue;
    const label = cleanText(qs(head, 'b'));
    const numFromLabel = /(\d+)/.exec(label);
    const sceneNo = art.attrs['data-index'] ? parseInt(art.attrs['data-index'], 10) : numFromLabel ? parseInt(numFromLabel[1], 10) : rows.length + 1;
    const rawTime = cleanText(qs(head, 'time'));
    const range = parseRange(rawTime);
    const title = cleanText(qs(head, 'h2'));
    const notes = qs(art, '.notes');
    const camera = cleanText(qs(art, '.camera'));
    const byHeading = {};
    for (const h3 of notes ? qsa(notes, 'h3') : []) {
      const key = cleanText(h3).toLowerCase();
      const p = nextSibling(h3);
      if (p && p.tag === 'p') byHeading[key] = cleanText(p);
    }
    const lines = qsa(art, 'ul.dialogue li').map((li) => {
      const r = parseRange(cleanText(qs(li, 'time')));
      return { speaker: speakerName(qs(li, '.speaker')), text: cleanText(qs(li, 'p')), start_s: r.start, end_s: r.end };
    });
    const intro = notes ? qs(notes, '.section-intro') : null;
    const screenParts = qsa(art, '.board-display').map((b) => cleanText(b, { blocks: true })).filter(Boolean);
    const images = [];
    for (const fig of qsa(art, 'figure')) {
      const img = qs(fig, 'img');
      if (!img) continue;
      const decoded = decodeDataUri(img.attrs.src);
      if (!decoded) continue;
      const caption = cleanText(qs(fig, 'figcaption'));
      images.push({ ...decoded, caption, alt: img.attrs.alt || '', name: `scene-${String(sceneNo).padStart(2, '0')}-${images.length + 1}${decoded.ext}` });
    }
    // Primary thumbnail: a generated/draft frame first, otherwise the first image.
    const primary = images.find((i) => /generated|draft frame/i.test(i.caption) && !/before|reveal/i.test(i.caption)) || images[0] || null;
    if (primary) primary.primary = true;
    rows.push({
      row_type: 'scene',
      scene_no: sceneNo,
      source_ref: art.attrs.id || null,
      title,
      camera,
      shot: byHeading['shot and action'] || '',
      animation: byHeading['animation and sound'] || '',
      screen: [intro ? cleanText(intro) : '', ...screenParts].filter(Boolean).join('\n'),
      body: lines.map((l) => `${l.speaker}: ${l.text}`).join('\n'),
      start_s: range.start,
      end_s: range.end,
      lines,
      images,
      issues: rangeIssues(range, rawTime),
    });
  }
  // embedded review comments (the HTML's own portable comment store)
  const comments = [];
  const data = qs(root, 'script#review-data');
  if (data) {
    try {
      const parsed = JSON.parse(rawText(data));
      for (const c of Array.isArray(parsed.comments) ? parsed.comments : []) {
        if (!c || typeof c.text !== 'string' || typeof c.author !== 'string' || !Number.isInteger(c.scene)) continue;
        comments.push({ scene_no: c.scene, author: c.author.slice(0, 80), body: c.text.slice(0, 5000), created_at: typeof c.created === 'string' ? c.created : null, external_id: String(c.id || '') });
      }
    } catch {
      warnings.push('Embedded review comments could not be read.');
    }
  }
  const title = cleanText(qs(root, 'h1')) || cleanText(qs(root, 'title'));
  return { layout: 'storyboard', title, rows, comments, warnings };
}

// ---------- visual storyboard layout (Video 1 "Visual Storyboard" v2–v5) ----------
// <article class="shot" id="beat-N" data-title="Shot name">
//   <header class="slate"><span>Section</span><b>NN / total</b><time>m:ss–m:ss</time></header>
//   <figure class="visual …"><img alt="…" src="data:…"><div class="panel">board copy</div></figure>
//   <div class="notes"><div><h3>Shot</h3><p class="dialogue"><b>Speaker</b><span>Line</span></p>…</div>
//     <div><p>Direction</p><p class="sound"><strong>Sound and build</strong> …</p></div></div>
// </article>
// Header stats (<p class="stats"><span>2:24</span><span>34 beats</span>) and the beat index
// (<select id="jump"><option>03 · 0:06–0:11</option>) are cross-checked against the beats.
const BOARD_BLOCK = new Set(['p', 'div', 'li', 'tr', 'h2', 'h3', 'h4', 'h5', 'dl', 'table', 'ul', 'ol', 'figcaption', 'section']);
const BOARD_SPACED = new Set(['td', 'th', 'dt', 'dd', 'b', 'strong', 'span', 'em']);

// Board/panel copy as short readable lines ("Toshi $20", "A One bank keeps the only copy").
function boardText(node) {
  const out = [];
  let line = '';
  const flush = () => { const t = line.replace(/\s+/g, ' ').trim(); if (t) out.push(t); line = ''; };
  const visit = (n) => {
    if (n.text !== undefined) { line += n.text; return; }
    if (['script', 'style', 'svg', 'img'].includes(n.tag)) return;
    const block = BOARD_BLOCK.has(n.tag);
    if (block) flush();
    for (const c of n.children) visit(c);
    if (block) flush();
    else if (BOARD_SPACED.has(n.tag)) line += ' ';
  };
  visit(node);
  flush();
  return out.join('\n');
}

function parseVisualStoryboard(root) {
  const rows = [];
  const warnings = [];
  let totalFromSlate = null;
  const shots = qsa(root, 'article.shot').filter((a) => qs(a, 'header.slate'));
  shots.forEach((art, k) => {
    const slate = qs(art, 'header.slate');
    const label = cleanText(qs(slate, 'b'));
    const m = /(\d+)\s*(?:\/\s*(\d+))?/.exec(label);
    const idNum = /(\d+)$/.exec(art.attrs.id || '');
    const sceneNo = m ? parseInt(m[1], 10) : idNum ? parseInt(idNum[1], 10) : k + 1;
    if (m && m[2] && totalFromSlate === null) totalFromSlate = parseInt(m[2], 10);
    const rawTime = cleanText(qs(slate, 'time'));
    const range = parseRange(rawTime);
    const notes = qs(art, '.notes');
    const title = cleanText(art.attrs['data-title'] || '') || cleanText(notes ? qs(notes, 'h3') : null) || `Beat ${sceneNo}`;
    const lines = (notes ? qsa(notes, 'p.dialogue') : []).map((p) => ({ speaker: speakerName(qs(p, 'b')), text: cleanText(qs(p, 'span')), start_s: null, end_s: null }))
      .filter((l) => l.text);
    const direction = notes ? qsa(notes, 'p').filter((p) => !hasClass(p, 'dialogue') && !hasClass(p, 'sound')).map((p) => cleanText(p)).filter(Boolean).join('\n') : '';
    const soundEl = notes ? qs(notes, 'p.sound') : null;
    let sound = cleanText(soundEl);
    const soundLabel = soundEl ? cleanText(qs(soundEl, 'strong')) : '';
    if (soundLabel && sound.startsWith(soundLabel)) sound = sound.slice(soundLabel.length).trim();
    const fig = qs(art, 'figure');
    const panel = fig ? qs(fig, '.panel') : null;
    const images = [];
    for (const img of fig ? qsa(fig, 'img') : []) {
      const decoded = decodeDataUri(img.attrs.src);
      if (!decoded) continue;
      const alt = cleanText(img.attrs.alt || '');
      const caption = panel ? `Background frame, board copy added in the edit${alt ? ` · ${alt}` : ''}` : alt || 'Frame';
      images.push({ ...decoded, caption, alt, name: `beat-${String(sceneNo).padStart(2, '0')}-${images.length + 1}${decoded.ext}` });
    }
    if (images[0]) images[0].primary = true;
    rows.push({
      row_type: 'scene',
      scene_no: sceneNo,
      source_ref: art.attrs.id || null,
      section: cleanText(qs(slate, 'span')),
      title,
      camera: '',
      shot: direction,
      animation: sound,
      screen: panel ? boardText(panel) : '',
      body: lines.map((l) => `${l.speaker}: ${l.text}`).join('\n'),
      start_s: range.start,
      end_s: range.end,
      lines,
      images,
      issues: rangeIssues(range, rawTime),
    });
  });

  // Cross-checks against what the file says about itself.
  const stats = qsa(root, 'p.stats span').map((s) => cleanText(s));
  const declaredBeats = (() => { for (const s of stats) { const b = /^(\d+)\s+beats?$/i.exec(s); if (b) return parseInt(b[1], 10); } return totalFromSlate; })();
  const declaredDuration = (() => { for (const s of stats) { if (/^\d+:\d{2}(?:\.\d+)?$/.test(s)) return parseTime(s).value; } return null; })();
  if (declaredBeats !== null && declaredBeats !== rows.length) warnings.push(`The file says it has ${declaredBeats} beats, but ${rows.length} were found.`);
  const lastEnd = rows.reduce((mx, r) => (r.end_s != null && r.end_s > mx ? r.end_s : mx), 0);
  if (declaredDuration !== null && rows.length && Math.abs(lastEnd - declaredDuration) > 0.5) {
    warnings.push(`The file says the storyboard runs ${formatTime(declaredDuration)}, but the last beat ends at ${formatTime(lastEnd)}.`);
  }
  const seen = new Set();
  for (const r of rows) { if (seen.has(r.scene_no)) warnings.push(`Beat number ${r.scene_no} appears more than once.`); seen.add(r.scene_no); }
  const index = qsa(root, 'select#jump option');
  const differs = [];
  for (const opt of index) {
    const no = parseInt(opt.attrs.value, 10);
    const tm = /(\d[\d:.]*\s*[–—-]\s*\d[\d:.]*)\s*$/.exec(cleanText(opt));
    const row = rows.find((r) => r.scene_no === no);
    if (!row || !tm) continue;
    const ir = parseRange(tm[1]);
    if (ir.start !== row.start_s || ir.end !== row.end_s) differs.push(`beat ${no}: index ${formatRange(ir.start, ir.end)}, slate ${formatRange(row.start_s, row.end_s)}`);
  }
  if (differs.length) warnings.push(`The beat index at the top of the file disagrees with ${differs.length} beat slate(s) (${differs.slice(0, 4).join('; ')}${differs.length > 4 ? '; …' : ''}). The slate times were used.`);
  const missingImages = rows.filter((r) => !r.images.length).map((r) => r.scene_no);
  if (missingImages.length) warnings.push(`${missingImages.length} beat(s) are drawn only with HTML board graphics and have no frame image (${missingImages.join(', ')}). Their board copy is imported as text; open the original to see them.`);
  warnings.push('Dialogue lines in this layout have no times of their own; each line belongs to its beat’s range.');
  const title = cleanText(qs(root, 'h1')) || cleanText(qs(root, 'title'));
  return { layout: 'visual-storyboard', title, rows, comments: [], warnings, declared: { beats: declaredBeats, duration: declaredDuration } };
}

// ---------- learning-script layout (used as storyboard or script source) ----------
function parseLearningScript(root) {
  const scenes = [];
  let section = '';
  walk(root, (el) => {
    if (!el.tag) return true;
    if (hasClass(el, 'sech')) { section = cleanText(el); return 'skip'; }
    if (el.tag === 'article' && hasClass(el, 'scene')) {
      const label = cleanText(qs(el, '.fnum'));
      const num = /(\d+)/.exec(label);
      const capEl = qs(el, '.cap');
      let cap = cleanText(capEl);
      const caph = capEl ? cleanText(qs(capEl, '.caph')) : '';
      if (caph && cap.startsWith(caph)) cap = cap.slice(caph.length).trim();
      const wb = qs(el, '.wb');
      const lines = qsa(el, '.ln2').map((ln) => {
        const rawTime = cleanText(qs(ln, '.tm'));
        const r = parseRange(rawTime);
        return { speaker: speakerName(qs(ln, '.who')), text: cleanText(qs(ln, 'p')), start_s: r.start, end_s: r.end, rawTime, timeIssues: r.issues };
      });
      scenes.push({ scene_no: num ? parseInt(num[1], 10) : scenes.length + 1, section, screen: cleanText(wb, { blocks: true }), title: cleanText(qs(el, '.bt')), shot: cap, lines });
      return 'skip';
    }
    return true;
  });
  const title = cleanText(qs(root, 'h1')) || cleanText(qs(root, 'title'));
  return { title, scenes };
}

// ---------- roadmap layout ----------
function parseRoadmapScript(root, lessonPosition) {
  const panel = lessonPosition ? qs(root, `#script${lessonPosition}`) : null;
  // A roadmap with per-lesson panels but none for this lesson has no script for it yet.
  if (lessonPosition && !panel && qsa(root, '.spanel').length) return null;
  const tables = panel ? qsa(panel, 'table.vtable') : qsa(root, 'table.vtable');
  if (!tables.length) return null;
  const table = tables[0];
  const heading = panel ? cleanText(qs(panel, 'h4')) : '';
  const rows = [];
  let section = '';
  for (const tr of qsa(table, 'tr')) {
    if (qs(tr, 'th')) continue;
    if (hasClass(tr, 'vsec')) { section = cleanText(tr); continue; }
    const tds = tr.children.filter((c) => c.tag === 'td');
    if (!tds.length) continue;
    const rawTime = cleanText(tds[0]);
    const r = parseRange(rawTime);
    const isPause = hasClass(tr, 'vpause');
    rows.push({
      row_type: isPause ? 'pause' : 'line',
      section,
      speaker: isPause ? '' : speakerName(tds[1]),
      body: cleanText(tds[2] || tds[tds.length - 1]),
      start_s: r.start,
      end_s: r.end,
      issues: rangeIssues(r, rawTime),
    });
  }
  return { title: heading, rows };
}

export function importStoryboardHtml(html) {
  const root = parseHTML(html);
  const layout = detectHtmlLayout(root);
  if (layout === 'visual-storyboard') {
    const out = parseVisualStoryboard(root);
    checkTimeline(out.rows, { label: (r) => `scene ${r.scene_no}` });
    return { ...out, format: 'html-visual-storyboard' };
  }
  if (layout === 'storyboard') {
    const out = parseStoryboardLayout(root);
    checkTimeline(out.rows, { label: (r) => `scene ${r.scene_no}` });
    return { ...out, format: 'html-storyboard' };
  }
  if (layout === 'learning-script') {
    const ls = parseLearningScript(root);
    const rows = ls.scenes.map((s) => {
      const starts = s.lines.map((l) => l.start_s).filter((v) => v != null);
      const ends = s.lines.map((l) => l.end_s).filter((v) => v != null);
      return {
        row_type: 'scene', scene_no: s.scene_no, title: s.title || s.section, camera: '', shot: s.shot, animation: '', screen: s.screen,
        section: s.section, lines: s.lines.map(({ rawTime, timeIssues, ...l }) => l),
        body: s.lines.map((l) => `${l.speaker}: ${l.text}`).join('\n'),
        start_s: starts.length ? Math.min(...starts) : null, end_s: ends.length ? Math.max(...ends) : null, images: [], issues: [],
      };
    });
    checkTimeline(rows, { label: (r) => `scene ${r.scene_no}` });
    return { layout, format: 'html-learning-script', title: ls.title, rows, comments: [], warnings: ['Scene times were derived from the first and last dialogue line in each scene.'] };
  }
  throw new Error('This HTML file is not a recognised storyboard layout. Supported: Video 1 visual storyboard HTML, Pocketfolio illustrated/draft storyboard HTML, Video learning script HTML.');
}

export function importScriptHtml(html, { lessonPosition } = {}) {
  const root = parseHTML(html);
  const layout = detectHtmlLayout(root);
  let rows = [];
  let title = '';
  let format = '';
  if (layout === 'roadmap') {
    const r = parseRoadmapScript(root, lessonPosition);
    if (!r) throw new Error(`The roadmap has no script table for lesson ${lessonPosition}.`);
    rows = r.rows; title = r.title; format = 'html-roadmap-script';
  } else if (layout === 'learning-script') {
    const ls = parseLearningScript(root);
    title = ls.title; format = 'html-learning-script';
    for (const s of ls.scenes) {
      for (const l of s.lines) rows.push({ row_type: 'line', section: s.section, scene_no: s.scene_no, speaker: l.speaker, body: l.text, start_s: l.start_s, end_s: l.end_s, issues: rangeIssues({ issues: l.timeIssues }, l.rawTime) });
    }
  } else if (layout === 'storyboard') {
    const sb = parseStoryboardLayout(root);
    title = sb.title; format = 'html-storyboard-dialogue';
    for (const s of sb.rows) for (const l of s.lines) rows.push({ row_type: 'line', section: s.title, scene_no: s.scene_no, speaker: l.speaker, body: l.text, start_s: l.start_s, end_s: l.end_s, issues: [] });
  } else {
    throw new Error('This HTML file has no recognised script table. Supported: course roadmap script tables, Video learning script HTML, Pocketfolio storyboard HTML.');
  }
  checkTimeline(rows, { label: (r, k) => `line ${k + 1}` });
  return { layout, format, title, rows, warnings: [] };
}

export { parseDialogueText };
