// Feedback cards, composers, status controls and the carry-forward panel.
import { h, clear, post, get, attempt, toast, fmtDate, can, currentUser, copyText } from './core.js';
import { formatRange, formatTime, parseTime, validateRange } from './timecode.js';

export const KIND_LABEL = { comment: 'Comment', revision: 'Revision request', proposal: 'Proposed change' };
export const STATUS_LABEL = { open: 'Open', in_progress: 'In progress', done: 'Done' };

export function statusChip(status) { return h('span', { class: `chip ${status}` }, STATUS_LABEL[status] || status); }

export function itemLink(lessonId, asset, versionId, itemId) {
  return `${location.origin}/#/lesson/${lessonId}/${asset}?v=${versionId}&item=${itemId}`;
}

// ctx: { version, lessonId, asset, selectedId, onSeek, onChanged, rowLabel, onApplyProposal, appliedIds }
export function feedbackCard(item, ctx) {
  const a = item.anchor || { start_s: item.start_s, end_s: item.end_s, row_id: item.row_id };
  const card = h('article', { class: `card ${item.status}${ctx.selectedId === item.id ? ' selected' : ''}`, id: `item-${item.id}`, 'aria-label': `${KIND_LABEL[item.kind]} by ${item.author}` });
  const rangeText = a.start_s != null ? formatRange(a.start_s, a.end_s, { precise: true }) : 'No time';
  const rangeBtn = ctx.onSeek && a.start_s != null
    ? h('button', { class: 'range', type: 'button', title: 'Play from this point', onclick: () => ctx.onSeek(item) }, rangeText)
    : h('span', { class: 'range static' }, rangeText);
  card.append(h('div', { class: 'card-top' },
    rangeBtn,
    h('span', { class: 'author' }, item.author),
    h('span', { class: `chip kind ${item.kind}` }, KIND_LABEL[item.kind]),
    statusChip(item.status),
    a.carried ? h('span', { class: 'chip carried', title: `Original range in v${a.origin_number}: ${formatRange(item.start_s, item.end_s, { precise: true })}` }, `from v${a.origin_number}`) : null,
    h('time', { datetime: item.created_at }, fmtDate(item.created_at)),
  ));
  const where = ctx.rowLabel && a.row_id ? ctx.rowLabel(a.row_id) : '';
  if (where) card.append(h('div', { class: 'where' }, where));
  if (a.carried) card.append(h('div', { class: 'where' }, `Originally v${a.origin_number} at ${formatRange(item.start_s, item.end_s, { precise: true })}; ${a.method === 'moved' ? 'moved' : 'kept'} by ${a.by}`));
  card.append(h('p', { class: 'body' }, item.body));
  if (item.proposal) card.append(proposalView(item, ctx));
  if (item.status === 'done' && item.closed_by) {
    card.append(h('div', { class: 'closed' }, `${item.resolution ? `${item.resolution[0].toUpperCase()}${item.resolution.slice(1)}` : 'Done'} by ${item.closed_by}, ${fmtDate(item.closed_at)}`));
  }
  const replies = h('ul', { class: 'replies' }, (item.replies || []).map((r) => h('li', {}, h('b', {}, r.author), r.body, ' ', h('time', { class: 'where' }, fmtDate(r.created_at)))));
  if (!(item.replies || []).length) replies.hidden = true;
  const replyForm = h('form', { class: 'reply-form', hidden: true });
  const replyInput = h('input', { type: 'text', 'aria-label': 'Reply', placeholder: 'Write a reply', maxlength: 5000 });
  replyForm.append(replyInput, h('button', { class: 'btn small primary', type: 'submit' }, 'Reply'));
  replyForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = replyInput.value.trim();
    if (!body) return;
    const ok = await attempt(() => post(`/api/items/${item.id}/replies`, { body }), 'Reply added.');
    if (ok) ctx.onChanged?.();
  });
  const history = h('ol', { class: 'history', hidden: true });
  const seg = statusControl(item, ctx);
  card.append(h('div', { class: 'card-actions' },
    seg,
    h('button', { class: 'btn small ghost', type: 'button', onclick: () => { replyForm.hidden = !replyForm.hidden; if (!replyForm.hidden) replyInput.focus(); } }, `Reply${item.replies?.length ? ` (${item.replies.length})` : ''}`),
    h('button', { class: 'btn small ghost', type: 'button', onclick: () => copyText(itemLink(ctx.lessonId, ctx.asset, ctx.version.id, item.id)) }, 'Copy link'),
    h('button', { class: 'btn small ghost', type: 'button', onclick: async () => {
      if (!history.hidden) { history.hidden = true; return; }
      const events = await attempt(() => get(`/api/items/${item.id}/history`));
      if (!events) return;
      clear(history, events.map((ev) => h('li', {}, `${fmtDate(ev.at)} · ${ev.actor} · ${describeEvent(ev)}`)));
      history.hidden = false;
    } }, 'History'),
  ), replies, replyForm, history);
  return card;
}

