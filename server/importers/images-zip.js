// Storyboard image archive: "Frames/Scene_01.png" style names map to scene numbers;
// other images and text notes are kept as reference attachments of the version.
import path from 'node:path';
import { readZip } from '../lib/zip.js';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.txt': 'text/plain', '.md': 'text/plain' };

export function readImagesZip(buf) {
  const zip = readZip(buf);
  const frames = [];
  const references = [];
  const skipped = [];
  for (const e of zip.entries) {
    const base = path.posix.basename(e.name);
    if (base.startsWith('.') || e.name.startsWith('__MACOSX/')) continue;
    const ext = path.posix.extname(base).toLowerCase();
    const mime = MIME[ext];
    if (!mime) { skipped.push(e.name); continue; }
    const m = /scene[\s_-]*0*(\d+)/i.exec(base);
    const item = { name: e.name, base, mime, ext: ext === '.jpeg' ? '.jpg' : ext, buffer: zip.read(e) };
    if (m && mime.startsWith('image/')) frames.push({ ...item, scene_no: parseInt(m[1], 10) });
    else references.push(item);
  }
  frames.sort((a, b) => a.scene_no - b.scene_no);
  return { frames, references, skipped };
}
