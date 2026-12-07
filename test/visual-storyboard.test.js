// Parser test for the Video 1 "Visual Storyboard" HTML layout (article.shot + header.slate).
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { importStoryboardHtml, detectHtmlLayout } from '../server/importers/html-import.js';
import { parseHTML } from '../server/lib/html.js';
import { checkTimeline } from '../server/importers/common.js';
import { SOURCES } from '../server/seed.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

// Small fixture in the same shape as the team's file (test data, not lesson content).
function fixture({ stats = '<span>0:09</span><span>3 beats</span>', times = ['0:00–0:03', '0:03–0:06', '0:06–0:09'], index = times } = {}) {
  const beat = (n, time, inner) => `
<article class="shot" id="beat-${n}" data-title="Shot ${n}">
  <header class="slate"><span>Section ${n < 3 ? 'A' : 'B'}</span><b>0${n} / 3</b><time>${time}</time></header>
  ${inner}
</article>`;
  return `<!doctype html><html><head><title>Fixture</title><style>.x{}</style></head><body>
<header class="intro"><h1>Fixture storyboard</h1><p class="stats">Visual storyboard ${stats}</p></header>
<select id="jump">${index.map((t, k) => `<option value="${k + 1}">0${k + 1} · ${t}</option>`).join('')}</select>
<section class="sequence">
${beat(1, times[0], `<figure class="visual doorway"><img src="${PNG}" alt="Corridor"></figure>
  <div class="notes"><div><h3>Shot 1</h3><p class="dialogue"><b>Speaker A</b><span>Line one.</span></p></div>
  <div><p>Direction one.</p><p class="sound"><strong>Sound and build</strong> Door glide.</p></div></div>`)}
${beat(2, times[1], `<figure class="visual insert"><div class="panel"><h4>Board title</h4>
  <table class="ledger-table"><tr><th>Who</th><th>Owns</th></tr><tr><td>Ann</td><td>$1</td></tr></table>
  <div class="choice"><b>A</b><span>First choice</span></div></div></figure>
  <div class="notes"><div><h3>Shot 2</h3><p class="dialogue"><b>Speaker A</b><span>Question?</span></p><p class="dialogue"><b>Speaker B:</b><span>Answer.</span></p></div>
  <div><p>Direction two.</p><p class="sound"><strong>Sound and build</strong> Graphic builds.</p></div></div>`)}
${beat(3, times[2], `<figure class="visual toshi"><img src="${PNG}" alt="Presenter"><div class="panel"><h4>Close</h4></div></figure>
  <div class="notes"><div><h3>Shot 3</h3><p class="dialogue"><b>Speaker A</b><span>Bye.</span></p></div><div><p>Direction three.</p></div></div>`)}
</section><script>document.title = 'not run';</script></body></html>`;
}

const codes = (row) => row.issues.map((i) => i.code);

test('visual storyboard: layout detection and scene fields', () => {
  assert.equal(detectHtmlLayout(parseHTML(fixture())), 'visual-storyboard');
  const out = importStoryboardHtml(fixture());
  assert.equal(out.format, 'html-visual-storyboard');
  assert.equal(out.title, 'Fixture storyboard');
  assert.deepEqual(out.declared, { beats: 3, duration: 9 });
  assert.equal(out.rows.length, 3);
  assert.deepEqual(out.rows.map((r) => [r.scene_no, r.start_s, r.end_s, r.source_ref]), [[1, 0, 3, 'beat-1'], [2, 3, 6, 'beat-2'], [3, 6, 9, 'beat-3']]);
  assert.ok(out.rows.every((r) => r.issues.length === 0), 'contiguous scenes have no issues');
  const [r1, r2, r3] = out.rows;
  assert.equal(r1.title, 'Shot 1');
  assert.equal(r1.section, 'Section A');
  assert.equal(r3.section, 'Section B');
  assert.equal(r1.shot, 'Direction one.');
  assert.equal(r1.animation, 'Door glide.', 'the "Sound and build" label is stripped');
  assert.equal(r1.screen, '', 'no board panel');
  // dialogue: several lines per beat, speaker colon removed, no per-line times
  assert.deepEqual(r2.lines, [{ speaker: 'Speaker A', text: 'Question?', start_s: null, end_s: null }, { speaker: 'Speaker B', text: 'Answer.', start_s: null, end_s: null }]);
  assert.equal(r2.body, 'Speaker A: Question?\nSpeaker B: Answer.');
  // board copy kept as readable lines
  assert.equal(r2.screen, 'Board title\nWho Owns\nAnn $1\nA First choice');
  // images: the data-URI frame becomes the primary thumbnail; board-only beats have none
  assert.equal(r1.images.length, 1);
  assert.equal(r1.images[0].mime, 'image/png');
  assert.ok(r1.images[0].primary);
  assert.equal(r1.images[0].caption, 'Corridor');
  assert.equal(r2.images.length, 0);
  assert.match(r3.images[0].caption, /^Background frame, board copy added in the edit · Presenter$/);
  assert.ok(out.warnings.some((w) => /1 beat\(s\) are drawn only with HTML board graphics.*\(2\)/.test(w)));
});

