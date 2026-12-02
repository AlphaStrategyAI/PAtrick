import { sha256, validatePaths } from '../deploy/lib/release.mjs';

export const nativeExecutorEvidenceFile = 'evidence/native-executor-acceptance.json';

const commonReadbacks = ['actualLaunch', 'terminalAndTool', 'fileBoundary', 'networkBoundary', 'processTreeStop', 'usage'];
const backendReadbacks = {
  codex: 'restartAndContinue',
  grok: 'sandboxPolicy',
  dsh: 'headlessProfile',
};
const digests = ['binarySha256', 'profileSha256', 'configSha256', 'policySha256',
  'fileScopeSha256', 'destinationScopeSha256'];
const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const isUid = value => Number.isSafeInteger(value) && value > 0;

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

export function requireSameAcceptanceHost(nativeHost, installedHost) {
  for (const key of ['deviceId', 'installationId', 'architecture', 'serviceUid', 'desktopUid']) {
    requireCondition(nativeHost[key] === installedHost[key], 'native executor and installed-host identities differ');
  }
}

function verifyLaunchIdentity(bytes, backend, { uid, gid }) {
  let launch;
  try { launch = JSON.parse(bytes); }
  catch { throw new Error(`invalid native executor ${backend} launch readback`); }
  requireCondition(launch?.backend === backend && [launch.registered, launch.process].every(identity =>
    identity?.uid === uid && identity.gid === gid && identity.administrator === false),
    `native executor ${backend} launch identity mismatch`);
}

export async function verifyNativeExecutorEvidence(readEvidence, { commit, assets, receiptSha256 }) {
  requireCondition(isDigest(receiptSha256), 'native executor receipt pin missing');
  const bytes = await readEvidence(nativeExecutorEvidenceFile);
  requireCondition(sha256(bytes) === receiptSha256, 'native executor receipt differs from reviewed digest');
  const receipt = JSON.parse(bytes);
  requireCondition(receipt?.format === 'patrick-native-executor-acceptance-v1' &&
    typeof receipt.observedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(receipt.observedAt) &&
    Number.isFinite(Date.parse(receipt.observedAt)), 'invalid native executor receipt');
  const { host, candidate, backends } = receipt;
  requireCondition(host?.platform === 'darwin' && ['arm64', 'x64'].includes(host.architecture) &&
    isId(host.deviceId) && isId(host.installationId) && isUid(host.serviceUid) &&
    isUid(host.desktopUid) && host.desktopUid !== host.serviceUid, 'invalid native executor host identity');
  const accepted = assets?.[host.architecture];
  requireCondition(candidate?.sourceCommit === commit && isDigest(candidate.packageSha256) &&
    candidate.packageSha256 === accepted?.packageSha256 && isDigest(candidate.manifestSha256) &&
    candidate.manifestSha256 === accepted.manifestSha256,
    'native executor candidate mismatch');
  requireCondition(isDigest(host.bootBeforeSha256) && isDigest(host.bootAfterSha256) &&
    host.bootBeforeSha256 !== host.bootAfterSha256, 'native executor reboot not observed');
  requireCondition(backends && Object.keys(backends).length === Object.keys(backendReadbacks).length,
    'native executor backend set incomplete');

  const files = new Map([[nativeExecutorEvidenceFile, bytes]]);
  const readbackDigests = new Set();
  for (const [backend, specificReadback] of Object.entries(backendReadbacks)) {
    const record = backends[backend];
    requireCondition(record?.status === 'verified', `native executor ${backend} not verified`);
    requireCondition(isUid(record.uid) && record.uid !== host.serviceUid && record.uid !== host.desktopUid && isUid(record.gid) &&
      isId(record.generation) && isId(record.route) && isId(record.operation) && isId(record.dataDomain) &&
      typeof record.version === 'string' && /^[ -~]{1,128}$/.test(record.version) && record.version.trim().length > 0 &&
      digests.every(key => isDigest(record[key])), `invalid native executor ${backend} capability binding`);
    const names = [...commonReadbacks, specificReadback];
    const { readbacks } = record;
    requireCondition(readbacks && Object.keys(readbacks).length === names.length && names.every(name => Object.hasOwn(readbacks, name)),
      `native executor ${backend} readbacks incomplete`);
    for (const name of names) {
      const { path, sha256: digest } = readbacks[name] ?? {};
      requireCondition(typeof path === 'string' && path.startsWith(`evidence/native-executor/${backend}/`) &&
        !files.has(path) && isDigest(digest), `invalid native executor readback ${backend}/${name}`);
      validatePaths([path]);
      requireCondition(!readbackDigests.has(digest), `duplicate native executor readback digest (${backend}/${name})`);
      const observed = await readEvidence(path);
      requireCondition(observed.length > 0 && sha256(observed) === digest, `native executor readback digest mismatch (${backend}/${name})`);
      if (name === 'actualLaunch') verifyLaunchIdentity(observed, backend, record);
      files.set(path, observed);
      readbackDigests.add(digest);
    }
  }
  validatePaths([...files.keys()].sort());
  return { files, host };
}
