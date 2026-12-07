// Seeds the pilot course "Introduction to Blockchain Technology" from the team's source files.
// Usage: node server/seed.js [--data <dir>]   (runs only on an empty database)
// Paths can be overridden with PF_SRC_* environment variables. Source files are only read.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createService } from './service.js';
import { parseHTML, qs, qsa, cleanText } from './lib/html.js';
import { importStoryboardXlsx } from './importers/xlsx-import.js';
import { importStoryboardHtml } from './importers/html-import.js';
import { createLesson1StoryboardV2, SB1_SHA256, V1_NOTE } from './pilot/lesson1-storyboard-v2.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED = '/Users/abubakker/OpenBot/Shared';
const M1 = path.join(SHARED, 'Pocketfolio Academy Characters/06 Pilot course/Module 1 - Introduction to Blockchain Technology');
export const SOURCES = {
  roadmap: process.env.PF_SRC_ROADMAP || path.join(SHARED, 'Transfers/4ad64985-560e-4d0f-a7cf-c7512eead328/Course1_Introduction_to_Blockchain_Structure -11-.html'),
  // Lesson 1 video history, oldest first; Section Intros is the current cut.
  video1Original: process.env.PF_SRC_VIDEO1_ORIGINAL || path.join(SHARED, 'Video 1.mp4'),
  video1Revised: process.env.PF_SRC_VIDEO1_REVISED || path.join(SHARED, 'Video 1 - What Is a Blockchain - Revised.mp4'),
  video1KipFix: process.env.PF_SRC_VIDEO1_KIPFIX || path.join(SHARED, 'Video 1 - What Is a Blockchain - KIP Fix.mp4'),
  video1: process.env.PF_SRC_VIDEO1 || path.join(SHARED, 'Video 1 - What Is a Blockchain - Section Intros.mp4'),
  // Newest Video 1 storyboard (v5, 2:24, 34 beats; dated after v5_Final, which is the 2:30 / 37-beat version).
  storyboard1: process.env.PF_SRC_SB1 || path.join(SHARED, 'Transfers/c26bf112-d778-4da8-880a-e03b043a7cd7/Blockchain_Basics_What_Is_a_Blockchain_Visual_Storyboard_v5.html'),
  script2: process.env.PF_SRC_SCRIPT2 || path.join(SHARED, 'Transfers/c8fd1d34-6148-45cd-8b41-d82a9ebd5d06/Video 2 Learning Script -4-.html'),
  storyboard2Draft: process.env.PF_SRC_SB2_DRAFT || path.join(M1, 'Video 2/Video 2 - Draft Storyboard.html'),
  storyboard2: process.env.PF_SRC_SB2 || path.join(M1, 'Video 2/Video 2 - Illustrated Review Storyboard.html'),
  storyboard2Xlsx: process.env.PF_SRC_SB2_XLSX || path.join(M1, 'Video 2/Video 2 - Illustrated Storyboard.xlsx'),
  storyboard2Images: process.env.PF_SRC_SB2_IMAGES || path.join(M1, 'Video 2/Video 2 - Storyboard Images.zip'),
};

