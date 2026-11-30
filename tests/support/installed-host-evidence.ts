import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../../deploy/lib/release.mjs';

export function installedHostEvidenceFixture(directory: string,
  candidate: { sourceCommit: string; packageSha256: string; manifestSha256: string }) {
  const evidenceFile = 'evidence/installed-host-acceptance.json';
  mkdirSync(join(directory, 'evidence', 'installed-host'), { recursive: true });
  function readbacks(...observations: string[]) {
    return Object.fromEntries(observations.map(observation => {
      const path = `evidence/installed-host/${observation}.log`;
      const output = Buffer.from(`fixture: ${observation} readback\n`);
      writeFileSync(join(directory, path), output);
      return [observation, { path, sha256: sha256(output) }];
    }));
  }
  const receipt = {
    format: 'patrick-installed-host-acceptance-v1',
    observedAt: '2026-11-30T10:00:00.000Z',
    host: { platform: 'darwin', architecture: 'arm64', deviceId: 'test-device', installationId: 'test-install', serviceUid: 402 },
    candidate,
    recovery: {
      recoverySetSha256: '1'.repeat(64), withdrawalHeadSha256: '2'.repeat(64),
      previousGeneration: 'before', selectedGeneration: 'recovered', restartedServiceUid: 402,
      externalWrites: 0, feishuStatus: 'requires_reauthorization',
      readbacks: readbacks('writerStop', 'withdrawalsAndDrafts', 'recoveryActivation', 'recoveryRestart'),
    },
    lifecycle: {
      previousPackageSha256: '3'.repeat(64), bootBeforeSha256: '4'.repeat(64), bootAfterSha256: '5'.repeat(64),
      readbacks: readbacks('verificationRejections', 'firstAndRepeatedInstall', 'ownerSession', 'rebootAndServices',
        'upgradeAndNewWrites', 'uninstallPreservation'),
    },
    vault: {
      scopeSha256: '6'.repeat(64), generation: 'recovered', desktopUid: 501, observedServiceUid: 402,
      bootBeforeSha256: '4'.repeat(64), bootAfterSha256: '5'.repeat(64),
      readbacks: readbacks('interruptedKitAndRetry', 'obsidianSaveAndProjection', 'editorExitAndBackgroundCollection',
        'vaultServiceAfterReboot', 'permissionsAndVaultPreservation'),
    },
  };

  function save() {
    const bytes = Buffer.from(JSON.stringify(receipt));
    writeFileSync(join(directory, evidenceFile), bytes);
    return { evidenceFile, evidenceSha256: sha256(bytes) };
  }

  return { receipt, evidenceFile, save };
}
