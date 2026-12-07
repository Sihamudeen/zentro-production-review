// Minimal, tolerant HTML parser for importing known storyboard/script layouts.
// It builds a small element tree; it never executes anything from the input.

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title']);
// Elements that implicitly close an open element of the same kind.
const AUTO_CLOSE = { li: ['li'], p: ['p'], tr: ['tr'], td: ['td', 'th'], th: ['td', 'th'], option: ['option'] };

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', middot: '·', bull: '•', rarr: '→',
  larr: '←', times: '×', ne: '≠', check: '✓', copy: '©', reg: '®', trade: '™', deg: '°',
};

export function decodeEntities(s) {
  if (!s || s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ent) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const v = NAMED[ent.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function parseAttrs(src) {
  const attrs = {};
  const re = /([^\s"'=<>`\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(src))) {
    const v = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[m[1].toLowerCase()] = decodeEntities(v);
  }
  return attrs;
}

export function parseHTML(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  let cur = root;
  let i = 0;
  const n = html.length;
  const pushText = (t) => { if (t) cur.children.push({ text: decodeEntities(t), parent: cur }); };
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { pushText(html.slice(i)); break; }
    if (lt > i) pushText(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt);
      const name = html.slice(lt + 2, end < 0 ? n : end).trim().toLowerCase();
      i = end < 0 ? n : end + 1;
      // pop to matching element if it is open
      let node = cur;
      while (node && node.tag !== name) node = node.parent;
      if (node && node.parent) cur = node.parent;
      continue;
    }
    const m = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (!m) { pushText('<'); i = lt + 1; continue; }
    // find tag end, respecting quoted attributes
    let j = lt + m[0].length;
    let q = null;
    for (; j < n; j++) {
      const c = html[j];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === '>') break;
    }
    const name = m[1].toLowerCase();
    let attrSrc = html.slice(lt + m[0].length, j);
    const selfClosing = attrSrc.endsWith('/');
    if (selfClosing) attrSrc = attrSrc.slice(0, -1);
    i = j + 1;
    const auto = AUTO_CLOSE[name];
    if (auto) {
      // close an open sibling of the same type within the nearest list/table container
      let node = cur;
      while (node && node.tag !== '#root' && !['ul', 'ol', 'table', 'tbody', 'thead', 'tr', 'select', 'div', 'section', 'article'].includes(node.tag)) {
        if (auto.includes(node.tag)) { cur = node.parent; break; }
        node = node.parent;
      }
    }
    const el = { tag: name, attrs: parseAttrs(attrSrc), children: [], parent: cur };
    cur.children.push(el);
    if (VOID.has(name) || selfClosing) continue;
    if (RAW.has(name)) {
      const close = html.toLowerCase().indexOf('</' + name, i);
      const end = close < 0 ? n : close;
      el.children.push({ text: name === 'title' || name === 'textarea' ? decodeEntities(html.slice(i, end)) : html.slice(i, end), parent: el });
      const gt = close < 0 ? n : html.indexOf('>', close);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    cur = el;
  }
  return root;
}

export const hasClass = (el, c) => !!el.tag && (' ' + (el.attrs.class || '') + ' ').includes(' ' + c + ' ');

// Selector support: "tag", ".class", "tag.class", "#id", "[attr]", "tag[attr]" and combinations; descendant only.
function compile(sel) {
  const m = /^([a-z0-9]+)?((?:[.#][\w-]+)*)((?:\[[\w-]+(?:="[^"]*")?\])*)$/i.exec(sel.trim());
  if (!m) throw new Error('Unsupported selector ' + sel);
  const tag = m[1] && m[1].toLowerCase();
  const parts = (m[2].match(/[.#][\w-]+/g) || []);
  const attrs = (m[3].match(/\[[\w-]+(?:="[^"]*")?\]/g) || []).map((a) => {
    const mm = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(a);
    return [mm[1].toLowerCase(), mm[2]];
  });
  return (el) => {
    if (!el.tag || el.tag === '#root') return false;
    if (tag && el.tag !== tag) return false;
    for (const p of parts) {
      if (p[0] === '.' && !hasClass(el, p.slice(1))) return false;
      if (p[0] === '#' && el.attrs.id !== p.slice(1)) return false;
    }
    for (const [k, v] of attrs) {
      if (!(k in el.attrs)) return false;
      if (v !== undefined && el.attrs[k] !== v) return false;
    }
    return true;
  };
}

export function walk(node, fn) {
  for (const c of node.children || []) {
    const r = fn(c);
    if (r === false) return false;
    if (r !== 'skip' && c.children && walk(c, fn) === false) return false;
  }
  return true;
}

export function qsa(node, sel) {
  const chain = sel.trim().split(/\s+/).map(compile);
  let set = [node];
  for (const test of chain) {
    const next = [];
    const seen = new Set();
    for (const base of set) {
      walk(base, (c) => { if (test(c) && !seen.has(c)) { seen.add(c); next.push(c); } });
    }
    set = next;
  }
  return set;
}

export const rawText = (el) => (el && el.children && el.children[0] && el.children[0].text) || '';

export const qs = (node, sel) => qsa(node, sel)[0] || null;

const BLOCK = new Set(['p', 'div', 'li', 'br', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'ul', 'ol', 'figure', 'figcaption', 'table']);

export function text(node, { blocks = false } = {}) {
  if (!node) return '';
  if (node.text !== undefined) return node.text;
  if (node.tag === 'script' || node.tag === 'style' || node.tag === 'svg') return '';
  let out = '';
  for (const c of node.children) {
    const t = text(c, { blocks });
    if (blocks && c.tag && BLOCK.has(c.tag)) out += '\n' + t + '\n';
    else if (blocks && (c.tag === 'span' || c.tag === 'td' || c.tag === 'th')) out += t + ' ';
    else out += t;
  }
  return out;
}

export function cleanText(node, opts) {
  const raw = typeof node === 'string' ? node : text(node, opts);
  return raw.replace(/ /g, ' ').replace(/[ \t\r\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n').trim();
}

export function nextSibling(el, tag) {
  const sibs = el.parent.children;
  let k = sibs.indexOf(el) + 1;
  for (; k < sibs.length; k++) {
    const s = sibs[k];
    if (s.tag && (!tag || s.tag === tag)) return s;
    if (s.tag) return null;
  }
  return null;
}