test('visual storyboard: bad, missing and overlapping timecodes are flagged for the import review', () => {
  const out = importStoryboardHtml(fixture({ times: ['0:00–0:03', '0:0x–0:06', ''], index: ['0:00–0:03', '0:03–0:06', '0:06–0:09'] }));
  assert.deepEqual(codes(out.rows[0]), []);
  assert.ok(codes(out.rows[1]).includes('bad_start'));
  assert.ok(codes(out.rows[2]).includes('missing_start') && codes(out.rows[2]).includes('missing_end'));
  assert.ok(out.rows[1].issues.some((i) => i.level === 'error'));
  assert.ok(out.warnings.some((w) => /beat index .* disagrees with 2 beat slate/.test(w)), out.warnings.join(' | '));
  const overlap = importStoryboardHtml(fixture({ times: ['0:00–0:04', '0:03–0:06', '0:06–0:09'] }));
  assert.ok(codes(overlap.rows[1]).includes('overlap'));
});

test('visual storyboard: the file’s own beat count and length are cross-checked', () => {
  const out = importStoryboardHtml(fixture({ stats: '<span>0:12</span><span>4 beats</span>' }));
  assert.ok(out.warnings.some((w) => /says it has 4 beats, but 3 were found/.test(w)));
  assert.ok(out.warnings.some((w) => /says the storyboard runs 0:12, but the last beat ends at 0:09/.test(w)));
  // checked against a shorter clip, the last scene is flagged
  checkTimeline(out.rows, { duration: 8, label: (r) => `scene ${r.scene_no}` });
  assert.ok(codes(out.rows[2]).includes('beyond_clip'));
});

const real = fs.existsSync(SOURCES.storyboard1) ? false : 'Video 1 storyboard v5 not found';
test('visual storyboard: real Video 1 storyboard v5 (2:24, 34 beats)', { skip: real }, () => {
  const out = importStoryboardHtml(fs.readFileSync(SOURCES.storyboard1, 'utf8'));
  assert.equal(out.format, 'html-visual-storyboard');
  assert.equal(out.title, 'What is a blockchain?');
  assert.deepEqual(out.declared, { beats: 34, duration: 144 });
  assert.equal(out.rows.length, 34);
  assert.deepEqual(out.rows.map((r) => r.scene_no), Array.from({ length: 34 }, (_, k) => k + 1));
  assert.deepEqual([out.rows[0].start_s, out.rows[0].end_s], [0, 3]);
  assert.deepEqual([out.rows[33].start_s, out.rows[33].end_s], [138, 144]);
  for (let k = 1; k < 34; k++) assert.equal(out.rows[k].start_s, out.rows[k - 1].end_s, `scene ${k + 1} starts where scene ${k} ends`);
  assert.ok(out.rows.every((r) => r.issues.length === 0), 'no timecode problems');
  assert.ok(out.rows.every((r) => r.source_ref === `beat-${r.scene_no}`));
  assert.ok(out.rows.every((r) => r.lines.length >= 1 && r.title && r.section));
  assert.equal(out.rows.filter((r) => r.images.length).length, 22);
  assert.deepEqual(out.rows[0].lines[0], { speaker: 'KIP', text: 'Hey, what’s up? Let’s go learn with Toshi!', start_s: null, end_s: null });
  assert.deepEqual(out.rows[13].lines.map((l) => l.speaker), ['KIP', 'Toshi']);
  assert.equal(out.rows[4].screen.split('\n')[0], 'A ledger: a record of who owns what');
  assert.ok(!out.warnings.some((w) => /says|disagrees|more than once/.test(w)), out.warnings.join(' | '));
});
