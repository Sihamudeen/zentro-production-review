// Video review: player, range marking, timeline strip, composer and feedback list.
import { h, clear, post, attempt, currentUser, can, rolesFor, toast } from './core.js';
import { formatTime, formatRange, parseTime, validateRange } from './timecode.js';
import { feedbackCard, carryPanel, KIND_LABEL } from './items.js';

const FPS = 25;

// ctx: { lesson, version, lanes: [{label, segments:[{start,end,label,title,href}]}], selectedItemId, reload(): Promise<version> }
export function videoView(ctx) {
  let version = ctx.version;
  let duration = version.duration || 0;
  let sel = { start: null, end: null };
  let viewing = null; // item whose range is shown
  let stopAt = null;
  let filter = 'all';

  const root = h('div', { class: 'video-review' });
  const carryHost = h('div');
  const video = h('video', { controls: true, preload: 'metadata', playsinline: true, src: `/files/${version.source_file_id}`, 'aria-label': `Video v${version.number}` });
  video.addEventListener('loadedmetadata', () => { if (Number.isFinite(video.duration) && video.duration > 0) { duration = video.duration; drawStrip(); } });

  // ---------- transport ----------
  const clock = h('span', { class: 'clock', 'aria-live': 'off' });
  const markStart = h('button', { class: 'btn', type: 'button', onclick: () => setStart(video.currentTime) }, 'Mark start ', h('kbd', {}, 'I'));
  const markEnd = h('button', { class: 'btn', type: 'button', onclick: () => setEnd(video.currentTime) }, 'Mark end ', h('kbd', {}, 'O'));
  const clearSel = h('button', { class: 'btn ghost', type: 'button', onclick: () => { sel = { start: null, end: null }; syncSel(); } }, 'Clear');
  const transport = h('div', { class: 'transport' },
    h('button', { class: 'btn', type: 'button', 'aria-label': 'Back 5 seconds', onclick: () => seek(video.currentTime - 5) }, '−5 s'),
    h('button', { class: 'btn', type: 'button', 'aria-label': 'Back one frame', onclick: () => seek(video.currentTime - 1 / FPS) }, '−1 f'),
    h('button', { class: 'btn primary', type: 'button', onclick: () => (video.paused ? video.play() : video.pause()) }, 'Play / pause'),
    h('button', { class: 'btn', type: 'button', 'aria-label': 'Forward one frame', onclick: () => seek(video.currentTime + 1 / FPS) }, '+1 f'),
    h('button', { class: 'btn', type: 'button', 'aria-label': 'Forward 5 seconds', onclick: () => seek(video.currentTime + 5) }, '+5 s'),
    clock, h('span', { class: 'grow' }), h('span', { class: 'mark-group' }, markStart, markEnd, clearSel),
  );

  // ---------- strip ----------
  const ruler = h('div', { class: 'ruler', 'aria-hidden': 'true' });
  const laneHost = h('div');
  const marks = h('div', { class: 'lane marks' });
  const selEl = h('div', { class: 'sel', hidden: true }, h('span', { class: 'sel-label' }));
  const viewEl = h('div', { class: 'sel', hidden: true });
  Object.assign(viewEl.style, { borderColor: '#7fe0d6', background: 'rgba(127,224,214,.18)' });
  const head = h('div', { class: 'head' });
  const track = h('div', { class: 'track', role: 'slider', tabindex: '0', 'aria-label': 'Timeline. Click to seek, drag to select a range.', 'aria-valuemin': '0' }, viewEl, selEl, head);
  const strip = h('div', { class: 'strip' }, ruler, laneHost, h('p', { class: 'lane-label' }, 'Feedback on this version'), marks, track,
    h('p', { class: 'hint' }, 'Click a scene to jump to it and use it as the comment range. Click the bar to jump; drag across it to select a range. Keys: Space play, I start, O end, J / L ±5 s, , / . one frame.'));
  const sceneHost = h('section', { class: 'scene-panel', 'aria-label': 'Scenes in this cut' });
  let scenePoll = null;

  // ---------- composer ----------
  const kindName = `vk-${version.id}`;
  const startIn = h('input', { class: 'timein', type: 'text', placeholder: 'm:ss.s', 'aria-label': 'Start time' });
  const endIn = h('input', { class: 'timein', type: 'text', placeholder: 'optional', 'aria-label': 'End time' });
  const summary = h('p', { class: 'sel-summary', 'aria-live': 'polite' });
  const body = h('textarea', { rows: 3, maxlength: 5000, placeholder: 'What should change at this moment?', 'aria-label': 'Feedback' });
  const err = h('p', { class: 'error-text', role: 'alert' });
  const playSel = h('button', { class: 'btn small', type: 'button', onclick: () => playRange(sel.start, sel.end) }, 'Play selection');
  const form = h('form', { class: 'composer', 'aria-label': 'Add timed feedback' },
    h('div', { class: 'row' },
      h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Feedback type' },
        h('label', {}, h('input', { type: 'radio', name: kindName, value: 'comment', checked: true }), KIND_LABEL.comment),
        h('label', {}, h('input', { type: 'radio', name: kindName, value: 'revision' }), KIND_LABEL.revision)),
    ),
    h('div', { class: 'row' },
      h('label', { class: 'field' }, 'Start', startIn),
      h('label', { class: 'field' }, 'End', endIn),
      h('button', { class: 'btn small', type: 'button', onclick: () => setStart(video.currentTime) }, 'Start = playhead'),
      h('button', { class: 'btn small', type: 'button', onclick: () => setEnd(video.currentTime) }, 'End = playhead'),
      playSel,
    ),
    summary, body, err,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, 'Add feedback')),
  );
  startIn.addEventListener('change', () => { const t = parseTime(startIn.value); sel.start = t.value; if (sel.end != null && sel.start != null && sel.end <= sel.start) sel.end = null; syncSel(true); });
  endIn.addEventListener('change', () => { const t = endIn.value.trim() ? parseTime(endIn.value) : { value: null }; sel.end = t.value; syncSel(true); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    if (!currentUser()) { err.textContent = 'Choose who you are first (top right).'; return; }
    const s = parseTime(startIn.value);
    const en = endIn.value.trim() ? parseTime(endIn.value) : { value: null };
    if (s.value === null) { err.textContent = 'Mark or type a start time.'; startIn.focus(); return; }
    if (endIn.value.trim() && en.value === null) { err.textContent = 'End time is not readable. Use m:ss or m:ss.s.'; endIn.focus(); return; }
    const v = validateRange(s.value, en.value, duration);
    if (v) { err.textContent = v; return; }
    const text = body.value.trim();
    if (!text) { err.textContent = 'Write your feedback.'; body.focus(); return; }
    const kind = form.querySelector(`input[name="${kindName}"]:checked`).value;
    const created = await attempt(() => post(`/api/versions/${version.id}/items`, { kind, body: text, start_s: s.value, end_s: en.value }), `${KIND_LABEL[kind]} added at ${formatRange(s.value, en.value, { precise: true })}.`);
    if (created) {
      body.value = '';
      sel = { start: null, end: null };
      syncSel();
      await refresh(created.id);
    }
  });

  // ---------- feedback list ----------
  const listHost = h('div', { class: 'feed', id: 'feedback-list' });
  const filters = h('div', { class: 'filters', role: 'group', 'aria-label': 'Filter feedback' });
  const countEl = h('h2', {});
  const side = h('aside', { class: 'side', 'aria-label': 'Feedback' }, h('div', { class: 'feed-head' }, countEl, filters), listHost);

  root.append(carryHost, h('div', { class: 'review-grid' },
    h('div', {}, h('div', { class: 'player-wrap' }, video), transport, strip, sceneHost, h('h2', { class: 'section' }, 'Add feedback'), form),
    side));

  // ---------- behaviour ----------
  function seek(t) {
    const max = Number.isFinite(video.duration) ? video.duration : duration;
    video.currentTime = Math.max(0, Math.min(max || 0, t));
  }
  function playRange(a, b) {
    if (a == null) return;
    seek(a);
    stopAt = b != null ? b : null;
    video.play().catch(() => {});
  }
  function setStart(t) {
    sel.start = round1(t);
    if (sel.end != null && sel.end <= sel.start) sel.end = null;
    syncSel();
  }
  function setEnd(t) {
    t = round1(t);
    if (sel.start == null) { err.textContent = 'Mark the start first.'; return; }
    if (t <= sel.start) { err.textContent = 'The end must be after the start. Move the playhead forward, then mark the end.'; return; }
    err.textContent = '';
    sel.end = t;
    syncSel();
  }
  function round1(t) { return Math.round(t * 10) / 10; }
  function pct(t) { return duration ? `${Math.max(0, Math.min(100, (t / duration) * 100))}%` : '0%'; }

  function syncSel(fromInputs = false) {
    if (!fromInputs) {
      startIn.value = sel.start != null ? formatTime(sel.start, { precise: true }) : '';
      endIn.value = sel.end != null ? formatTime(sel.end, { precise: true }) : '';
    }
    const problem = sel.start != null ? validateRange(sel.start, sel.end, duration) : null;
    if (sel.start == null) {
      selEl.hidden = true;
      clear(summary, 'Nothing selected. Mark a start (and an end for a range), drag on the bar, or type the times.');
    } else {
      selEl.hidden = false;
      selEl.classList.toggle('point', sel.end == null);
      selEl.style.left = pct(sel.start);
      selEl.style.width = sel.end != null ? `calc(${pct(sel.end)} - ${pct(sel.start)})` : '0';
      selEl.firstChild.textContent = sel.end != null ? formatRange(sel.start, sel.end, { precise: true }) : formatTime(sel.start, { precise: true });
      clear(summary, sel.end != null
        ? ['Range: start ', h('b', {}, formatTime(sel.start, { precise: true })), ' → end ', h('b', {}, formatTime(sel.end, { precise: true })), ` (${(sel.end - sel.start).toFixed(1)} s)`]
        : ['Single time: ', h('b', {}, formatTime(sel.start, { precise: true })), '. Add an end for a range.']);
      if (problem) summary.append(h('span', { class: 'error-text' }, ` ${problem}`));
    }
    playSel.disabled = sel.start == null;
  }

  function drawRuler() {
    clear(ruler);
    if (!duration) return;
    const step = duration > 600 ? 60 : duration > 240 ? 30 : duration > 90 ? 15 : 5;
    for (let t = 0; t <= duration + 0.01; t += step) ruler.append(h('span', { style: { left: pct(t) } }, formatTime(t)));
  }
  const detectedScenes = () => version.rows.filter((r) => r.timing_source === 'detected' && r.start_s != null && r.end_s != null);
  // Clicking a scene jumps to it and makes it the range for the next comment.
  function pickScene(s) {
    seek(s.start);
    sel = { start: s.start, end: Math.min(s.end, duration || s.end) };
    if (sel.end <= sel.start) sel.end = null;
    err.textContent = '';
    syncSel();
    clear(summary, h('b', {}, s.title), `: ${formatRange(sel.start, sel.end, { precise: true })} is set as the comment range. `, sel.end != null ? `(${(sel.end - sel.start).toFixed(1)} s)` : '');
  }
  function drawLanes() {
    clear(laneHost);
    const found = detectedScenes();
    const lanes = [...(ctx.lanes || [])];
    if (found.length) lanes.unshift({ label: `Scenes found in this cut (${found.length})`, kind: 'detected', segments: found.map((r) => ({ start: r.start_s, end: r.end_s, label: String(r.scene_no), title: `Scene ${r.scene_no}` })) });
    for (const lane of lanes) {
      if (!lane.segments.length) continue;
      const l = h('div', { class: `lane scenes ${lane.kind || ''}` });
      for (const s of lane.segments) {
        if (s.start == null || s.end == null) continue;
        const note = s.ear ? ' · timed by ear' : s.est ? ' · estimated' : '';
        const seg = h('button', { type: 'button', class: `scene-seg${s.ear ? ' ear' : ''}${s.est ? ' est' : ''}`, title: `${s.title} (${formatRange(s.start, s.end)})${note}`, 'aria-label': `${s.title}, ${formatRange(s.start, s.end)}${note}. Jump to it and use it as the comment range`, onclick: () => pickScene(s) }, s.label);
        Object.assign(seg.style, { left: pct(s.start), width: `calc(${pct(Math.min(s.end, duration))} - ${pct(s.start)})` });
        l.append(seg);
      }
      laneHost.append(h('p', { class: 'lane-label' }, lane.label), l);
    }
  }
  function renderScenes() {
    clearTimeout(scenePoll);
    const st = version.import_report?.scenes;
    const found = detectedScenes();
    const findBtn = (label) => (can('uploadVideo') ? h('button', { class: 'btn small', type: 'button', onclick: async () => {
      const v = await attempt(() => post(`/api/versions/${version.id}/detect-scenes`));
      if (v) update(v);
    } }, label) : h('span', { class: 'where' }, `Finding scenes needs the ${rolesFor('uploadVideo')} role.`));
    if (!st) { clear(sceneHost, h('div', { class: 'scene-status' }, h('p', {}, 'Scenes have not been found in this cut yet.'), findBtn('Find scenes'))); return; }
    if (st.status === 'running') {
      clear(sceneHost, h('div', { class: 'scene-status', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('p', {}, 'Finding scenes in this cut… This takes a few seconds per minute of video. You can watch and comment meanwhile.')));
      scenePoll = setTimeout(async () => { if (!root.isConnected) return; const v = await ctx.reload(); if (v) update(v); }, 2500);
      return;
    }
    if (st.status === 'failed') { clear(sceneHost, h('div', { class: 'notice err', role: 'alert' }, h('p', {}, `Scenes could not be found: ${st.error || 'unknown error'}`), findBtn('Try again'))); return; }
    const m = st.match;
    let matchEl = null;
    if (m) {
      const sbName = `Storyboard v${m.storyboard_number}`;
      const ear = m.kept_ear ? ` ${m.kept_ear} scene${m.kept_ear === 1 ? ' is' : 's are'} timed by ear and kept as they are.` : '';
      if (m.matched === m.total && !m.moved) matchEl = h('p', { class: 'where' }, `${sbName} lines up with this cut: all ${m.total} scene starts with a cut are on one.${ear}`);
      else {
        matchEl = h('div', { class: 'notice' },
          h('p', {}, `${sbName}: ${m.matched} of ${m.total} scene starts are within 2.5 s of a cut found here${m.moved ? `; ${m.moved} of them are more than 0.2 s off (up to ${formatTime(m.max_offset, { precise: true })})` : ''}.${ear}`),
          m.moved || m.matched < m.total ? (can('correctImport') ? h('button', { class: 'btn small primary', type: 'button', onclick: async () => {
            const nv = await attempt(() => post(`/api/versions/${version.id}/retime-storyboard`));
            if (nv) { toast(`Storyboard v${nv.number} created with times from this cut. Check it, then confirm.`, { ms: 6000 }); location.hash = `#/lesson/${ctx.lesson.id}/storyboard?v=${nv.id}`; }
          } }, `Retime ${sbName.toLowerCase()} to this cut`) : h('span', { class: 'where' }, `Retiming the storyboard needs the ${rolesFor('correctImport')} role.`)) : null);
      }
    }
    const thumbs = (r) => version.files.find((f) => f.id === r.thumb_file_id);
    clear(sceneHost,
      h('div', { class: 'feed-head' }, h('h2', { class: 'section' }, `Scenes in this cut (${found.length})`), can('uploadVideo') ? findBtn('Find again') : null),
      h('p', { class: 'where' }, `Found automatically from picture changes${st.merged ? `; ${st.merged} very short shot${st.merged === 1 ? ' was' : 's were'} merged into the next or previous scene` : ''}. Click a scene to jump to it; it also becomes the range for your next comment.`),
      matchEl,
      h('ol', { class: 'scene-thumbs' }, found.map((r) => h('li', {}, h('button', { type: 'button', class: 'scene-thumb', 'aria-label': `Scene ${r.scene_no}, ${formatRange(r.start_s, r.end_s, { precise: true })}. Jump to it and use it as the comment range`, onclick: () => pickScene({ start: r.start_s, end: r.end_s, title: `Scene ${r.scene_no}` }) },
        thumbs(r) ? h('img', { src: `/files/${thumbs(r).id}`, alt: '', loading: 'lazy' }) : h('span', { class: 'noimg' }),
        h('span', {}, h('b', {}, String(r.scene_no)), ' ', formatRange(r.start_s, r.end_s, { precise: true })))))));
  }
  function drawMarks() {
    clear(marks);
    const rowsEnd = [];
    for (const it of version.items) {
      const a = it.anchor;
      if (a.start_s == null) continue;
      const end = a.end_s ?? a.start_s;
      let row = rowsEnd.findIndex((e) => e < a.start_s - 0.2);
      if (row < 0) { row = rowsEnd.length; rowsEnd.push(end); } else rowsEnd[row] = end;
      const m = h('button', { type: 'button', class: `mark ${it.status}${a.end_s == null ? ' point' : ''}${viewing?.id === it.id ? ' active' : ''}`, title: `${it.author}: ${it.body.slice(0, 80)} (${formatRange(a.start_s, a.end_s, { precise: true })})`, 'aria-label': `${it.author} at ${formatRange(a.start_s, a.end_s)}`, onclick: () => openItem(it) });
      Object.assign(m.style, { left: pct(a.start_s), width: a.end_s != null ? `calc(${pct(a.end_s)} - ${pct(a.start_s)})` : '', top: `${row * 12}px` });
      marks.append(m);
    }
    marks.style.height = `${Math.max(1, rowsEnd.length) * 12 + 2}px`;
  }
  function drawView() {
    if (!viewing) { viewEl.hidden = true; return; }
    const a = viewing.anchor;
    viewEl.hidden = false;
    viewEl.classList.toggle('point', a.end_s == null);
    viewEl.style.left = pct(a.start_s);
    viewEl.style.width = a.end_s != null ? `calc(${pct(a.end_s)} - ${pct(a.start_s)})` : '0';
  }
  function drawStrip() {
    track.setAttribute('aria-valuemax', String(Math.round(duration)));
    drawRuler(); drawLanes(); drawMarks(); drawView(); syncSel(); tick();
  }
  function tick() {
    const t = video.currentTime || 0;
    head.style.left = pct(t);
    clear(clock, formatTime(t, { precise: true }), h('small', {}, ` / ${formatTime(duration, { precise: true })}`));
    track.setAttribute('aria-valuenow', String(Math.round(t)));
    track.setAttribute('aria-valuetext', formatTime(t, { precise: true }));
    if (stopAt != null && t >= stopAt) { video.pause(); stopAt = null; }
  }
  video.addEventListener('timeupdate', tick);
  video.addEventListener('seeked', tick);
  video.addEventListener('pause', () => { stopAt = null; tick(); });

  // drag on the track to select, click to seek
  let drag = null;
  const timeAt = (e) => { const r = track.getBoundingClientRect(); return Math.max(0, Math.min(duration, ((e.clientX - r.left) / r.width) * duration)); };
  track.addEventListener('pointerdown', (e) => { if (!duration) return; track.setPointerCapture(e.pointerId); drag = { x: e.clientX, t0: timeAt(e), moved: false }; });
  track.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x) > 4) drag.moved = true;
    if (drag.moved) {
      const t = timeAt(e);
      sel = { start: round1(Math.min(drag.t0, t)), end: round1(Math.max(drag.t0, t)) };
      if (sel.end - sel.start < 0.1) sel.end = null;
      syncSel();
      seek(t);
    }
  });
  track.addEventListener('pointerup', (e) => {
    if (!drag) return;
    if (!drag.moved) seek(timeAt(e));
    drag = null;
  });
  track.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { seek(video.currentTime - 1); e.preventDefault(); }
    if (e.key === 'ArrowRight') { seek(video.currentTime + 1); e.preventDefault(); }
  });
  const onKey = (e) => {
    if (!root.isConnected) { document.removeEventListener('keydown', onKey); return; }
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select', 'button', 'video'].includes(tag) || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === ' ') { video.paused ? video.play() : video.pause(); e.preventDefault(); }
    else if (k === 'i') setStart(video.currentTime);
    else if (k === 'o') setEnd(video.currentTime);
    else if (k === 'j') seek(video.currentTime - 5);
    else if (k === 'l') seek(video.currentTime + 5);
    else if (k === ',') seek(video.currentTime - 1 / FPS);
    else if (k === '.') seek(video.currentTime + 1 / FPS);
  };
  document.addEventListener('keydown', onKey);

  function openItem(it, { scroll = true } = {}) {
    viewing = it;
    video.pause();
    seek(it.anchor.start_s);
    drawMarks(); drawView();
    renderList();
    const card = document.getElementById(`item-${it.id}`);
    if (card && scroll) { card.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); card.classList.add('flash'); }
    history.replaceState(null, '', `#/lesson/${ctx.lesson.id}/video?v=${version.id}&item=${it.id}`);
  }

  function renderList() {
    const counts = { all: version.items.length, open: 0, in_progress: 0, done: 0 };
    for (const it of version.items) counts[it.status]++;
    clear(countEl, `Feedback (${counts.all})`);
    clear(filters, [['all', 'All'], ['open', 'Open'], ['in_progress', 'In progress'], ['done', 'Done']].map(([k, label]) =>
      h('button', { type: 'button', 'aria-pressed': String(filter === k), onclick: () => { filter = k; renderList(); } }, `${label} ${counts[k]}`)));
    const shown = version.items.filter((it) => filter === 'all' || it.status === filter);
    clear(listHost, shown.length ? shown.map((it) => feedbackCard(it, {
      version, lessonId: ctx.lesson.id, asset: 'video', selectedId: viewing?.id,
      onSeek: (x) => { openItem(x, { scroll: false }); playRange(x.anchor.start_s, x.anchor.end_s); },
      onChanged: () => refresh(it.id),
    })) : h('div', { class: 'empty' }, h('h3', {}, filter === 'all' ? 'No feedback yet' : 'Nothing here'), h('p', {}, filter === 'all' ? 'Mark a moment in the video and add the first comment.' : 'Try another filter.')));
  }

  function renderCarry() {
    clear(carryHost, carryPanel(version, { onChanged: () => refresh(), playerTime: () => video.currentTime }));
  }

  async function refresh(focusId) {
    const v = await ctx.reload();
    if (!v) return;
    update(v);
    if (focusId) { const it = version.items.find((x) => x.id === focusId); if (it) openItem(it); }
  }
  function update(v) {
    version = v;
    if (viewing) viewing = version.items.find((x) => x.id === viewing.id) || null;
    renderCarry(); drawLanes(); drawMarks(); drawView(); renderList(); renderScenes();
  }

  drawStrip();
  renderCarry();
  renderList();
  renderScenes();
  if (!ctx.selectedItemId && Number.isFinite(ctx.startAt) && ctx.startAt >= 0) {
    const go = () => seek(Math.min(ctx.startAt, duration || ctx.startAt));
    if (video.readyState >= 1) go(); else video.addEventListener('loadedmetadata', go, { once: true });
  }
  if (ctx.selectedItemId) {
    const it = version.items.find((x) => x.id === ctx.selectedItemId);
    if (it) {
      const go = () => openItem(it);
      if (video.readyState >= 1) go(); else video.addEventListener('loadedmetadata', go, { once: true });
    }
  }
  return { el: root, update, isBusy: () => body.value.trim().length > 0 || document.activeElement?.closest?.('.composer, .reply-form') };
}