function describeEvent(ev) {
  const d = ev.detail || {};
  switch (ev.action) {
    case 'item.created': return 'created';
    case 'item.imported': return 'imported from the uploaded file';
    case 'item.replied': return 'replied';
    case 'item.status': return `${STATUS_LABEL[d.from] || d.from} → ${STATUS_LABEL[d.to] || d.to}${d.resolution ? ` (${d.resolution})` : ''}`;
    case 'item.reopened': return `reopened: ${STATUS_LABEL[d.from]} → ${STATUS_LABEL[d.to]}`;
    case 'item.carried': return `carried to v${d.to_version} at ${formatRange(d.start_s, d.end_s, { precise: true })}`;
    case 'item.left_on_old_version': return `left on its old version when v${d.to_version} arrived`;
    default: return ev.action;
  }
}

function statusControl(item, ctx) {
  const wrap = h('div', { class: 'status-seg', role: 'group', 'aria-label': 'Status' });
  for (const s of ['open', 'in_progress', 'done']) {
    const isProposalClose = item.kind === 'proposal' && s === 'done';
    wrap.append(h('button', {
      type: 'button', class: s, 'aria-pressed': String(item.status === s),
      disabled: isProposalClose && (item.status === 'done' || !can('decideProposal')),
      title: isProposalClose ? 'The scriptwriter accepts or rejects proposed changes' : `Mark ${STATUS_LABEL[s].toLowerCase()}`,
      onclick: async () => {
        if (item.status === s) return;
        if (!currentUser()) { toast('Choose who you are first.', { error: true }); return; }
        const body = { status: s, version_id: ctx.version.id };
        if (isProposalClose) body.resolution = 'rejected';
        const ok = await attempt(() => post(`/api/items/${item.id}/status`, body), s === 'done' ? (isProposalClose ? 'Proposal rejected.' : 'Marked done.') : item.status === 'done' ? 'Reopened.' : 'Status updated.');
        if (ok) ctx.onChanged?.();
      },
    }, isProposalClose ? 'Reject' : STATUS_LABEL[s]));
  }
  return wrap;
}

function proposalView(item, ctx) {
  const p = item.proposal;
  const b = p.before || {};
  const box = h('div', { class: 'proposal' });
  if ('speaker' in p) box.append(h('div', {}, 'Speaker: ', h('span', { class: 'was' }, b.speaker || '—'), ' → ', h('b', {}, p.speaker || '—')));
  if ('start_s' in p || 'end_s' in p) box.append(h('div', {}, 'Time: ', h('span', { class: 'was' }, formatRange(b.start_s, b.end_s, { precise: true })), ' → ', h('b', {}, formatRange(p.start_s ?? b.start_s, p.end_s ?? b.end_s, { precise: true }))));
  if ('body' in p) box.append(h('div', { class: 'was' }, b.body || ''), h('div', { class: 'now' }, p.body));
  if (item.status !== 'done' && can('decideProposal') && ctx.onApplyProposal) {
    const applied = ctx.appliedIds?.has(item.id);
    box.append(h('div', { class: 'card-actions' },
      h('button', { class: 'btn small primary', type: 'button', disabled: applied, onclick: () => ctx.onApplyProposal(item) }, applied ? 'Applied to your draft' : 'Apply to my draft'),
      h('span', { class: 'where' }, 'Accepted when you save the new script version.')));
  }
  return box;
}

