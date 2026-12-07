# Lesson 1: storyboard v5 compared with the Section Intros cut

Checked on 7 Dec 2026.

- Storyboard: `Blockchain_Basics_What_Is_a_Blockchain_Visual_Storyboard_v5.html` (Shared/Transfers/c26bf112…, dated 4 Dec; an identical copy is in Transfers/45b968c0… as `…_v5-2-.html`). It is newer than `…_v5_Final.html` (3 Dec), which is the earlier 2:30, 37-beat version.
- Video: `Video 1 - What Is a Blockchain - Section Intros.mp4`, 2:24.06, imported as Lesson 1 video v4.

## Method

Shot and board changes were found with ffmpeg scene-change detection (320 px frames, threshold 0.035). A frame just after each change was compared by eye with the storyboard beat. Five beats are marked "continuous" in the storyboard and have no cut in the video, so their starts could not be measured. Dialogue wording and timing were **not** checked by ear.

## Result

- **Matches:** total length (2:24 vs 2:24.06), the number of beats (34), and their order. Each measured beat shows the planned character or board graphic.
- **Does not match exactly:** of the 28 beat starts that can be measured, 6 are within 0.5 s of the storyboard time. 22 are 0.6–2.4 s off, mostly earlier in the cut.
- **Different shot:** beats 15–16 ("Where blockchain fits") are a wide shot of Toshi at the board in the cut, not full-screen board inserts.
- **Different lengths near the end:** beat 33 ("Remember") runs about 7.2 s in the cut instead of 4 s, and beat 34 runs about 3.6 s instead of 6 s.

Storyboard **v1** keeps these planned times exactly as written in the file. Storyboard **v2** (current) is the same file retimed to the cut; see below.

| Beat | Shot (storyboard) | Storyboard start | Change in the cut | Difference |
|---|---|---|---|---|
| 1 | Doorway POV | 0:00 | 0:00 | 0 |
| 2 | Seated wide · Toshi | 0:03 | 0:03.2 | +0.2 s |
| 3 | Seated wide · continuous | 0:06 | continuous (board title appears 0:08.4) | — |
| 4 | Seated wide · continuous | 0:11 | continuous | — |
| 5 | Board insert | 0:15 | 0:15.2 | +0.2 s |
| 6 | Wide · Toshi and board | 0:20 | 0:20.1 | +0.1 s |
| 7 | Eye-level medium · Toshi | 0:25 | 0:24.8 | −0.2 s |
| 8 | Desk close-up · KIP | 0:28 | 0:27.2 | −0.8 s |
| 9 | Board insert | 0:31 | 0:30.3 | −0.7 s |
| 10 | Seated wide · Toshi | 0:36 | 0:35.6 | −0.4 s |
| 11 | Board insert | 0:41 | 0:39.9 | −1.1 s |
| 12 | Board insert · continuous | 0:47 | continuous | — |
| 13 | Seated wide · Toshi | 0:53 | 0:52.0 | −1.0 s |
| 14 | Desk close-up · KIP | 0:57 | 0:57.2 | +0.2 s |
| 15 | Board insert (cut: wide on Toshi) | 1:00 | 1:01.1 | +1.1 s |
| 16 | Board insert · continuous | 1:06 | continuous | — |
| 17 | Board insert (Rule 1) | 1:12 | 1:11.2 | −0.8 s |
| 18 | Board insert (Rule 2) | 1:15 | 1:14.1 | −0.9 s |
| 19 | Board insert (Rule 3) | 1:20 | 1:18.2 | −1.8 s |
| 20 | Seated wide · Toshi | 1:25 | 1:23.9 | −1.1 s |
| 21 | Board insert (receipt book) | 1:28 | 1:26.3 | −1.7 s |
| 22 | Board insert · continuous | 1:32 | 1:30.8 (board change) | −1.2 s |
| 23 | Eye-level medium · Ved | 1:35 | 1:33.9 | −1.1 s |
| 24 | Desk close-up · KIP | 1:40 | 1:38.8 | −1.2 s |
| 25 | Eye-level medium · Ved | 1:44 | 1:43.1 | −0.9 s |
| 26 | Eye-level medium · Ved | 1:47 | continuous | — |
| 27 | Desk close-up · KIP | 1:50 | 1:48.9 | −1.1 s |
| 28 | Eye-level medium · Ved | 1:54 | 1:53.1 | −0.9 s |
| 29 | Desk close-up · KIP | 2:01 | 1:59.8 | −1.2 s |
| 30 | Eye-level medium · Toshi | 2:03 | 2:01.8 | −1.2 s |
| 31 | Desk close-up · KIP | 2:07 | 2:05.8 | −1.2 s |
| 32 | Seated wide · Toshi | 2:09 | 2:08.4 | −0.6 s |
| 33 | Board insert (Remember) | 2:14 | 2:13.2 | −0.8 s |
| 34 | Seated wide · Toshi | 2:18 | 2:20.4 | +2.4 s |
| end | | 2:24 | 2:24.06 | +0.06 s |

## Storyboard v2: retimed to the cut (current)

Decision: v2 uses the times from the cut. v1 stays in the history with its planned times.

- **29 scenes** start where the cut or board change happens, as measured in the table above (scene 1 at 0:00).
- **5 scenes timed by ear** are marked "Timed by ear" in the app. Each starts where its dialogue line begins in the audio. The word timings came from local speech-to-text (whisper.cpp, small.en model; nothing was uploaded). The start was then set to the first sound after the pause before the line. The transcript matched the storyboard dialogue.

| Scene | First words | Start in v2 |
|---|---|---|
| 3 | "By the end, you'll be able to explain…" | 0:07.74 |
| 4 | "Where does blockchain fit…" | 0:11.42 |
| 12 | "If someone fakes a payment…" | 0:46.40 |
| 16 | "Not every distributed ledger is a blockchain…" | 1:05.68 |
| 26 | "Next: what happens to old records?" | 1:46.12 |

- Each scene ends where the next one starts. Scene 34 ends at the end of the cut (2:24.06). Scene 33 ("Remember") runs 2:13.20–2:20.44, its real 7.24 s.
- Scenes 15–16 now describe the cut: a wide shot of Toshi standing at the board ("Where blockchain fits", then "Blockchain adds three rules." with slots 1–3). The text notes that the plan had full-screen board inserts.
- Dialogue, board copy and frame images are unchanged from the file.
- v2 was made through the normal import review: the same file was imported again, the times were corrected, and the version was confirmed. The values are in `server/pilot/lesson1-storyboard-v2.js`. `npm run seed` builds v1 and v2, and `scripts/add-lesson1-storyboard-v2.js` adds v2 to an existing database.

Not checked: the five by-ear starts were set from the audio signal, not by a person listening. A quick listen at those five points would confirm them.
