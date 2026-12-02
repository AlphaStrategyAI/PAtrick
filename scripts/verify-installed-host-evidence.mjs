import { sha256, validatePaths } from '../deploy/lib/release.mjs';

export const installedHostEvidenceFile = 'evidence/installed-host-acceptance.json';

const requiredReadbacks = {
  recovery: ['writerStop', 'withdrawalsAndDrafts', 'recoveryActivation', 'recoveryRestart'],
  lifecycle: ['verificationRejections', 'firstAndRepeatedInstall', 'ownerSession', 'rebootAndServices',
    'upgradeAndNewWrites', 'uninstallPreservation'],
  vault: ['interruptedKitAndRetry', 'obsidianSaveAndProjection', 'editorExitAndBackgroundCollection',
    'vaultServiceAfterReboot', 'permissionsAndVaultPreservation'],
};

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function isDigest(value) {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

function isUid(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function requireReboot(observation, name) {
  requireCondition(isDigest(observation?.bootBeforeSha256) && isDigest(observation.bootAfterSha256) &&
    observation.bootBeforeSha256 !== observation.bootAfterSha256, `installed-host ${name} reboot not observed`);
}

export async function verifyInstalledHostEvidence(readEvidence, { commit, assets, receiptSha256 }) {
  requireCondition(isDigest(receiptSha256), 'installed-host receipt pin missing');
  const bytes = await readEvidence(installedHostEvidenceFile);
  requireCondition(sha256(bytes) === receiptSha256, 'installed-host receipt differs from reviewed digest');
  const receipt = JSON.parse(bytes);
  requireCondition(receipt?.format === 'patrick-installed-host-acceptance-v1' &&
    typeof receipt.observedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(receipt.observedAt) &&
    Number.isFinite(Date.parse(receipt.observedAt)), 'invalid installed-host receipt');

  const { host, candidate, recovery, lifecycle, vault } = receipt;
  requireCondition(host?.platform === 'darwin' && ['arm64', 'x64'].includes(host.architecture) &&
    isId(host.deviceId) && isId(host.installationId) && isUid(host.serviceUid), 'invalid installed-host identity');
  const accepted = assets[host.architecture];
  requireCondition(candidate?.sourceCommit === commit && isDigest(candidate.packageSha256) &&
    candidate.packageSha256 === accepted?.packageSha256 && isDigest(candidate.manifestSha256) &&
    (accepted.manifestSha256 === undefined || candidate.manifestSha256 === accepted.manifestSha256),
    'installed-host candidate mismatch');
  requireCondition(isDigest(recovery?.recoverySetSha256) && isDigest(recovery.withdrawalHeadSha256) &&
    isId(recovery.previousGeneration) && isId(recovery.selectedGeneration) &&
    recovery.previousGeneration !== recovery.selectedGeneration && recovery.restartedServiceUid === host.serviceUid &&
    recovery.externalWrites === 0 && recovery.feishuStatus === 'requires_reauthorization', 'installed-host recovery incomplete');
  requireCondition(isDigest(lifecycle?.previousPackageSha256) &&
    lifecycle.previousPackageSha256 !== candidate.packageSha256, 'installed-host upgrade source missing');
  requireReboot(lifecycle, 'lifecycle');
  requireCondition(isDigest(vault?.scopeSha256) && isId(vault.generation) && isUid(vault.desktopUid) &&
    vault.observedServiceUid === host.serviceUid, 'installed-host Vault identity mismatch');
  requireReboot(vault, 'Vault');

  const files = new Map([[installedHostEvidenceFile, bytes]]);
  for (const [section, expected] of Object.entries(requiredReadbacks)) {
    const { readbacks } = receipt[section];
    requireCondition(readbacks && Object.keys(readbacks).length === expected.length &&
      expected.every(name => Object.hasOwn(readbacks, name)), `installed-host ${section} readbacks incomplete`);
    for (const name of expected) {
      const { path, sha256: digest } = readbacks[name] ?? {};
      requireCondition(typeof path === 'string' && path.startsWith('evidence/installed-host/') &&
        isDigest(digest), `invalid installed-host readback ${section}/${name}`);
      validatePaths([path]);
      const observed = files.get(path) ?? await readEvidence(path);
      requireCondition(observed.length > 0 && sha256(observed) === digest,
        `installed-host readback digest mismatch (${section}/${name})`);
      files.set(path, observed);
    }
  }
  validatePaths([...files.keys()].sort());
  return { files, deviceId: host.deviceId, host: { ...host, desktopUid: vault.desktopUid } };
}