// Generic composer for script rows and storyboard scenes.
// opts: { version, rowId, start, end, kinds, allowRange, duration, onCreated, proposalFor }
export function composer(opts) {
  const form = h('form', { class: 'composer', 'aria-label': 'Add feedback' });
  const kinds = opts.kinds || ['comment', 'revision'];
  const name = `kind-${Math.random().toString(36).slice(2)}`;
  const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Feedback type' }, kinds.map((k, i) => h('label', {}, h('input', { type: 'radio', name, value: k, checked: i === 0 }), KIND_LABEL[k])));
  const startIn = h('input', { class: 'timein', type: 'text', value: opts.start != null ? formatTime(opts.start, { precise: true }) : '', 'aria-label': 'Start time', placeholder: 'm:ss' });
  const endIn = h('input', { class: 'timein', type: 'text', value: opts.end != null ? formatTime(opts.end, { precise: true }) : '', 'aria-label': 'End time', placeholder: 'm:ss' });
  const body = h('textarea', { rows: 3, maxlength: 5000, placeholder: 'What should change, and why?', 'aria-label': 'Feedback' });
  const err = h('p', { class: 'error-text', role: 'alert' });
  const propBox = h('div', { hidden: true, class: 'row' });
  let propSpeaker; let propBody; let propStart; let propEnd;
  if (opts.proposalFor) {
    const r = opts.proposalFor;
    propSpeaker = h('input', { type: 'text', value: r.speaker || '', 'aria-label': 'Proposed speaker' });
    propStart = h('input', { class: 'timein', type: 'text', value: formatTime(r.start_s, { precise: true }), 'aria-label': 'Proposed start' });
    propEnd = h('input', { class: 'timein', type: 'text', value: formatTime(r.end_s, { precise: true }), 'aria-label': 'Proposed end' });
    propBody = h('textarea', { rows: 3, 'aria-label': 'Proposed wording' });
    propBody.value = r.body || '';
    propBox.append(
      h('label', { class: 'field' }, 'Speaker', propSpeaker),
      h('label', { class: 'field' }, 'Start', propStart),
      h('label', { class: 'field' }, 'End', propEnd),
      h('label', { class: 'field', style: { flexBasis: '100%' } }, 'Proposed wording', propBody),
    );
  }
  seg.addEventListener('change', () => {
    const k = form.querySelector(`input[name="${name}"]:checked`).value;
    propBox.hidden = k !== 'proposal';
    body.placeholder = k === 'proposal' ? 'Why this change? (optional)' : 'What should change, and why?';
  });
  form.append(
    h('div', { class: 'row' }, seg),
    opts.allowRange ? h('div', { class: 'row' }, h('label', { class: 'field' }, 'Start', startIn), h('label', { class: 'field' }, 'End (optional)', endIn), h('span', { class: 'sel-summary' }, 'Defaults to the whole range. Clear End for a single time.')) : null,
    propBox, body, err,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, 'Add feedback')),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    if (!currentUser()) { err.textContent = 'Choose who you are first (top right).'; return; }
    const kind = form.querySelector(`input[name="${name}"]:checked`).value;
    const payload = { kind, body: body.value.trim(), row_id: opts.rowId || null };
    if (opts.allowRange) {
      const s = parseTime(startIn.value); const en = endIn.value.trim() ? parseTime(endIn.value) : { value: null };
      if (s.value === null) { err.textContent = 'Enter a start time like 1:05 or 1:05.5.'; return; }
      if (endIn.value.trim() && en.value === null) { err.textContent = 'End time is not readable. Use m:ss.'; return; }
      const v = validateRange(s.value, en.value, opts.duration);
      if (v) { err.textContent = v; return; }
      payload.start_s = s.value; payload.end_s = en.value;
    }
    if (kind === 'proposal') {
      const ps = parseTime(propStart.value); const pe = parseTime(propEnd.value);
      if (ps.value === null || pe.value === null) { err.textContent = 'Proposed times must be readable (m:ss).'; return; }
      payload.proposal = { speaker: propSpeaker.value.trim(), body: propBody.value.trim(), start_s: ps.value, end_s: pe.value };
    } else if (!payload.body) { err.textContent = 'Write your feedback first.'; return; }
    const created = await attempt(() => post(`/api/versions/${opts.version.id}/items`, payload), `${KIND_LABEL[kind]} added.`);
    if (created) { body.value = ''; opts.onCreated?.(created); }
  });
  return form;
}

