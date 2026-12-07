// Business logic: lessons, versions, imports, review items, carry-forward and exports.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { now } from './db.js';
import { importStoryboardHtml, importScriptHtml } from './importers/html-import.js';
import { importStoryboardXlsx } from './importers/xlsx-import.js';
import { readImagesZip } from './importers/images-zip.js';
import { checkTimeline, PARSE_CODES } from './importers/common.js';
import { readDocument, hasText } from './importers/documents.js';
import { extractScript, extractStoryboard } from './importers/generic.js';
import { frameScores, pickScenes, sceneThumbnails, matchStoryboard } from './lib/video-scenes.js';
import { validateRange, formatTime, formatRange, round3 } from '../public/js/timecode.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new HttpError(400, msg);
const notFound = (what) => new HttpError(404, `${what} not found.`);
const forbidden = (msg) => new HttpError(403, msg);

export const KINDS = ['script', 'storyboard', 'video'];
const STATUSES = ['open', 'in_progress', 'done'];
const ITEM_KINDS = ['comment', 'revision', 'proposal'];
const MAX_TEXT = 5000;
export const TIMING_SOURCES = ['cut', 'ear', 'estimated', 'detected'];
const ROLE_NAME = { writer: 'Scriptwriter', production: 'Production', reviewer: 'Reviewer', admin: 'Admin' };

const j = (v) => JSON.stringify(v ?? null);
const pj = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const str = (v, max = MAX_TEXT) => (v === null || v === undefined ? '' : String(v)).slice(0, max);
const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? round3(Number(v)) : NaN);