const MIME = { '.html': 'text/html', '.mp4': 'video/mp4', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.zip': 'application/zip' };
const SETUP = { name: 'Setup import', role: 'admin' };

export function ingest(svc, dataDir, src, lessonId) {
  const tmp = path.join(dataDir, 'tmp', crypto.randomUUID());
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.copyFileSync(src, tmp);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
  return svc.storeTemp({ tempPath: tmp, sha, size: fs.statSync(tmp).size, originalName: path.basename(src), mime: MIME[path.extname(src).toLowerCase()] || 'application/octet-stream', lessonId, origin: 'pilot-source', by: SETUP.name });
}

function roadmapFacts(html) {
  const root = parseHTML(html);
  // "What this course is about" paragraph
  let summary = '';
  for (const p of qsa(root, 'p')) {
    const t = cleanText(p);
    if (t.startsWith('A blockchain is a shared record')) { summary = t; break; }
  }
  const lessons = [];
  for (let n = 1; n <= 9; n++) {
    const body = qs(root, `#lesson${n}`);
    if (!body) break;
    const outcomes = qsa(body, 'ul.los li').map((li) => {
      const code = cleanText(qs(li, 'b'));
      const title = cleanText(qs(li, '.lot'));
      const all = cleanText(qs(li, 'span'));
      return { code, title, text: all.startsWith(title) ? all.slice(title.length).trim() : all };
    });
    lessons.push({ position: n, outcomes });
  }
  return { summary, lessons };
}

export async function seed({ dataDir, log = console.log } = {}) {
  for (const [k, p] of Object.entries(SOURCES)) if (!fs.existsSync(p)) log(`Source missing (${k}): ${p}`);
  const db = openDb(dataDir);
  const svc = createService({ db, dataDir });
  if (db.get('SELECT COUNT(*) AS n FROM courses').n) {
    log('The database already has courses; seed skipped. To start again, stop the app and move the data folder aside.');
    db.close();
    return null;
  }
  const facts = roadmapFacts(fs.readFileSync(SOURCES.roadmap, 'utf8'));
  // Lesson titles as written in the roadmap's "Watch and learn" section.
  const LESSONS = [
    { title: 'What a blockchain is', video_title: 'What is a blockchain?' },
    { title: 'How hashes link blocks and expose changes', video_title: 'How hashes link blocks' },
    { title: 'Why no middleman is needed', video_title: null },
  ];
  const course = svc.createCourse({ code: 'C1', title: 'Introduction to Blockchain Technology', summary: facts.summary, source_note: `Roadmap: ${path.basename(SOURCES.roadmap)}` }, SETUP.name);
  const lessons = LESSONS.map((l, k) => svc.createLesson(course.id, { ...l, position: k + 1, outcomes: facts.lessons[k]?.outcomes || [] }, SETUP.name));
  const [l1, l2] = lessons;
  const report = [];

  // Lesson 1: script from the roadmap table, edited MP4.
  const roadmapFile = ingest(svc, dataDir, SOURCES.roadmap, l1.id);
  let v = await svc.importScript({ lessonId: l1.id, file: roadmapFile, user: { ...SETUP, role: 'writer' }, label: 'Roadmap script' });
  v = svc.confirmImport(v.id, { ...SETUP, role: 'writer' });
  report.push(`Lesson 1 script v${v.number}: ${v.rows.length} rows from the roadmap`);
  // Video history in edit order; each version is dated with its file's modified time.
  const VIDEO1_HISTORY = [['video1Original', 'Original cut'], ['video1Revised', 'Revised'], ['video1KipFix', 'KIP Fix'], ['video1', 'Section Intros']];
  let lastDate = null;
  for (const [key, label] of VIDEO1_HISTORY) {
    const src = SOURCES[key];
    if (!fs.existsSync(src)) { report.push(`Lesson 1 video "${label}" not found, skipped: ${src}`); continue; }
    const modified = fs.statSync(src).mtime.toISOString();
    if (lastDate && modified < lastDate) report.push(`Note: ${path.basename(src)} is dated before the previous cut.`);
    lastDate = modified;
    const vf = ingest(svc, dataDir, src, l1.id);
    // Scenes are not detected during the seed (it would add a few seconds per cut); use “Find scenes” in the app.
    v = await svc.createVideoVersion({ lessonId: l1.id, file: vf, user: { ...SETUP, role: 'production' }, label, createdAt: modified, fileModifiedAt: modified, detectScenes: false });
    report.push(`Lesson 1 video v${v.number} (${label}): ${path.basename(src)}, ${v.duration}s, dated ${modified}`);
  }

  // Lesson 1 storyboard: normal import (parse → import review checks, incl. against the current cut) → confirm.
  if (fs.existsSync(SOURCES.storyboard1)) {
    const prod1 = { ...SETUP, role: 'production' };
    const sf1 = ingest(svc, dataDir, SOURCES.storyboard1, l1.id);
    v = await svc.importStoryboard({ lessonId: l1.id, file: sf1, user: prod1, label: 'Visual storyboard v5' });
    const blocking = v.rows.filter((r) => r.issues.some((i) => i.level === 'error')).length;
    const chk = v.import_report?.video;
    const against = chk ? `; ends at ${chk.storyboard_end}s vs video v${chk.version} ${chk.duration}s (${chk.matches ? 'lengths match' : 'LENGTHS DIFFER'})` : '';
    if (blocking) report.push(`Lesson 1 storyboard v${v.number} left in import review: ${blocking} scene(s) need a timecode fix${against}`);
    else {
      v = svc.confirmImport(v.id, prod1);
      // Result of the by-eye comparison with the Section Intros cut (docs/lesson-1-storyboard-vs-section-intros.md),
      // shown on the version only when the file is the one that was checked.
      if (sf1.sha256 === SB1_SHA256) db.run('UPDATE versions SET notes = ? WHERE id = ?', V1_NOTE, v.id);
      report.push(`Lesson 1 storyboard v${v.number}: ${v.rows.length} scenes, ${v.rows.filter((r) => r.thumb_file_id).length} with frame images${against}`);
      // v2: the same file retimed to the Section Intros cut, through import review and confirm.
      if (sf1.sha256 === SB1_SHA256) {
        try {
          const v2 = await createLesson1StoryboardV2({ svc, db, lessonId: l1.id, file: sf1, user: prod1 });
          report.push(`Lesson 1 storyboard v${v2.number}: retimed to the Section Intros cut (${v2.rows.filter((r) => r.timing_source === 'ear').length} scenes timed by ear)`);
        } catch (e) {
          report.push(`Lesson 1 storyboard v2 not created: ${e.message}`);
        }
      }
    }
  }

  // Lesson 2: learning script, draft + illustrated storyboards, frame images, XLSX export kept with v2.
  const sf = ingest(svc, dataDir, SOURCES.script2, l2.id);
  v = await svc.importScript({ lessonId: l2.id, file: sf, user: { ...SETUP, role: 'writer' }, label: 'Learning script' });
  v = svc.confirmImport(v.id, { ...SETUP, role: 'writer' });
  report.push(`Lesson 2 script v${v.number}: ${v.rows.length} rows from the learning script`);

  const prod = { ...SETUP, role: 'production' };
  const d = ingest(svc, dataDir, SOURCES.storyboard2Draft, l2.id);
  v = await svc.importStoryboard({ lessonId: l2.id, file: d, user: prod, label: 'Draft storyboard' });
  v = svc.confirmImport(v.id, prod);
  report.push(`Lesson 2 storyboard v${v.number}: ${v.rows.length} scenes (draft)`);
  const il = ingest(svc, dataDir, SOURCES.storyboard2, l2.id);
  v = await svc.importStoryboard({ lessonId: l2.id, file: il, user: prod, label: 'Illustrated review storyboard' });
  v = svc.confirmImport(v.id, prod);
  if (fs.existsSync(SOURCES.storyboard2Images)) {
    const z = ingest(svc, dataDir, SOURCES.storyboard2Images, l2.id);
    v = svc.attachImages({ versionId: v.id, file: z, user: prod });
  }
  if (fs.existsSync(SOURCES.storyboard2Xlsx)) {
    // Keep the XLSX export with the illustrated version and check it matches the HTML.
    const xf = ingest(svc, dataDir, SOURCES.storyboard2Xlsx, l2.id);
    db.run('INSERT OR IGNORE INTO version_files (version_id, file_id, role) VALUES (?,?,?)', v.id, xf.id, 'alternate-source:xlsx');
    const fromX = importStoryboardXlsx(fs.readFileSync(SOURCES.storyboard2Xlsx));
    const fromH = importStoryboardHtml(fs.readFileSync(SOURCES.storyboard2, 'utf8'));
    const same = fromX.rows.length === fromH.rows.length && fromX.rows.every((r, k) => r.start_s === fromH.rows[k].start_s && r.end_s === fromH.rows[k].end_s && r.title === fromH.rows[k].title);
    report.push(`XLSX export kept with storyboard v${v.number}; scene titles and timecodes ${same ? 'match' : 'DIFFER from'} the HTML`);
  }
  report.push(`Lesson 2 storyboard v${v.number}: ${v.rows.length} scenes (illustrated), frames on ${v.rows.filter((r) => r.frame_file_id).length} scenes`);
  report.push('Lesson 2 video and all Lesson 3 assets: awaiting upload');
  db.close();
  for (const line of report) log(line);
  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dataIdx = args.indexOf('--data');
  const dataDir = path.resolve(dataIdx >= 0 ? args[dataIdx + 1] : process.env.PF_DATA_DIR || path.join(ROOT, 'data'));
  seed({ dataDir }).catch((e) => { console.error(e); process.exit(1); });
}
