// App shell: routing, navigation, identity, lesson page, version bar, review summary.
import { h, clear, get, post, attempt, toast, currentUser, setUser, syncUser, ROLE_LABEL, can, rolesFor, fmtDate, pickFile, upload, copyText, modal, showProblem, uploadRules, fmtSize } from './core.js';
import { formatRange, formatTime } from './timecode.js';
import { videoView } from './video.js';
import { storyboardView, importReview } from './storyboard.js';
import { scriptView } from './script.js';
import { KIND_LABEL, STATUS_LABEL, statusChip, itemLink } from './items.js';

const ASSETS = [
  { key: 'script', label: 'Script', upload: 'Upload script', types: '.docx, .md, .txt, .pdf, .html, .xlsx', accept: '.docx,.md,.markdown,.txt,.pdf,.html,.htm,.xlsx,.srt,.vtt', perm: 'importScript' },
  { key: 'storyboard', label: 'Storyboard', upload: 'Upload storyboard', types: '.html, .docx, .md, .pdf, .txt, .xlsx', accept: '.html,.htm,.docx,.md,.markdown,.pdf,.txt,.xlsx', perm: 'uploadStoryboard' },
  { key: 'video', label: 'Video', upload: 'Upload video', types: '.mp4, .mov, .m4v, .webm', accept: 'video/mp4,video/webm,video/quicktime,.mp4,.m4v,.mov,.webm', perm: 'uploadVideo' },
];

const app = document.getElementById('app');
const whoHost = document.getElementById('who');
let courses = [];
let view = null; // active asset view with update()/isBusy()
let pollTimer = null;
let routeToken = 0;

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [p, q = ''] = raw.split('?');
  const parts = p.split('/').filter(Boolean);
  return { parts, q: new URLSearchParams(q) };
}

