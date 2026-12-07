// Storyboard: import review (timecode correction) and scene-by-scene review with threaded feedback.
import { h, clear, api, post, attempt, can, speakerClass, pickFile, upload, toast } from './core.js';
import { formatTime, formatRange, parseTime } from './timecode.js';
import { feedbackCard, composer, carryPanel } from './items.js';

export const TIMING_LABEL = { cut: 'Measured from the cut', ear: 'Timed by ear', estimated: 'Estimated', detected: 'Found in the video' };
const TIMING_HELP = { estimated: 'The file had no time here; worked out from the word count (about 150 words a minute).', ear: 'Set by listening to where the line starts.', cut: 'Measured from the cut.', detected: 'Found automatically from picture changes.' };
export const timingChip = (r) => (r.timing_source ? h('span', { class: `chip timing ${r.timing_source}`, title: TIMING_HELP[r.timing_source] || '' }, TIMING_LABEL[r.timing_source]) : null);

// Link to the same scene inside the uploaded HTML (opens in the sandboxed viewer).
function originalSceneLink(version, row) {
  const src = version.files.find((f) => f.role === 'source');
  if (!src || !/html/.test(src.mime || '') || !row.source_ref) return null;
  return `/files/${src.id}/view#${encodeURIComponent(row.source_ref)}`;
}

// One-line summary of the import checks against the lesson's video, shown in review and after confirming.
function videoCheckText(rep, rows) {
  const c = rep && rep.video;
  if (!c) return null;
  // Use the scenes as they are now (corrections in the import review change the end).
  const ends = (rows || []).map((r) => r.end_s).filter((v) => v != null);
  const end = ends.length ? Math.max(...ends) : c.storyboard_end;
  const matches = end != null && Math.abs(end - c.duration) <= 1;
  const name = `video v${c.version}${c.label ? ` (${c.label})` : ''}`;
  return `Checked against ${name}, ${formatTime(c.duration, { precise: true })} long: the last scene ends at ${formatTime(end, { precise: true })}${matches ? ', so the total length matches.' : '. The lengths differ by more than 1 second; check the scene times.'} To compare scene by scene, open the Video tab: it lists the scenes found in the cut and can retime this storyboard to them.`;
}

export function sceneImages(version, row) {
  const out = [];
  for (const f of version.files) {
    if (f.role === `frame:${row.scene_no}`) out.unshift({ id: f.id, caption: `Storyboard frame · ${f.original_name}` });
    else if (f.role.startsWith(`scene-image:${row.scene_no}:`)) out.push({ id: f.id, caption: f.role.split(':').slice(2).join(':') || f.original_name });
  }
  return out;
}

