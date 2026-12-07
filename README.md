# Pocketfolio Academy production review (local MVP)

One place for the scriptwriter, production team and reviewers to edit lesson scripts, review storyboards and video cuts with timed feedback, and check requests off after revised uploads.

Private local preview: **http://127.0.0.1:4317** (binds to this computer only).

## Run it

Needs Node.js 22.13 or later (uses the built-in `node:sqlite`; no npm packages). `ffmpeg`/`ffprobe` (free, `brew install ffmpeg`) read the video length and find the scenes in an uploaded cut; without them the browser supplies the length and scene finding shows an error saying what to install. PDF text is read with macOS PDFKit (built in) or `pdftotext` when present.

```sh
cd "/Users/abubakker/OpenBot/Shared/pocketfolio-review-mvp"
npm run seed     # first time only: imports the pilot course into ./data
npm start        # http://127.0.0.1:4317
npm test         # all tests, each in a throwaway data folder
```

Settings (environment variables): `PORT` (4317), `HOST` (127.0.0.1), `PF_DATA_DIR` (./data), `PF_ALLOWED_HOSTS` (extra `host:port` names when served on a LAN or behind a proxy).

## What is in the pilot

Course 1, Introduction to Blockchain Technology, from the roadmap:

| Lesson | Script | Storyboard | Video |
|---|---|---|---|
| 1 What a blockchain is | v1 from the roadmap table (35 rows, 4 pauses) | v1 `Blockchain_Basics_What_Is_a_Blockchain_Visual_Storyboard_v5.html` with its planned times (34 scenes, 2:24, frames on 22; 12 are board graphics drawn in the HTML); v2 (current) the same file retimed to the Section Intros cut | v1 `Video 1.mp4` (original cut) → v2 `…Revised.mp4` → v3 `…KIP Fix.mp4` → v4 `…Section Intros.mp4` (current, 2:24.1); each dated with its file's modified time |
| 2 How hashes link blocks and expose changes | v1 from `Video 2 Learning Script -4-.html` (24 lines) | v1 draft HTML, v2 illustrated HTML + frame ZIP (15 scenes); the XLSX export is kept with v2 | Awaiting upload |
| 3 Why no middleman is needed | Awaiting upload | Awaiting upload | Awaiting upload |

The Lesson 1 storyboard is the newest Video 1 storyboard in Shared (v5, 4 Dec; `v5_Final`, 3 Dec, is the older 2:30 version). Compared with the Section Intros cut, it has the same 34 beats, order and length, but most beat starts are 0.6–2.4 s off. v1 keeps the file's times unchanged. v2 uses the times from the cut: 29 scene starts measured from cuts and 5 timed by ear from the dialogue, each marked in the app. See `docs/lesson-1-storyboard-vs-section-intros.md`.

Learning outcomes LO1–LO9 come from the roadmap. Nothing was written or invented; every original file is stored unchanged and downloadable from its version.

## How it works

