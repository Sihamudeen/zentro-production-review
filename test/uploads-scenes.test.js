// Uploads over HTTP in a throwaway data folder: role changes, clear errors, generic script/storyboard splits,
// video scene detection, storyboard matching and retiming.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.js';
import { frameScores, pickScenes, matchStoryboard } from '../server/lib/video-scenes.js';
import { V2_STARTS } from '../server/pilot/lesson1-storyboard-v2.js';
import { makeDocx, makeVideo, hasFfmpeg } from './helpers/fixtures.js';

const PILOT = '/Users/abubakker/OpenBot/Shared/Pocketfolio Academy Characters/06 Pilot course/Module 1 - Introduction to Blockchain Technology';
const M1_DOCX = path.join(PILOT, 'IntroBlockchain_M1_Script_and_Storyboard_v1.docx');
const M1_MD = path.join(PILOT, 'IntroBlockchain_M1_Script_and_Storyboard_v1.md');
const SECTION_INTROS = '/Users/abubakker/OpenBot/Shared/Video 1 - What Is a Blockchain - Section Intros.mp4';
const noFfmpeg = hasFfmpeg() ? false : 'ffmpeg is not installed';

let dataDir; let server; let svc; let base; let port; let lessonId; let lesson2Id;
const people = {};

async function call(method, url, body, { user, headers = {}, raw = false } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'X-PF-Client': '1', ...(user ? { 'X-PF-User': String(people[user].id) } : {}), ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const send = (lesson, kind, name, buffer, user, headers = {}) => call('POST', `/api/lessons/${lesson}/uploads/${kind}`, buffer, { user, raw: true, headers: { 'X-File-Name': encodeURIComponent(name), ...headers } });

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-uploads-test-'));
  port = 4800 + Math.floor(Math.random() * 400);
  const s = createServer({ dataDir, port });
  server = s.server; svc = s.svc;
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  base = `http://127.0.0.1:${port}`;
  for (const [key, name, role] of [['admin', 'Test Admin', 'admin'], ['rev', 'Test Reviewer', 'reviewer']]) {
    const r = await call('POST', '/api/people', { name, role });
    assert.equal(r.status, 201);
    people[key] = r.data;
  }
  const course = await call('POST', '/api/courses', { title: 'Upload test course' }, { user: 'admin' });
  lessonId = (await call('POST', `/api/courses/${course.data.id}/lessons`, { title: 'Upload test lesson' }, { user: 'admin' })).data.id;
  lesson2Id = (await call('POST', `/api/courses/${course.data.id}/lessons`, { title: 'Second lesson' }, { user: 'admin' })).data.id;
});
after(async () => {
  await Promise.all([...Array(50).keys()].map((k) => svc.sceneJob(k)).filter(Boolean));
  await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('roles: a person can change their own role; uploads say which role is needed and how to switch', async () => {
  const denied = await send(lessonId, 'script', 'script.docx', makeDocx(), 'rev');
  assert.equal(denied.status, 403);
  assert.match(denied.data.error, /Scriptwriter or Admin role/);
  assert.match(denied.data.error, /Who is reviewing/);
  const changed = await call('POST', '/api/people', { name: 'test reviewer', role: 'writer' });
  assert.equal(changed.data.id, people.rev.id, 'same person, matched by name');
  assert.equal(changed.data.role, 'writer');
  const list = await call('GET', '/api/people');
  assert.equal(list.data.find((p) => p.id === people.rev.id).role, 'writer');
  const ok = await send(lessonId, 'script', 'script.docx', makeDocx(), 'rev');
  assert.equal(ok.status, 201);
  await call('POST', '/api/people', { name: 'Test Reviewer', role: 'reviewer' });
  const rules = await call('GET', '/api/upload-rules');
  assert.ok(rules.data.types.script.includes('.docx') && rules.data.types.storyboard.includes('.md'));
});

test('upload errors are explained: wrong type, empty file, too large, no person', async () => {
  const wrong = await send(lessonId, 'script', 'notes.pages', Buffer.from('x'), 'admin');
  assert.equal(wrong.status, 415);
  assert.match(wrong.data.error, /“notes\.pages” is a \.pages file\. A script upload accepts \.docx, \.md/);
  const empty = await send(lessonId, 'storyboard', 'empty.md', Buffer.alloc(0), 'admin');
  assert.equal(empty.status, 400);
  assert.match(empty.data.error, /empty/);
  const nobody = await send(lessonId, 'script', 'a.md', Buffer.from('KIP: hi'), null);
  assert.equal(nobody.status, 401);
  // a declared size over the limit is refused before the body is read
  const tooBig = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/lessons/${lessonId}/uploads/script`, { method: 'POST', headers: { 'X-PF-Client': '1', 'X-PF-User': String(people.admin.id), 'X-File-Name': 'big.docx', 'Content-Length': String(500 * 1024 ** 2) } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, data: JSON.parse(b) }); });
    });
    req.on('error', (e) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? null : reject(e)));
    req.write(Buffer.alloc(1024));
  });
  assert.equal(tooBig.status, 413);
  assert.match(tooBig.data.error, /500 MB; a script upload can be at most 100 MB/);
  const broken = await send(lessonId, 'script', 'broken.docx', Buffer.from('not a zip'), 'admin');
  assert.equal(broken.status, 400);
  assert.match(broken.data.error, /could not be opened/);
});

test('script .docx upload: split into lines, estimated times marked, confirmable', async () => {
  const r = await send(lessonId, 'script', 'Test script.docx', makeDocx(), 'admin');
  assert.equal(r.status, 201);
  const v = r.data;
  assert.equal(v.state, 'import_review');
  assert.equal(v.format, 'docx-auto');
  assert.equal(v.rows.length, 3);
  assert.equal(v.rows[1].timing_source, 'estimated');
  assert.match(v.import_report.split.method, /Speaker, Dialogue/);
  const c = await call('POST', `/api/versions/${v.id}/confirm`, {}, { user: 'admin' });
  assert.equal(c.status, 201);
  assert.equal(c.data.rows[1].timing_source, 'estimated', 'label kept after confirming');
});

test('real M1 .docx script and .md storyboard: scene by scene, with the other video on request', { skip: !fs.existsSync(M1_DOCX) || !fs.existsSync(M1_MD) ? 'pilot files missing' : false }, async () => {
  const s = await send(lesson2Id, 'script', path.basename(M1_DOCX), fs.readFileSync(M1_DOCX), 'admin');
  assert.equal(s.status, 201);
  assert.equal(s.data.rows.length, 11);
  assert.equal(s.data.import_report.split.part, 'video 2', 'lesson 2 gets Video 2');
  const back = await call('POST', `/api/versions/${s.data.id}/reimport`, { part: 'video 1' }, { user: 'admin' });
  assert.equal(back.status, 201);
  assert.equal(back.data.id, s.data.id, 'same version, split again');
  assert.equal(back.data.rows.length, 11);
  assert.match(back.data.rows[0].body, /^They say an elephant never forgets/);
  const bad = await call('POST', `/api/versions/${s.data.id}/reimport`, { part: 'video 9' }, { user: 'admin' });
  assert.equal(bad.status, 400);

  const sb = await send(lesson2Id, 'storyboard', path.basename(M1_MD), fs.readFileSync(M1_MD), 'admin');
  assert.equal(sb.status, 201);
  assert.equal(sb.data.rows.length, 11);
  assert.equal(sb.data.import_report.parseError, null);
  assert.deepEqual(sb.data.rows.map((r) => r.start_s).slice(0, 3), [0, 10, 27], 'Video 2 times from its script table');
});

test('video upload: scenes found automatically, clickable ranges, storyboard matched and retimed', { skip: noFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-video-'));
  try {
    const mp4 = makeVideo(dir);
    const up = await send(lessonId, 'video', 'synthetic-cut.mp4', fs.readFileSync(mp4), 'admin');
    assert.equal(up.status, 201);
    assert.equal(up.data.import_report.scenes.status, 'running');
    await svc.sceneJob(up.data.id);
    let v = (await call('GET', `/api/versions/${up.data.id}`)).data;
    const sc = v.import_report.scenes;
    assert.equal(sc.status, 'done', sc.error);
    const scenes = v.rows.filter((r) => r.timing_source === 'detected');
    assert.equal(scenes.length, 3, 'red, blue, white; the 0.5 s green shot is merged');
    assert.equal(scenes[0].start_s, 0);
    assert.ok(Math.abs(scenes[1].start_s - 3) < 0.1);
    assert.ok(Math.abs(scenes[2].start_s - 7) < 0.1);
    assert.equal(scenes[2].end_s, v.duration);
    assert.ok(sc.merged >= 1);
    assert.ok(scenes.every((r) => r.thumb_file_id), 'each scene has a thumbnail');
    const thumb = await fetch(`${base}/files/${scenes[1].thumb_file_id}`);
    assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
    // a scene range is a valid comment range
    const item = await call('POST', `/api/versions/${v.id}/items`, { body: 'Scene 2 check', start_s: scenes[1].start_s, end_s: scenes[1].end_s }, { user: 'admin' });
    assert.equal(item.status, 201);
    await call('POST', `/api/items/${item.data.id}/status`, { status: 'done' }, { user: 'admin' });

    // storyboard whose scene 2 and 3 starts are off the cuts
    const md = '| # | Time | Visual |\n|---|---|---|\n| 1 | 0:00 | Red room |\n| 2 | 0:02.5 | Blue room |\n| 3 | 0:08.0 | White room |\n';
    const sb = await send(lessonId, 'storyboard', 'board.md', Buffer.from(md), 'admin');
    assert.equal(sb.status, 201);
    assert.equal(sb.data.rows.length, 3);
    assert.equal((await call('POST', `/api/versions/${sb.data.id}/confirm`, {}, { user: 'admin' })).status, 201);
    v = (await call('GET', `/api/versions/${up.data.id}`)).data;
    const m = v.import_report.scenes.match;
    assert.equal(m.storyboard_version_id, sb.data.id);
    assert.equal(m.matched, 3);
    assert.equal(m.moved, 2);
    const denied = await call('POST', `/api/versions/${v.id}/retime-storyboard`, {}, { user: 'rev' });
    assert.equal(denied.status, 403);
    const rt = await call('POST', `/api/versions/${v.id}/retime-storyboard`, {}, { user: 'admin' });
    assert.equal(rt.status, 201);
    assert.equal(rt.data.kind, 'storyboard');
    assert.equal(rt.data.state, 'import_review');
    assert.deepEqual(rt.data.rows.map((r) => r.timing_source), ['cut', 'cut', 'cut']);
    assert.deepEqual(rt.data.rows.map((r) => r.start_s), scenes.map((s) => s.start_s));
    assert.equal(rt.data.rows[2].end_s, v.duration);
    assert.equal((await call('POST', `/api/versions/${rt.data.id}/confirm`, {}, { user: 'admin' })).status, 201);
    v = (await call('GET', `/api/versions/${up.data.id}`)).data;
    assert.equal(v.import_report.scenes.match.moved, 0, 'the retimed storyboard lines up');

    // run again on request (production/admin only)
    assert.equal((await call('POST', `/api/versions/${v.id}/detect-scenes`, {}, { user: 'rev' })).status, 403);
    const again = await call('POST', `/api/versions/${v.id}/detect-scenes`, {}, { user: 'admin' });
    assert.equal(again.data.import_report.scenes.status, 'running');
    await svc.sceneJob(v.id);
    assert.equal((await call('GET', `/api/versions/${v.id}`)).data.rows.filter((r) => r.timing_source === 'detected').length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('video scenes (real): the Section Intros cut splits on the 29 cuts measured by hand', { skip: noFfmpeg || (!fs.existsSync(SECTION_INTROS) && 'Section Intros MP4 missing') }, async () => {
  const frames = await frameScores(SECTION_INTROS);
  const r = pickScenes(frames, 144.057);
  assert.equal(r.scenes.length, 30);
  const measured = V2_STARTS.filter(([, , how]) => how === 'cut').map(([, t]) => t);
  const starts = r.scenes.map((s) => s.start);
  assert.equal(measured.filter((t) => starts.some((s) => Math.abs(s - t) <= 0.05)).length, measured.length);
  const sb = V2_STARTS.map(([n, t, how], i) => ({ id: i, scene_no: n, start_s: t, timing_source: how }));
  const m = matchStoryboard(sb, r.scenes);
  assert.equal(m.kept_ear, 5);
  assert.equal(m.matched, 29);
  assert.equal(m.moved, 0, 'storyboard v2 already lines up with the cut');
});
