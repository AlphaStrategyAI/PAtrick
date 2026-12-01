import type { BigIntStats } from 'node:fs';

export type InstalledVolumeEnrollment = Readonly<{ apfsUuid: string; controllerPath: string; controllerSha256: string }>;
type NodePin = Readonly<{ device: string; inode: string; birthtimeNs: string }>;
export type InstalledVolume = Readonly<{ enrolledDevice: string; liveDevice: bigint }>;

export function bindInstalledVolume(root: string, rootNode: NodePin, enrollment: InstalledVolumeEnrollment | undefined,
  ownerUid: number): InstalledVolume | undefined;
export function matchesInstalledNode(info: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>,
  node: NodePin, volume?: InstalledVolume): boolean;
export function matchesInstalledDevice(device: bigint, enrolledDevice: string, volume?: InstalledVolume): boolean;
export function readRegisteredApfsVolumeUuid(descriptor: number, kind: 'file' | 'directory'): string | undefined;
