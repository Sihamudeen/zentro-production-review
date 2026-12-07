// Test fixtures built in code: a minimal ZIP writer (for .docx files), a tiny PNG, and a synthetic video.
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// Stored (uncompressed) ZIP with UTF-8 names.
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10); central.writeUInt16LE(0, 12); central.writeUInt16LE(0x21, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const para = (text, { style, bold } = {}) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;
const cell = (text, img) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r>${img ? '<w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rIdImg1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>' : ''}</w:p></w:tc>`;

// A Word document with a real heading style, a real table (one row has no time) and an embedded image.
export function makeDocx() {
  const rows = [
    ['#', 'Time', 'Speaker', 'Dialogue', 'Picture'],
    ['1', '0:00', 'KIP', '“Welcome back! Today we find out what a blockchain is.”', 'IMG'],
    ['2', '', 'Professor', 'A blockchain is a shared record book that everyone can check, and nobody can quietly change.', ''],
    ['3', '00:00:12', 'KIP', 'So every page points back to the one before?', ''],
  ];
  const table = `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => (c === 'IMG' ? cell('Frame 1', true) : cell(c))).join('')}</w:tr>`).join('')}</w:tbl>`;
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${para('Test lesson script', { style: 'Heading1' })}${para('Draft for the upload test.')}${table}${para('End of script.')}</w:body></w:document>`;
  return makeZip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>',
    'word/document.xml': doc,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
    'word/_rels/document.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/></Relationships>',
    'word/media/image1.png': PNG_1PX,
  });
}

// Solid-colour shots: red 0–3 s, blue 3–6.5 s, green 6.5–7 s (too short, merged), white 7–10 s.
export function makeVideo(dir) {
  const out = path.join(dir, 'synthetic-cut.mp4');
  const src = (c, d) => ['-f', 'lavfi', '-i', `color=c=${c}:s=320x180:d=${d}:r=25`];
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...src('red', 3), ...src('blue', 3.5), ...src('green', 0.5), ...src('white', 3),
    '-filter_complex', '[0][1][2][3]concat=n=4:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out]);
  return out;
}
export function hasFfmpeg() {
  try { execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}
export function makePdf(dir, text) {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/sbin/cupsfilter')) return null;
  const txt = path.join(dir, 'script.txt');
  fs.writeFileSync(txt, text);
  const out = path.join(dir, 'script.pdf');
  try { fs.writeFileSync(out, execFileSync('/usr/sbin/cupsfilter', ['-m', 'application/pdf', txt], { stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
  return fs.statSync(out).size > 100 ? out : null;
}
