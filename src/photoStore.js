import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { HttpError } from './errors.js';

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const ALLOWED_EXT = new Set(Object.values(EXT));
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function detectMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp';
  return null;
}

/**
 * Stores validated photos outside public/ on disk (or in memory when no directory is given).
 * @param {string} [dir]
 */
export function createPhotoStore(dir) {
  const memory = new Map();
  const baseDir = dir ? resolve(dir) : '';
  if (baseDir) mkdirSync(baseDir, { recursive: true });

  const fileFor = (id, ext) => {
    if (!SAFE_ID.test(id) || !ALLOWED_EXT.has(ext)) {
      throw new HttpError(400, 'Invalid photo reference.');
    }
    const target = resolve(join(baseDir, `${id}.${ext}`));
    if (!target.startsWith(`${baseDir}${sep}`)) {
      throw new HttpError(400, 'Invalid photo path.');
    }
    return target;
  };

  return {
    save(id, { mime, data }) {
      const buf = Buffer.from(data, 'base64');
      const detected = detectMime(buf);
      if (!detected || detected !== mime) {
        throw new HttpError(400, 'Photo file contents do not match a valid JPEG, PNG, or WebP image.');
      }
      const ext = EXT[mime];
      const digest = createHash('sha256').update(buf).digest('hex').slice(0, 16);
      if (baseDir) {
        const target = fileFor(id, ext);
        writeFileSync(`${target}.tmp`, buf, { mode: 0o600 });
        renameSync(`${target}.tmp`, target);
      } else {
        memory.set(id, { mime, data });
      }
      return { ext, mime, digest, size: buf.length };
    },

    read(id, meta) {
      if (!meta) return null;
      if (!baseDir) return memory.get(id) ?? null;
      const target = fileFor(id, meta.ext);
      if (!existsSync(target)) return null;
      return { mime: meta.mime, data: readFileSync(target).toString('base64') };
    },

    remove(id, meta) {
      if (!meta) return;
      if (!baseDir) {
        memory.delete(id);
        return;
      }
      const target = fileFor(id, meta.ext);
      if (existsSync(target)) rmSync(target, { force: true });
    },
  };
}
