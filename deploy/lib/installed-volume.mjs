import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { admitReadRoot, sha256 } from './release.mjs';

const darwinSearchDirectory = 0x40000000 | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maxControllerBytes = 1024 * 1024;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const devicePattern = /^\d{1,32}$/;
const stat = path => lstatSync(path, { bigint: true });
const admittedVolumes = new WeakSet();
let registeredController;

function requireIdentity(value) {
  if (!value) throw new Error('INSTALLED_VOLUME_IDENTITY_INVALID');
}

export function matchesInstalledNode(info, node, volume) {
  return Boolean(node && String(info.ino) === node.inode && String(info.birthtimeNs) === node.birthtimeNs &&
    matchesInstalledDevice(info.dev, node.device, volume));
}

export function matchesInstalledDevice(device, enrolledDevice, volume) {
  return volume === undefined ? String(device) === enrolledDevice :
    admittedVolumes.has(volume) && enrolledDevice === volume.enrolledDevice && device === volume.liveDevice;
}

function verifyController(path, digest, owner) {
  requireIdentity(typeof path === 'string' && resolve(path) === path && realpathSync.native(path) === path &&
    typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest));
  const admission = admitReadRoot(dirname(path), { allowAncestorEntriesChange: true });
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = stat(parent);
    requireIdentity((info.uid === 0n || info.uid === owner) &&
      ((info.mode & 0o022n) === 0n || (info.uid === 0n && (info.mode & 0o1000n) !== 0n)));
    if (parent === sep) break;
  }
  const initial = stat(path);
  const same = info => info.isFile() && info.nlink === 1n && info.uid === owner &&
    (info.mode & 0o7022n) === 0n && (info.mode & 0o111n) !== 0n && info.size === initial.size &&
    info.dev === initial.dev && info.ino === initial.ino && info.birthtimeNs === initial.birthtimeNs &&
    info.ctimeNs === initial.ctimeNs && info.mtimeNs === initial.mtimeNs;
  requireIdentity(same(initial) && initial.size > 0n && initial.size <= BigInt(maxControllerBytes));
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireIdentity(same(fstatSync(descriptor, { bigint: true })));
    const bytes = Buffer.alloc(Number(initial.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset);
      if (count === 0) break;
      offset += count;
    }
    requireIdentity(BigInt(offset) === initial.size && sha256(bytes.subarray(0, offset)) === digest &&
      same(fstatSync(descriptor, { bigint: true })));
  } finally { closeSync(descriptor); }
  const validate = () => {
    admission.validate();
    requireIdentity(same(stat(path)));
  };
  validate();
  return validate;
}

function readApfsVolumeUuid(controllerPath, descriptor, kind = 'directory') {
  const command = kind === 'file' ? 'read-file-volume-uuid' : 'read-volume-uuid';
  const output = execFileSync(controllerPath, [command], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 128, env: {},
    stdio: ['ignore', 'pipe', 'ignore', descriptor],
  });
  const uuid = output.slice(0, -1);
  requireIdentity(output === `${uuid}\n` && uuidPattern.test(uuid));
  return uuid;
}

export function readRegisteredApfsVolumeUuid(descriptor, kind) {
  const path = process.env.PATRICK_APFS_CONTROLLER;
  if (process.platform !== 'darwin' || !path || basename(path) !== 'patrick-host-controller') return undefined;
  const digest = basename(dirname(path));
  if (!/^[a-f0-9]{64}$/.test(digest)) return undefined;
  try {
    if (registeredController?.path !== path) {
      registeredController = { path, validate: verifyController(path, digest, 0n) };
    }
    const { validate } = registeredController;
    validate();
    try {
      return readApfsVolumeUuid(path, descriptor, kind);
    } catch (error) {
      if (error.status !== 69) throw error;
      return undefined;
    } finally {
      validate();
    }
  } catch (error) {
    throw new Error('INSTALLED_VOLUME_IDENTITY_INVALID', { cause: error });
  }
}

export function bindInstalledVolume(root, rootNode, enrollment, ownerUid) {
  if (enrollment === undefined) return undefined;
  try {
    requireIdentity(process.platform === 'darwin' && root !== sep && resolve(root) === root &&
      realpathSync.native(root) === root && typeof rootNode?.device === 'string' && devicePattern.test(rootNode.device));
    const { apfsUuid, controllerPath, controllerSha256 } = enrollment;
    requireIdentity(typeof apfsUuid === 'string' && uuidPattern.test(apfsUuid));
    const owner = BigInt(ownerUid);
    const validateController = verifyController(controllerPath, controllerSha256, owner);
    const descriptor = openSync(root, darwinSearchDirectory);
    try {
      const info = fstatSync(descriptor, { bigint: true });
      const volume = Object.freeze({ enrolledDevice: rootNode.device, liveDevice: info.dev });
      const validRoot = current => current.isDirectory() && current.uid === owner && (current.mode & 0o022n) === 0n &&
        current.dev === info.dev && String(current.ino) === rootNode.inode && String(current.birthtimeNs) === rootNode.birthtimeNs;
      requireIdentity(validRoot(info) && validRoot(stat(root)));
      const volumeUuid = readApfsVolumeUuid(controllerPath, descriptor);
      validateController();
      requireIdentity(volumeUuid === apfsUuid && validRoot(stat(root)) && realpathSync.native(root) === root);
      admittedVolumes.add(volume);
      return volume;
    } finally { closeSync(descriptor); }
  } catch (error) {
    throw new Error('INSTALLED_VOLUME_IDENTITY_INVALID', { cause: error });
  }
}