- **Course → lesson → Script, Storyboard, Video.** Each upload or saved edit creates a new numbered version. Old versions, their files and their comments never change.
- **Uploads.** Scripts accept .docx, .md, .txt, .pdf (with text), .html, .xlsx, .srt and .vtt (up to 100 MB). Storyboards accept .html, .docx, .md, .pdf, .txt and .xlsx (up to 300 MB). Videos accept .mp4, .m4v, .mov and .webm (up to 4 GB). The known Pocketfolio layouts are read first; any other layout is split generically: by tables (columns such as #, Time, Speaker/Character, Line, Visual), scene headings, numbered scenes, timecodes (`0:12`, `00:00:12`, `[0:12–0:18]`) or `NAME:` lines. Lines or scenes without a time get an estimate from the word count (150 words a minute), fitted between the times the file does give, and are marked **Estimated**. Images in a .docx or HTML file become frames. When one file holds several videos (Video 1, Video 2), the part matching the lesson number is imported and the others can be chosen with “Import another part”. Wrong file type, size, empty file, missing role or a file that cannot be read all show a message saying what to do.
- **Roles.** Scripts need Scriptwriter, videos need Production, storyboards need either; Admin can do everything. Anyone can change their own role under “Who is reviewing?”; the app refreshes a role that was changed on the server. A hidden upload button is replaced by a note naming the role needed.
- **Script.** The scriptwriter edits speaker, exact wording and start/end times in a draft and saves it as a new version. Reviewers comment on a line, request a revision, or propose new wording; a proposal is only applied when the writer applies it to a draft and saves.
- **Storyboard.** Upload the storyboard HTML (Video 1 visual storyboard layout, Video 2 illustrated/draft layout, or learning-script layout) or XLSX (Storyboard / Dialogue / Review Notes sheets). The import review also checks the scene times against the length of the lesson's current video, and for the visual storyboard against the beat count, length and beat index the file states about itself. Each scene links to the same place in the original HTML and to the same time in the lesson's current video. During the import review, each scene's times can be marked as taken from the file, measured from the cut, or timed by ear. Scenes, timecodes, dialogue and frame images are read into rows and shown in an import review, where missing or unreadable times and overlaps are flagged and corrected before the version is confirmed. A frame ZIP (`Scene_01.png` …) can be added. Each scene has threaded feedback, revision requests and a status, with a link to the exact scene and version.
- **Video scenes.** After a cut is uploaded, ffmpeg finds the picture changes in the background (about 4 s for the 2:24 Section Intros cut). Shots shorter than 1.5 s are merged into a neighbour. The scenes appear as a timeline lane and a list with thumbnails; clicking one jumps to it and sets it as the range for the next comment. The scenes are compared with the current storyboard (a scene start within 2.5 s of a cut counts as matched; scenes timed by ear are left alone), and “Retime storyboard vN to this cut” creates a new storyboard version, in import review, with the matched starts measured from the cut and the rest spaced between them. “Find scenes” / “Find again” runs it on older cuts.
- **Video.** Scrub, then mark start (I) and end (O), drag across the timeline, or type both times. Both ends are shown before saving; ranges are checked against the clip length. Single-time comments are allowed. Opening a comment seeks to its start and shows its range.
- **Statuses.** Open → In progress → Done, with who closed it and when; Done can be reopened. History records every change.
- **Revisions.** Unresolved items from earlier versions appear in a carry-forward panel on the new version. Each one is kept, moved to a new time, or left on its old version, explicitly. The original anchor stays on the old version.
- **Sharing and export.** Every version, scene, line and comment has a link. The Lesson review tab lists all feedback and exports CSV, JSON or an HTML report (author, timecode, version, status, closed by, carried-to).

## Data and backups

Schema migrations run on start (currently version 4, which adds the “estimated” and “detected” timing labels); existing rows are kept. Everything lives in `PF_DATA_DIR` (default `./data`): `review.sqlite` (WAL mode) and `files/` (content-addressed originals). The pilot data is about 475 MB, mostly the four Lesson 1 cuts. Back up by stopping the app and copying the folder, or with `sqlite3 data/review.sqlite ".backup backup.sqlite"` plus `files/`. To start over, stop the app, move `data/` aside and run `npm run seed` again.

## Security notes

- Local-only by default; requests for other host names are refused (DNS-rebinding guard); writes need a same-origin client header (CSRF guard); strict CSP on the app.
- Uploaded HTML opens only in a sandbox with no network or same-origin access. CSV exports neutralise spreadsheet formulas.
- **No passwords.** People pick their name and role; roles are enforced on the server but anyone with access to the app can choose any name. Add real sign-in before exposing it beyond this computer.

## Layout

```
server/index.js        HTTP server, routes, uploads (streamed), range requests
server/service.js      business rules: versions, imports, items, carry-forward, exports
server/db.js           SQLite schema and migrations
server/importers/      known-layout HTML, XLSX and frame-ZIP importers; documents.js (docx, md, txt, pdf, html, xlsx → blocks) and generic.js (blocks → scenes or lines, time estimates)
server/lib/video-scenes.js   ffmpeg scene detection, thumbnails, storyboard matching
server/seed.js         pilot course import from the shared source files
server/pilot/          measured data for pilot versions (Lesson 1 storyboard v2 times)
scripts/               one-off maintenance scripts (add Lesson 1 storyboard v2 to an existing database)
public/                single-page app (no build step)
test/e2e-api.test.js   end-to-end test against the real pilot files
test/visual-storyboard.test.js   parser test for the Video 1 visual storyboard layout
test/generic-import.test.js      docx, md, txt, pdf and HTML importers (synthetic and real files)
test/uploads-scenes.test.js      roles, upload errors, docx/md uploads over HTTP, video scene detection and retime
docs/                  notes such as the Lesson 1 storyboard vs. cut comparison
```
