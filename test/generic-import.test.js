// Generic importers: .docx, .md, .txt/.srt, .pdf and unknown HTML split into script lines and storyboard scenes,
// with times from the file or estimated from the word count (marked 'estimated').
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readDocument, docxToBlocks, markdownToBlocks } from '../server/importers/documents.js';
import { extractScript, extractStoryboard, speechSeconds, WORDS_PER_MINUTE } from '../server/importers/generic.js';
import { makeDocx, makePdf, PNG_1PX } from './helpers/fixtures.js';

const PILOT = '/Users/abubakker/OpenBot/Shared/Pocketfolio Academy Characters/06 Pilot course/Module 1 - Introduction to Blockchain Technology';
const REAL = {
  m1docx: path.join(PILOT, 'IntroBlockchain_M1_Script_and_Storyboard_v1.docx'),
  m1md: path.join(PILOT, 'IntroBlockchain_M1_Script_and_Storyboard_v1.md'),
  kipdocx: path.join(PILOT, 'KIP_Who_Explains_Blockchain_Script_v1.docx'),
  kipmd: path.join(PILOT, 'KIP_Who_Explains_Blockchain_Script_v1.md'),
  deck: path.join(PILOT, 'Who_Explains_Blockchain_Storyboard_v1.html'),
};
const missing = (k) => (fs.existsSync(REAL[k]) ? false : `missing ${REAL[k]}`);
const read = (file) => readDocument({ buffer: fs.readFileSync(file), ext: path.extname(file), filePath: file });
const text = (s, ext = '.txt') => readDocument({ buffer: Buffer.from(s), ext });

test('estimates speech at about 150 words a minute', () => {
  assert.equal(WORDS_PER_MINUTE, 150);
  assert.equal(speechSeconds('one two three four five six seven eight nine ten '.repeat(2).trim()), 8); // 20 words
  assert.equal(speechSeconds('Hi'), 1.5); // short lines get a minimum
});

test('docx: Word table with heading style, a row without a time and an embedded image', async () => {
  const doc = docxToBlocks(makeDocx());
  assert.equal(doc.blocks[0].t, 'h');
  assert.equal(doc.blocks[0].text, 'Test lesson script');
  const table = doc.blocks.find((b) => b.t === 'table');
  assert.deepEqual(table.head, ['#', 'Time', 'Speaker', 'Dialogue', 'Picture']);
  assert.equal(table.rows[0].images.length, 1);
  assert.ok(table.rows[0].images[0].buffer.equals(PNG_1PX));

  const script = extractScript(doc);
  assert.equal(script.rows.length, 3);
  assert.deepEqual(script.rows.map((r) => r.speaker), ['KIP', 'Professor', 'KIP']);
  assert.equal(script.rows[0].body, 'Welcome back! Today we find out what a blockchain is.', 'surrounding quotes removed');
  assert.equal(script.rows[0].start_s, 0);
  assert.equal(script.rows[2].start_s, 12, '00:00:12 read');
  // line 2 has no time: placed between 0:00 and 0:12 by word count, and marked estimated
  assert.equal(script.rows[1].timing_source, 'estimated');
  assert.ok(script.rows[1].start_s > 0 && script.rows[1].start_s < 12);
  assert.equal(script.rows[1].end_s, 12);
  assert.equal(script.rows[2].timing_source, 'estimated', 'last line: end estimated');
  assert.ok(script.rows.every((r) => !r.issues.some((i) => i.level === 'error')), 'no blocking problems');

  const sb = extractStoryboard(doc);
  assert.equal(sb.rows.length, 3);
  assert.equal(sb.rows[0].images.length, 1, 'cell image becomes the scene frame');
});

test('docx (real): M1 script splits Video 1 for lesson 1, the other part on request, KIP script with continuation lines', { skip: missing('m1docx') || missing('kipdocx') }, async () => {
  const doc = await read(REAL.m1docx);
  const v1 = extractScript(doc, { lessonPosition: 1 });
  assert.equal(v1.rows.length, 11);
  assert.deepEqual(v1.parts.map((p) => p.key), ['video 1', 'video 2']);
  assert.equal(v1.part, 'video 1');
  assert.match(v1.warnings[0], /2 scripts.*Video 1/s);
  assert.equal(v1.rows[3].start_s, 35);
  assert.equal(v1.rows[10].start_s, 110);
  assert.equal(v1.rows.filter((r) => r.timing_source === 'estimated').length, 1);
  const v2 = extractScript(doc, { lessonPosition: 1, part: 'video 2' });
  assert.equal(v2.rows.length, 11);
  assert.match(v2.rows[0].body, /^Mission two!/);
  const lesson2 = extractScript(doc, { lessonPosition: 2 });
  assert.equal(lesson2.part, 'video 2', 'lesson 2 gets Video 2');

  const kip = extractScript(await read(REAL.kipdocx));
  assert.equal(kip.rows.length, 17, '14 numbered rows + 3 continuation lines');
  assert.deepEqual(kip.rows.slice(1, 3).map((r) => [r.scene_no, r.speaker, r.start_s]), [[2, 'Bank Teller', 8], [2, 'KIP', 13]]);
});

