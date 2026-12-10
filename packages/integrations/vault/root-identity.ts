import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from 'node:fs';
import { readRegisteredApfsVolumeUuid } from '../../../deploy/lib/installed-volume.mjs';

const searchDirectory = process.platform === 'darwin' ? 0x40000000 : constants.O_RDONLY;

export function apfsNodeIdentity(descriptor: number, node: BigIntStats): string | undefined {
  const uuid = readRegisteredApfsVolumeUuid(descriptor, node.isFile() ? 'file' : 'directory');
  return uuid && `apfs:${uuid}:${node.ino}:${node.birthtimeNs}`;
}

export function pinVaultRoot(root: string, canonicalRoot: string, expected?: string) {
  const info = lstatSync(root, { bigint: true });
  const matches = (node: BigIntStats) => node.isDirectory() && node.dev === info.dev &&
    node.ino === info.ino && node.birthtimeNs === info.birthtimeNs;
  const isCurrent = () => matches(lstatSync(root, { bigint: true })) &&
    realpathSync(root).normalize('NFC') === canonicalRoot.normalize('NFC') &&
    matches(lstatSync(root, { bigint: true }));
  if (!isCurrent()) return null;
  let identity = `${Number(info.dev)}:${Number(info.ino)}`;
  if (expected === undefined || expected.startsWith('apfs:')) {
    const descriptor = openSync(root, searchDirectory | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (!matches(fstatSync(descriptor, { bigint: true }))) return null;
      identity = apfsNodeIdentity(descriptor, info) ?? identity;
      if (!isCurrent()) return null;
    } finally {
      closeSync(descriptor);
    }
  }
  if (expected !== undefined && expected !== identity) return null;
  return { identity, birthtimeNs: info.birthtimeNs.toString(), isCurrent, matches };
}
