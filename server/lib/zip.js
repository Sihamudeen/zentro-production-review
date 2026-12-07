// Small ZIP reader (stored + deflate) used for XLSX workbooks and storyboard image archives.
import { inflateRawSync } from 'node:zlib';

const MAX_ENTRY = 512 * 1024 * 1024; // refuse absurd entries (zip bombs)
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;

export function readZip(buf) {
  // locate End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a ZIP archive (no end-of-directory record).');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (off === 0xffffffff) throw new Error('ZIP64 archives are not supported.');
  const entries = [];
  let total = 0;
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('Corrupt ZIP central directory.');
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nlen = buf.readUInt16LE(off + 28);
    const xlen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const flags = buf.readUInt16LE(off + 8);
    const name = buf.slice(off + 46, off + 46 + nlen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    off += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    if (usize > MAX_ENTRY) throw new Error(`ZIP entry ${name} is too large.`);
    total += usize;
    if (total > MAX_TOTAL) throw new Error('ZIP archive expands beyond the allowed size.');
    entries.push({ name, method, csize, usize, local });
  }
  const read = (entry) => {
    const lo = entry.local;
    if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('Corrupt ZIP local header.');
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const data = buf.slice(start, start + entry.csize);
    if (entry.method === 0) return Buffer.from(data);
    if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: Math.max(entry.usize, 1) + 1024 });
    throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}.`);
  };
  const byName = new Map(entries.map((e) => [e.name, e]));
  return {
    entries,
    has: (name) => byName.has(name),
    get: (name) => { const e = byName.get(name); return e ? read(e) : null; },
    text: (name) => { const e = byName.get(name); return e ? read(e).toString('utf8') : null; },
    read,
  };
}