test('markdown (real): storyboard tables with times and dialogue borrowed from the script table', { skip: missing('m1md') || missing('kipmd') }, async () => {
  const sb = extractStoryboard(await read(REAL.m1md), { lessonPosition: 1 });
  assert.equal(sb.rows.length, 11);
  assert.match(sb.method, /Location, Shot, Characters, Visual and action, Sound/);
  assert.deepEqual(sb.rows.slice(0, 4).map((r) => r.start_s), [0, 15, 22, 35]);
  assert.equal(sb.rows[0].title, 'Academy Entrance');
  assert.equal(sb.rows[0].camera, 'Wide → medium, slow push-in');
  assert.match(sb.rows[0].shot, /^Characters: Elephant Guide\nThe Guide stands/);
  assert.equal(sb.rows[0].animation, 'Warm music starts, card chime');
  assert.equal(sb.rows[0].lines[0].speaker, 'Guide');
  assert.ok(sb.warnings.some((w) => /script table/.test(w)));
  assert.ok(sb.rows.every((r, k) => k === 0 || r.start_s === sb.rows[k - 1].end_s), 'scenes follow each other');

  const kip = extractStoryboard(await read(REAL.kipmd));
  assert.equal(kip.rows.length, 14, 'continuation rows join their scene; the infographics list is not a scene list');
  assert.equal(kip.rows[1].lines.length, 2);
  assert.equal(kip.rows[1].end_s, 18);
});

test('markdown: scene headings with fields, speaker lines and estimated times', async () => {
  const md = `# Lesson 3 storyboard

## Scene 1 — The library
Shot: wide, slow push-in
KIP: Professor, someone changed our swap book!
On screen: Mission 3

## Scene 2 — The wall screen
![frame](data:image/png;base64,${PNG_1PX.toString('base64')})
PROFESSOR: A blockchain is a shared record book that everyone keeps a copy of.
Sound: soft whoosh

## Scene 3 — The dome
GUIDE: An elephant never forgets.
`;
  const doc = markdownToBlocks(md);
  const sb = extractStoryboard(doc, { videoDuration: null });
  assert.equal(sb.rows.length, 3);
  assert.deepEqual(sb.rows.map((r) => r.title), ['The library', 'The wall screen', 'The dome']);
  assert.equal(sb.rows[0].shot, 'wide, slow push-in');
  assert.equal(sb.rows[0].screen, 'Mission 3');
  assert.equal(sb.rows[1].animation, 'soft whoosh');
  assert.equal(sb.rows[1].images.length, 1);
  assert.equal(sb.rows[1].lines[0].speaker, 'PROFESSOR');
  assert.ok(sb.rows.every((r) => r.timing_source === 'estimated'));
  assert.equal(sb.rows[0].start_s, 0);
  // spread over a video of similar length when there is one
  const fitted = extractStoryboard(doc, { videoDuration: 12 });
  assert.equal(fitted.rows[2].end_s, 12);
  assert.ok(fitted.warnings.some((w) => /spread over the current video/.test(w)));
});