export function createService({ db, dataDir }) {
  const filesDir = path.join(dataDir, 'files');

  // ---------- people ----------
  function listPeople() { return db.all('SELECT id, name, role FROM people ORDER BY name'); }
  function addPerson({ name, role }) {
    name = str(name, 80).trim();
    if (!name) throw bad('Enter a name.');
    if (!['writer', 'production', 'reviewer', 'admin'].includes(role)) throw bad('Choose a role: Scriptwriter, Production, Reviewer or Admin.');
    const existing = db.get('SELECT id, name, role FROM people WHERE name = ? COLLATE NOCASE', name);
    if (existing) {
      if (existing.role !== role) db.run('UPDATE people SET role = ? WHERE id = ?', role, existing.id);
      return { ...existing, role };
    }
    const r = db.run('INSERT INTO people (name, role, created_at) VALUES (?,?,?)', name, role, now());
    return { id: Number(r.lastInsertRowid), name, role };
  }
  function person(id) { return id ? db.get('SELECT id, name, role FROM people WHERE id = ?', Number(id)) : null; }

  function event(actor, action, { lesson_id = null, version_id = null, item_id = null, detail = null } = {}) {
    db.run('INSERT INTO events (lesson_id, version_id, item_id, actor, action, detail_json, at) VALUES (?,?,?,?,?,?,?)', lesson_id, version_id, item_id, actor, action, detail ? j(detail) : null, now());
  }

  // ---------- files ----------
  function storeBuffer({ buffer, originalName, mime, lessonId, origin, by }) {
    const sha = crypto.createHash('sha256').update(buffer).digest('hex');
    const ext = path.extname(originalName).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
    const stored = `${sha.slice(0, 2)}/${sha}${ext}`;
    const full = path.join(filesDir, stored);
    if (!fs.existsSync(full)) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, buffer, { mode: 0o600 });
    }
    return insertFile({ sha, stored, originalName, mime, size: buffer.length, lessonId, origin, by });
  }
  // Move an uploaded temp file into storage (used for large videos).
  function storeTemp({ tempPath, sha, size, originalName, mime, lessonId, origin, by }) {
    const ext = path.extname(originalName).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
    const stored = `${sha.slice(0, 2)}/${sha}${ext}`;
    const full = path.join(filesDir, stored);
    if (fs.existsSync(full)) fs.rmSync(tempPath, { force: true });
    else { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.renameSync(tempPath, full); fs.chmodSync(full, 0o600); }
    return insertFile({ sha, stored, originalName, mime, size, lessonId, origin, by });
  }
  function insertFile({ sha, stored, originalName, mime, size, lessonId, origin, by }) {
    const r = db.run('INSERT INTO files (lesson_id, sha256, original_name, stored_name, mime, size, origin, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?)',
      lessonId ?? null, sha, str(originalName, 255), stored, mime || 'application/octet-stream', size, origin, by || null, now());
    return getFile(Number(r.lastInsertRowid));
  }
  function getFile(id) { return db.get('SELECT * FROM files WHERE id = ?', Number(id)); }
  function filePath(file) { return path.join(filesDir, file.stored_name); }
  function readFileBuffer(file) { return fs.readFileSync(filePath(file)); }

  // ---------- courses & lessons ----------
  function lessonStatus(lessonId) {
    const out = {};
    for (const kind of KINDS) {
      const v = db.get('SELECT id, number, state, label FROM versions WHERE lesson_id = ? AND kind = ? ORDER BY number DESC LIMIT 1', lessonId, kind);
      const counts = db.get(`SELECT
          SUM(CASE WHEN i.status = 'open' THEN 1 ELSE 0 END) AS open,
          SUM(CASE WHEN i.status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
          SUM(CASE WHEN i.status = 'done' THEN 1 ELSE 0 END) AS done
        FROM items i JOIN versions v ON v.id = i.version_id
        WHERE v.lesson_id = ? AND v.kind = ? AND i.parent_id IS NULL`, lessonId, kind);
      out[kind] = { latest: v || null, open: counts.open || 0, in_progress: counts.in_progress || 0, done: counts.done || 0 };
    }
    return out;
  }
  function listCourses() {
    const courses = db.all('SELECT * FROM courses ORDER BY id');
    return courses.map((c) => ({
      ...c,
      lessons: db.all('SELECT id, position, title, video_title FROM lessons WHERE course_id = ? ORDER BY position', c.id).map((l) => ({ ...l, status: lessonStatus(l.id) })),
    }));
  }
  function createCourse({ title, code, summary, source_note }, by) {
    title = str(title, 200).trim();
    if (!title) throw bad('Enter a course title.');
    const r = db.run('INSERT INTO courses (code, title, summary, source_note, created_at) VALUES (?,?,?,?,?)', str(code, 40) || null, title, str(summary) || null, str(source_note) || null, now());
    event(by, 'course.created', { detail: { title } });
    return db.get('SELECT * FROM courses WHERE id = ?', Number(r.lastInsertRowid));
  }
  function createLesson(courseId, { title, video_title, outcomes, position }, by) {
    const course = db.get('SELECT id FROM courses WHERE id = ?', Number(courseId));
    if (!course) throw notFound('Course');
    title = str(title, 200).trim();
    if (!title) throw bad('Enter a lesson title.');
    const pos = position ? Number(position) : (db.get('SELECT COALESCE(MAX(position),0)+1 AS p FROM lessons WHERE course_id = ?', course.id).p);
    const outs = Array.isArray(outcomes) ? outcomes.slice(0, 30).map((o) => ({ code: str(o.code, 20), title: str(o.title, 200), text: str(o.text, 1000) })) : [];
    const r = db.run('INSERT INTO lessons (course_id, position, title, video_title, outcomes_json, created_at) VALUES (?,?,?,?,?,?)', course.id, pos, title, str(video_title, 200) || null, j(outs), now());
    event(by, 'lesson.created', { lesson_id: Number(r.lastInsertRowid), detail: { title } });
    return getLesson(Number(r.lastInsertRowid));
  }
  function getLesson(id) {
    const l = db.get('SELECT * FROM lessons WHERE id = ?', Number(id));
    if (!l) throw notFound('Lesson');
    const course = db.get('SELECT * FROM courses WHERE id = ?', l.course_id);
    const versions = {};
    for (const kind of KINDS) {
      versions[kind] = db.all(`SELECT v.id, v.number, v.label, v.state, v.format, v.duration, v.created_by, v.created_at, v.confirmed_by, v.confirmed_at, v.notes,
          f.original_name AS source_name, f.id AS source_file_id
        FROM versions v LEFT JOIN files f ON f.id = v.source_file_id WHERE v.lesson_id = ? AND v.kind = ? ORDER BY v.number DESC`, l.id, kind);
    }
    const siblings = db.all('SELECT id, position, title FROM lessons WHERE course_id = ? ORDER BY position', l.course_id);
    return { ...l, outcomes: pj(l.outcomes_json, []), outcomes_json: undefined, course, versions, status: lessonStatus(l.id), siblings };
  }

  // ---------- versions & rows ----------
  function nextNumber(lessonId, kind) {
    return db.get('SELECT COALESCE(MAX(number),0)+1 AS n FROM versions WHERE lesson_id = ? AND kind = ?', lessonId, kind).n;
  }
  function latestVersion(lessonId, kind) {
    return db.get('SELECT * FROM versions WHERE lesson_id = ? AND kind = ? ORDER BY number DESC LIMIT 1', lessonId, kind);
  }
  function createVersionRow({ lessonId, kind, format, state, sourceFileId = null, basedOnId = null, duration = null, label = null, notes = null, report = null, by, createdAt = null }) {
    const number = nextNumber(lessonId, kind);
    const r = db.run(`INSERT INTO versions (lesson_id, kind, number, label, state, format, source_file_id, based_on_id, duration, notes, import_report_json, created_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, lessonId, kind, number, label, state, format, sourceFileId, basedOnId, duration, notes, report ? j(report) : null, by, createdAt || now());
    const id = Number(r.lastInsertRowid);
    if (sourceFileId) db.run('INSERT OR IGNORE INTO version_files (version_id, file_id, role) VALUES (?,?,?)', id, sourceFileId, 'source');
    event(by, 'version.created', { lesson_id: lessonId, version_id: id, detail: { kind, number, format, state } });
    return id;
  }
  function insertRows(versionId, lessonId, rows, by, { keyFor } = {}) {
    const stmt = db.prepare(`INSERT INTO rows (version_id, position, row_key, row_type, scene_no, section, title, speaker, body, start_s, end_s, camera, shot, screen, animation, lines_json, thumb_file_id, frame_file_id, issues_json, source_ref, timing_source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    rows.forEach((r, k) => {
      let thumb = null;
      for (const [n, im] of (r.images || []).entries()) {
        const f = storeBuffer({ buffer: im.buffer, originalName: im.name || `scene-${String(r.scene_no ?? k + 1).padStart(2, '0')}-${n + 1}${im.ext || '.jpg'}`, mime: im.mime, lessonId, origin: 'import-image', by });
        db.run('INSERT OR IGNORE INTO version_files (version_id, file_id, role) VALUES (?,?,?)', versionId, f.id, `scene-image:${r.scene_no ?? k + 1}:${str(im.caption, 120)}`);
        if (im.primary || thumb === null) thumb = thumb ?? f.id;
        if (im.primary) thumb = f.id;
      }
      const key = r.row_key || (keyFor ? keyFor(r, k) : null) || crypto.randomUUID();
      stmt.run(versionId, k, key, r.row_type || 'line', r.scene_no ?? null, r.section || null, r.title || null, r.speaker || null, r.body || null,
        r.start_s ?? null, r.end_s ?? null, r.camera || null, r.shot || null, r.screen || null, r.animation || null,
        r.lines ? j(r.lines) : null, thumb, r.frame_file_id ?? null, j(r.issues || []), r.source_ref ? str(r.source_ref, 120) : null,
        TIMING_SOURCES.includes(r.timing_source) ? r.timing_source : null);
    });
  }
  function rowsOf(versionId) {
    return db.all('SELECT * FROM rows WHERE version_id = ? ORDER BY position', versionId).map((r) => ({ ...r, lines: pj(r.lines_json, null), lines_json: undefined, issues: pj(r.issues_json, []), issues_json: undefined }));
  }
  function versionDuration(v) {
    if (v.duration) return v.duration;
    const m = db.get('SELECT MAX(end_s) AS d FROM rows WHERE version_id = ?', v.id);
    return m && m.d ? m.d : null;
  }
  function getVersion(id) {
    const v = db.get('SELECT * FROM versions WHERE id = ?', Number(id));
    if (!v) throw notFound('Version');
    const files = db.all('SELECT f.id, f.original_name, f.mime, f.size, f.uploaded_at, f.uploaded_by, vf.role FROM version_files vf JOIN files f ON f.id = vf.file_id WHERE vf.version_id = ? ORDER BY f.id', v.id);
    const rows = rowsOf(v.id);
    const report = pj(v.import_report_json, null);
    const out = { ...v, import_report: report, import_report_json: undefined, duration: versionDuration(v), files, rows };
    out.items = itemsForVersion(v);
    out.pending = v.state === 'ready' ? pendingCarry(v) : [];
    out.siblings = db.all('SELECT id, number, label, state FROM versions WHERE lesson_id = ? AND kind = ? ORDER BY number DESC', v.lesson_id, v.kind);
    return out;
  }
  function requireRole(user, roles, action) {
    if (!user) throw new HttpError(401, 'Choose who you are before making changes.');
    if (user.role === 'admin' || roles.includes(user.role)) return;
    throw forbidden(`${action} needs the ${[...roles, 'admin'].map((r) => ROLE_NAME[r]).join(' or ')} role. You are ${user.name} (${ROLE_NAME[user.role] || user.role}). Change your role under “Who is reviewing?” at the top right.`);
  }

  // ---------- imports ----------
  const latestReadyVideo = (lessonId) => db.get("SELECT id, number, label, duration FROM versions WHERE lesson_id = ? AND kind = 'video' AND state = 'ready' ORDER BY number DESC LIMIT 1", lessonId);

  // Known Pocketfolio layouts first; anything else (or a known layout that yields nothing) goes to the generic
  // splitter, which always returns a best-effort split when the file has text.
  async function parseStoryboardFile({ lesson, file, part = null }) {
    const buf = readFileBuffer(file);
    const ext = path.extname(file.original_name).toLowerCase();
    const video = latestReadyVideo(lesson.id);
    let parsed = null;
    let layoutNote = null;
    if (!part && (ext === '.xlsx' || ext === '.html' || ext === '.htm')) {
      try {
        parsed = ext === '.xlsx' ? importStoryboardXlsx(buf) : importStoryboardHtml(buf.toString('utf8'));
        if (!parsed.rows.length) { layoutNote = 'The file matched a known storyboard layout but no scenes were read from it.'; parsed = null; }
      } catch (e) { layoutNote = e.message; parsed = null; }
    }
    let parseError = null;
    if (!parsed) {
      try {
        const doc = await readDocument({ buffer: buf, ext, filePath: filePath(file) });
        if (!hasText(doc)) throw new Error(ext === '.pdf' ? 'No text was found in this PDF. It may be a scanned image; export the storyboard as .docx, .md or a text PDF.' : 'No text was found in this file.');
        const r = extractStoryboard(doc, { lessonPosition: lesson.position, videoDuration: video?.duration || null, part });
        parsed = { format: `${doc.format}-auto`, title: doc.title, rows: r.rows, comments: [], warnings: r.warnings, split: { method: r.method, parts: r.parts, part: r.part, images: r.images, layoutNote: layoutNote && !/not a recognised/.test(layoutNote) ? layoutNote : null } };
      } catch (e) {
        parseError = e.message;
        parsed = { format: `${ext.replace('.', '') || 'file'}-storyboard`, rows: [], comments: [], warnings: [] };
      }
    }
    // Check scene times against the length of the lesson's current video, when there is one.
    let videoCheck = null;
    if (video?.duration && parsed.rows.length) {
      checkTimeline(parsed.rows, { duration: video.duration, label: (r) => `scene ${r.scene_no}` });
      const ends = parsed.rows.map((r) => r.end_s).filter((v) => v != null);
      const end = ends.length ? Math.max(...ends) : null;
      videoCheck = { version: video.number, label: video.label, duration: video.duration, storyboard_end: end, matches: end != null && Math.abs(end - video.duration) <= 1 };
    }
    const report = { parseError, warnings: parsed.warnings || [], sheets: parsed.sheets || null, title: parsed.title || '', importedComments: (parsed.comments || []).length, scenes: parsed.rows.length, declared: parsed.declared || null, video: videoCheck, split: parsed.split || null };
    return { parsed, report };
  }

  async function importStoryboard({ lessonId, file, user, label }) {
    requireRole(user, ['production', 'writer'], 'Uploading a storyboard');
    const lesson = db.get('SELECT * FROM lessons WHERE id = ?', lessonId);
    if (!lesson) throw notFound('Lesson');
    const { parsed, report } = await parseStoryboardFile({ lesson, file });
    return db.tx(() => {
      const prev = latestVersion(lessonId, 'storyboard');
      const id = createVersionRow({ lessonId, kind: 'storyboard', format: parsed.format, state: 'import_review', sourceFileId: file.id, basedOnId: prev?.id ?? null, label: label || parsed.title || null, report, by: user.name });
      insertRows(id, lessonId, parsed.rows, user.name, { keyFor: (r) => (r.scene_no != null ? `scene-${r.scene_no}` : null) });
      const rows = rowsOf(id);
      for (const c of parsed.comments || []) {
        const row = rows.find((r) => r.scene_no === c.scene_no) || null;
        const start = c.start_s ?? row?.start_s ?? null;
        const end = c.end_s ?? (c.start_s == null ? row?.end_s ?? null : null);
        const at = c.created_at && !Number.isNaN(Date.parse(c.created_at)) ? new Date(c.created_at).toISOString() : now();
        const r = db.run(`INSERT INTO items (lesson_id, version_id, row_id, kind, author, body, start_s, end_s, status, source, created_at, updated_at, closed_by, closed_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, lessonId, id, row?.id ?? null, 'comment', c.author, c.body, start, end, c.status || 'open', `imported:${parsed.format}`, at, at,
          c.status === 'done' ? c.author : null, c.status === 'done' ? at : null);
        event(user.name, 'item.imported', { lesson_id: lessonId, version_id: id, item_id: Number(r.lastInsertRowid) });
      }
      return getVersion(id);
    });
  }

  async function parseScriptFile({ lesson, file, part = null }) {
    const buf = readFileBuffer(file);
    const ext = path.extname(file.original_name).toLowerCase();
    let parsed = null;
    let layoutNote = null;
    if (!part && (ext === '.html' || ext === '.htm' || ext === '.xlsx')) {
      try {
        if (ext === '.xlsx') {
          const sb = importStoryboardXlsx(buf);
          const rows = [];
          for (const s of sb.rows) for (const l of s.lines) rows.push({ row_type: 'line', section: s.title, scene_no: s.scene_no, speaker: l.speaker, body: l.text, start_s: l.start_s, end_s: l.end_s, issues: [] });
          checkTimeline(rows, { label: (r, k) => `line ${k + 1}` });
          parsed = { format: 'xlsx-dialogue', title: sb.title, rows, warnings: [] };
        } else parsed = importScriptHtml(buf.toString('utf8'), { lessonPosition: lesson.position });
        if (!parsed.rows.length) { layoutNote = 'The file matched a known script layout but no lines were read from it.'; parsed = null; }
      } catch (e) { layoutNote = e.message; parsed = null; }
    }
    if (!parsed) {
      let doc;
      try { doc = await readDocument({ buffer: buf, ext, filePath: filePath(file) }); } catch (e) { throw bad(e.message); }
      if (!hasText(doc)) throw bad(ext === '.pdf' ? `No text was found in “${file.original_name}”. It may be a scanned PDF; export the script as .docx, .md or a text PDF and upload that.` : `No text was found in “${file.original_name}”.`);
      const video = latestReadyVideo(lesson.id);
      const r = extractScript(doc, { lessonPosition: lesson.position, videoDuration: video?.duration || null, part });
      if (!r.rows.length) throw bad(`Text was found in “${file.original_name}”, but no script lines could be made from it.`);
      parsed = { format: `${doc.format}-auto`, title: doc.title, rows: r.rows, warnings: r.warnings, split: { method: r.method, parts: r.parts, part: r.part, layoutNote: layoutNote && !/no recognised|not a recognised/.test(layoutNote) ? layoutNote : null } };
    }
    const report = { warnings: parsed.warnings || [], title: parsed.title, lines: parsed.rows.length, split: parsed.split || null };
    return { parsed, report };
  }

  async function importScript({ lessonId, file, user, label }) {
    requireRole(user, ['writer'], 'Importing a script');
    const lesson = db.get('SELECT * FROM lessons WHERE id = ?', lessonId);
    if (!lesson) throw notFound('Lesson');
    const { parsed, report } = await parseScriptFile({ lesson, file });
    return db.tx(() => {
      const prev = latestVersion(lessonId, 'script');
      const id = createVersionRow({ lessonId, kind: 'script', format: parsed.format, state: 'import_review', sourceFileId: file.id, basedOnId: prev?.id ?? null, label: label || parsed.title || null, report, by: user.name });
      insertRows(id, lessonId, parsed.rows, user.name);
      return getVersion(id);
    });
  }

  // Re-split an upload that is still in import review, for another part of the file (e.g. "Video 2").
  async function reimportPart(versionId, { part }, user) {
    const v = db.get('SELECT * FROM versions WHERE id = ?', Number(versionId));
    if (!v) throw notFound('Version');
    if (v.state !== 'import_review') throw new HttpError(409, 'Only an upload that is still in import review can be split again.');
    if (v.kind === 'video') throw bad('Videos are not split this way.');
    requireRole(user, v.kind === 'script' ? ['writer'] : ['production', 'writer'], 'Changing an import');
    const rep = pj(v.import_report_json, {}) || {};
    if (!rep.split || !(rep.split.parts || []).some((p) => p.key === part)) throw bad('That part is not in this file.');
    if (db.get('SELECT id FROM items WHERE version_id = ? LIMIT 1', v.id)) throw new HttpError(409, 'This import already has comments. Upload the file again instead.');
    const lesson = db.get('SELECT * FROM lessons WHERE id = ?', v.lesson_id);
    const file = getFile(v.source_file_id);
    const { parsed, report } = v.kind === 'script' ? await parseScriptFile({ lesson, file, part }) : await parseStoryboardFile({ lesson, file, part });
    return db.tx(() => {
      db.run('DELETE FROM rows WHERE version_id = ?', v.id);
      db.run("DELETE FROM version_files WHERE version_id = ? AND role LIKE 'scene-image:%'", v.id);
      insertRows(v.id, v.lesson_id, parsed.rows, user.name, { keyFor: (r) => (v.kind === 'storyboard' && r.scene_no != null ? `scene-${r.scene_no}` : null) });
      db.run('UPDATE versions SET import_report_json = ? WHERE id = ?', j(report), v.id);
      event(user.name, 'version.resplit', { lesson_id: v.lesson_id, version_id: v.id, detail: { part } });
      return getVersion(v.id);
    });
  }

  function probeDuration(file) {
    return new Promise((resolve) => {
      execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath(file)], { timeout: 15000 }, (err, stdout) => {
        const d = parseFloat(String(stdout || '').trim());
        resolve(err || !Number.isFinite(d) ? null : round3(d));
      });
    });
  }

  // createdAt/fileModifiedAt: used when importing an existing history of cuts, so each version carries its file date.
  async function createVideoVersion({ lessonId, file, user, clientDuration, label, createdAt = null, fileModifiedAt = null, detectScenes = true }) {
    requireRole(user, ['production'], 'Uploading a video');
    if (!db.get('SELECT id FROM lessons WHERE id = ?', lessonId)) throw notFound('Lesson');
    let duration = await probeDuration(file);
    const source = duration ? 'ffprobe' : 'browser';
    if (!duration && Number.isFinite(clientDuration) && clientDuration > 0) duration = round3(clientDuration);
    if (!duration) throw bad(`Could not read the length of “${file.original_name}”. Upload an MP4 (H.264) or WebM file that a browser can play.`);
    const v = db.tx(() => {
      const prev = latestVersion(lessonId, 'video');
      const report = { durationSource: source, ...(fileModifiedAt ? { fileModifiedAt, dateSource: 'file modified time' } : {}), ...(detectScenes ? { scenes: { status: 'running', started_at: now() } } : {}) };
      const id = createVersionRow({ lessonId, kind: 'video', format: file.mime || 'video/mp4', state: 'ready', sourceFileId: file.id, basedOnId: prev?.id ?? null, duration, label: label || null, report, by: user.name, createdAt });
      return getVersion(id);
    });
    if (detectScenes) startSceneDetection(v.id, user.name);
    return v;
  }

  // ---------- video scenes ----------
  const sceneJobs = new Map();
  function setSceneReport(versionId, scenes) {
    const v = db.get('SELECT import_report_json FROM versions WHERE id = ?', versionId);
    const report = pj(v?.import_report_json, {}) || {};
    report.scenes = scenes;
    db.run('UPDATE versions SET import_report_json = ? WHERE id = ?', j(report), versionId);
  }
  // Runs in the background after an upload; the video is reviewable meanwhile. Returns a promise (used by tests).
  function startSceneDetection(versionId, by) {
    if (sceneJobs.has(versionId)) return sceneJobs.get(versionId);
    const job = detectAndStoreScenes(versionId, by)
      .catch((e) => { console.error(`Scene detection for version ${versionId} stopped:`, e.message); return null; })
      .finally(() => sceneJobs.delete(versionId));
    sceneJobs.set(versionId, job);
    return job;
  }
  async function detectAndStoreScenes(versionId, by) {
    const v = db.get('SELECT * FROM versions WHERE id = ?', versionId);
    const file = getFile(v.source_file_id);
    const started = now();
    setSceneReport(v.id, { status: 'running', started_at: started });
    const tmp = path.join(dataDir, 'tmp', `scenes-${v.id}-${crypto.randomUUID()}`);
    try {
      const frames = await frameScores(filePath(file));
      const picked = pickScenes(frames, v.duration);
      const thumbs = await sceneThumbnails(filePath(file), frames, picked.scenes, tmp);
      db.tx(() => {
        // replace earlier detected rows that no comment points at
        const old = db.all('SELECT id FROM rows WHERE version_id = ?', v.id);
        for (const r of old) if (!db.get('SELECT 1 FROM items WHERE row_id = ? UNION SELECT 1 FROM anchors WHERE row_id = ?', r.id, r.id)) db.run('DELETE FROM rows WHERE id = ?', r.id);
        db.run("DELETE FROM version_files WHERE version_id = ? AND role LIKE 'scene-image:%'", v.id);
        const ins = db.prepare(`INSERT INTO rows (version_id, position, row_key, row_type, scene_no, title, start_s, end_s, thumb_file_id, issues_json, timing_source) VALUES (?,?,?,?,?,?,?,?,?,'[]','detected')`);
        picked.scenes.forEach((s, k) => {
          let thumbId = null;
          if (thumbs[k] && fs.existsSync(thumbs[k])) {
            const f = storeBuffer({ buffer: fs.readFileSync(thumbs[k]), originalName: `v${v.number}-scene-${String(k + 1).padStart(2, '0')}.jpg`, mime: 'image/jpeg', lessonId: v.lesson_id, origin: 'scene-detection', by });
            db.run('INSERT OR IGNORE INTO version_files (version_id, file_id, role) VALUES (?,?,?)', v.id, f.id, `scene-image:${k + 1}:Frame at ${formatTime(s.start + Math.min(0.5, (s.end - s.start) / 2), { precise: true })}`);
            thumbId = f.id;
          }
          ins.run(v.id, k, `shot-${k + 1}`, 'scene', k + 1, `Scene ${k + 1}`, s.start, s.end, thumbId);
        });
        const match = storyboardMatch(v);
        setSceneReport(v.id, { status: 'done', started_at: started, finished_at: now(), count: picked.scenes.length, cuts: picked.cuts, merged: picked.merged, threshold: picked.threshold, minShot: 1.5, match });
        event(by, 'video.scenes_detected', { lesson_id: v.lesson_id, version_id: v.id, detail: { count: picked.scenes.length } });
      });
    } catch (e) {
      try { setSceneReport(v.id, { status: 'failed', started_at: started, finished_at: now(), error: e.message }); } catch { /* database closed */ }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    try { return getVersion(v.id); } catch { return null; }
  }
  // Compare the lesson's current storyboard with the scenes found in a video.
  function storyboardMatch(video) {
    const sb = db.get("SELECT * FROM versions WHERE lesson_id = ? AND kind = 'storyboard' AND state = 'ready' ORDER BY number DESC LIMIT 1", video.lesson_id);
    const scenes = db.all("SELECT start_s AS start, end_s AS end FROM rows WHERE version_id = ? AND timing_source = 'detected' ORDER BY position", video.id);
    if (!sb || !scenes.length) return null;
    const rows = rowsOf(sb.id);
    if (!rows.some((r) => r.start_s != null)) return null;
    return { storyboard_version_id: sb.id, storyboard_number: sb.number, storyboard_label: sb.label, ...matchStoryboard(rows, scenes) };
  }
  function detectScenes(versionId, user) {
    requireRole(user, ['production'], 'Finding scenes in a video');
    const v = db.get('SELECT * FROM versions WHERE id = ?', Number(versionId));
    if (!v) throw notFound('Version');
    if (v.kind !== 'video') throw bad('Scenes are found in video versions only.');
    if (sceneJobs.has(v.id)) return getVersion(v.id);
    setSceneReport(v.id, { status: 'running', started_at: now() });
    startSceneDetection(v.id, user.name);
    return getVersion(v.id);
  }
  // A finished match is refreshed when the storyboard has changed since (for example after a retime is confirmed).
  function videoVersion(id) {
    const out = getVersion(id);
    if (out.kind === 'video' && out.import_report?.scenes?.status === 'done') {
      const m = storyboardMatch(out);
      const old = out.import_report.scenes.match;
      if ((m?.storyboard_version_id || null) !== (old?.storyboard_version_id || null)) {
        out.import_report.scenes.match = m;
        setSceneReport(out.id, out.import_report.scenes);
      }
    }
    return out;
  }

  // New storyboard version (in import review) whose scene starts are moved to the cuts found in a video.
  function retimeStoryboard(videoVersionId, user) {
    requireRole(user, ['production', 'writer'], 'Retiming a storyboard');
    const video = db.get('SELECT * FROM versions WHERE id = ?', Number(videoVersionId));
    if (!video || video.kind !== 'video') throw notFound('Video version');
    const match = storyboardMatch(video);
    if (!match) throw bad('There is no confirmed storyboard with times, or no scenes were found in this video yet.');
    if (!match.matched) throw bad('No storyboard scene starts are close enough to a cut in this video to retime from.');
    const sb = db.get('SELECT * FROM versions WHERE id = ?', match.storyboard_version_id);
    const old = rowsOf(sb.id);
    const byRow = new Map(match.items.map((i) => [i.row_id, i]));
    // anchors: matched scenes (old start → cut). Others are placed proportionally between the anchors around them.
    const anchors = [{ from: 0, to: 0 }, ...match.items.filter((i) => i.cut != null).map((i) => ({ from: i.planned, to: i.cut })), { from: Math.max(versionDuration(sb) || 0, ...old.map((r) => r.end_s || 0)), to: video.duration }]
      .sort((a, b) => a.from - b.from);
    const mapTime = (t) => {
      for (let k = 0; k < anchors.length - 1; k++) {
        const a = anchors[k]; const b = anchors[k + 1];
        if (t >= a.from && t <= b.from) return b.from === a.from ? a.to : round3(a.to + ((t - a.from) / (b.from - a.from)) * (b.to - a.to));
      }
      return t;
    };
    let matched = 0; let placed = 0;
    const rows = old.map((r) => {
      const m = byRow.get(r.id);
      let start = r.start_s;
      let timing = r.timing_source;
      if (m && m.cut != null) { start = m.cut; timing = 'cut'; matched++; }
      else if (r.start_s != null) {
        const t = mapTime(r.start_s);
        if (Math.abs(t - r.start_s) > 0.05) { start = t; timing = 'estimated'; placed++; }
      }
      return { ...r, start_s: start, timing_source: timing, shift: start != null && r.start_s != null ? start - r.start_s : 0 };
    });
    rows.forEach((r, k) => { r.end_s = k + 1 < rows.length ? rows[k + 1].start_s : video.duration; });
    for (const r of rows) {
      if (Array.isArray(r.lines)) r.lines = r.lines.map((l) => ({ ...l, start_s: l.start_s != null ? Math.max(r.start_s, Math.min(r.end_s, round3(l.start_s + r.shift))) : l.start_s, end_s: l.end_s != null ? Math.max(r.start_s, Math.min(r.end_s, round3(l.end_s + r.shift))) : l.end_s }));
      r.issues = (r.issues || []).filter((i) => !PARSE_CODES.has(i.code));
    }
    checkTimeline(rows, { duration: video.duration, label: (r) => `scene ${r.scene_no}` });
    const report = {
      warnings: [`Scene starts moved to the cuts found in video v${video.number}${video.label ? ` (${video.label})` : ''}: ${matched} of ${match.total} scenes start on a cut (marked “Measured from the cut”)${placed ? `; ${placed} without a nearby cut were placed in proportion between them (marked “Estimated”)` : ''}. Each scene ends where the next starts; the last ends at the end of the video. Check the times below, then confirm.`],
      retimedFrom: { video_version_id: video.id, number: video.number, label: video.label, matched, placed, storyboard_number: sb.number },
      video: { version: video.number, label: video.label, duration: video.duration, storyboard_end: video.duration, matches: true }, scenes: rows.length,
    };
    return db.tx(() => {
      const id = createVersionRow({ lessonId: sb.lesson_id, kind: 'storyboard', format: sb.format, state: 'import_review', sourceFileId: sb.source_file_id, basedOnId: sb.id, label: `Retimed to video v${video.number}`, report, by: user.name,
        notes: `Storyboard v${sb.number} retimed to the cuts found in video v${video.number}.` });
      db.run(`INSERT OR IGNORE INTO version_files (version_id, file_id, role) SELECT ?, file_id, role FROM version_files WHERE version_id = ? AND role != 'source'`, id, sb.id);
      const ins = db.prepare(`INSERT INTO rows (version_id, position, row_key, row_type, scene_no, section, title, speaker, body, start_s, end_s, camera, shot, screen, animation, lines_json, thumb_file_id, frame_file_id, issues_json, source_ref, timing_source)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      rows.forEach((r, k) => ins.run(id, k, r.row_key, r.row_type, r.scene_no, r.section, r.title, r.speaker, r.body, r.start_s, r.end_s, r.camera, r.shot, r.screen, r.animation,
        r.lines ? j(r.lines) : null, r.thumb_file_id, r.frame_file_id, j(r.issues || []), r.source_ref, TIMING_SOURCES.includes(r.timing_source) ? r.timing_source : null));
      event(user.name, 'storyboard.retimed', { lesson_id: sb.lesson_id, version_id: id, detail: { from_storyboard: sb.id, video: video.id, matched, placed } });
      return getVersion(id);
    });
  }
  // A detection that was running when the server stopped will not finish: say so, so it can be started again.
  for (const v of db.all("SELECT id, import_report_json FROM versions WHERE kind = 'video' AND import_report_json LIKE '%\"running\"%'")) {
    const rep = pj(v.import_report_json, {});
    if (rep?.scenes?.status === 'running') setSceneReport(v.id, { ...rep.scenes, status: 'failed', error: 'Scene detection was interrupted because the app stopped. Run it again.' });
  }

  function attachImages({ versionId, file, user }) {
    requireRole(user, ['production', 'writer'], 'Adding storyboard images');
    const v = db.get('SELECT * FROM versions WHERE id = ?', versionId);
    if (!v) throw notFound('Version');
    if (v.kind !== 'storyboard') throw bad('Images can only be added to a storyboard version.');
    const zip = readImagesZip(readFileBuffer(file));
    return db.tx(() => {
      db.run('INSERT OR IGNORE INTO version_files (version_id, file_id, role) VALUES (?,?,?)', v.id, file.id, 'images-archive');
      const rows = rowsOf(v.id);
      const matched = [];
      const unmatched = [];
      for (const fr of zip.frames) {
        const row = rows.find((r) => r.scene_no === fr.scene_no);
        const f = storeBuffer({ buffer: fr.buffer, originalName: fr.base, mime: fr.mime, lessonId: v.lesson_id, origin: 'images-archive', by: user.name });
        db.run('INSERT OR IGNORE INTO version_files (version_id, file_id, role) VALUES (?,?,?)', v.id, f.id, `frame:${fr.scene_no}`);
        if (row) { db.run('UPDATE rows SET frame_file_id = ?, thumb_file_id = COALESCE(thumb_file_id, ?) WHERE id = ?', f.id, f.id, row.id); matched.push(fr.scene_no); }
        else unmatched.push(fr.name);
      }
      for (const ref of zip.references) {
        const f = storeBuffer({ buffer: ref.buffer, originalName: ref.base, mime: ref.mime, lessonId: v.lesson_id, origin: 'images-archive', by: user.name });
        db.run('INSERT OR IGNORE INTO version_files (version_id, file_id, role) VALUES (?,?,?)', v.id, f.id, `reference:${ref.name}`);
      }
      const report = pj(v.import_report_json, {}) || {};
      report.images = { archive: file.original_name, matchedScenes: matched, unmatched, references: zip.references.map((r) => r.name), skipped: zip.skipped };
      db.run('UPDATE versions SET import_report_json = ? WHERE id = ?', j(report), v.id);
      event(user.name, 'version.images_added', { lesson_id: v.lesson_id, version_id: v.id, detail: report.images });
      return getVersion(v.id);
    });
  }

  function editableVersionForRow(rowId, user) {
    const row = db.get('SELECT * FROM rows WHERE id = ?', Number(rowId));
    if (!row) throw notFound('Row');
    const v = db.get('SELECT * FROM versions WHERE id = ?', row.version_id);
    if (v.state !== 'import_review') throw new HttpError(409, 'This version is confirmed. Save a new version to change it.');
    requireRole(user, v.kind === 'script' ? ['writer'] : ['production', 'writer'], 'Correcting an import');
    return { row, v };
  }
  function recheck(versionId) {
    const v = db.get('SELECT * FROM versions WHERE id = ?', versionId);
    const rows = rowsOf(versionId);
    const duration = pj(v.import_report_json, {})?.video?.duration || null;
    checkTimeline(rows, { duration, label: (r, k) => (r.scene_no != null && v.kind === 'storyboard' ? `scene ${r.scene_no}` : `line ${k + 1}`) });
    const st = db.prepare('UPDATE rows SET issues_json = ? WHERE id = ?');
    for (const r of rows) st.run(j(r.issues), r.id);
  }
  const ROW_FIELDS = ['scene_no', 'section', 'title', 'speaker', 'body', 'start_s', 'end_s', 'camera', 'shot', 'screen', 'animation', 'row_type', 'timing_source'];
  function cleanRowInput(input) {
    const out = {};
    for (const k of ROW_FIELDS) {
      if (!(k in input)) continue;
      if (k === 'start_s' || k === 'end_s') {
        const n = num(input[k]);
        if (Number.isNaN(n) || (n !== null && n < 0)) throw bad(`${k === 'start_s' ? 'Start' : 'End'} time is not valid.`);
        out[k] = n;
      } else if (k === 'scene_no') {
        const n = input[k] === null || input[k] === '' ? null : parseInt(input[k], 10);
        if (n !== null && !Number.isFinite(n)) throw bad('Scene number must be a whole number.');
        out[k] = n;
      } else if (k === 'row_type') {
        if (!['line', 'pause', 'scene', 'section'].includes(input[k])) throw bad('Unknown row type.');
        out[k] = input[k];
      } else if (k === 'timing_source') {
        const v = input[k] === '' || input[k] === undefined ? null : input[k];
        if (v !== null && !TIMING_SOURCES.includes(v)) throw bad('Timing must be “as in the file”, “measured from the cut”, “timed by ear”, “estimated” or “found in the video”.');
        out[k] = v;
      } else out[k] = str(input[k]).trim() || null;
    }
    return out;
  }
  function updateRow(rowId, input, user) {
    const { row, v } = editableVersionForRow(rowId, user);
    const fields = cleanRowInput(input);
    if (!Object.keys(fields).length) throw bad('Nothing to change.');
    return db.tx(() => {
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      db.run(`UPDATE rows SET ${sets} WHERE id = ?`, ...Object.values(fields), row.id);
      if ('start_s' in fields || 'end_s' in fields) {
        const issues = pj(row.issues_json, []).filter((i) => !PARSE_CODES.has(i.code));
        db.run('UPDATE rows SET issues_json = ? WHERE id = ?', j(issues), row.id);
      }
      recheck(v.id);
      event(user.name, 'row.corrected', { lesson_id: v.lesson_id, version_id: v.id, detail: { row: row.id, fields: Object.keys(fields) } });
      return getVersion(v.id);
    });
  }
  function addRow(versionId, input, user) {
    const v = db.get('SELECT * FROM versions WHERE id = ?', Number(versionId));
    if (!v) throw notFound('Version');
    if (v.state !== 'import_review') throw new HttpError(409, 'Rows can only be added while reviewing an import.');
    requireRole(user, v.kind === 'script' ? ['writer'] : ['production', 'writer'], 'Correcting an import');
    const fields = cleanRowInput(input);
    return db.tx(() => {
      const pos = db.get('SELECT COALESCE(MAX(position),-1)+1 AS p FROM rows WHERE version_id = ?', v.id).p;
      const key = v.kind === 'storyboard' && fields.scene_no != null ? `scene-${fields.scene_no}` : crypto.randomUUID();
      db.run(`INSERT INTO rows (version_id, position, row_key, row_type, scene_no, section, title, speaker, body, start_s, end_s, camera, shot, screen, animation, issues_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'[]')`, v.id, pos, key, fields.row_type || (v.kind === 'storyboard' ? 'scene' : 'line'), fields.scene_no ?? null, fields.section ?? null,
        fields.title ?? null, fields.speaker ?? null, fields.body ?? null, fields.start_s ?? null, fields.end_s ?? null, fields.camera ?? null, fields.shot ?? null, fields.screen ?? null, fields.animation ?? null);
      recheck(v.id);
      return getVersion(v.id);
    });
  }
  function deleteRow(rowId, user) {
    const { row, v } = editableVersionForRow(rowId, user);
    if (db.get('SELECT id FROM items WHERE row_id = ? LIMIT 1', row.id)) throw new HttpError(409, 'This row has comments. Keep it, or move the comments first.');
    return db.tx(() => {
      db.run('DELETE FROM rows WHERE id = ?', row.id);
      recheck(v.id);
      return getVersion(v.id);
    });
  }
  function confirmImport(versionId, user) {
    const v = db.get('SELECT * FROM versions WHERE id = ?', Number(versionId));
    if (!v) throw notFound('Version');
    if (v.state !== 'import_review') throw new HttpError(409, 'This version is already confirmed.');
    requireRole(user, v.kind === 'script' ? ['writer'] : ['production', 'writer'], 'Confirming an import');
    const rows = rowsOf(v.id);
    if (!rows.length) throw bad('Add at least one row before confirming.');
    const blocking = rows.filter((r) => r.issues.some((i) => i.level === 'error'));
    if (blocking.length) throw new HttpError(409, `${blocking.length} row(s) still have timecode problems. Fix them before confirming.`);
    db.run('UPDATE versions SET state = ?, confirmed_by = ?, confirmed_at = ? WHERE id = ?', 'ready', user.name, now(), v.id);
    event(user.name, 'version.confirmed', { lesson_id: v.lesson_id, version_id: v.id });
    return getVersion(v.id);
  }

  // Writer saves an edited script as a new version.
  function saveScriptVersion(lessonId, { base_version_id, rows, note, label, accepted_proposal_ids }, user) {
    requireRole(user, ['writer'], 'Saving a script version');
    if (!db.get('SELECT id FROM lessons WHERE id = ?', lessonId)) throw notFound('Lesson');
    if (!Array.isArray(rows) || !rows.length) throw bad('A script needs at least one row.');
    if (rows.length > 2000) throw bad('Too many rows.');
    const latest = latestVersion(lessonId, 'script');
    if (base_version_id && latest && Number(base_version_id) !== latest.id) {
      throw new HttpError(409, `Someone saved v${latest.number} while you were editing. Reload the latest version, then reapply your changes.`);
    }
    const baseKeys = new Set(base_version_id ? db.all('SELECT row_key FROM rows WHERE version_id = ?', Number(base_version_id)).map((r) => r.row_key) : []);
    const clean = rows.map((r) => {
      const c = cleanRowInput({ row_type: r.row_type || 'line', section: r.section, speaker: r.speaker, body: r.body, start_s: r.start_s, end_s: r.end_s, scene_no: r.scene_no, timing_source: TIMING_SOURCES.includes(r.timing_source) ? r.timing_source : null });
      c.row_key = typeof r.row_key === 'string' && baseKeys.has(r.row_key) ? r.row_key : crypto.randomUUID();
      c.issues = [];
      return c;
    });
    checkTimeline(clean, { label: (r, k) => `line ${k + 1}` });
    const ids = Array.isArray(accepted_proposal_ids) ? accepted_proposal_ids.map(Number).filter(Number.isFinite) : [];
    return db.tx(() => {
      const id = createVersionRow({ lessonId, kind: 'script', format: 'editor', state: 'ready', basedOnId: base_version_id ? Number(base_version_id) : null, label: str(label, 120) || null, notes: str(note, 2000) || null, by: user.name });
      db.run('UPDATE versions SET confirmed_by = ?, confirmed_at = ? WHERE id = ?', user.name, now(), id);
      insertRows(id, lessonId, clean, user.name);
      for (const pid of ids) {
        const it = db.get("SELECT i.*, v.lesson_id AS l FROM items i JOIN versions v ON v.id = i.version_id WHERE i.id = ? AND i.kind = 'proposal'", pid);
        if (!it || it.l !== lessonId || it.status === 'done') continue;
        db.run("UPDATE items SET status = 'done', resolution = 'accepted', closed_by = ?, closed_at = ?, updated_at = ? WHERE id = ?", user.name, now(), now(), pid);
        event(user.name, 'item.status', { lesson_id: lessonId, version_id: id, item_id: pid, detail: { from: it.status, to: 'done', resolution: 'accepted', in_version: id } });
      }
      return getVersion(id);
    });
  }

  // ---------- review items ----------
  function itemRow(i) {
    return { ...i, proposal: pj(i.proposal_json, null), proposal_json: undefined };
  }
  function itemsForVersion(v) {
    const origin = db.all('SELECT * FROM items WHERE version_id = ? AND parent_id IS NULL', v.id);
    const carried = db.all(`SELECT i.*, a.start_s AS a_start, a.end_s AS a_end, a.row_id AS a_row, a.method AS a_method, a.created_by AS a_by, a.created_at AS a_at,
        ov.number AS origin_number
      FROM anchors a JOIN items i ON i.id = a.item_id JOIN versions ov ON ov.id = i.version_id
      WHERE a.version_id = ? AND a.method IN ('same','moved')`, v.id);
    const list = [
      ...origin.map((i) => ({ ...itemRow(i), anchor: { version_id: v.id, start_s: i.start_s, end_s: i.end_s, row_id: i.row_id, carried: false } })),
      ...carried.map((i) => {
        const { a_start, a_end, a_row, a_method, a_by, a_at, origin_number, ...rest } = i;
        return { ...itemRow(rest), anchor: { version_id: v.id, start_s: a_start, end_s: a_end, row_id: a_row, carried: true, method: a_method, by: a_by, at: a_at, origin_number } };
      }),
    ];
    const ids = list.map((i) => i.id);
    const replies = ids.length ? db.all(`SELECT * FROM items WHERE parent_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, id`, ...ids) : [];
    for (const it of list) {
      it.replies = replies.filter((r) => r.parent_id === it.id);
      it.origin_version = it.anchor.carried ? { id: it.version_id, number: it.anchor.origin_number } : { id: v.id, number: v.number };
    }
    list.sort((a, b) => (a.anchor.start_s ?? 1e9) - (b.anchor.start_s ?? 1e9) || a.id - b.id);
    return list;
  }

  function currentAnchor(item) {
    const origin = db.get('SELECT number FROM versions WHERE id = ?', item.version_id);
    const last = db.get('SELECT a.*, v.number FROM anchors a JOIN versions v ON v.id = a.version_id WHERE a.item_id = ? ORDER BY v.number DESC LIMIT 1', item.id);
    if (last && last.number > origin.number) return { version_id: last.version_id, number: last.number, start_s: last.start_s, end_s: last.end_s, row_id: last.row_id, method: last.method };
    return { version_id: item.version_id, number: origin.number, start_s: item.start_s, end_s: item.end_s, row_id: item.row_id, method: 'origin' };
  }

  function pendingCarry(v) {
    const candidates = db.all(`SELECT i.* FROM items i JOIN versions ov ON ov.id = i.version_id
      WHERE ov.lesson_id = ? AND ov.kind = ? AND ov.number < ? AND i.parent_id IS NULL AND i.status != 'done'
        AND NOT EXISTS (SELECT 1 FROM anchors a WHERE a.item_id = i.id AND a.version_id = ?)`, v.lesson_id, v.kind, v.number, v.id);
    const newRows = rowsOf(v.id);
    const dur = versionDuration(v);
    const out = [];
    for (const it of candidates) {
      const cur = currentAnchor(it);
      if (cur.method === 'left' || cur.number >= v.number) continue;
      const fromVersion = db.get('SELECT id, number, duration FROM versions WHERE id = ?', cur.version_id);
      const oldRow = cur.row_id ? db.get('SELECT * FROM rows WHERE id = ?', cur.row_id) : null;
      let suggestion = { row_id: null, start_s: cur.start_s, end_s: cur.end_s, method: 'same', note: '' };
      if (oldRow) {
        const match = newRows.find((r) => r.row_key === oldRow.row_key) || (oldRow.scene_no != null ? newRows.find((r) => r.scene_no === oldRow.scene_no) : null);
        if (match) {
          const rowMoved = match.start_s !== oldRow.start_s || match.end_s !== oldRow.end_s;
          const offset = rowMoved && cur.start_s != null && oldRow.start_s != null && match.start_s != null ? match.start_s - oldRow.start_s : 0;
          const s = cur.start_s != null ? round3(cur.start_s + offset) : match.start_s;
          const e = cur.end_s != null ? round3(cur.end_s + offset) : null;
          suggestion = { row_id: match.id, start_s: s, end_s: e, method: rowMoved ? 'moved' : 'same', note: rowMoved ? `Row timing changed: ${formatRange(oldRow.start_s, oldRow.end_s)} → ${formatRange(match.start_s, match.end_s)}` : (match.body !== oldRow.body || match.title !== oldRow.title ? 'Same timing; row text changed' : 'Same row and timing') };
        } else {
          suggestion = { row_id: null, start_s: cur.start_s, end_s: cur.end_s, method: 'same', note: 'The row is not in this version. Pick a new time or leave it on the old version.', unmatched: true };
        }
      } else if (v.kind === 'video') {
        const oldDur = fromVersion.duration;
        const changed = oldDur && dur && Math.abs(oldDur - dur) > 0.04;
        suggestion.note = changed ? `Clip length changed: ${formatTime(oldDur, { precise: true })} → ${formatTime(dur, { precise: true })}. Check the range.` : 'Same clip length. Check the range still points at the same moment.';
        if (changed) suggestion.review = true;
      }
      const invalid = suggestion.start_s != null ? validateRange(suggestion.start_s, suggestion.end_s, dur) : null;
      if (invalid) { suggestion.invalid = invalid; }
      out.push({ item: { ...itemRow(it), replies: [] }, from: { version_id: fromVersion.id, number: fromVersion.number, start_s: cur.start_s, end_s: cur.end_s, row: oldRow ? { id: oldRow.id, scene_no: oldRow.scene_no, title: oldRow.title, speaker: oldRow.speaker, body: oldRow.body, start_s: oldRow.start_s, end_s: oldRow.end_s } : null }, suggestion });
    }
    return out;
  }

  function loadItem(id) {
    const it = db.get('SELECT * FROM items WHERE id = ?', Number(id));
    if (!it) throw notFound('Comment');
    return it;
  }

  function createItem(versionId, input, user) {
    if (!user) throw new HttpError(401, 'Choose who you are before commenting.');
    const v = db.get('SELECT * FROM versions WHERE id = ?', Number(versionId));
    if (!v) throw notFound('Version');
    if (v.state !== 'ready') throw new HttpError(409, 'Confirm the import before adding comments.');
    const kind = input.kind || 'comment';
    if (!ITEM_KINDS.includes(kind)) throw bad('Choose comment, revision request or proposed change.');
    const body = str(input.body).trim();
    if (!body && kind !== 'proposal') throw bad('Write a comment.');
    let rowId = input.row_id ? Number(input.row_id) : null;
    let row = null;
    if (rowId) {
      row = db.get('SELECT * FROM rows WHERE id = ? AND version_id = ?', rowId, v.id);
      if (!row) throw bad('That row is not part of this version.');
    }
    let start = num(input.start_s);
    let end = num(input.end_s);
    if (Number.isNaN(start) || Number.isNaN(end)) throw bad('Times must be numbers of seconds.');
    if (start === null && row) { start = row.start_s; end = row.end_s; }
    if (v.kind === 'video' && start === null) throw bad('Video comments need a start time.');
    if (start !== null) {
      const err = validateRange(start, end, versionDuration(v));
      if (err) throw bad(err);
    } else if (end !== null) throw bad('Enter a start time.');
    let proposal = null;
    if (kind === 'proposal') {
      if (v.kind !== 'script' || !row) throw bad('Proposed changes are made on a script row.');
      const p = input.proposal || {};
      proposal = {};
      if ('speaker' in p && str(p.speaker, 80) !== (row.speaker || '')) proposal.speaker = str(p.speaker, 80);
      if ('body' in p && str(p.body) !== (row.body || '')) proposal.body = str(p.body);
      for (const k of ['start_s', 'end_s']) {
        if (k in p) {
          const n = num(p[k]);
          if (Number.isNaN(n)) throw bad('Proposed times must be valid.');
          if (n !== row[k]) proposal[k] = n;
        }
      }
      if (!Object.keys(proposal).length) throw bad('The proposed change is the same as the current row.');
      const ps = proposal.start_s ?? row.start_s; const pe = proposal.end_s ?? row.end_s;
      if (ps != null && pe != null && pe <= ps) throw bad('Proposed end must be after the proposed start.');
      proposal.before = { speaker: row.speaker, body: row.body, start_s: row.start_s, end_s: row.end_s };
    }
    const ts = now();
    return db.tx(() => {
      const r = db.run(`INSERT INTO items (lesson_id, version_id, row_id, kind, author, body, start_s, end_s, status, proposal_json, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, v.lesson_id, v.id, rowId, kind, user.name, body || 'Proposed change', start, end, 'open', proposal ? j(proposal) : null, ts, ts);
      const id = Number(r.lastInsertRowid);
      event(user.name, 'item.created', { lesson_id: v.lesson_id, version_id: v.id, item_id: id, detail: { kind, start_s: start, end_s: end } });
      return itemRow(loadItem(id));
    });
  }

  function reply(itemId, input, user) {
    if (!user) throw new HttpError(401, 'Choose who you are before replying.');
    const parent = loadItem(itemId);
    if (parent.parent_id) throw bad('Reply to the original comment.');
    const body = str(input.body).trim();
    if (!body) throw bad('Write a reply.');
    const ts = now();
    const r = db.run('INSERT INTO items (lesson_id, version_id, row_id, parent_id, kind, author, body, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      parent.lesson_id, parent.version_id, parent.row_id, parent.id, 'reply', user.name, body, ts, ts);
    db.run('UPDATE items SET updated_at = ? WHERE id = ?', ts, parent.id);
    event(user.name, 'item.replied', { lesson_id: parent.lesson_id, item_id: parent.id });
    return loadItem(Number(r.lastInsertRowid));
  }

  function setStatus(itemId, { status, resolution, version_id }, user) {
    if (!user) throw new HttpError(401, 'Choose who you are before changing a status.');
    const it = loadItem(itemId);
    if (it.parent_id) throw bad('Replies have no status.');
    if (!STATUSES.includes(status)) throw bad('Status must be open, in_progress or done.');
    if (it.kind === 'proposal' && status === 'done') {
      requireRole(user, ['writer'], 'Accepting or rejecting a proposed change');
      if (resolution !== 'rejected' && resolution !== 'accepted') throw bad('Accept the proposal by saving a script version with it, or reject it.');
    }
    if (it.status === status) return itemRow(it);
    const ts = now();
    db.tx(() => {
      if (status === 'done') db.run('UPDATE items SET status = ?, resolution = ?, closed_by = ?, closed_at = ?, updated_at = ? WHERE id = ?', status, resolution ? str(resolution, 40) : null, user.name, ts, ts, it.id);
      else db.run('UPDATE items SET status = ?, resolution = NULL, closed_by = NULL, closed_at = NULL, updated_at = ? WHERE id = ?', status, ts, it.id);
      event(user.name, it.status === 'done' ? 'item.reopened' : 'item.status', { lesson_id: it.lesson_id, version_id: version_id ? Number(version_id) : it.version_id, item_id: it.id, detail: { from: it.status, to: status, resolution: resolution || null } });
    });
    return itemRow(loadItem(it.id));
  }

  function anchorItem(itemId, { version_id, method, start_s, end_s, row_id }, user) {
    requireRole(user, ['production', 'writer', 'reviewer'], 'Carrying a comment forward');
    const it = loadItem(itemId);
    if (it.parent_id) throw bad('Replies follow their comment.');
    const v = db.get('SELECT * FROM versions WHERE id = ?', Number(version_id));
    if (!v) throw notFound('Version');
    const ov = db.get('SELECT * FROM versions WHERE id = ?', it.version_id);
    if (v.lesson_id !== ov.lesson_id || v.kind !== ov.kind || v.number <= ov.number) throw bad('Comments can only move forward to a later version of the same asset.');
    if (v.state !== 'ready') throw new HttpError(409, 'Confirm the new version before carrying comments to it.');
    if (!['same', 'moved', 'left'].includes(method)) throw bad('Choose keep, move or leave.');
    let s = null; let e = null; let rid = null;
    if (method !== 'left') {
      s = num(start_s); e = num(end_s);
      if (Number.isNaN(s) || Number.isNaN(e)) throw bad('Times must be numbers of seconds.');
      if (row_id) {
        const row = db.get('SELECT * FROM rows WHERE id = ? AND version_id = ?', Number(row_id), v.id);
        if (!row) throw bad('That row is not part of the new version.');
        rid = row.id;
        if (s === null) { s = row.start_s; e = row.end_s; }
      }
      if (s === null && v.kind === 'video') throw bad('Set a start time in the new video.');
      if (s !== null) { const err = validateRange(s, e, versionDuration(v)); if (err) throw bad(err); }
    }
    db.tx(() => {
      db.run(`INSERT INTO anchors (item_id, version_id, row_id, start_s, end_s, method, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(item_id, version_id) DO UPDATE SET row_id = excluded.row_id, start_s = excluded.start_s, end_s = excluded.end_s, method = excluded.method, created_by = excluded.created_by, created_at = excluded.created_at`,
      it.id, v.id, rid, s, e, method, user.name, now());
      event(user.name, method === 'left' ? 'item.left_on_old_version' : 'item.carried', { lesson_id: v.lesson_id, version_id: v.id, item_id: it.id, detail: { method, start_s: s, end_s: e, row_id: rid, to_version: v.number } });
    });
    return getVersion(v.id);
  }

  function itemHistory(itemId) {
    const it = loadItem(itemId);
    return db.all('SELECT actor, action, detail_json, at FROM events WHERE item_id = ? ORDER BY id', it.id).map((e) => ({ ...e, detail: pj(e.detail_json, null), detail_json: undefined }));
  }

  // ---------- lesson review & exports ----------
  function lessonReview(lessonId) {
    const lesson = getLesson(lessonId);
    const items = db.all(`SELECT i.*, v.kind AS asset, v.number AS version_number, v.label AS version_label, r.scene_no, r.title AS row_title, r.speaker AS row_speaker, r.body AS row_body, r.position AS row_position
      FROM items i JOIN versions v ON v.id = i.version_id LEFT JOIN rows r ON r.id = i.row_id
      WHERE i.lesson_id = ? ORDER BY v.kind, v.number, COALESCE(i.start_s, 1e9), i.id`, lesson.id).map(itemRow);
    const anchors = db.all(`SELECT a.*, v.number AS version_number FROM anchors a JOIN versions v ON v.id = a.version_id JOIN items i ON i.id = a.item_id WHERE i.lesson_id = ? ORDER BY v.number`, lesson.id);
    const top = items.filter((i) => !i.parent_id);
    for (const it of top) {
      it.replies = items.filter((r) => r.parent_id === it.id);
      it.carried = anchors.filter((a) => a.item_id === it.id).map((a) => ({ version_number: a.version_number, version_id: a.version_id, method: a.method, start_s: a.start_s, end_s: a.end_s, by: a.created_by, at: a.created_at }));
    }
    return { lesson, items: top };
  }

  function csvCell(v) {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formulas
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  const ASSET = { script: 'Script', storyboard: 'Storyboard', video: 'Video' };
  function anchorLabel(it) {
    if (it.scene_no != null && it.asset === 'storyboard') return `Scene ${it.scene_no}${it.row_title ? ` · ${it.row_title}` : ''}`;
    if (it.row_id && it.asset === 'script') return `Line ${(it.row_position ?? 0) + 1}${it.row_speaker ? ` · ${it.row_speaker}` : ''}`;
    return '';
  }
  function exportRows(lessonIds, baseUrl) {
    const header = ['Course', 'Lesson', 'Asset', 'Version', 'Item ID', 'Parent ID', 'Type', 'Scene or line', 'Start', 'End', 'Timecode', 'Status', 'Resolution', 'Author', 'Created', 'Comment', 'Proposed change', 'Closed by', 'Closed at', 'Carried to', 'Link'];
    const out = [header];
    for (const lid of lessonIds) {
      const { lesson, items } = lessonReview(lid);
      for (const it of items) {
        const link = `${baseUrl}/#/lesson/${lesson.id}/${it.asset}?v=${it.version_id}&item=${it.id}`;
        const prop = it.proposal ? Object.entries(it.proposal).filter(([k]) => k !== 'before').map(([k, v]) => `${k === 'body' ? 'wording' : k === 'start_s' ? 'start' : k === 'end_s' ? 'end' : k}: ${k.endsWith('_s') ? formatTime(v, { precise: true }) : v}`).join('; ') : '';
        const carried = it.carried.map((a) => (a.method === 'left' ? `left on v${a.version_number}` : `v${a.version_number} ${formatRange(a.start_s, a.end_s, { precise: true })}`)).join('; ');
        out.push([lesson.course.title, `Lesson ${lesson.position}: ${lesson.title}`, ASSET[it.asset], `v${it.version_number}`, it.id, '', it.kind, anchorLabel(it),
          it.start_s ?? '', it.end_s ?? '', formatRange(it.start_s, it.end_s, { precise: true }), it.status, it.resolution || '', it.author, it.created_at, it.body, prop, it.closed_by || '', it.closed_at || '', carried, link]);
        for (const r of it.replies) {
          out.push([lesson.course.title, `Lesson ${lesson.position}: ${lesson.title}`, ASSET[it.asset], `v${it.version_number}`, r.id, it.id, 'reply', anchorLabel(it), '', '', '', '', '', r.author, r.created_at, r.body, '', '', '', '', link]);
        }
      }
    }
    return out;
  }
  function exportCsv(lessonIds, baseUrl) {
    return '﻿' + exportRows(lessonIds, baseUrl).map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  }
  function exportJson(lessonIds) {
    return {
      exported_at: now(),
      format: 'pocketfolio-review-feedback/1',
      lessons: lessonIds.map((lid) => {
        const { lesson, items } = lessonReview(lid);
        return {
          course: lesson.course.title, lesson: { id: lesson.id, position: lesson.position, title: lesson.title },
          versions: Object.fromEntries(KINDS.map((k) => [k, lesson.versions[k].map((v) => ({ number: v.number, label: v.label, state: v.state, source: v.source_name, created_by: v.created_by, created_at: v.created_at }))])),
          items: items.map((it) => ({
            id: it.id, asset: it.asset, version: it.version_number, type: it.kind, anchor: anchorLabel(it) || null,
            start_s: it.start_s, end_s: it.end_s, timecode: formatRange(it.start_s, it.end_s, { precise: true }), status: it.status, resolution: it.resolution,
            author: it.author, created_at: it.created_at, body: it.body, proposal: it.proposal, closed_by: it.closed_by, closed_at: it.closed_at,
            carried: it.carried, replies: it.replies.map((r) => ({ id: r.id, author: r.author, created_at: r.created_at, body: r.body })),
          })),
        };
      }),
    };
  }
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function exportHtml(lessonIds, baseUrl) {
    const data = exportJson(lessonIds);
    const statusLabel = { open: 'Open', in_progress: 'In progress', done: 'Done' };
    const parts = data.lessons.map((l) => {
      const groups = KINDS.map((k) => {
        const items = l.items.filter((i) => i.asset === k);
        const versions = l.versions[k];
        const head = `<h3>${ASSET[k]} <small>${versions.length ? versions.map((v) => `v${v.number}${v.source ? ` (${esc(v.source)})` : ''}`).join(', ') : 'Awaiting upload'}</small></h3>`;
        if (!items.length) return head + '<p class="none">No feedback.</p>';
        return head + '<table><thead><tr><th>Version</th><th>Timecode</th><th>Where</th><th>Type</th><th>Status</th><th>Author</th><th>Feedback</th></tr></thead><tbody>' +
          items.map((i) => `<tr class="s-${i.status}"><td>v${i.version}</td><td class="tc">${esc(i.timecode)}</td><td>${esc(i.anchor || '')}</td><td>${esc(i.type)}</td><td>${statusLabel[i.status]}${i.resolution ? ` (${esc(i.resolution)})` : ''}${i.closed_by ? `<br><small>by ${esc(i.closed_by)}, ${esc(i.closed_at.slice(0, 16).replace('T', ' '))}</small>` : ''}</td><td>${esc(i.author)}<br><small>${esc(i.created_at.slice(0, 16).replace('T', ' '))}</small></td><td>${esc(i.body).replace(/\n/g, '<br>')}${i.proposal ? `<div class="prop">Proposed: ${esc(Object.entries(i.proposal).filter(([k]) => k !== 'before').map(([k, v]) => `${k === 'body' ? 'wording' : k}: ${k.endsWith('_s') ? formatTime(v, { precise: true }) : v}`).join('; '))}</div>` : ''}${i.carried.length ? `<div class="car">Carried: ${esc(i.carried.map((a) => (a.method === 'left' ? `left on v${a.version_number}` : `v${a.version_number} ${formatRange(a.start_s, a.end_s, { precise: true })}`)).join('; '))}</div>` : ''}${i.replies.map((r) => `<div class="rep"><b>${esc(r.author)}</b>: ${esc(r.body)}</div>`).join('')}</td></tr>`).join('') + '</tbody></table>';
      }).join('');
      return `<section><h2>${esc(l.course)} · Lesson ${l.lesson.position}: ${esc(l.lesson.title)}</h2>${groups}</section>`;
    }).join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pocketfolio review feedback</title>
<style>body{font:15px/1.5 "Avenir Next",Avenir,system-ui,sans-serif;color:#172f37;background:#f4f1e8;margin:0;padding:24px 4vw}h1{margin:0 0 4px}h2{margin:32px 0 8px;border-bottom:3px solid #116764}h3{margin:20px 0 6px}h3 small{font-weight:400;color:#4c646a}table{border-collapse:collapse;width:100%;background:#fffcf5}th,td{border:1px solid #cbd2cb;padding:6px 8px;vertical-align:top;text-align:left}th{background:#e7e9dd}.tc{font-variant-numeric:tabular-nums;white-space:nowrap}.s-done td{color:#4c646a}.prop,.car,.rep{margin-top:4px;font-size:.9em;color:#4c646a}.none{color:#4c646a}small{color:#4c646a}</style></head>
<body><h1>Review feedback</h1><p>Exported ${esc(data.exported_at.slice(0, 16).replace('T', ' '))} UTC from the Pocketfolio Academy production review system.</p>${parts}</body></html>`;
  }

  return {
    listPeople, addPerson, person, listCourses, createCourse, createLesson, getLesson, getVersion, videoVersion, getFile, filePath,
    storeBuffer, storeTemp, importStoryboard, importScript, reimportPart, createVideoVersion, startSceneDetection, detectScenes, retimeStoryboard,
    sceneJob: (id) => sceneJobs.get(Number(id)) || null, attachImages, updateRow, addRow, deleteRow, confirmImport,
    saveScriptVersion, createItem, reply, setStatus, anchorItem, itemHistory, lessonReview, exportCsv, exportJson, exportHtml, event,
  };
}
