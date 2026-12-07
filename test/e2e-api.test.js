// End-to-end API test against the real pilot assets, in a throwaway data folder.
// Run: npm test   (needs the source files listed in server/seed.js, ffmpeg for the revised-cut fixture)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from '../server/index.js';
import { seed, SOURCES } from '../server/seed.js';
import { V2_STARTS } from '../server/pilot/lesson1-storyboard-v2.js';

const missing = Object.entries(SOURCES).filter(([, p]) => !fs.existsSync(p)).map(([k]) => k);
const skip = missing.length ? `missing sources: ${missing.join(', ')}` : false;

let dataDir; let server; let base; let port;
const people = {};

async function start() {
  port = 4400 + Math.floor(Math.random() * 400);
  const s = createServer({ dataDir, port });
  server = s.server;
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  base = `http://127.0.0.1:${port}`;
  return s;
}
async function stop() { await new Promise((r) => { server.closeAllConnections?.(); server.close(r); }); }

async function call(method, url, body, { user, headers = {}, raw = false } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'X-PF-Client': '1', ...(user ? { 'X-PF-User': String(people[user].id) } : {}), ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
const uploadFile = (lessonId, kind, file, user, extra = {}) => call('POST', `/api/lessons/${lessonId}/uploads/${kind}`, fs.readFileSync(file), { user, raw: true, headers: { 'X-File-Name': encodeURIComponent(path.basename(file)), ...extra } });

before(async () => {
  if (skip) return;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-review-test-'));
  await seed({ dataDir, log: () => {} });
  await start();
  for (const [key, name, role] of [['writer', 'Test Writer', 'writer'], ['prod', 'Test Production', 'production'], ['a', 'Reviewer A', 'reviewer'], ['b', 'Reviewer B', 'reviewer']]) {
    const r = await call('POST', '/api/people', { name, role });
    assert.equal(r.status, 201);
    people[key] = r.data;
  }
});
after(async () => {
  if (skip) return;
  await stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const lessons = async () => (await call('GET', '/api/courses')).data[0].lessons;

test('pilot course is seeded with verified material and awaiting-upload slots', { skip }, async () => {
  const ls = await lessons();
  assert.deepEqual(ls.map((l) => l.title), ['What a blockchain is', 'How hashes link blocks and expose changes', 'Why no middleman is needed']);
  assert.equal(ls[0].status.script.latest.number, 1);
  assert.equal(ls[0].status.video.latest.number, 4);
  assert.equal(ls[0].status.storyboard.latest.number, 2);
  assert.equal(ls[0].status.storyboard.latest.state, 'ready');
  assert.equal(ls[1].status.storyboard.latest.number, 2);
  assert.equal(ls[1].status.video.latest, null);
  for (const k of ['script', 'storyboard', 'video']) assert.equal(ls[2].status[k].latest, null);
  const l1 = (await call('GET', `/api/lessons/${ls[0].id}`)).data;
  assert.equal(l1.outcomes.length, 3);
  // Lesson 1 video history: original → Revised → KIP Fix → Section Intros (current), dated by file time
  const hist = [...l1.versions.video].reverse();
  assert.deepEqual(hist.map((v) => [v.number, v.label, v.source_name]), [
    [1, 'Original cut', path.basename(SOURCES.video1Original)],
    [2, 'Revised', path.basename(SOURCES.video1Revised)],
    [3, 'KIP Fix', path.basename(SOURCES.video1KipFix)],
    [4, 'Section Intros', path.basename(SOURCES.video1)],
  ]);
  for (const [k, key] of ['video1Original', 'video1Revised', 'video1KipFix', 'video1'].entries()) {
    assert.equal(hist[k].created_at, fs.statSync(SOURCES[key]).mtime.toISOString(), `v${k + 1} carries its file date`);
  }
  assert.equal(l1.versions.video[0].label, 'Section Intros', 'Section Intros is the current version');
  // Lesson 1 storyboard v1: v5 visual storyboard with its planned times, checked against the current cut
  assert.deepEqual(l1.versions.storyboard.map((v) => v.number), [2, 1]);
  const sb1 = (await call('GET', `/api/versions/${l1.versions.storyboard[1].id}`)).data;
  assert.equal(sb1.format, 'html-visual-storyboard');
  assert.equal(sb1.files.find((f) => f.role === 'source').original_name, path.basename(SOURCES.storyboard1));
  assert.equal(sb1.rows.length, 34);
  assert.equal(sb1.rows.filter((r) => r.thumb_file_id).length, 22);
  assert.ok(sb1.rows.every((r) => r.issues.length === 0));
  assert.deepEqual([sb1.import_report.video.version, sb1.import_report.video.storyboard_end, sb1.import_report.video.matches], [4, 144, true]);
  assert.match(sb1.notes, /22 of 28 measurable beat starts.*Retimed to the cut in v2/, 'the comparison with the cut is shown on v1 and points to v2');
  assert.deepEqual(sb1.rows.map((r) => r.start_s), [0, 3, 6, 11, 15, 20, 25, 28, 31, 36, 41, 47, 53, 57, 60, 66, 72, 75, 80, 85, 88, 92, 95, 100, 104, 107, 110, 114, 121, 123, 127, 129, 134, 138], 'v1 keeps the planned times');
  assert.ok(sb1.rows.every((r) => r.timing_source === null));
  // Lesson 1 storyboard v2: the same file retimed to the Section Intros cut, current version
  const sb2 = (await call('GET', `/api/versions/${l1.versions.storyboard[0].id}`)).data;
  assert.deepEqual([sb2.number, sb2.state, sb2.label, sb2.based_on_id], [2, 'ready', 'Retimed to the Section Intros cut', sb1.id]);
  assert.equal(sb2.source_file_id, sb1.source_file_id, 'v2 comes from the same uploaded file');
  assert.equal(sb2.rows.length, 34);
  const cut = (await call('GET', `/api/versions/${l1.versions.video[0].id}`)).data;
  const starts = sb2.rows.map((r) => r.start_s);
  assert.deepEqual(starts, V2_STARTS.map(([, t]) => t));
  for (let k = 0; k < 34; k++) {
    assert.ok(starts[k] >= 0 && starts[k] < cut.duration, `scene ${k + 1} starts inside the cut`);
    if (k) assert.ok(starts[k] > starts[k - 1], `scene ${k + 1} starts after scene ${k}`);
    assert.equal(sb2.rows[k].end_s, k < 33 ? starts[k + 1] : cut.duration);
  }
  assert.ok(sb2.rows.every((r) => r.issues.length === 0), 'no timecode problems after retiming');
  assert.deepEqual(sb2.rows.filter((r) => r.timing_source === 'ear').map((r) => r.scene_no), [3, 4, 12, 16, 26]);
  assert.equal(sb2.rows.filter((r) => r.timing_source === 'cut').length, 29);
  const s33 = sb2.rows.find((r) => r.scene_no === 33);
  assert.ok(Math.abs(s33.end_s - s33.start_s - 7.24) < 0.01, 'Remember runs its real length in the cut');
  for (const no of [15, 16]) {
    const r = sb2.rows.find((x) => x.scene_no === no);
    assert.match(r.title, /^Wide · Toshi at the board/);
    assert.match(r.shot, /^In the cut: .*wide shot of Toshi[\s\S]*\nPlanned in v1: full-screen board insert\./);
  }
  assert.match(sb2.notes, /Retimed to video v4.*3, 4, 12, 16 and 26 timed by ear/);
  assert.equal(sb2.pending.length, 0);
  const s1 = (await call('GET', `/api/versions/${l1.versions.script[0].id}`)).data;
  assert.equal(s1.rows.length, 35);
  assert.equal(s1.rows[0].speaker, 'KIP');
  assert.equal(s1.rows[0].body, 'Hey, what’s up? Let’s go learn with Toshi!');
  assert.equal(s1.rows.filter((r) => r.row_type === 'pause').length, 4);
});

test('Video 1 storyboard upload: import review against the cut, confirm, scene feedback and link to the original beat', { skip }, async () => {
  const [l1] = await lessons();
  const up = await uploadFile(l1.id, 'storyboard', SOURCES.storyboard1, 'prod');
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const v = up.data;
  assert.deepEqual([v.number, v.state, v.format, v.rows.length], [3, 'import_review', 'html-visual-storyboard', 34]);
  assert.equal(v.rows.filter((r) => r.issues.some((i) => i.level === 'error')).length, 0);
  assert.deepEqual(v.import_report.declared, { beats: 34, duration: 144 });
  assert.equal(v.import_report.video.version, 4);
  assert.equal(v.import_report.video.matches, true);
  assert.equal((await call('POST', `/api/versions/${v.id}/items`, { body: 'too early' }, { user: 'a' })).status, 409, 'no comments before confirm');
  // a correction in the import review keeps the check against the clip length
  const last = v.rows.at(-1);
  const corrected = (await call('PATCH', `/api/rows/${last.id}`, { end_s: 150 }, { user: 'prod' })).data;
  assert.ok(corrected.rows.at(-1).issues.some((i) => i.code === 'beyond_clip'), 'ends after the 2:24 clip');
  await call('PATCH', `/api/rows/${last.id}`, { end_s: 144 }, { user: 'prod' });
  // how a time was set can be recorded in the review; unknown values are refused
  assert.equal((await call('PATCH', `/api/rows/${last.id}`, { timing_source: 'guess' }, { user: 'prod' })).status, 400);
  const marked = (await call('PATCH', `/api/rows/${last.id}`, { timing_source: 'ear' }, { user: 'prod' })).data;
  assert.equal(marked.rows.at(-1).timing_source, 'ear');
  const ok = await call('POST', `/api/versions/${v.id}/confirm`, {}, { user: 'prod' });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const s14 = ok.data.rows.find((r) => r.scene_no === 14);
  assert.deepEqual([s14.start_s, s14.end_s, s14.source_ref, s14.lines.length], [57, 60, 'beat-14', 2]);
  const c = await call('POST', `/api/versions/${v.id}/items`, { kind: 'revision', body: 'Hold the three copies a moment longer.', row_id: s14.id }, { user: 'a' });
  assert.deepEqual([c.status, c.data.start_s, c.data.end_s], [201, 57, 60], 'defaults to the scene range');
  // the original HTML is kept byte for byte and opens sandboxed at the beat
  const src = ok.data.files.find((f) => f.role === 'source');
  const dl = Buffer.from(await (await fetch(`${base}/files/${src.id}?download`)).arrayBuffer());
  assert.ok(dl.equals(fs.readFileSync(SOURCES.storyboard1)));
  const view = await fetch(`${base}/files/${src.id}/view`);
  assert.match(view.headers.get('content-security-policy'), /sandbox/);
  assert.match(await view.text(), /id="beat-14"/);
});

test('video review: ranges, single times, validation, two reviewers, reload, status, new revision and carry-forward', { skip }, async () => {
  const [l1] = await lessons();
  const lesson = (await call('GET', `/api/lessons/${l1.id}`)).data;
  const v1 = (await call('GET', `/api/versions/${lesson.versions.video[0].id}`)).data;
  assert.ok(Math.abs(v1.duration - 144.057) < 0.05, `duration ${v1.duration}`);

  // byte-range streaming for scrubbing
  const src = v1.files.find((f) => f.role === 'source');
  const rr = await fetch(`${base}/files/${src.id}`, { headers: { Range: 'bytes=0-1023' } });
  assert.equal(rr.status, 206);
  assert.equal((await rr.arrayBuffer()).byteLength, 1024);

  const a = await call('POST', `/api/versions/${v1.id}/items`, { kind: 'comment', body: 'KIP’s line starts before his mouth moves.', start_s: 12.4, end_s: 15 }, { user: 'a' });
  assert.equal(a.status, 201, JSON.stringify(a.data));
  const b = await call('POST', `/api/versions/${v1.id}/items`, { kind: 'revision', body: 'Hold the receipt book a beat longer.', start_s: 85.2 }, { user: 'b' });
  assert.equal(b.status, 201);
  const c = await call('POST', `/api/versions/${v1.id}/items`, { kind: 'revision', body: 'Music dips too early.', start_s: 140, end_s: 143.5 }, { user: 'b' });
  assert.equal(c.status, 201);
  // validation against clip length and ordering
  assert.equal((await call('POST', `/api/versions/${v1.id}/items`, { body: 'x', start_s: 140, end_s: 150 }, { user: 'a' })).status, 400);
  assert.equal((await call('POST', `/api/versions/${v1.id}/items`, { body: 'x', start_s: 20, end_s: 10 }, { user: 'a' })).status, 400);
  assert.equal((await call('POST', `/api/versions/${v1.id}/items`, { body: 'x', start_s: 20 })).status, 401);
  // reviewers cannot upload video
  assert.equal((await uploadFile(l1.id, 'video', SOURCES.video1, 'a')).status, 403);

  // reply, status flow, who closed it
  assert.equal((await call('POST', `/api/items/${a.data.id}/replies`, { body: 'Agreed, about 3 frames.' }, { user: 'b' })).status, 201);
  assert.equal((await call('POST', `/api/items/${a.data.id}/status`, { status: 'in_progress' }, { user: 'prod' })).data.status, 'in_progress');
  const done = (await call('POST', `/api/items/${c.data.id}/status`, { status: 'done' }, { user: 'prod' })).data;
  assert.equal(done.closed_by, 'Test Production');
  assert.ok(done.closed_at);
  const reopened = (await call('POST', `/api/items/${c.data.id}/status`, { status: 'open' }, { user: 'b' })).data;
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.closed_by, null);
  assert.equal((await call('POST', `/api/items/${c.data.id}/status`, { status: 'done' }, { user: 'prod' })).data.status, 'done');
  const hist = (await call('GET', `/api/items/${c.data.id}/history`)).data.map((e) => e.action);
  assert.deepEqual(hist, ['item.created', 'item.status', 'item.reopened', 'item.status']);

  // restart the server on the same database: everything persists
  await stop();
  await start();
  const again = (await call('GET', `/api/versions/${v1.id}`)).data;
  assert.equal(again.items.length, 3);
  const ia = again.items.find((i) => i.id === a.data.id);
  assert.deepEqual([ia.anchor.start_s, ia.anchor.end_s, ia.author, ia.status, ia.replies.length], [12.4, 15, 'Reviewer A', 'in_progress', 1]);

  // revised cut: the same edit with the first 2 seconds trimmed (test fixture made from the real MP4)
  const revised = path.join(dataDir, 'Video 1 - test revision (first 2 s trimmed).mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '2', '-i', SOURCES.video1, '-c', 'copy', '-movflags', '+faststart', revised]);
  const up = await uploadFile(l1.id, 'video', revised, 'prod');
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const v2 = up.data;
  assert.equal(v2.number, v1.number + 1);
  assert.ok(v2.duration < v1.duration - 1.5);
  assert.equal(v2.items.length, 0);
  const pending = v2.pending.map((p) => p.item.id).sort();
  assert.deepEqual(pending, [a.data.id, b.data.id].sort(), 'only unresolved items are carried');
  assert.match(v2.pending[0].suggestion.note, /Clip length changed/);
  // explicit remap: A moved by -2 s, B left on v1
  const m1 = await call('POST', `/api/items/${a.data.id}/anchors`, { version_id: v2.id, method: 'moved', start_s: 10.4, end_s: 13 }, { user: 'prod' });
  assert.equal(m1.status, 201, JSON.stringify(m1.data));
  assert.equal((await call('POST', `/api/items/${a.data.id}/anchors`, { version_id: v2.id, method: 'moved', start_s: 140, end_s: 150 }, { user: 'prod' })).status, 400, 'range checked against the new clip');
  const m2 = await call('POST', `/api/items/${b.data.id}/anchors`, { version_id: v2.id, method: 'left' }, { user: 'a' });
  assert.equal(m2.status, 201);
  const v2b = m2.data;
  assert.equal(v2b.pending.length, 0);
  assert.equal(v2b.items.length, 1);
  assert.deepEqual([v2b.items[0].anchor.start_s, v2b.items[0].anchor.end_s, v2b.items[0].anchor.carried, v2b.items[0].anchor.origin_number], [10.4, 13, true, v1.number]);
  // the original stays anchored to v1 at its original range
  const v1b = (await call('GET', `/api/versions/${v1.id}`)).data;
  const orig = v1b.items.find((i) => i.id === a.data.id);
  assert.deepEqual([orig.anchor.start_s, orig.anchor.end_s, orig.anchor.carried], [12.4, 15, false]);
  // closing it on v2 closes the one request everywhere
  await call('POST', `/api/items/${a.data.id}/status`, { status: 'done', version_id: v2.id }, { user: 'a' });
  assert.equal((await call('GET', `/api/versions/${v1.id}`)).data.items.find((i) => i.id === a.data.id).status, 'done');
  // a second reviewer adds to the new version too
  assert.equal((await call('POST', `/api/versions/${v2.id}/items`, { body: 'Intro now feels rushed.', start_s: 0, end_s: 3.5 }, { user: 'b' })).status, 201);
});

test('storyboard: XLSX import, comments by scene, broken timecode correction and carry-forward', { skip }, async () => {
  const [, l2] = await lessons();
  const lesson = (await call('GET', `/api/lessons/${l2.id}`)).data;
  const sb2 = (await call('GET', `/api/versions/${lesson.versions.storyboard[0].id}`)).data;
  assert.equal(sb2.number, 2);
  assert.equal(sb2.rows.length, 15);
  assert.ok(sb2.rows.every((r) => r.frame_file_id && r.thumb_file_id), 'all scenes have frames');
  const s5 = sb2.rows.find((r) => r.scene_no === 5);
  assert.deepEqual([s5.start_s, s5.end_s, s5.lines.length], [31, 51, 2]);
  const sc = await call('POST', `/api/versions/${sb2.id}/items`, { kind: 'revision', body: 'Show the magnifier before KIP speaks.', row_id: s5.id, start_s: 44, end_s: 46 }, { user: 'a' });
  assert.equal(sc.status, 201);
  const scene = await call('POST', `/api/versions/${sb2.id}/items`, { kind: 'comment', body: 'Frame reads well.', row_id: sb2.rows[0].id }, { user: 'b' });
  assert.deepEqual([scene.data.start_s, scene.data.end_s], [0, 4], 'defaults to the scene range');

  // XLSX upload → import review → confirm → pending carry-forward with scene match
  const x = await uploadFile(l2.id, 'storyboard', SOURCES.storyboard2Xlsx, 'prod');
  assert.equal(x.status, 201, JSON.stringify(x.data));
  assert.equal(x.data.state, 'import_review');
  assert.equal(x.data.rows.length, 15);
  assert.equal(x.data.rows.filter((r) => r.issues.some((i) => i.level === 'error')).length, 0);
  assert.equal(x.data.rows.filter((r) => r.thumb_file_id).length, 15);
  assert.equal((await call('POST', `/api/versions/${x.data.id}/items`, { body: 'too early' }, { user: 'a' })).status, 409, 'no comments before confirm');
  const v3 = (await call('POST', `/api/versions/${x.data.id}/confirm`, {}, { user: 'prod' })).data;
  assert.equal(v3.state, 'ready');
  assert.equal(v3.pending.length, 2);
  const p = v3.pending.find((q) => q.item.id === sc.data.id);
  assert.equal(p.suggestion.method, 'same');
  assert.equal(v3.rows.find((r) => r.id === p.suggestion.row_id).scene_no, 5);

  // broken timecode in an HTML storyboard → error rows, confirm blocked until corrected
  const html = fs.readFileSync(SOURCES.storyboard2, 'utf8').replace('<b>Scene 05</b><time>0:31–0:51</time>', '<b>Scene 05</b><time>0:3x–0:51</time>').replace('<b>Scene 06</b><time>0:51–0:59</time>', '<b>Scene 06</b><time></time>');
  const broken = path.join(dataDir, 'Video 2 - storyboard with timecode errors.html');
  fs.writeFileSync(broken, html);
  const bu = await uploadFile(l2.id, 'storyboard', broken, 'prod');
  assert.equal(bu.status, 201);
  const errRows = bu.data.rows.filter((r) => r.issues.some((i) => i.level === 'error'));
  assert.deepEqual(errRows.map((r) => r.scene_no), [5, 6]);
  assert.equal((await call('POST', `/api/versions/${bu.data.id}/confirm`, {}, { user: 'prod' })).status, 409);
  assert.equal((await call('PATCH', `/api/rows/${errRows[0].id}`, { start_s: 31 }, { user: 'a' })).status, 403, 'reviewers cannot correct imports');
  await call('PATCH', `/api/rows/${errRows[0].id}`, { start_s: 31 }, { user: 'prod' });
  const fixed = (await call('PATCH', `/api/rows/${errRows[1].id}`, { start_s: 51, end_s: 59 }, { user: 'prod' })).data;
  assert.equal(fixed.rows.filter((r) => r.issues.some((i) => i.level === 'error')).length, 0);
  assert.equal((await call('POST', `/api/versions/${bu.data.id}/confirm`, {}, { user: 'prod' })).status, 201);
  // original file is preserved byte for byte
  const srcFile = bu.data.files.find((f) => f.role === 'source');
  const dl = Buffer.from(await (await fetch(`${base}/files/${srcFile.id}?download`)).arrayBuffer());
  assert.ok(dl.equals(Buffer.from(html)));
  const view = await fetch(`${base}/files/${srcFile.id}/view`);
  assert.match(view.headers.get('content-security-policy'), /sandbox/);
});

test('script: row comments, reviewer proposals, writer saves a new version, carry-forward by row', { skip }, async () => {
  const [, l2] = await lessons();
  const lesson = (await call('GET', `/api/lessons/${l2.id}`)).data;
  const s1 = (await call('GET', `/api/versions/${lesson.versions.script[0].id}`)).data;
  const row = s1.rows[2];
  const cm = await call('POST', `/api/versions/${s1.id}/items`, { kind: 'comment', body: 'Too long for one breath.', row_id: row.id }, { user: 'a' });
  assert.equal(cm.status, 201);
  const prop = await call('POST', `/api/versions/${s1.id}/items`, { kind: 'proposal', body: 'Simpler wording', row_id: row.id, proposal: { speaker: 'Toshi', body: 'Today you’ll learn what hashes are, how they link blocks, and how they expose changes.', start_s: 4, end_s: 10 } }, { user: 'b' });
  assert.equal(prop.status, 201, JSON.stringify(prop.data));
  assert.deepEqual(Object.keys(prop.data.proposal).sort(), ['before', 'body']);
  // proposals never replace the script silently
  assert.equal((await call('GET', `/api/versions/${s1.id}`)).data.rows[2].body, row.body);
  // reviewers cannot save versions or accept
  const rows = s1.rows.map((r) => ({ row_key: r.row_key, row_type: r.row_type, section: r.section, scene_no: r.scene_no, speaker: r.speaker, body: r.body, start_s: r.start_s, end_s: r.end_s }));
  assert.equal((await call('POST', `/api/lessons/${l2.id}/script-versions`, { base_version_id: s1.id, rows }, { user: 'b' })).status, 403);
  assert.equal((await call('POST', `/api/items/${prop.data.id}/status`, { status: 'done', resolution: 'rejected' }, { user: 'b' })).status, 403);
  rows[2].body = prop.data.proposal.body;
  rows[5].start_s = 23; // timing change on another row
  const s2 = await call('POST', `/api/lessons/${l2.id}/script-versions`, { base_version_id: s1.id, rows, note: 'Applied wording proposal', accepted_proposal_ids: [prop.data.id] }, { user: 'writer' });
  assert.equal(s2.status, 201, JSON.stringify(s2.data));
  assert.equal(s2.data.number, 2);
  assert.equal(s2.data.rows[2].body, prop.data.proposal.body);
  assert.equal(s2.data.rows[2].row_key, row.row_key);
  const p1 = (await call('GET', `/api/versions/${s1.id}`)).data;
  assert.equal(p1.rows[2].body, row.body, 'v1 unchanged');
  const accepted = p1.items.find((i) => i.id === prop.data.id);
  assert.deepEqual([accepted.status, accepted.resolution, accepted.closed_by], ['done', 'accepted', 'Test Writer']);
  // stale base is refused
  assert.equal((await call('POST', `/api/lessons/${l2.id}/script-versions`, { base_version_id: s1.id, rows }, { user: 'writer' })).status, 409);
  // unresolved comment suggested onto the same row (by row key)
  assert.equal(s2.data.pending.length, 1);
  assert.equal(s2.data.pending[0].suggestion.row_id, s2.data.rows[2].id);
  assert.match(s2.data.pending[0].suggestion.note, /row text changed/);
});

test('exports and request guards', { skip }, async () => {
  const [l1] = await lessons();
  const v = (await call('GET', `/api/lessons/${l1.id}`)).data.versions.video.at(-1);
  await call('POST', `/api/versions/${v.id}/items`, { body: '=HYPERLINK("http://example.invalid","x")', start_s: 5 }, { user: 'a' });
  const csv = await (await fetch(`${base}/api/lessons/${l1.id}/export.csv`)).text();
  assert.match(csv, /Author/);
  assert.match(csv, /Reviewer A/);
  assert.match(csv, /0:12\.4–0:15\.0/);
  assert.match(csv, /,v4,/);
  assert.match(csv, /,Storyboard,v3,/);
  assert.match(csv, /,done,/);
  assert.match(csv, /"'=HYPERLINK/);
  const json = await (await fetch(`${base}/api/courses/1/export.json`)).json();
  assert.equal(json.lessons.length, 3);
  assert.ok(json.lessons[0].items.some((i) => i.carried.length));
  const html = await (await fetch(`${base}/api/lessons/${l1.id}/export.html`)).text();
  assert.match(html, /Review feedback/);
  assert.doesNotMatch(html, /<script/);

  const noHeader = await fetch(`${base}/api/people`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"x","role":"reviewer"}' });
  assert.equal(noHeader.status, 403);
  const crossSite = await fetch(`${base}/api/people`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PF-Client': '1', Origin: 'https://evil.example' }, body: '{"name":"x","role":"reviewer"}' });
  assert.equal(crossSite.status, 403);
  // DNS-rebinding guard: requests addressed to another host name are refused (fetch cannot set Host, so use http)
  const badHost = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/courses', headers: { Host: 'attacker.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(badHost, 421);
  const trav = await fetch(`${base}/..%2fserver%2fdb.js`);
  assert.ok([403, 404].includes(trav.status));
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
});