// ---------- identity ----------
function renderWho() {
  const u = currentUser();
  clear(whoHost, h('button', { class: 'who-btn', type: 'button', onclick: chooseIdentity, 'aria-label': u ? `Signed in as ${u.name}, ${ROLE_LABEL[u.role]}. Switch person` : 'Choose who you are' },
    h('span', { class: 'avatar', 'aria-hidden': 'true' }, u ? u.name.slice(0, 1).toUpperCase() : '?'),
    u ? h('span', {}, u.name, ' ', h('small', {}, ROLE_LABEL[u.role])) : h('span', {}, 'Choose who you are')));
}
async function chooseIdentity() {
  const people = (await attempt(() => get('/api/people'))) || [];
  const me = currentUser();
  modal((close) => {
    const name = h('input', { type: 'text', maxlength: 80, autocomplete: 'name', required: true });
    const role = h('select', {}, ['reviewer', 'writer', 'production', 'admin'].map((r) => h('option', { value: r }, ROLE_LABEL[r])));
    const err = h('p', { class: 'error-text', role: 'alert' });
    const status = h('p', { class: 'where', role: 'status', 'aria-live': 'polite' });
    const pick = (p) => { setUser(p); close(); renderWho(); toast(`You are reviewing as ${p.name} (${ROLE_LABEL[p.role]}).`); route(); };
    const personRow = (p) => {
      const sel = h('select', { 'aria-label': `Role of ${p.name}` }, ['reviewer', 'writer', 'production', 'admin'].map((r) => h('option', { value: r, selected: r === p.role }, ROLE_LABEL[r])));
      sel.addEventListener('change', async () => {
        err.textContent = '';
        try {
          const updated = await post('/api/people', { name: p.name, role: sel.value });
          p.role = updated.role;
          status.textContent = `${p.name} is now ${ROLE_LABEL[updated.role]}.`;
          if (me && me.id === updated.id) { setUser(updated); renderWho(); route(); }
        } catch (ex) { err.textContent = ex.message; sel.value = p.role; }
      });
      return h('div', { class: `person-row${me && me.id === p.id ? ' me' : ''}` },
        h('button', { class: 'btn', type: 'button', onclick: () => pick({ ...p, role: sel.value }) }, me && me.id === p.id ? `Continue as ${p.name}` : `I am ${p.name}`),
        h('label', { class: 'inline-field' }, 'Role ', sel));
    };
    const form = h('form', { class: 'dlg' },
      h('h2', {}, 'Who is reviewing?'),
      h('p', { class: 'where' }, 'Your name is shown on every comment and status change. Your role decides what you can upload: scripts need Scriptwriter, videos need Production, storyboards need either; Admin can do everything. This local preview has no passwords; anyone on this computer can pick a name or change a role.'),
      people.length ? h('div', { class: 'people' }, people.map(personRow)) : null,
      status,
      h('h3', {}, 'Add a person'),
      h('label', { class: 'field' }, 'Name', name),
      h('label', { class: 'field' }, 'Role', role),
      err,
      h('div', { class: 'dlg-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => close() }, 'Close'), h('button', { class: 'btn primary', type: 'submit' }, 'Add and continue')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try { pick(await post('/api/people', { name: name.value, role: role.value })); } catch (ex) { err.textContent = ex.message; }
    });
    setTimeout(() => (people.length ? form.querySelector('.people button') : name).focus(), 0);
    return form;
  });
}
// Shown instead of an upload button the person may not use.
function roleNote(asset) {
  const u = currentUser();
  const what = asset.label.toLowerCase();
  return h('span', { class: 'role-note' },
    u ? `Uploading a ${what} needs the ${rolesFor(asset.perm)} role. You are ${u.name} (${ROLE_LABEL[u.role]}). ` : `Choose who you are to upload a ${what}. `,
    h('button', { class: 'btn small', type: 'button', onclick: chooseIdentity }, u ? 'Change role' : 'Choose who you are'));
}

// ---------- navigation ----------
async function loadCourses() { courses = (await attempt(() => get('/api/courses'))) || []; }
function trackPill(label, st) {
  const latest = st.latest;
  const open = st.open + st.in_progress;
  return h('span', { class: `track-pill${latest ? ' has' : ''}${open ? ' attn' : ''}`, title: latest ? `${label} v${latest.number}${latest.state === 'import_review' ? ' (import review)' : ''}, ${open} open` : `${label}: awaiting upload` },
    `${label} ${latest ? `v${latest.number}${open ? ` · ${open}` : ''}` : '—'}`);
}
function renderNav(activeLessonId) {
  return h('nav', { class: 'nav', 'aria-label': 'Courses and lessons' }, courses.map((c) => h('div', {},
    h('a', { class: 'course-link', href: '#/' }, c.title),
    h('ol', {}, c.lessons.map((l) => h('li', {}, h('a', { class: 'lesson-link', href: `#/lesson/${l.id}`, 'aria-current': l.id === activeLessonId ? 'page' : null },
      h('b', {}, `Lesson ${l.position}`), h('span', {}, l.title),
      h('div', { class: 'tracks' }, ASSETS.map((a) => trackPill(a.label, l.status[a.key]))))))))));
}

// ---------- overview ----------
function overview() {
  const main = h('main', { class: 'main', id: 'main' },
    h('h1', {}, 'Production review'),
    h('p', { class: 'lede' }, 'Scripts, storyboards and video cuts for each lesson, with timed feedback that stays tied to the version it was written on.'));
  for (const c of courses) {
    main.append(h('section', { class: 'course-card' },
      h('h2', {}, c.title), c.summary ? h('p', { class: 'lede' }, c.summary) : null,
      h('table', { class: 'lesson-table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Lesson'), ASSETS.map((a) => h('th', {}, a.label)))),
        h('tbody', {}, c.lessons.map((l) => h('tr', {},
          h('td', {}, h('a', { class: 'lname', href: `#/lesson/${l.id}` }, `Lesson ${l.position}: ${l.title}`)),
          ASSETS.map((a) => {
            const st = l.status[a.key];
            if (!st.latest) return h('td', { class: 'asset-cell' }, h('span', { class: 'await' }, 'Awaiting upload'));
            return h('td', { class: 'asset-cell' }, h('a', { href: `#/lesson/${l.id}/${a.key}` }, `v${st.latest.number}`), st.latest.state === 'import_review' ? ' · import review' : '',
              h('div', {}, st.open ? h('span', { class: 'chip open' }, `${st.open} open`) : null, ' ', st.in_progress ? h('span', { class: 'chip in_progress' }, `${st.in_progress} in progress`) : null, ' ', st.done ? h('span', { class: 'chip done' }, `${st.done} done`) : null));
          }))))),
      h('div', { class: 'card-actions' },
        h('a', { class: 'btn', href: `/api/courses/${c.id}/export.csv` }, 'Export course feedback (CSV)'),
        h('a', { class: 'btn', href: `/api/courses/${c.id}/export.html` }, 'Export report (HTML)'),
        can('manageCourse') ? h('button', { class: 'btn', type: 'button', onclick: () => addLesson(c) }, 'Add lesson') : null)));
  }
  if (can('manageCourse')) main.append(h('div', { class: 'card-actions' }, h('button', { class: 'btn', type: 'button', onclick: addCourse }, 'Add course')));
  if (!courses.length) main.append(h('div', { class: 'empty' }, h('h3', {}, 'No courses yet'), h('p', {}, 'Run the pilot import (npm run seed) or add a course.')));
  return main;
}
function addCourse() {
  modal((close) => {
    const title = h('input', { type: 'text', required: true, maxlength: 200 });
    const summary = h('textarea', { rows: 3 });
    const form = h('form', { class: 'dlg' }, h('h2', {}, 'Add course'), h('label', { class: 'field' }, 'Title', title), h('label', { class: 'field' }, 'Summary (optional)', summary),
      h('div', { class: 'dlg-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => close() }, 'Cancel'), h('button', { class: 'btn primary', type: 'submit' }, 'Add course')));
    form.addEventListener('submit', async (e) => { e.preventDefault(); if (await attempt(() => post('/api/courses', { title: title.value, summary: summary.value }), 'Course added.')) { close(); route(); } });
    return form;
  });
}
function addLesson(course) {
  modal((close) => {
    const title = h('input', { type: 'text', required: true, maxlength: 200 });
    const vt = h('input', { type: 'text', maxlength: 200 });
    const form = h('form', { class: 'dlg' }, h('h2', {}, `Add lesson to ${course.title}`), h('label', { class: 'field' }, 'Lesson title', title), h('label', { class: 'field' }, 'Video title (optional)', vt),
      h('div', { class: 'dlg-actions' }, h('button', { class: 'btn', type: 'button', onclick: () => close() }, 'Cancel'), h('button', { class: 'btn primary', type: 'submit' }, 'Add lesson')));
    form.addEventListener('submit', async (e) => { e.preventDefault(); const l = await attempt(() => post(`/api/courses/${course.id}/lessons`, { title: title.value, video_title: vt.value }), 'Lesson added.'); if (l) { close(); location.hash = `#/lesson/${l.id}`; } });
    return form;
  });
}

// ---------- lesson page ----------
async function lessonPage(lessonId, tab, q, token) {
  const lesson = await attempt(() => get(`/api/lessons/${lessonId}`));
  if (token !== routeToken) return null;
  if (!lesson) return h('main', { class: 'main' }, h('div', { class: 'empty' }, h('h3', {}, 'Lesson not found'), h('p', {}, h('a', { href: '#/' }, 'Back to courses'))));
  if (!tab) tab = ['video', 'storyboard', 'script'].find((k) => lesson.versions[k].length) || 'script';
  const main = h('main', { class: 'main', id: 'main' });
  main.append(
    h('p', { class: 'crumb' }, h('a', { href: '#/' }, lesson.course.title), ` · Lesson ${lesson.position} of ${lesson.siblings.length}`),
    h('h1', {}, lesson.title),
    lesson.video_title ? h('p', { class: 'lede' }, `Video: ${lesson.video_title}`) : null,
    lesson.outcomes.length ? h('details', { class: 'outcomes' }, h('summary', {}, `Learning outcomes (${lesson.outcomes.length})`),
      h('ul', {}, lesson.outcomes.map((o) => h('li', {}, h('b', {}, o.code), h('span', {}, h('strong', {}, o.title), ` ${o.text}`))))) : null,
  );
  const tabs = h('nav', { class: 'tabs', 'aria-label': 'Lesson assets' });
  for (const a of ASSETS) {
    const st = lesson.status[a.key];
    const latest = st.latest;
    const open = st.open + st.in_progress;
    tabs.append(h('a', { class: 'tab', href: `#/lesson/${lesson.id}/${a.key}`, 'aria-current': tab === a.key ? 'page' : null },
      h('b', {}, a.label), h('small', {}, latest ? `v${latest.number}${latest.state === 'import_review' ? ' · import review' : ''}${open ? ` · ${open} open` : ''}` : 'Awaiting upload')));
  }
  tabs.append(h('a', { class: 'tab review-tab', href: `#/lesson/${lesson.id}/review`, 'aria-current': tab === 'review' ? 'page' : null }, h('b', {}, 'Lesson review'), h('small', {}, 'All feedback · share · export')));
  main.append(tabs);
  if (tab === 'review') { main.append(await reviewSummary(lesson)); return main; }

  const asset = ASSETS.find((a) => a.key === tab);
  if (!asset) return main;
  const versions = lesson.versions[tab];
  const vid = Number(q.get('v')) || versions[0]?.id;
  const bar = h('div', { class: 'vbar' });
  main.append(bar);
  const body = h('div');
  main.append(body);
  const uploadBtn = can(asset.perm)
    ? h('button', { class: 'btn primary', type: 'button', title: `Accepts ${asset.types}`, onclick: () => uploadVersion(lesson, asset) }, versions.length ? `Upload new ${asset.label.toLowerCase()} version` : asset.upload)
    : roleNote(asset);

  if (!versions.length) {
    clear(bar, h('span', { class: 'meta' }, `No ${asset.label.toLowerCase()} uploaded for this lesson yet.`), h('span', { class: 'actions' }, uploadBtn));
    body.append(h('div', { class: 'empty', style: { marginTop: '16px' } }, h('h3', {}, `${asset.label} awaiting upload`),
      h('p', {}, tab === 'video' ? `Upload a cut (${asset.types}) to review it with timed comments. It is split into scenes automatically.` : tab === 'storyboard' ? `Upload the storyboard (${asset.types}). It is split into scenes, with timecodes, dialogue and frames, as editable rows for you to check before confirming.` : `Upload the script (${asset.types}). It is split into lines with timecodes; lines without times get an estimate from the word count.`),
      can(asset.perm) ? null : h('p', {}, roleNote(asset))));
    return main;
  }

  const version = await attempt(() => get(`/api/versions/${vid}`));
  if (token !== routeToken) return null;
  if (!version) { body.append(h('div', { class: 'empty' }, h('h3', {}, 'Version not found'))); return main; }
  const select = h('select', { 'aria-label': `${asset.label} version` }, versions.map((v) => h('option', { value: v.id, selected: v.id === version.id },
    `v${v.number}${v.label ? ` · ${v.label}` : ''}${v.state === 'import_review' ? ' (import review)' : ''}${v.id === versions[0].id ? ' · latest' : ''}`)));
  select.addEventListener('change', () => { location.hash = `#/lesson/${lesson.id}/${tab}?v=${select.value}`; });
  const vmeta = versions.find((v) => v.id === version.id);
  const source = version.files.find((f) => f.role === 'source');
  const extras = version.files.filter((f) => f.role === 'images-archive' || f.role.startsWith('alternate-source') || f.role.startsWith('reference:'));
  clear(bar,
    h('label', {}, 'Version', select),
    h('span', { class: 'meta' }, `Added by ${vmeta.created_by}, ${fmtDate(vmeta.created_at)}`, version.duration ? ` · ${formatTime(version.duration, { precise: true })}` : '', vmeta.notes ? ` · “${vmeta.notes}”` : ''),
    h('span', { class: 'actions' },
      source ? h('a', { class: 'btn small', href: `/files/${source.id}?download`, title: 'Download the uploaded file exactly as it was received' }, `Original: ${source.original_name}`) : null,
      source && /html/.test(source.mime) ? h('a', { class: 'btn small', href: `/files/${source.id}/view`, target: '_blank', rel: 'noopener' }, 'Open original') : null,
      h('button', { class: 'btn small', type: 'button', onclick: () => copyText(`${location.origin}/#/lesson/${lesson.id}/${tab}?v=${version.id}`) }, 'Copy link'),
      uploadBtn),
    extras.length ? h('details', { style: { flexBasis: '100%' } }, h('summary', { class: 'meta' }, `Other files kept with v${version.number} (${extras.length})`),
      h('ul', { class: 'files-list' }, extras.map((f) => h('li', {}, h('a', { href: `/files/${f.id}?download` }, f.original_name), ` · ${f.role.startsWith('alternate-source') ? 'same storyboard, alternate format' : f.role === 'images-archive' ? 'frame archive' : 'reference'}`)))) : null,
  );
  const ctx = {
    lesson, version, selectedItemId: Number(q.get('item')) || null, scene: q.get('scene'), row: q.get('row'), startAt: q.has('t') ? Number(q.get('t')) : null,
    reload: () => attempt(() => get(`/api/versions/${version.id}`)),
    onReplaced: (v, { keepScroll } = {}) => {
      const y = window.scrollY;
      const target = `#/lesson/${lesson.id}/${tab}?v=${v.id}`;
      if (location.hash === target) route().then(() => keepScroll && window.scrollTo(0, y)); else location.hash = target;
    },
  };
  if (version.state === 'import_review') { body.append(importReview(ctx)); view = null; return main; }
  if (tab === 'video') {
    ctx.lanes = await sceneLanes(lesson);
    view = videoView(ctx);
  } else if (tab === 'storyboard') view = storyboardView(ctx);
  else view = scriptView(ctx);
  body.append(view.el);
  startPolling(ctx);
  return main;
}

async function sceneLanes(lesson) {
  const lanes = [];
  const sb = lesson.versions.storyboard.find((v) => v.state === 'ready');
  if (sb) {
    const v = await attempt(() => get(`/api/versions/${sb.id}`));
    if (v) lanes.push({ label: `Storyboard scenes (v${v.number})`, kind: 'storyboard', segments: v.rows.map((r) => ({ start: r.start_s, end: r.end_s, label: String(r.scene_no), title: `Storyboard scene ${r.scene_no}: ${r.title || ''}`, ear: r.timing_source === 'ear', est: r.timing_source === 'estimated' })) });
  } else {
    const sc = lesson.versions.script.find((v) => v.state === 'ready');
    if (sc) {
      const v = await attempt(() => get(`/api/versions/${sc.id}`));
      if (v) {
        const segs = [];
        for (const r of v.rows) {
          const name = r.section || '';
          const last = segs[segs.length - 1];
          if (last && last.title === name) last.end = Math.max(last.end, r.end_s ?? last.end);
          else if (r.start_s != null) segs.push({ start: r.start_s, end: r.end_s ?? r.start_s, title: name, label: name });
        }
        lanes.push({ label: `Script sections (v${v.number})`, segments: segs });
      }
    }
  }
  return lanes;
}

function startPolling(ctx) {
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (document.hidden || !view || view.isBusy?.()) return;
    try {
      const v = await get(`/api/versions/${ctx.version.id}`);
      view.update(v);
    } catch { /* keep the current view; next poll retries */ }
  }, 15000);
}

async function uploadVersion(lesson, asset) {
  const file = await pickFile(asset.accept);
  if (!file) return;
  const rules = await uploadRules();
  const ext = (/\.[^.]+$/.exec(file.name) || [''])[0].toLowerCase();
  const types = rules?.types?.[asset.key];
  if (types && !types.includes(ext)) {
    showProblem(`This file type can't be uploaded as a ${asset.label.toLowerCase()}`, `“${file.name}” is ${ext ? `a ${ext} file` : 'a file without an extension'}. A ${asset.label.toLowerCase()} upload accepts ${types.join(', ')}.`, { hint: asset.key === 'video' ? 'Export the cut as MP4 (H.264) and upload that.' : 'Save or export the document in one of these formats, then upload it again.' });
    return;
  }
  const limit = rules?.limits?.[asset.key];
  if (limit && file.size > limit) { showProblem('File is too large', `“${file.name}” is ${fmtSize(file.size)}. A ${asset.label.toLowerCase()} upload can be at most ${fmtSize(limit)}.`); return; }
  if (!file.size) { showProblem('File is empty', `“${file.name}” has no content (0 bytes).`); return; }
  const extra = {};
  if (asset.key === 'video') {
    const d = await videoDuration(file);
    if (d) extra['X-Duration'] = String(d);
  }
  const bar = h('span');
  const prog = h('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Upload progress', 'aria-valuemin': '0', 'aria-valuemax': '100' }, bar);
  const stage = h('p', { class: 'where', role: 'status', 'aria-live': 'polite' }, `${fmtSize(file.size)}. Keep this tab open.`);
  const dlg = modal(() => h('div', { class: 'dlg' }, h('h2', {}, `Uploading ${file.name}`), stage, prog));
  dlg.addEventListener('cancel', (e) => e.preventDefault());
  const reading = asset.key === 'video' ? 'Upload complete. Reading the video length…' : `Upload complete. Splitting the ${asset.label.toLowerCase()} into ${asset.key === 'script' ? 'lines' : 'scenes'}…`;
  try {
    const v = await upload(`/api/lessons/${lesson.id}/uploads/${asset.key}`, file, { extraHeaders: extra, onProgress: (p, o) => { bar.style.width = `${Math.round(p * 100)}%`; prog.setAttribute('aria-valuenow', String(Math.round(p * 100))); if (o?.sent || p >= 1) stage.textContent = reading; } });
    dlg.close(); dlg.remove();
    const n = v.rows?.length || 0;
    if (asset.key === 'video') toast(`Video v${v.number} uploaded. Finding its scenes now; they appear under the timeline in a few seconds.`, { ms: 6000 });
    else if (v.import_report?.parseError) toast(`v${v.number} kept, but nothing could be read from it. See the import review.`, { error: true });
    else toast(`v${v.number} uploaded: ${n} ${asset.key === 'script' ? 'line' : 'scene'}${n === 1 ? '' : 's'} found. Check them, then confirm.`, { ms: 6000 });
    location.hash = `#/lesson/${lesson.id}/${asset.key}?v=${v.id}`;
  } catch (e) {
    dlg.close(); dlg.remove();
    const roleProblem = /role/.test(e.message) && /Who is reviewing/.test(e.message);
    showProblem(`Upload failed: ${file.name}`, e.message, roleProblem ? { action: { label: 'Change role', run: chooseIdentity } } : {});
  }
}
function videoDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(Number.isFinite(v.duration) ? v.duration : null); };
    v.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    v.src = url;
  });
}