// ---------- import review ----------
export function importReview(ctx) {
  const { version } = ctx;
  const isScript = version.kind === 'script';
  const root = h('div', { class: 'import-review' });
  const rep = version.import_report || {};
  const errors = version.rows.filter((r) => r.issues.some((i) => i.level === 'error')).length;
  const warns = version.rows.filter((r) => r.issues.some((i) => i.level === 'warn')).length;
  const editable = isScript ? can('importScript') : can('correctImport');
  const estimated = version.rows.filter((r) => r.timing_source === 'estimated').length;
  root.append(h('div', { class: `notice ${rep.parseError ? 'err' : errors ? '' : 'info'}` },
    h('h3', {}, `Import review · v${version.number}`),
    rep.parseError ? h('p', {}, `The file was kept, but no text could be read from it: ${rep.parseError} Add the ${isScript ? 'lines' : 'scenes'} by hand below, or upload the document in another format (.docx, .md, .txt or a text PDF).`) : null,
    rep.split ? h('p', {}, `Split automatically using ${rep.split.method}. Check every row: edit times, titles or wording, add or remove rows, then confirm.`, rep.split.layoutNote ? ` (${rep.split.layoutNote})` : '') : null,
    rep.retimedFrom ? h('p', {}, `Made from storyboard v${rep.retimedFrom.storyboard_number} with scene starts taken from video v${rep.retimedFrom.number}${rep.retimedFrom.label ? ` (${rep.retimedFrom.label})` : ''}.`) : null,
    estimated ? h('p', {}, `${estimated} ${isScript ? 'line' : 'scene'}${estimated === 1 ? ' has' : 's have'} estimated times (marked “Estimated”).`) : null,
    h('p', {}, `${version.rows.length} ${isScript ? 'line' : 'scene'}${version.rows.length === 1 ? '' : 's'} read from ${version.files.find((f) => f.role === 'source')?.original_name || 'the upload'}.`,
      errors ? ` ${errors} need${errors === 1 ? 's' : ''} a timecode fix before you can confirm.` : ' All timecodes are readable.',
      warns ? ` ${warns} ha${warns === 1 ? 's' : 've'} a warning to check.` : ''),
    rep.sheets ? h('p', {}, `Sheets used: storyboard “${rep.sheets.storyboard}”${rep.sheets.dialogue ? `, dialogue “${rep.sheets.dialogue}”` : ''}${rep.sheets.review ? `, review notes “${rep.sheets.review}”` : ''}.`) : null,
    rep.importedComments ? h('p', {}, `${rep.importedComments} comment(s) found in the file will be kept with this version.`) : null,
    rep.images ? h('p', {}, `Frames from ${rep.images.archive}: matched scenes ${rep.images.matchedScenes.join(', ') || 'none'}${rep.images.unmatched.length ? `; unmatched ${rep.images.unmatched.join(', ')}` : ''}.`) : null,
    rep.declared && (rep.declared.beats != null || rep.declared.duration != null) ? h('p', {}, `The file says: ${[rep.declared.duration != null ? `runs ${formatTime(rep.declared.duration)}` : null, rep.declared.beats != null ? `${rep.declared.beats} beats` : null].filter(Boolean).join(', ')}.`) : null,
    videoCheckText(rep, version.rows) ? h('p', {}, videoCheckText(rep, version.rows), ' Scenes that run past the clip are flagged below.') : null,
    (rep.warnings || []).map((w) => h('p', {}, w)),
    h('div', { class: 'card-actions' },
      editable ? h('button', { class: 'btn primary', type: 'button', disabled: errors > 0 || !version.rows.length, onclick: async () => {
        const v = await attempt(() => post(`/api/versions/${version.id}/confirm`), `v${version.number} confirmed. It is now open for review.`);
        if (v) ctx.onReplaced(v);
      } }, `Confirm v${version.number}`) : h('span', {}, 'Waiting for the team to confirm this import.'),
      !isScript && editable ? h('button', { class: 'btn', type: 'button', onclick: () => addImages(ctx) }, 'Add frame images (.zip)') : null,
      editable && rep.split?.parts?.length > 1 ? partSwitcher(ctx, rep.split) : null,
      editable ? h('button', { class: 'btn', type: 'button', onclick: async () => {
        const last = version.rows[version.rows.length - 1];
        const v = await attempt(() => post(`/api/versions/${version.id}/rows`, isScript ? { speaker: '', body: '', start_s: last?.end_s ?? 0 } : { scene_no: (last?.scene_no || 0) + 1, title: 'New scene', start_s: last?.end_s ?? 0 }));
        if (v) ctx.onReplaced(v);
      } }, isScript ? 'Add line' : 'Add scene') : null,
    ),
  ));

  const table = h('table', { class: 'import-table' });
  table.append(h('thead', {}, h('tr', {},
    isScript ? null : h('th', {}, 'Frame'),
    h('th', { scope: 'col' }, isScript ? '#' : 'Scene'), h('th', { scope: 'col' }, 'Start'), h('th', { scope: 'col' }, 'End'),
    h('th', { scope: 'col' }, 'Timing'),
    h('th', { scope: 'col' }, isScript ? 'Speaker' : 'Title'), h('th', { scope: 'col' }, isScript ? 'Wording' : 'Dialogue'), h('th', { scope: 'col' }, 'Check'), editable ? h('th', {}, '') : null)));
  const tbody = h('tbody');
  version.rows.forEach((r, k) => {
    const hasErr = r.issues.some((i) => i.level === 'error');
    const hasWarn = r.issues.some((i) => i.level === 'warn');
    const save = async (field, value) => {
      const v = await attempt(() => api('PATCH', `/api/rows/${r.id}`, { [field]: value }));
      if (v) ctx.onReplaced(v, { keepScroll: true });
    };
    const timeInput = (field) => {
      const inp = h('input', { type: 'text', class: 'timein', value: r[field] != null ? formatTime(r[field], { precise: true }) : '', disabled: !editable, 'aria-label': `${field === 'start_s' ? 'Start' : 'End'} of ${isScript ? 'line' : 'scene'} ${r.scene_no ?? k + 1}`, placeholder: 'm:ss' });
      inp.addEventListener('change', () => {
        const t = inp.value.trim() ? parseTime(inp.value) : { value: null };
        if (inp.value.trim() && t.value === null) { toast('Use m:ss or m:ss.s, for example 1:05.5.', { error: true }); inp.value = r[field] != null ? formatTime(r[field], { precise: true }) : ''; inp.focus(); return; }
        save(field, t.value);
      });
      return inp;
    };
    const textInput = (field, label) => {
      const inp = h('input', { type: 'text', value: r[field] || '', disabled: !editable, 'aria-label': label });
      inp.addEventListener('change', () => save(field, inp.value));
      return inp;
    };
    const img = sceneImages(version, r)[0];
    const orig = isScript ? null : originalSceneLink(version, r);
    tbody.append(h('tr', { class: hasErr ? 'has-error' : hasWarn ? 'has-warn' : '' },
      isScript ? null : h('td', {}, img ? h('img', { src: `/files/${img.id}`, alt: `Scene ${r.scene_no}`, loading: 'lazy' }) : orig ? h('a', { class: 'where', href: orig, target: '_blank', rel: 'noopener' }, 'Board graphic: view in original') : h('span', { class: 'where' }, 'No image')),
      h('td', {}, isScript ? String(k + 1) : (() => { const inp = h('input', { type: 'text', value: r.scene_no ?? '', disabled: !editable, 'aria-label': 'Scene number', class: 'timein' }); inp.addEventListener('change', () => save('scene_no', inp.value)); return inp; })()),
      h('td', {}, timeInput('start_s')), h('td', {}, timeInput('end_s')),
      h('td', {}, (() => {
        const sel = h('select', { disabled: !editable, class: r.timing_source ? `timing-${r.timing_source}` : '', 'aria-label': `How the times of ${isScript ? `line ${k + 1}` : `scene ${r.scene_no}`} were set` },
          [['', 'As in the file'], ['estimated', 'Estimated'], ['cut', 'Measured from the cut'], ['ear', 'Timed by ear']].map(([v, l]) => h('option', { value: v, selected: (r.timing_source || '') === v }, l)));
        sel.addEventListener('change', () => save('timing_source', sel.value || null));
        return sel;
      })()),
      h('td', {}, isScript ? textInput('speaker', `Speaker of line ${k + 1}`) : textInput('title', `Title of scene ${r.scene_no}`)),
      h('td', {}, isScript ? textInput('body', `Wording of line ${k + 1}`) : h('div', {}, (r.lines || []).map((l) => h('div', { class: 'where' }, `${l.start_s != null ? `${formatRange(l.start_s, l.end_s)} ` : ''}${l.speaker}: ${l.text.slice(0, 90)}${l.text.length > 90 ? '…' : ''}`)))),
      h('td', {}, r.issues.length ? h('ul', { class: 'issues' }, r.issues.map((i) => h('li', { class: i.level }, i.message))) : h('span', { class: 'chip done' }, 'OK')),
      editable ? h('td', {}, h('button', { class: 'btn small ghost', type: 'button', 'aria-label': 'Remove row', onclick: async () => {
        if (!confirm('Remove this row from the import?')) return;
        const v = await attempt(() => api('DELETE', `/api/rows/${r.id}`));
        if (v) ctx.onReplaced(v, { keepScroll: true });
      } }, 'Remove')) : null,
    ));
  });
  table.append(tbody);
  root.append(table);
  return root;
}

