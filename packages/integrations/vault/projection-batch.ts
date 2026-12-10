import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Json } from '@patrick/contracts';

export const PROJECTION_BATCH_FILES = [
  '知识/当前.md',
  '生效标准/当前.md',
  '候选标准/当前.md',
  '案例/当前.md',
  '知识.base',
  '标准.base',
  '知识关系.canvas',
] as const;

export function batchPath(root: string, name: string): string {
  return join(root, '系统视图', '批次', name);
}

export async function projectionBatchMatches(directory: string, manifest: Json): Promise<boolean> {
  if (!Array.isArray(manifest) || manifest.length !== PROJECTION_BATCH_FILES.length) return false;
  const expected = new Map<string, string>();
  for (const file of manifest) {
    if (!file || typeof file !== 'object' || Array.isArray(file) || typeof file.path !== 'string' || typeof file.sha256 !== 'string') return false;
    expected.set(file.path, file.sha256);
  }
  if (!PROJECTION_BATCH_FILES.every((path) => expected.has(path))) return false;

  const seen = new Set<string>();
  async function readTree(parent: string, prefix: string): Promise<boolean> {
    if (!(await lstat(parent)).isDirectory() || (await realpath(parent)).normalize('NFC') !== parent.normalize('NFC')) return false;
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      const name = prefix + entry.name;
      const path = join(parent, entry.name);
      if (entry.isDirectory()) {
        if (!PROJECTION_BATCH_FILES.some((file) => file.startsWith(name + '/')) || !await readTree(path, name + '/')) return false;
      } else {
        const hash = expected.get(name);
        if (!entry.isFile() || !hash || !await projectionFileMatches(path, hash)) return false;
        seen.add(name);
      }
    }
    return true;
  }
  try {
    return await readTree(directory, '') && seen.size === expected.size;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

async function projectionFileMatches(path: string, expected: string): Promise<boolean> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || (await realpath(path)).normalize('NFC') !== path.normalize('NFC')) return false;
    const buffer = Buffer.alloc(Math.min(before.size, 64 * 1024));
    const hash = createHash('sha256');
    let offset = 0;
    while (offset < before.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, before.size - offset), offset);
      if (!bytesRead) return false;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const named = await lstat(path);
    return named.isFile() && named.dev === before.dev && named.ino === before.ino && named.size === before.size &&
      named.mtimeMs === before.mtimeMs && named.ctimeMs === before.ctimeMs && hash.digest('hex') === expected;
  } finally { await file.close(); }
}