// ---------- lesson review summary ----------
async function reviewSummary(lesson) {
  const data = await attempt(() => get(`/api/lessons/${lesson.id}/review`));
  const wrap = h('section', { class: 'panel', style: { borderTop: '0', borderRadius: '0 0 6px 6px' } });
  if (!data) return wrap;
  let asset = 'all'; let status = 'all';
  const tableHost = h('div');
  const shareUrl = `${location.origin}/#/lesson/${lesson.id}/review`;
  wrap.append(
    h('div', { class: 'feed-head' }, h('h2', {}, 'All feedback for this lesson'),
      h('div', { class: 'card-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => copyText(shareUrl, 'Review link') }, 'Copy review link'),
        h('a', { class: 'btn', href: `/api/lessons/${lesson.id}/export.csv` }, 'Export CSV'),
        h('a', { class: 'btn', href: `/api/lessons/${lesson.id}/export.json` }, 'Export JSON'),
        h('a', { class: 'btn', href: `/api/lessons/${lesson.id}/export.html` }, 'Export report (HTML)'))),
    h('p', { class: 'where' }, 'Anyone using this app can open the review link. Exports include author, timecode, version, status and who closed each item.'),
  );
  const filterBar = h('div', { class: 'card-actions' });
  wrap.append(filterBar, tableHost);
  function render() {
    clear(filterBar,
      h('div', { class: 'filters', role: 'group', 'aria-label': 'Asset' }, [['all', 'All assets'], ...ASSETS.map((a) => [a.key, a.label])].map(([k, l]) => h('button', { type: 'button', 'aria-pressed': String(asset === k), onclick: () => { asset = k; render(); } }, l))),
      h('div', { class: 'filters', role: 'group', 'aria-label': 'Status' }, [['all', 'Any status'], ['open', 'Open'], ['in_progress', 'In progress'], ['done', 'Done']].map(([k, l]) => h('button', { type: 'button', 'aria-pressed': String(status === k), onclick: () => { status = k; render(); } }, l))));
    const items = data.items.filter((i) => (asset === 'all' || i.asset === asset) && (status === 'all' || i.status === status));
    if (!items.length) { clear(tableHost, h('div', { class: 'empty' }, h('h3', {}, 'No feedback matches'), h('p', {}, 'Change the filters, or open an asset tab to add feedback.'))); return; }
    clear(tableHost, h('table', { class: 'summary-table' },
      h('thead', {}, h('tr', {}, ['Asset', 'Version', 'Where', 'Timecode', 'Type', 'Status', 'Author', 'Feedback', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, items.map((i) => h('tr', {},
        h('td', {}, ASSETS.find((a) => a.key === i.asset).label),
        h('td', {}, `v${i.version_number}`, i.carried.filter((c) => c.method !== 'left').map((c) => h('div', { class: 'where' }, `→ v${c.version_number} ${formatRange(c.start_s, c.end_s)}`))),
        h('td', {}, i.asset === 'storyboard' && i.scene_no != null ? `Scene ${i.scene_no}` : i.asset === 'script' && i.row_id ? `Line ${(i.row_position ?? 0) + 1}` : ''),
        h('td', { class: 'tc' }, formatRange(i.start_s, i.end_s, { precise: true })),
        h('td', {}, KIND_LABEL[i.kind]),
        h('td', {}, statusChip(i.status), i.closed_by ? h('div', { class: 'where' }, `${i.closed_by}, ${fmtDate(i.closed_at)}`) : null),
        h('td', {}, i.author, h('div', { class: 'where' }, fmtDate(i.created_at))),
        h('td', { class: 'body' }, i.body, i.replies.length ? h('div', { class: 'where' }, `${i.replies.length} repl${i.replies.length === 1 ? 'y' : 'ies'}`) : null),
        h('td', {}, h('a', { href: itemLink(lesson.id, i.asset, i.version_id, i.id).replace(location.origin + '/', '') }, 'Open')))))));
  }
  render();
  return wrap;
}

// ---------- router ----------
async function route() {
  const token = ++routeToken;
  clearInterval(pollTimer);
  view = null;
  const { parts, q } = parseHash();
  await loadCourses();
  if (token !== routeToken) return;
  let main;
  let activeLesson = null;
  if (parts[0] === 'lesson' && parts[1]) {
    activeLesson = Number(parts[1]);
    main = await lessonPage(activeLesson, parts[2], q, token);
    if (!main) return;
  } else main = overview();
  clear(app, h('div', { class: 'shell' }, renderNav(activeLesson), main));
  if (!currentUser()) setTimeout(chooseIdentity, 50);
}

window.addEventListener('hashchange', route);
renderWho();
syncUser().then(() => { renderWho(); route(); });