test('plain text: timecode formats, speakers, subtitles, screenplay and paragraphs', async () => {
  const timed = extractScript(await text(`[0:00] KIP: Hey everyone!\n[0:04–0:09] GUIDE: Today we learn what a block is.\n0:12 KIP: So what is inside a block?\n00:00:18 GUIDE: Records, sealed together.\n(0:22) KIP: Got it.`));
  assert.deepEqual(timed.rows.map((r) => r.start_s), [0, 4, 12, 18, 22]);
  assert.equal(timed.rows[1].end_s, 9);
  assert.deepEqual(timed.rows.map((r) => r.speaker), ['KIP', 'GUIDE', 'KIP', 'GUIDE', 'KIP']);

  const srt = extractScript(await text('1\n00:00:01,000 --> 00:00:04,000\nHey everyone, welcome back!\n\n2\n00:00:04,500 --> 00:00:08,200\nToday we learn what a block is.\n', '.srt'));
  assert.deepEqual(srt.rows.map((r) => [r.start_s, r.end_s]), [[1, 4], [4.5, 8.2]]);

  const screenplay = extractScript(await text('INT. LIBRARY - DAY\n\nKIP\nProfessor! Someone changed our swap book.\n\nPROFESSOR (V.O.)\nAh, the trouble with one book.\n'));
  assert.deepEqual(screenplay.rows.map((r) => r.speaker), ['KIP', 'PROFESSOR']);
  assert.ok(screenplay.rows.every((r) => r.timing_source === 'estimated'));

  const prose = extractScript(await text('Blockchains are shared record books.\n\nEvery page is called a block.\n\nChanging an old page breaks the chain.'));
  assert.equal(prose.rows.length, 3, 'never empty when there is text');
  assert.match(prose.warnings.join(' '), /each paragraph became one line/);

  const restart = extractScript(await text('Video 1\n\n0:00 KIP: One.\n0:05 KIP: Two.\n\nVideo 2\n\n0:00 KIP: Three.\n0:04 KIP: Four.'), { lessonPosition: 2 });
  assert.deepEqual(restart.rows.map((r) => r.body), ['Three.', 'Four.']);
});

test('unknown HTML layout: repeated scene cards become scenes with frames, dialogue and notes', async () => {
  const img = `data:image/png;base64,${PNG_1PX.toString('base64')}`;
  const card = (n, t, title, who, line) => `<section class="slide scene"><div class="frame"><img src="${img}" alt="Scene ${n}"></div><div class="panel"><div class="num"><span>0${n}</span><em>${t}</em></div><h2>${title}</h2><div class="ln"><span class="who">${who}</span><blockquote>“${line}”</blockquote></div><dl><dt>Shot</dt><dd>Shot ${n}</dd><dt>On-screen</dt><dd>Text ${n}</dd><dt>Sound</dt><dd>Sound ${n}</dd></dl></div></section>`;
  const html = `<!doctype html><html><head><title>Deck</title><script>alert(1)</script></head><body><div class="deck">
    <section class="slide cover"><h1>My deck</h1><p>Intro</p></section>
    ${card(1, '0:00–0:08', 'Who should explain it?', 'KIP', 'Who explains blockchain?')}
    ${card(2, '0:08–0:18', 'Audition 1', 'BANK TELLER', 'One book, kept by me.')}
    ${card(3, '0:18–0:24', 'Audition 2', 'PROFESSOR', 'Three hours of theory!')}
    </div><div class="overview"><button class="tile">01 · Who</button><button class="tile">02 · Audition</button></div></body></html>`;
  const doc = await text(html, '.html');
  const sb = extractStoryboard(doc);
  assert.equal(sb.rows.length, 3);
  assert.deepEqual(sb.rows.map((r) => [r.scene_no, r.start_s, r.end_s]), [[1, 0, 8], [2, 8, 18], [3, 18, 24]]);
  assert.equal(sb.rows[1].lines[0].speaker, 'BANK TELLER');
  assert.equal(sb.rows[1].lines[0].text, 'One book, kept by me.');
  assert.equal(sb.rows[0].shot, 'Shot 1');
  assert.equal(sb.rows[0].screen, 'Text 1');
  assert.equal(sb.rows[0].animation, 'Sound 1');
  assert.equal(sb.rows[0].images.length, 1);
  assert.ok(sb.rows.every((r) => !r.timing_source), 'times from the file');
  const script = extractScript(doc);
  assert.equal(script.rows.length, 3);
});

test('unknown HTML (real): Who Explains storyboard deck, 12 scenes with frames', { skip: missing('deck') }, async () => {
  const sb = extractStoryboard(await read(REAL.deck));
  assert.equal(sb.rows.length, 12);
  assert.equal(sb.rows[11].end_s, 120);
  assert.equal(sb.rows.filter((r) => r.images.length).length, 12);
  assert.equal(sb.rows[10].images.length, 2, 'scene 11 has its infographic inset too');
});

test('pdf: text layer read and split into timed lines', { skip: process.platform !== 'darwin' && 'PDF text needs macOS PDFKit or pdftotext' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-pdf-'));
  try {
    const pdf = makePdf(dir, 'LESSON SCRIPT\n\n[0:00] KIP: Hey everyone, welcome back!\n[0:04] GUIDE: Today we learn what a block is.\n0:12 KIP: So what is inside a block?\n');
    if (!pdf) return;
    const r = extractScript(await read(pdf));
    assert.deepEqual(r.rows.map((x) => [x.start_s, x.speaker]), [[0, 'KIP'], [4, 'GUIDE'], [12, 'KIP']]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