// Carry-forward panel for unresolved items from older versions.
// opts: { version, onChanged, playerTime: () => number|null, describeRow }
export function carryPanel(version, opts) {
  if (!version.pending?.length) return null;
  const box = h('section', { class: 'carry', 'aria-label': 'Unresolved feedback from earlier versions' });
  const unchanged = version.pending.filter((p) => p.suggestion.method === 'same' && !p.suggestion.unmatched && !p.suggestion.invalid && !p.suggestion.review);
  box.append(
    h('h3', {}, `${version.pending.length} unresolved item${version.pending.length === 1 ? '' : 's'} from earlier versions`),
    h('p', {}, `Decide where each one belongs in v${version.number}. Originals stay anchored to their own version and time.`),
    unchanged.length && can('carry') ? h('button', { class: 'btn', type: 'button', onclick: async () => {
      for (const p of unchanged) {
        const ok = await attempt(() => post(`/api/items/${p.item.id}/anchors`, { version_id: version.id, method: 'same', start_s: p.suggestion.start_s, end_s: p.suggestion.end_s, row_id: p.suggestion.row_id }));
        if (!ok) break;
      }
      toast(`Kept ${unchanged.length} item(s) at unchanged times.`);
      opts.onChanged?.();
    } }, `Keep ${unchanged.length} with unchanged timing`) : null,
  );
  for (const p of version.pending) {
    const it = p.item;
    const s = p.suggestion;
    const startIn = h('input', { class: 'timein', type: 'text', value: s.start_s != null ? formatTime(s.start_s, { precise: true }) : '', 'aria-label': 'New start' });
    const endIn = h('input', { class: 'timein', type: 'text', value: s.end_s != null ? formatTime(s.end_s, { precise: true }) : '', 'aria-label': 'New end' });
    const err = h('span', { class: 'error-text', role: 'alert' }, s.invalid || '');
    const send = async (method, start, end, rowId) => {
      const ok = await attempt(() => post(`/api/items/${it.id}/anchors`, { version_id: version.id, method, start_s: start, end_s: end, row_id: rowId }),
        method === 'left' ? `Left on v${p.from.number}.` : `Carried to v${version.number}.`);
      if (ok) opts.onChanged?.();
    };
    const fromRow = p.from.row ? (opts.describeRow ? opts.describeRow(p.from.row) : '') : '';
    box.append(h('div', { class: 'carry-item' },
      h('div', {}, h('b', {}, it.author), ' · ', KIND_LABEL[it.kind], ' · ', statusChip(it.status)),
      h('div', { class: 'body' }, it.body),
      h('div', { class: 'from' }, `In v${p.from.number} at ${formatRange(p.from.start_s, p.from.end_s, { precise: true })}${fromRow ? ` · ${fromRow}` : ''}`),
      h('div', { class: 'sugg' }, s.note),
      can('carry') ? h('div', { class: 'acts' },
        s.start_s != null && !s.invalid && !s.unmatched ? h('button', { class: 'btn small primary', type: 'button', onclick: () => send(s.method, s.start_s, s.end_s, s.row_id) }, `Keep at ${formatRange(s.start_s, s.end_s, { precise: true })}`) : null,
        h('label', { class: 'field' }, 'Start', startIn),
        h('label', { class: 'field' }, 'End', endIn),
        opts.playerTime ? h('button', { class: 'btn small', type: 'button', title: 'Use the player position as the start', onclick: () => { const t = opts.playerTime(); if (t != null) startIn.value = formatTime(t, { precise: true }); } }, 'Start = playhead') : null,
        h('button', { class: 'btn small', type: 'button', onclick: () => {
          const a = parseTime(startIn.value); const b = endIn.value.trim() ? parseTime(endIn.value) : { value: null };
          if (a.value === null) { err.textContent = 'Enter a start time.'; return; }
          const v = validateRange(a.value, b.value, version.duration);
          if (v) { err.textContent = v; return; }
          send('moved', a.value, b.value, s.row_id);
        } }, 'Move to this time'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: () => send('left', null, null, null) }, `Leave on v${p.from.number}`),
        err,
      ) : h('p', { class: 'where' }, 'Only signed-in team members can carry feedback forward.'),
    ));
  }
  return box;
}
