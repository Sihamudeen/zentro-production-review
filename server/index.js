// Pocketfolio Academy production review system: local HTTP server (no external dependencies).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createService, HttpError } from './service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.json': 'application/json',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.zip': 'application/zip', '.txt': 'text/plain; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.md': 'text/markdown; charset=utf-8', '.markdown': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf', '.srt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt; charset=utf-8', '.text': 'text/plain; charset=utf-8',
};
// Shared with the browser (GET /api/upload-rules) so it can check a file before sending it.
export const UPLOAD_LIMITS = { video: 4 * 1024 ** 3, storyboard: 300 * 1024 ** 2, script: 100 * 1024 ** 2, images: 1024 ** 3 };
export const UPLOAD_EXT = {
  video: ['.mp4', '.m4v', '.mov', '.webm'],
  storyboard: ['.html', '.htm', '.docx', '.md', '.markdown', '.pdf', '.txt', '.xlsx'],
  script: ['.docx', '.md', '.markdown', '.txt', '.pdf', '.html', '.htm', '.xlsx', '.srt', '.vtt'],
  images: ['.zip'],
};
const KIND_NAME = { video: 'video', storyboard: 'storyboard', script: 'script', images: 'frame archive' };
const sizeLabel = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(n % 1024 ** 3 ? 1 : 0)} GB` : `${Math.round(n / 1024 ** 2)} MB`);

const APP_CSP = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";
// Original uploaded HTML runs isolated: no same-origin access, no network, scripts only inside the sandbox.
const ORIGINAL_CSP = "sandbox allow-scripts allow-popups allow-downloads; default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:";

export function createServer({ dataDir, port }) {
  const db = openDb(dataDir);
  const svc = createService({ db, dataDir });
  const tmpDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, ...(process.env.PF_ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean)]);

  function send(res, status, body, headers = {}) {
    const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
    const payload = isObj ? JSON.stringify(body) : body;
    res.writeHead(status, {
      'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...headers,
    });
    res.end(payload);
  }

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 4 * 1024 * 1024) throw new HttpError(413, 'Request body is too large.');
      chunks.push(c);
    }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new HttpError(400, 'Request body is not valid JSON.'); }
  }

  // Stream a raw upload body to a temp file while hashing it.
  function receiveUpload(req, kind) {
    const limit = UPLOAD_LIMITS[kind];
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) return Promise.reject(new HttpError(413, `This file is ${sizeLabel(declared)}; a ${KIND_NAME[kind]} upload can be at most ${sizeLabel(limit)}.`));
    const tempPath = path.join(tmpDir, crypto.randomUUID());
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(tempPath, { mode: 0o600 });
    let size = 0;
    return new Promise((resolve, reject) => {
      let failed = false;
      const fail = (e) => { if (failed) return; failed = true; out.destroy(); fs.rm(tempPath, { force: true }, () => {}); reject(e); };
      req.on('data', (c) => {
        if (failed) return; // the rest of a rejected upload is read and dropped
        size += c.length;
        if (size > limit) { fail(new HttpError(413, `The file is larger than the ${sizeLabel(limit)} limit for a ${KIND_NAME[kind]} upload.`)); return; }
        hash.update(c);
        if (!out.write(c)) { req.pause(); out.once('drain', () => req.resume()); }
      });
      req.on('end', () => !failed && out.end(() => (size ? resolve({ tempPath, size, sha: hash.digest('hex') }) : fail(new HttpError(400, 'The file is empty (0 bytes).')))));
      req.on('error', fail);
      req.on('aborted', () => fail(new HttpError(400, 'The upload was interrupted before the whole file arrived. Try again.')));
      out.on('error', fail);
    });
  }

  function serveFile(req, res, file, { download = false, view = false } = {}) {
    const full = svc.filePath(file);
    let stat;
    try { stat = fs.statSync(full); } catch { return send(res, 404, { error: 'File is missing from storage.' }); }
    const mime = file.mime || 'application/octet-stream';
    const inline = !download && (/^(image\/(png|jpeg|gif|webp)|video\/|audio\/|text\/plain)/.test(mime) || (view && /html/.test(mime)));
    const headers = {
      'Content-Type': view && /html/.test(mime) ? 'text/html; charset=utf-8' : mime,
      'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      'Content-Security-Policy': view ? ORIGINAL_CSP : "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    };
    const range = req.headers.range;
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      let [a, b] = range.slice(6).split('-');
      let start = a === '' ? stat.size - Number(b) : Number(a);
      let end = a === '' || b === '' ? stat.size - 1 : Math.min(Number(b), stat.size - 1);
      if (start < 0) start = 0;
      if (start > end || start >= stat.size) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(full, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(full).pipe(res);
  }

  function serveStatic(req, res, pathname) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const full = path.resolve(PUBLIC, rel);
    if (!full.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
    fs.stat(full, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, 'Not found');
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache',
        'Content-Security-Policy': APP_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN',
      });
      fs.createReadStream(full).pipe(res);
    });
  }

  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[0-9]+)') + '$'), handler });

  route('GET', '/api/people', () => svc.listPeople());
  route('POST', '/api/people', async ({ req }) => svc.addPerson(await readJson(req)));
  route('GET', '/api/courses', () => svc.listCourses());
  route('POST', '/api/courses', async ({ req, user }) => { need(user, ['admin', 'production', 'writer']); return svc.createCourse(await readJson(req), user.name); });
  route('POST', '/api/courses/:id/lessons', async ({ req, user, p }) => { need(user, ['admin', 'production', 'writer']); return svc.createLesson(Number(p.id), await readJson(req), user.name); });
  route('GET', '/api/lessons/:id', ({ p }) => svc.getLesson(Number(p.id)));
  route('GET', '/api/lessons/:id/review', ({ p }) => svc.lessonReview(Number(p.id)));
  route('GET', '/api/versions/:id', ({ p }) => svc.videoVersion(Number(p.id)));
  route('GET', '/api/upload-rules', () => ({ limits: UPLOAD_LIMITS, types: UPLOAD_EXT }));
  route('POST', '/api/versions/:id/reimport', async ({ req, p, user }) => svc.reimportPart(Number(p.id), await readJson(req), user));
  route('POST', '/api/versions/:id/detect-scenes', ({ p, user }) => svc.detectScenes(Number(p.id), user));
  route('POST', '/api/versions/:id/retime-storyboard', ({ p, user }) => svc.retimeStoryboard(Number(p.id), user));
  route('POST', '/api/versions/:id/confirm', ({ p, user }) => svc.confirmImport(Number(p.id), user));
  route('POST', '/api/versions/:id/rows', async ({ req, p, user }) => svc.addRow(Number(p.id), await readJson(req), user));
  route('PATCH', '/api/rows/:id', async ({ req, p, user }) => svc.updateRow(Number(p.id), await readJson(req), user));
  route('DELETE', '/api/rows/:id', ({ p, user }) => svc.deleteRow(Number(p.id), user));
  route('POST', '/api/lessons/:id/script-versions', async ({ req, p, user }) => svc.saveScriptVersion(Number(p.id), await readJson(req), user));
  route('POST', '/api/versions/:id/items', async ({ req, p, user }) => svc.createItem(Number(p.id), await readJson(req), user));
  route('POST', '/api/items/:id/replies', async ({ req, p, user }) => svc.reply(Number(p.id), await readJson(req), user));
  route('POST', '/api/items/:id/status', async ({ req, p, user }) => svc.setStatus(Number(p.id), await readJson(req), user));
  route('POST', '/api/items/:id/anchors', async ({ req, p, user }) => svc.anchorItem(Number(p.id), await readJson(req), user));
  route('GET', '/api/items/:id/history', ({ p }) => svc.itemHistory(Number(p.id)));

  for (const kind of ['video', 'storyboard', 'script']) {
    route('POST', `/api/lessons/:id/uploads/${kind}`, async ({ req, p, user }) => {
      if (!user) throw new HttpError(401, 'Choose who you are (top right) before uploading.');
      const lessonId = Number(p.id);
      svc.getLesson(lessonId); // 404 early
      checkUploadRole(user, kind); // before receiving the body, so a wrong role fails fast
      const name = uploadName(req, kind);
      const up = await receiveUpload(req, kind);
      const mime = MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
      let file;
      try {
        file = svc.storeTemp({ ...up, originalName: name, mime, lessonId, origin: `upload:${kind}`, by: user.name });
      } catch (e) { fs.rmSync(up.tempPath, { force: true }); throw e; }
      const label = req.headers['x-version-label'] ? decodeURIComponent(String(req.headers['x-version-label'])).slice(0, 120) : null;
      if (kind === 'video') return svc.createVideoVersion({ lessonId, file, user, clientDuration: Number(req.headers['x-duration']), label });
      if (kind === 'storyboard') return svc.importStoryboard({ lessonId, file, user, label });
      return svc.importScript({ lessonId, file, user, label });
    });
  }
  route('POST', '/api/versions/:id/images', async ({ req, p, user }) => {
    if (!user) throw new HttpError(401, 'Choose who you are before uploading.');
    const v = svc.getVersion(Number(p.id));
    const name = uploadName(req, 'images');
    const up = await receiveUpload(req, 'images');
    const file = svc.storeTemp({ ...up, originalName: name, mime: 'application/zip', lessonId: v.lesson_id, origin: 'upload:images', by: user.name });
    return svc.attachImages({ versionId: v.id, file, user });
  });

  function uploadName(req, kind) {
    let name = '';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { name = ''; }
    name = path.basename(name).replace(/[\u0000-\u001f]/g, '').slice(0, 200);
    if (!name) throw new HttpError(400, 'The upload has no file name.');
    const ext = path.extname(name).toLowerCase();
    if (!UPLOAD_EXT[kind].includes(ext)) throw new HttpError(415, `“${name}” is ${ext ? `a ${ext} file` : 'a file without an extension'}. A ${KIND_NAME[kind]} upload accepts ${UPLOAD_EXT[kind].join(', ')}.`);
    return name;
  }
  function checkUploadRole(user, kind) {
    const roles = { video: ['production'], storyboard: ['production', 'writer'], script: ['writer'] }[kind];
    if (!roles || user.role === 'admin' || roles.includes(user.role)) return;
    const names = { writer: 'Scriptwriter', production: 'Production' };
    throw new HttpError(403, `Uploading a ${kind} needs the ${[...roles.map((r) => names[r]), 'Admin'].join(' or ')} role. You are ${user.name} (${{ reviewer: 'Reviewer', writer: 'Scriptwriter', production: 'Production' }[user.role] || user.role}). Change your role under “Who is reviewing?” at the top right.`);
  }
  function need(user, roles) {
    if (!user) throw new HttpError(401, 'Choose who you are first.');
    if (!roles.includes(user.role) && user.role !== 'admin') throw new HttpError(403, `This needs the ${roles.filter((r) => r !== 'admin').join(' or ')} role.`);
  }

  function exportResponse(res, format, lessonIds, base, filename) {
    if (format === 'csv') return send(res, 200, svc.exportCsv(lessonIds, base), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}.csv"` });
    if (format === 'json') return send(res, 200, JSON.stringify(svc.exportJson(lessonIds), null, 2), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}.json"` });
    return send(res, 200, svc.exportHtml(lessonIds, base), { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}.html"`, 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const host = String(req.headers.host || '');
      if (!allowedHosts.has(host)) return send(res, 421, 'Unknown host. Open the app at http://127.0.0.1:' + port);
      const url = new URL(req.url, `http://${host}`);
      const pathname = url.pathname;
      const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      if (mutating) {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${host}`) return send(res, 403, { error: 'Cross-site request blocked.' });
        if (req.headers['x-pf-client'] !== '1') return send(res, 403, { error: 'Missing client header.' });
      }
      const user = svc.person(req.headers['x-pf-user']);

      let m;
      if ((m = /^\/files\/(\d+)(\/view)?$/.exec(pathname)) && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = svc.getFile(Number(m[1]));
        if (!file) return send(res, 404, 'Not found');
        return serveFile(req, res, file, { download: url.searchParams.has('download'), view: !!m[2] });
      }
      if ((m = /^\/api\/(lessons|courses)\/(\d+)\/export\.(csv|json|html)$/.exec(pathname)) && req.method === 'GET') {
        const base = `http://${host}`;
        if (m[1] === 'lessons') {
          const l = svc.getLesson(Number(m[2]));
          return exportResponse(res, m[3], [l.id], base, `lesson-${l.position}-feedback`);
        }
        const course = svc.listCourses().find((c) => c.id === Number(m[2]));
        if (!course) return send(res, 404, { error: 'Course not found.' });
        return exportResponse(res, m[3], course.lessons.map((l) => l.id), base, `course-${course.id}-feedback`);
      }
      if (pathname.startsWith('/api/')) {
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const mm = r.re.exec(pathname);
          if (!mm) continue;
          const out = await r.handler({ req, res, url, p: mm.groups || {}, user });
          return send(res, req.method === 'POST' ? 201 : 200, out ?? { ok: true });
        }
        return send(res, 404, { error: 'Unknown API route.' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      return serveStatic(req, res, pathname);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      // An upload rejected before its body was read: answer, then close the connection instead of reading gigabytes.
      if (!req.complete && req.method === 'POST') res.setHeader('Connection', 'close');
      if (!res.headersSent) send(res, status, { error: status === 500 ? `Something went wrong on the server (${String(e.message || e).slice(0, 160)}). Nothing was saved from this request; check the server log.` : e.message });
      else res.destroy();
      if (!req.complete && req.method === 'POST') { req.resume(); setTimeout(() => req.destroy(), 2000).unref(); }
    }
  });
  server.requestTimeout = 0; // large video uploads
  server.headersTimeout = 60000;
  return { server, db, svc };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4317);
  const host = process.env.HOST || '127.0.0.1';
  const dataDir = path.resolve(process.env.PF_DATA_DIR || path.join(ROOT, 'data'));
  const { server } = createServer({ dataDir, port });
  server.listen(port, host, () => console.log(`Pocketfolio review system on http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}  (data: ${dataDir})`));
}
