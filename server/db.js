import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  // v1: initial schema
  `
  CREATE TABLE people (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    role TEXT NOT NULL CHECK (role IN ('writer','production','reviewer','admin')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE courses (
    id INTEGER PRIMARY KEY,
    code TEXT,
    title TEXT NOT NULL,
    summary TEXT,
    source_note TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE lessons (
    id INTEGER PRIMARY KEY,
    course_id INTEGER NOT NULL REFERENCES courses(id),
    position INTEGER NOT NULL,
    title TEXT NOT NULL,
    video_title TEXT,
    outcomes_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    UNIQUE (course_id, position)
  );
  CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    lesson_id INTEGER REFERENCES lessons(id),
    sha256 TEXT NOT NULL,
    original_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    mime TEXT,
    size INTEGER NOT NULL,
    origin TEXT NOT NULL,
    uploaded_by TEXT,
    uploaded_at TEXT NOT NULL
  );
  CREATE TABLE versions (
    id INTEGER PRIMARY KEY,
    lesson_id INTEGER NOT NULL REFERENCES lessons(id),
    kind TEXT NOT NULL CHECK (kind IN ('script','storyboard','video')),
    number INTEGER NOT NULL,
    label TEXT,
    state TEXT NOT NULL CHECK (state IN ('import_review','ready')),
    format TEXT NOT NULL,
    source_file_id INTEGER REFERENCES files(id),
    based_on_id INTEGER REFERENCES versions(id),
    duration REAL,
    notes TEXT,
    import_report_json TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    confirmed_by TEXT,
    confirmed_at TEXT,
    UNIQUE (lesson_id, kind, number)
  );
  CREATE TABLE version_files (
    version_id INTEGER NOT NULL REFERENCES versions(id),
    file_id INTEGER NOT NULL REFERENCES files(id),
    role TEXT NOT NULL,
    PRIMARY KEY (version_id, file_id)
  );
  CREATE TABLE rows (
    id INTEGER PRIMARY KEY,
    version_id INTEGER NOT NULL REFERENCES versions(id),
    position INTEGER NOT NULL,
    row_key TEXT NOT NULL,
    row_type TEXT NOT NULL DEFAULT 'line',
    scene_no INTEGER,
    section TEXT,
    title TEXT,
    speaker TEXT,
    body TEXT,
    start_s REAL,
    end_s REAL,
    camera TEXT,
    shot TEXT,
    screen TEXT,
    animation TEXT,
    lines_json TEXT,
    thumb_file_id INTEGER REFERENCES files(id),
    frame_file_id INTEGER REFERENCES files(id),
    issues_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX rows_version ON rows(version_id, position);
  CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    lesson_id INTEGER NOT NULL REFERENCES lessons(id),
    version_id INTEGER NOT NULL REFERENCES versions(id),
    row_id INTEGER REFERENCES rows(id),
    parent_id INTEGER REFERENCES items(id),
    kind TEXT NOT NULL CHECK (kind IN ('comment','revision','proposal','reply')),
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    start_s REAL,
    end_s REAL,
    status TEXT CHECK (status IN ('open','in_progress','done')),
    resolution TEXT,
    proposal_json TEXT,
    source TEXT NOT NULL DEFAULT 'app',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_by TEXT,
    closed_at TEXT
  );
  CREATE INDEX items_version ON items(version_id);
  CREATE INDEX items_lesson ON items(lesson_id);
  CREATE INDEX items_parent ON items(parent_id);
  CREATE TABLE anchors (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL REFERENCES items(id),
    version_id INTEGER NOT NULL REFERENCES versions(id),
    row_id INTEGER REFERENCES rows(id),
    start_s REAL,
    end_s REAL,
    method TEXT NOT NULL CHECK (method IN ('same','moved','left')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (item_id, version_id)
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    lesson_id INTEGER,
    version_id INTEGER,
    item_id INTEGER,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    detail_json TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX events_item ON events(item_id);
  `,
  // v2: where a storyboard row comes from in its original file (element id such as "beat-5"),
  // so a scene can open at the same place in the uploaded HTML.
  `
  ALTER TABLE rows ADD COLUMN source_ref TEXT;
  `,
  // v3: how a row's times were set when they differ from the uploaded file:
  // NULL = as in the file, 'cut' = measured from a video cut, 'ear' = timed by ear from the audio.
  `
  ALTER TABLE rows ADD COLUMN timing_source TEXT CHECK (timing_source IN ('cut','ear'));
  `,
  // v4: two more timing labels. 'estimated' = worked out from the word count (about 150 words a minute)
  // because the file had no times; 'detected' = a scene found automatically in a video cut.
  // SQLite cannot change a CHECK constraint in place, so the rows table is rebuilt with foreign keys
  // switched off (items and anchors point at rows.id; ids are copied unchanged) and checked afterwards.
  {
    foreignKeysOff: true,
    sql: `
  CREATE TABLE rows_v4 (
    id INTEGER PRIMARY KEY,
    version_id INTEGER NOT NULL REFERENCES versions(id),
    position INTEGER NOT NULL,
    row_key TEXT NOT NULL,
    row_type TEXT NOT NULL DEFAULT 'line',
    scene_no INTEGER,
    section TEXT,
    title TEXT,
    speaker TEXT,
    body TEXT,
    start_s REAL,
    end_s REAL,
    camera TEXT,
    shot TEXT,
    screen TEXT,
    animation TEXT,
    lines_json TEXT,
    thumb_file_id INTEGER REFERENCES files(id),
    frame_file_id INTEGER REFERENCES files(id),
    issues_json TEXT NOT NULL DEFAULT '[]',
    source_ref TEXT,
    timing_source TEXT CHECK (timing_source IN ('cut','ear','estimated','detected'))
  );
  INSERT INTO rows_v4 (id, version_id, position, row_key, row_type, scene_no, section, title, speaker, body, start_s, end_s, camera, shot, screen, animation, lines_json, thumb_file_id, frame_file_id, issues_json, source_ref, timing_source)
    SELECT id, version_id, position, row_key, row_type, scene_no, section, title, speaker, body, start_s, end_s, camera, shot, screen, animation, lines_json, thumb_file_id, frame_file_id, issues_json, source_ref, timing_source FROM rows;
  DROP TABLE rows;
  ALTER TABLE rows_v4 RENAME TO rows;
  CREATE INDEX rows_version ON rows(version_id, position);
  `,
  },
];

export function openDb(dataDir) {
  fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'review.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const current = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = current; v < MIGRATIONS.length; v++) {
    const m = typeof MIGRATIONS[v] === 'string' ? { sql: MIGRATIONS[v] } : MIGRATIONS[v];
    // foreign_keys can only be switched outside a transaction.
    if (m.foreignKeysOff) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(m.sql);
      if (m.foreignKeysOff) {
        const broken = db.prepare('PRAGMA foreign_key_check').all();
        if (broken.length) throw new Error(`Migration ${v + 1} would break ${broken.length} foreign key reference(s); nothing was changed.`);
      }
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      if (m.foreignKeysOff) db.exec('PRAGMA foreign_keys = ON');
    }
  }
  db.tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  db.all = (sql, ...p) => db.prepare(sql).all(...p);
  db.get = (sql, ...p) => db.prepare(sql).get(...p);
  db.run = (sql, ...p) => db.prepare(sql).run(...p);
  return db;
}

export const now = () => new Date().toISOString();