// For files holding several scripts or storyboards (e.g. Video 1 and Video 2): split again for another one.
function partSwitcher(ctx, split) {
  const sel = h('select', { 'aria-label': 'Part of the file to import' }, split.parts.map((p) => h('option', { value: p.key, selected: p.key === split.part }, p.label)));
  const go = h('button', { class: 'btn', type: 'button', onclick: async () => {
    if (sel.value === split.part) { toast('That part is already imported.'); return; }
    const v = await attempt(() => post(`/api/versions/${ctx.version.id}/reimport`, { part: sel.value }), 'Split again for the chosen part.');
    if (v) ctx.onReplaced(v);
  } }, 'Import this part instead');
  return h('span', { class: 'part-switch' }, h('label', {}, 'Import another part ', sel), go);
}

async function addImages(ctx) {
  const file = await pickFile('.zip');
  if (!file) return;
  toast(`Uploading ${file.name}…`);
  const v = await attempt(() => upload(`/api/versions/${ctx.version.id}/images`, file), 'Frames added.');
  if (v) ctx.onReplaced(v);
}

// ---------- scene review ----------
export function storyboardView(ctx) {
  let version = ctx.version;
  let current = null;
  const root = h('div');
  const carryHost = h('div');
  const list = h('ol', { class: 'scene-list', 'aria-label': 'Scenes' });
  const detail = h('section', { class: 'scene-detail', 'aria-live': 'polite' });
  const check = videoCheckText(version.import_report, version.rows);
  root.append(check ? h('p', { class: 'where sb-check' }, `Import check: ${check}`) : '', carryHost, h('div', { class: 'sb-grid' }, h('nav', { 'aria-label': 'Scene index' }, list), detail));

  const itemsFor = (row) => version.items.filter((it) => (it.anchor.row_id ? it.anchor.row_id === row.id : it.anchor.start_s != null && it.anchor.start_s >= row.start_s && it.anchor.start_s < row.end_s));

  function renderList() {
    clear(list, version.rows.map((r) => {
      const img = sceneImages(version, r)[0];
      const its = itemsFor(r);
      const open = its.filter((i) => i.status !== 'done').length;
      return h('li', {}, h('button', { type: 'button', class: 'scene-btn', 'aria-current': String(current?.id === r.id), onclick: () => select(r) },
        img ? h('img', { src: `/files/${img.id}`, alt: '', loading: 'lazy' }) : h('span', { class: 'noimg' }),
        h('div', {}, h('b', {}, `Scene ${String(r.scene_no ?? '').padStart(2, '0')} · ${formatRange(r.start_s, r.end_s, { precise: 'auto' })}`), h('span', {}, r.title || 'Untitled'),
          r.section ? h('small', { class: 'where' }, r.section) : null,
          r.timing_source === 'ear' || r.timing_source === 'estimated' ? h('small', { class: 'where' }, TIMING_LABEL[r.timing_source]) : null,
          its.length ? h('div', { class: 'counts' }, `${open} open · ${its.length} total`) : null)));
    }));
  }
  function renderDetail() {
    const r = current;
    if (!r) { clear(detail, h('div', { class: 'empty' }, h('h3', {}, 'Choose a scene'), h('p', {}, 'Pick a scene on the left to see its frames, dialogue and feedback.'))); return; }
    const imgs = sceneImages(version, r);
    const its = itemsFor(r);
    const lessonId = ctx.lesson.id;
    const notes = [['Camera', r.camera], ['Shot and action', r.shot], ['On-screen copy', r.screen], ['Animation and sound', r.animation]].filter(([, v]) => v);
    const orig = originalSceneLink(version, r);
    clear(detail,
      h('p', { class: 'scene-meta' }, h('b', {}, `Scene ${String(r.scene_no ?? '').padStart(2, '0')}`), h('time', {}, formatRange(r.start_s, r.end_s, { precise: 'auto' })), `v${version.number}`, r.section ? ` · ${r.section}` : '', timingChip(r)),
      h('h2', {}, r.title || 'Untitled scene'),
      imgs.length ? h('div', { class: 'frames' }, imgs.map((im, k) => h('figure', { class: k === 0 ? 'main-frame' : '' }, h('img', { src: `/files/${im.id}`, alt: `${r.title} · ${im.caption}`, loading: 'lazy' }), h('figcaption', {}, im.caption))))
        : h('p', { class: 'where' }, orig ? 'This scene is a board graphic drawn in the storyboard HTML, so it has no frame image. Its copy is listed below.' : 'No frame image for this scene yet.'),
      h('p', { class: 'card-actions' },
        r.start_s != null && ctx.lesson.versions.video.length ? h('a', { class: 'btn small primary', href: `#/lesson/${ctx.lesson.id}/video?t=${r.start_s}` }, `Watch from ${formatTime(r.start_s, { precise: true })} in video v${ctx.lesson.versions.video[0].number}`) : null,
        orig ? h('a', { class: 'btn small', href: orig, target: '_blank', rel: 'noopener' }, `Open scene ${r.scene_no} in the original storyboard`) : null),
      r.lines?.length ? [h('h3', {}, 'Dialogue'), h('ul', { class: 'dialogue' }, r.lines.map((l) => h('li', {}, l.start_s != null ? h('time', {}, formatRange(l.start_s, l.end_s)) : null, h('span', { class: speakerClass(l.speaker) }, l.speaker), h('q', {}, l.text))))] : null,
      notes.length ? h('div', { class: 'notes-grid' }, notes.map(([k, v]) => h('div', {}, h('h3', {}, k), h('p', {}, v)))) : null,
      h('h2', { class: 'section' }, `Feedback on this scene (${its.length})`),
      h('div', { class: 'feed' }, its.length ? its.map((it) => feedbackCard(it, { version, lessonId, asset: 'storyboard', selectedId: ctx.selectedItemId, onChanged: () => refresh(), rowLabel: () => '' })) : h('p', { class: 'where' }, 'No feedback on this scene yet.')),
      h('h3', {}, 'Add feedback'),
      composer({ version, rowId: r.id, start: r.start_s, end: r.end_s, allowRange: true, duration: version.duration, onCreated: () => refresh() }),
    );
  }
  function select(r, { push = true } = {}) {
    current = r;
    renderList(); renderDetail();
    if (push) history.replaceState(null, '', `#/lesson/${ctx.lesson.id}/storyboard?v=${version.id}&scene=${r.scene_no}`);
    detail.scrollIntoView({ block: 'nearest' });
  }
  async function refresh() {
    const v = await ctx.reload();
    if (v) update(v);
  }
  function update(v) {
    version = v;
    if (current) current = version.rows.find((r) => r.id === current.id) || null;
    clear(carryHost, carryPanel(version, { onChanged: refresh, describeRow: (row) => `scene ${row.scene_no}${row.title ? ` · ${row.title}` : ''}` }));
    renderList(); renderDetail();
  }
  // initial selection: item → its scene; ?scene=N; else first scene
  let initial = version.rows[0] || null;
  if (ctx.selectedItemId) {
    const it = version.items.find((x) => x.id === ctx.selectedItemId);
    if (it) initial = version.rows.find((r) => r.id === it.anchor.row_id) || version.rows.find((r) => it.anchor.start_s >= r.start_s && it.anchor.start_s < r.end_s) || initial;
  } else if (ctx.scene) initial = version.rows.find((r) => String(r.scene_no) === String(ctx.scene)) || initial;
  current = initial;
  update(version);
  if (ctx.selectedItemId) setTimeout(() => document.getElementById(`item-${ctx.selectedItemId}`)?.scrollIntoView({ block: 'center' }), 50);
  return { el: root, update, isBusy: () => !!document.activeElement?.closest?.('.composer, .reply-form') || [...root.querySelectorAll('textarea')].some((t) => t.value.trim()) };
}
