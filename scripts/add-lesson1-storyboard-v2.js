// Adds Lesson 1 storyboard v2 (the v5 storyboard retimed to the Section Intros cut) to an existing database,
// for databases seeded before v2 existed. New databases get it from `npm run seed`.
// Usage: node scripts/add-lesson1-storyboard-v2.js [--data <dir>]
// It stops without changes if Lesson 1 already has a storyboard v2. It can run while the app is running.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.js';
import { createService } from '../server/service.js';
import { createLesson1StoryboardV2, V1_NOTE } from '../server/pilot/lesson1-storyboard-v2.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const at = args.indexOf('--data');
const dataDir = path.resolve(at >= 0 ? args[at + 1] : process.env.PF_DATA_DIR || path.join(ROOT, 'data'));

const db = openDb(dataDir);
const svc = createService({ db, dataDir });
try {
  const lesson = db.get("SELECT l.id FROM lessons l JOIN courses c ON c.id = l.course_id WHERE c.code = 'C1' AND l.position = 1");
  if (!lesson) throw new Error('Course C1, Lesson 1 not found.');
  const v1 = db.get("SELECT * FROM versions WHERE lesson_id = ? AND kind = 'storyboard' AND number = 1", lesson.id);
  if (!v1 || v1.state !== 'ready') throw new Error('Lesson 1 has no confirmed storyboard v1.');
  const later = db.get("SELECT number FROM versions WHERE lesson_id = ? AND kind = 'storyboard' AND number > 1 ORDER BY number LIMIT 1", lesson.id);
  if (later) {
    console.log(`Lesson 1 already has storyboard v${later.number}; nothing changed.`);
  } else {
    const v2 = await createLesson1StoryboardV2({ svc, db, lessonId: lesson.id, file: svc.getFile(v1.source_file_id), user: { name: 'Setup import', role: 'production' } });
    db.run('UPDATE versions SET notes = ? WHERE id = ?', V1_NOTE, v1.id);
    console.log(`Lesson 1 storyboard v${v2.number} added (${v2.rows.length} scenes, ${v2.rows.filter((r) => r.timing_source === 'ear').length} timed by ear); v1 note updated.`);
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  db.close();
}
