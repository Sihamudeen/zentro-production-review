// Lesson 1 storyboard v2: the v5 visual storyboard retimed to the Section Intros cut (video v4, 2:24.06).
// Measured on 7 Dec 2026 (see docs/lesson-1-storyboard-vs-section-intros.md):
//  - 29 scene starts from shot or board changes in the cut (ffmpeg scene detection, each frame checked by eye);
//  - 5 "continuous" scenes (3, 4, 12, 16, 26) have no cut, so they start where their dialogue line starts
//    in the audio (word timings from local speech-to-text, then the first sound after the pause).
// Each scene ends where the next starts; the last ends at the end of the cut.
// The version goes through the normal import review: the same source file is imported, the rows are
// corrected, and the import is confirmed.

export const SB1_SHA256 = '2fa7ab30073cb6260814534680768e7d7ab7618bb20f9d0d7ed126b90ed8cfa4';
export const CUT = { label: 'Section Intros', duration: 144.057 };

// [scene, start in seconds, how the start was set]
export const V2_STARTS = [
  [1, 0, 'cut'], [2, 3.16, 'cut'], [3, 7.74, 'ear'], [4, 11.42, 'ear'], [5, 15.2, 'cut'], [6, 20.08, 'cut'],
  [7, 24.76, 'cut'], [8, 27.2, 'cut'], [9, 30.32, 'cut'], [10, 35.6, 'cut'], [11, 39.88, 'cut'], [12, 46.4, 'ear'],
  [13, 51.96, 'cut'], [14, 57.16, 'cut'], [15, 61.12, 'cut'], [16, 65.68, 'ear'], [17, 71.16, 'cut'], [18, 74.08, 'cut'],
  [19, 78.2, 'cut'], [20, 83.88, 'cut'], [21, 86.28, 'cut'], [22, 90.84, 'cut'], [23, 93.92, 'cut'], [24, 98.8, 'cut'],
  [25, 103.08, 'cut'], [26, 106.12, 'ear'], [27, 108.92, 'cut'], [28, 113.08, 'cut'], [29, 119.76, 'cut'], [30, 121.84, 'cut'],
  [31, 125.84, 'cut'], [32, 128.36, 'cut'], [33, 133.2, 'cut'], [34, 140.44, 'cut'],
];

// Scenes where the cut shows something other than the plan: describe the cut, keep the plan as a note.
export const V2_CUT_SHOTS = {
  15: {
    title: 'Wide · Toshi at the board',
    cut: 'In the cut: wide shot of Toshi standing beside the board, which shows “Where blockchain fits”: Distributed ledgers, with Blockchain and Other distributed ledgers.',
  },
  16: {
    title: 'Wide · Toshi at the board · continuous',
    cut: 'In the cut: the same wide shot of Toshi at the board. The board keeps “Where blockchain fits”, then changes to “Blockchain adds three rules.” with slots 1, 2 and 3.',
  },
};

export const V1_NOTE = 'Planned times, as written in the storyboard file. Compared with video v4 (Section Intros): same 34 beats, order and 2:24 length, but 22 of 28 measurable beat starts are 0.6–2.4 s off in the cut. Retimed to the cut in v2. See docs/lesson-1-storyboard-vs-section-intros.md';
export const V2_NOTE = 'Retimed to video v4 (Section Intros, 2:24.06): 29 scene starts measured from cuts or board changes; scenes 3, 4, 12, 16 and 26 timed by ear from where their dialogue starts. Scenes 15–16 describe the cut (wide shot of Toshi at the board); the plan had board inserts. See docs/lesson-1-storyboard-vs-section-intros.md';

// Creates v2 from the same source file as v1 and confirms it. Returns the confirmed version.
export async function createLesson1StoryboardV2({ svc, db, lessonId, file, user }) {
  if (file.sha256 !== SB1_SHA256) throw new Error('The Lesson 1 storyboard file is not the v5 file these times were measured for.');
  const video = db.get("SELECT number, label, duration FROM versions WHERE lesson_id = ? AND kind = 'video' AND state = 'ready' ORDER BY number DESC LIMIT 1", lessonId);
  if (!video || video.label !== CUT.label || Math.abs(video.duration - CUT.duration) > 0.05) {
    throw new Error(`The current Lesson 1 video is not the ${CUT.label} cut (${CUT.duration}s) these times were measured on.`);
  }
  const imported = await svc.importStoryboard({ lessonId, file, user, label: 'Retimed to the Section Intros cut' });
  const byScene = new Map(imported.rows.map((r) => [r.scene_no, r]));
  V2_STARTS.forEach(([no, start, timing], k) => {
    const row = byScene.get(no);
    if (!row) throw new Error(`Scene ${no} is missing from the import.`);
    const end = k + 1 < V2_STARTS.length ? V2_STARTS[k + 1][1] : video.duration;
    const change = { start_s: start, end_s: end, timing_source: timing };
    const shot = V2_CUT_SHOTS[no];
    if (shot) {
      change.title = shot.title;
      change.shot = `${shot.cut}\nPlanned in v1: full-screen board insert. ${row.shot || ''}`.trim();
    }
    svc.updateRow(row.id, change, user);
  });
  const v = svc.confirmImport(imported.id, user);
  db.run('UPDATE versions SET notes = ? WHERE id = ?', V2_NOTE, v.id);
  return svc.getVersion(v.id);
}
