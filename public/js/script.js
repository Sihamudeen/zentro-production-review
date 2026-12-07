// Script: read view with row-anchored feedback and proposals; writer's editor that saves new versions.
import { h, clear, post, attempt, can, speakerClass, toast } from './core.js';
import { formatTime, formatRange, parseTime } from './timecode.js';
import { feedbackCard, composer, carryPanel } from './items.js';

const draftKey = (lessonId) => `pf.scriptDraft.${lessonId}`;

export function scriptView(ctx) {
  let version = ctx.version;
  let selected = null;
  let editing = false;
  let draft = null; // { base_version_id, rows, accepted: [] }
  const root = h('div');
  const carryHost = h('div');
  const toolbar = h('div', { class: 'card-actions' });
  const tableHost = h('div');
  const side = h('aside', { class: 'side', 'aria-label': 'Script feedback' });
  root.append(carryHost, toolbar, h('div', { class: 'script-grid' }, tableHost, side));

  const isLatest = () => version.siblings[0]?.id === version.id;
  const lineNo = (rowId) => { const k = version.rows.findIndex((r) => r.id === rowId); return k < 0 ? null : k + 1; };
  const rowLabel = (rowId) => { const r = version.rows.find((x) => x.id === rowId); const n = lineNo(rowId); return r ? `Line ${n}${r.speaker ? ` · ${r.speaker}` : ''}: “${(r.body || '').slice(0, 70)}${(r.body || '').length > 70 ? '…' : ''}”` : ''; };
  const itemsFor = (row) => version.items.filter((it) => it.anchor.row_id === row.id);

  function loadDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(draftKey(ctx.lesson.id)) || 'null');
      if (d && d.base_version_id === version.id) return d;
    } catch { /* ignore */ }
    return { base_version_id: version.id, rows: version.rows.map((r) => ({ row_key: r.row_key, row_type: r.row_type, section: r.section, scene_no: r.scene_no, speaker: r.speaker || '', body: r.body || '', start_s: r.start_s, end_s: r.end_s, timing_source: r.timing_source || null })), accepted: [] };
  }
  const saveDraft = () => localStorage.setItem(draftKey(ctx.lesson.id), JSON.stringify(draft));

  function renderToolbar() {
    clear(toolbar);
    if (editing) {
      const note = h('input', { type: 'text', placeholder: 'What changed in this version?', 'aria-label': 'Version note', style: { minWidth: '260px', flex: '1' } });
      toolbar.append(
        h('span', { class: 'chip open' }, `Editing a draft based on v${version.number}`),
        note,
        h('button', { class: 'btn primary', type: 'button', onclick: async () => {
          const bad = draft.rows.findIndex((r) => r.row_type !== 'section' && (r.start_s == null || r.end_s == null || r.end_s <= r.start_s));
          if (bad >= 0 && !confirm(`Line ${bad + 1} has a missing or reversed time. Save anyway? It will be flagged.`)) return;
          const v = await attempt(() => post(`/api/lessons/${ctx.lesson.id}/script-versions`, { base_version_id: version.id, rows: draft.rows, note: note.value, accepted_proposal_ids: draft.accepted }));
          if (!v) return;
          localStorage.removeItem(draftKey(ctx.lesson.id));
          editing = false; draft = null;
          toast(`Saved as v${v.number}. Earlier versions and their comments are unchanged.`);
          ctx.onReplaced(v);
        } }, `Save as v${(version.siblings[0]?.number || version.number) + 1}`),
        h('button', { class: 'btn', type: 'button', onclick: () => {
          if (!confirm('Discard your draft changes?')) return;
          localStorage.removeItem(draftKey(ctx.lesson.id));
          editing = false; draft = null; render();
        } }, 'Discard draft'),
      );
    } else if (can('editScript')) {
      toolbar.append(isLatest()
        ? h('button', { class: 'btn primary', type: 'button', onclick: () => { draft = loadDraft(); editing = true; render(); } }, localStorage.getItem(draftKey(ctx.lesson.id)) ? 'Continue editing draft' : 'Edit script')
        : h('span', { class: 'where' }, `You are viewing v${version.number}. Open the latest version to edit.`));
    } else {
      toolbar.append(h('span', { class: 'where' }, 'Select a line to comment, request a revision, or propose new wording. The scriptwriter decides on proposals.'));
    }
  }

  function renderTable() {
    const rows = editing ? draft.rows : version.rows;
    const table = h('table', { class: `script-table${editing ? ' editing' : ''}` });
    table.append(h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Time'), h('th', {}, 'Speaker'), h('th', {}, 'Exact wording'), editing ? h('th', {}, '') : h('th', {}, 'Notes'))));
    const tb = h('tbody');
    let section = null;
    rows.forEach((r, k) => {
      if (r.section && r.section !== section) { section = r.section; tb.append(h('tr', { class: 'sec' }, h('td', { colspan: 5 }, r.section))); }
      if (editing) tb.append(editRow(r, k));
      else {
        const its = itemsFor(r);
        const open = its.filter((i) => i.status !== 'done').length;
        const badTime = r.issues?.some((i) => i.level === 'error');
        const tr = h('tr', { class: `line ${r.row_type === 'pause' ? 'pause' : ''}${badTime ? ' bad' : ''}`, tabindex: '0', 'aria-selected': String(selected?.id === r.id), id: `row-${r.id}` },
          h('td', { class: 'tc' }, String(k + 1)),
          h('td', { class: 'tc' }, formatRange(r.start_s, r.end_s, { precise: 'auto' }), r.timing_source === 'estimated' ? h('span', { class: 'chip timing estimated', title: 'No time in the file; estimated from the word count (about 150 words a minute).' }, 'Est.') : null),
          h('td', {}, r.row_type === 'pause' ? h('span', { class: 'where' }, 'Pause') : h('span', { class: speakerClass(r.speaker) }, r.speaker || '—')),
          h('td', { class: 'words' }, r.body || ''),
          h('td', { class: 'cnt' }, its.length ? h('span', { class: `chip ${open ? 'open' : 'done'}` }, open ? `${open} open` : `${its.length} done`) : ''));
        const pick = () => { selected = r; renderTable(); renderSide(); history.replaceState(null, '', `#/lesson/${ctx.lesson.id}/script?v=${version.id}&row=${r.id}`); };
        tr.addEventListener('click', pick);
        tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
        tb.append(tr);
      }
    });
    table.append(tb);
    clear(tableHost, table);
  }

  function editRow(r, k) {
    const changedFrom = version.rows.find((x) => x.row_key === r.row_key);
    const changed = !changedFrom || changedFrom.body !== r.body || (changedFrom.speaker || '') !== r.speaker || changedFrom.start_s !== r.start_s || changedFrom.end_s !== r.end_s;
    const time = (field) => {
      const inp = h('input', { type: 'text', class: 'timein', value: r[field] != null ? formatTime(r[field], { precise: true }) : '', 'aria-label': `${field === 'start_s' ? 'Start' : 'End'} of line ${k + 1}` });
      inp.addEventListener('change', () => {
        const t = inp.value.trim() ? parseTime(inp.value) : { value: null };
        if (inp.value.trim() && t.value === null) { toast('Use m:ss or m:ss.s.', { error: true }); inp.value = r[field] != null ? formatTime(r[field], { precise: true }) : ''; return; }
        r[field] = t.value; r.timing_source = null; saveDraft(); markRow();
      });
      return inp;
    };
    const spk = h('input', { type: 'text', value: r.speaker || '', 'aria-label': `Speaker of line ${k + 1}` });
    spk.addEventListener('input', () => { r.speaker = spk.value; saveDraft(); markRow(); });
    const words = h('textarea', { rows: 2, 'aria-label': `Wording of line ${k + 1}` });
    words.value = r.body || '';
    words.addEventListener('input', () => { r.body = words.value; saveDraft(); markRow(); });
    const tr = h('tr', { class: changed ? 'changed' : '' },
      h('td', { class: 'tc' }, String(k + 1)),
      h('td', {}, h('div', { class: 'rowtools' }, time('start_s'), time('end_s'))),
      h('td', {}, spk),
      h('td', {}, words),
      h('td', {}, h('div', { class: 'rowtools' },
        h('button', { class: 'btn small ghost', type: 'button', title: 'Move up', 'aria-label': `Move line ${k + 1} up`, disabled: k === 0, onclick: () => { [draft.rows[k - 1], draft.rows[k]] = [draft.rows[k], draft.rows[k - 1]]; saveDraft(); renderTable(); } }, '↑'),
        h('button', { class: 'btn small ghost', type: 'button', title: 'Move down', 'aria-label': `Move line ${k + 1} down`, disabled: k === draft.rows.length - 1, onclick: () => { [draft.rows[k + 1], draft.rows[k]] = [draft.rows[k], draft.rows[k + 1]]; saveDraft(); renderTable(); } }, '↓'),
        h('button', { class: 'btn small ghost', type: 'button', title: 'Insert a line below', 'aria-label': `Insert a line after line ${k + 1}`, onclick: () => { draft.rows.splice(k + 1, 0, { row_type: 'line', section: r.section, scene_no: r.scene_no, speaker: '', body: '', start_s: r.end_s, end_s: null }); saveDraft(); renderTable(); } }, '+'),
        h('button', { class: 'btn small ghost', type: 'button', title: 'Delete line', 'aria-label': `Delete line ${k + 1}`, onclick: () => { if (confirm(`Delete line ${k + 1}?`)) { draft.rows.splice(k, 1); saveDraft(); renderTable(); } } }, '×'))));
    function markRow() {
      const c = !changedFrom || changedFrom.body !== r.body || (changedFrom.speaker || '') !== r.speaker || changedFrom.start_s !== r.start_s || changedFrom.end_s !== r.end_s;
      tr.classList.toggle('changed', c);
    }
    return tr;
  }

  function applyProposal(item) {
    if (!editing) { draft = loadDraft(); editing = true; }
    const original = version.rows.find((r) => r.id === item.anchor.row_id) || version.rows.find((r) => r.id === item.row_id);
    const target = original ? draft.rows.find((r) => r.row_key === original.row_key) : null;
    if (!target) { toast('The line for this proposal is no longer in your draft.', { error: true }); return; }
    const p = item.proposal;
    if ('speaker' in p) target.speaker = p.speaker;
    if ('body' in p) target.body = p.body;
    if ('start_s' in p) target.start_s = p.start_s;
    if ('end_s' in p) target.end_s = p.end_s;
    if (!draft.accepted.includes(item.id)) draft.accepted.push(item.id);
    saveDraft();
    toast('Applied to your draft. It is accepted when you save the new version.');
    render();
  }

  function renderSide() {
    const lessonId = ctx.lesson.id;
    const cardCtx = { version, lessonId, asset: 'script', selectedId: ctx.selectedItemId, onChanged: () => refresh(), rowLabel, onApplyProposal: isLatest() ? applyProposal : null, appliedIds: new Set(draft?.accepted || []), onSeek: (it) => focusRow(it.anchor.row_id) };
    const parts = [];
    const proposals = version.items.filter((i) => i.kind === 'proposal' && i.status !== 'done');
    if (editing) {
      parts.push(h('h2', {}, `Open proposals (${proposals.length})`), proposals.length ? h('div', { class: 'feed' }, proposals.map((it) => feedbackCard(it, cardCtx))) : h('p', { class: 'where' }, 'No open proposals.'));
    } else if (selected) {
      const its = itemsFor(selected);
      parts.push(
        h('div', { class: 'feed-head' }, h('h2', {}, `Line ${lineNo(selected.id)}`), h('button', { class: 'btn small ghost', type: 'button', onclick: () => { selected = null; renderTable(); renderSide(); } }, 'Show all feedback')),
        h('p', { class: 'where' }, `${formatRange(selected.start_s, selected.end_s, { precise: true })} · ${selected.speaker || 'No speaker'}`),
        h('div', { class: 'feed' }, its.length ? its.map((it) => feedbackCard(it, cardCtx)) : h('p', { class: 'where' }, 'No feedback on this line yet.')),
        h('h3', {}, 'Add feedback'),
        version.state === 'ready' ? composer({ version, rowId: selected.id, kinds: ['comment', 'revision', 'proposal'], proposalFor: selected, onCreated: () => refresh() }) : null,
      );
    } else {
      const all = version.items;
      parts.push(h('h2', {}, `Feedback on v${version.number} (${all.length})`),
        h('div', { class: 'feed' }, all.length ? all.map((it) => feedbackCard(it, cardCtx)) : h('div', { class: 'empty' }, h('h3', {}, 'No feedback yet'), h('p', {}, 'Select a line to comment on it, request a revision, or propose new wording.'))));
    }
    clear(side, parts);
  }

  function focusRow(rowId) {
    const r = version.rows.find((x) => x.id === rowId);
    if (!r) return;
    selected = r; renderTable(); renderSide();
    document.getElementById(`row-${r.id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  function render() {
    clear(carryHost, editing ? null : carryPanel(version, { onChanged: refresh, describeRow: (row) => `${row.speaker || ''}: “${(row.body || '').slice(0, 60)}”` }));
    renderToolbar(); renderTable(); renderSide();
  }
  async function refresh() {
    const v = await ctx.reload();
    if (v) update(v);
  }
  function update(v) {
    version = v;
    if (selected) selected = version.rows.find((r) => r.id === selected.id) || null;
    if (!editing) render(); else renderSide();
  }

  if (ctx.selectedItemId) {
    const it = version.items.find((x) => x.id === ctx.selectedItemId);
    if (it) selected = version.rows.find((r) => r.id === it.anchor.row_id) || null;
  } else if (ctx.row) selected = version.rows.find((r) => String(r.id) === String(ctx.row)) || null;
  render();
  if (selected) setTimeout(() => {
    document.getElementById(`row-${selected.id}`)?.scrollIntoView({ block: 'center' });
    if (ctx.selectedItemId) document.getElementById(`item-${ctx.selectedItemId}`)?.classList.add('flash');
  }, 50);
  return { el: root, update, isBusy: () => editing || !!document.activeElement?.closest?.('.composer, .reply-form') || [...side.querySelectorAll('textarea')].some((t) => t.value.trim()) };
}
