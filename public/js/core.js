// DOM helpers, API client, identity and notifications.
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (['value', 'checked', 'disabled', 'selected', 'hidden', 'open', 'muted', 'indeterminate'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, kids);
  return el;
}
export function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}
export function clear(el, ...kids) { el.replaceChildren(); return append(el, kids); }

// ---------- identity ----------
const USER_KEY = 'pf.user';
export function currentUser() {
  try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch { return null; }
}
export function setUser(u) { if (u) localStorage.setItem(USER_KEY, JSON.stringify({ id: u.id, name: u.name, role: u.role })); else localStorage.removeItem(USER_KEY); }
export const ROLE_LABEL = { writer: 'Scriptwriter', production: 'Production', reviewer: 'Reviewer', admin: 'Admin' };
// The browser keeps who you are; the server's list is the truth (a role changed elsewhere, or a person removed).
export async function syncUser() {
  const u = currentUser();
  if (!u) return null;
  try {
    const people = await get('/api/people');
    const p = people.find((x) => x.id === u.id) || people.find((x) => x.name.toLowerCase() === String(u.name).toLowerCase());
    if (!p) { setUser(null); return null; }
    if (p.id !== u.id || p.role !== u.role || p.name !== u.name) setUser(p);
    return p;
  } catch { return u; }
}
// Which roles may do what (mirrors the server); admin may do everything.
export const PERM_ROLES = {
  editScript: ['writer'], decideProposal: ['writer'], importScript: ['writer'],
  uploadStoryboard: ['production', 'writer'], uploadVideo: ['production'], correctImport: ['production', 'writer'],
  carry: ['production', 'writer', 'reviewer'], manageCourse: ['production', 'writer'],
};
export const rolesFor = (action) => [...(PERM_ROLES[action] || []), 'admin'].map((r) => ROLE_LABEL[r]).join(', ').replace(/, ([^,]*)$/, ' or $1');
export function can(action) {
  const u = currentUser();
  if (!u) return false;
  if (u.role === 'admin') return true;
  return (PERM_ROLES[action] || []).includes(u.role);
}

// ---------- API ----------
function headers(extra = {}) {
  const u = currentUser();
  return { 'X-PF-Client': '1', ...(u ? { 'X-PF-User': String(u.id) } : {}), ...extra };
}
export async function api(method, url, body) {
  const res = await fetch(url, { method, headers: headers(body !== undefined ? { 'Content-Type': 'application/json' } : {}), body: body !== undefined ? JSON.stringify(body) : undefined });
  const isJson = (res.headers.get('content-type') || '').includes('json');
  const data = isJson ? await res.json() : await res.text();
  if (!res.ok) throw new Error((isJson && data.error) || (typeof data === 'string' && data) || `Request failed (${res.status})`);
  return data;
}
export const get = (url) => api('GET', url);
export const post = (url, body = {}) => api('POST', url, body);

export function upload(url, file, { onProgress, extraHeaders = {} } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    for (const [k, v] of Object.entries(headers({ 'X-File-Name': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream', ...extraHeaders }))) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { data = { error: xhr.responseText }; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || `Upload failed (server answered ${xhr.status}).`));
    };
    xhr.upload.onload = () => { if (onProgress) onProgress(1, { sent: true }); };
    xhr.onerror = () => reject(new Error('The upload stopped before the server answered. Check that the app is still running, that the file is within the size limit, and try again.'));
    xhr.onabort = () => reject(new Error('The upload was cancelled.'));
    xhr.send(file);
  });
}

// Upload rules (accepted types and size limits per kind), from the server.
let rulesCache = null;
export async function uploadRules() {
  if (!rulesCache) rulesCache = await get('/api/upload-rules').catch(() => null);
  return rulesCache;
}
export function fmtSize(n) { return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`; }

// ---------- notifications ----------
// A problem the person must read: stays until closed (toasts disappear).
export function showProblem(title, message, { hint = null, action = null } = {}) {
  return modal((close) => h('div', { class: 'dlg problem', role: 'alertdialog', 'aria-labelledby': 'problem-title', 'aria-describedby': 'problem-msg' },
    h('h2', { id: 'problem-title' }, title),
    h('p', { id: 'problem-msg', class: 'problem-msg' }, message),
    hint ? h('p', { class: 'where' }, hint) : null,
    h('div', { class: 'dlg-actions' },
      action ? h('button', { class: 'btn', type: 'button', onclick: () => { close(); action.run(); } }, action.label) : null,
      h('button', { class: 'btn primary', type: 'button', autofocus: true, onclick: () => close() }, 'OK'))));
}
let zone;
export function toast(message, { error = false, ms = 3800 } = {}) {
  if (!zone) { zone = h('div', { class: 'toast-zone', role: 'status', 'aria-live': 'polite' }); document.body.append(zone); }
  const t = h('div', { class: 'toast' + (error ? ' err' : '') }, message);
  zone.append(t);
  setTimeout(() => t.remove(), error ? ms * 2 : ms);
}
export async function attempt(fn, okMessage) {
  try {
    const r = await fn();
    if (okMessage) toast(okMessage);
    return r;
  } catch (e) {
    toast(e.message, { error: true });
    return undefined;
  }
}

export function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function speakerClass(name) {
  const n = String(name || '').toLowerCase();
  return n.startsWith('kip') ? 'spk kip' : n.startsWith('ved') ? 'spk ved' : 'spk';
}
export async function copyText(text, what = 'Link') {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied.`); }
  catch { window.prompt('Copy this link:', text); }
}
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, hidden: true });
    input.addEventListener('change', () => { resolve(input.files[0] || null); input.remove(); });
    document.body.append(input);
    input.click();
  });
}
export function modal(build) {
  const dlg = h('dialog');
  document.body.append(dlg);
  const close = (v) => { dlg.close(); dlg.remove(); return v; };
  dlg.append(build(close));
  dlg.addEventListener('cancel', () => dlg.remove());
  dlg.showModal();
  return dlg;
}
