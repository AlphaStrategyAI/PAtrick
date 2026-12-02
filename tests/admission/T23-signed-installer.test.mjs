import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, afterAll, describe, expect, test } from 'vitest';
import { buildDarwinInstallerEntry, installerFiles, sealDarwinInstaller } from '../../scripts/pack-darwin-installer.mjs';
import { canonicalize, sha256 } from '../../deploy/lib/release.mjs';

const architectures = ['arm64', 'x64'];
const sqlite = 'node_modules/better-sqlite3/build/Release/better_sqlite3.node';
const version = '1.0.0';
const sourceCommit = '1'.repeat(40);
const schema = { min: 1, max: 1 };
const arch = process.arch;
const other = arch === 'arm64' ? 'x64' : 'arm64';
const keys = generateKeyPairSync('ed25519');
let root;
let entry;

// Minimal Mach-O structures are used only for native admission. They are
// never executed. The build workflow and the native rehearsal use real bytes.
function machO(target, kind) {
  const bytes = Buffer.alloc(56);
  bytes.writeUInt32LE(0xfeedfacf);
  bytes.writeUInt32LE(target === 'arm64' ? 0x0100000c : 0x01000007, 4);
  bytes.writeUInt32LE(target === 'arm64' ? 0 : 3, 8);
  bytes.writeUInt32LE(kind, 12);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(24, 20);
  bytes.writeUInt32LE(0x32, 32);
  bytes.writeUInt32LE(24, 36);
  bytes.writeUInt32LE(1, 40);
  return bytes;
}

function fixture({ omit, changed, wrongExecutable, wrongAddon, wrongSchema, wrongKey, incomplete } = {}) {
  const bundle = mkdtempSync(join(root, 'bundle-'));
  const targets = Object.fromEntries((incomplete ? [arch] : architectures).map(target => {
    const folder = join(bundle, target);
    mkdirSync(folder);
    const native = machO(target === arch && wrongAddon ? other : target, 8);
    const sbom = Buffer.from('{}');
    const files = [
      { path: sqlite, data: native.toString('base64') },
      { path: 'provenance/runtime-sbom.json', data: sbom.toString('base64') },
    ];
    const identity = {
      format: 'patrick-emitted-runtime-material-identity-v6', profile: 'deployment-complete',
      target: { os: 'darwin', arch: target }, source: { commit: sourceCommit }, version,
      schema: target === arch && wrongSchema ? { min: 2, max: 2 } : schema,
      runtime: { node: 'v26.13.0', modules: '147', native: { path: sqlite, sha256: sha256(native), bytes: native.length } },
      sbomSha256: sha256(sbom),
    };
    const provided = {
      node: machO(target === arch && wrongExecutable === 'node' ? other : target, 2),
      caddy: machO(target === arch && wrongExecutable === 'caddy' ? other : target, 2),
      'patrick-host-controller': machO(target === arch && wrongExecutable === 'patrick-host-controller' ? other : target, 2),
      'runtime.signed.json': Buffer.from(canonicalize({ format: 'patrick-emitted-runtime-envelope-v1', manifest: { identity }, files })),
    };
    const members = Object.fromEntries(Object.keys(installerFiles).map(name => {
      const bytes = provided[name] ?? Buffer.from('{}');
      if (!(target === arch && name === omit)) {
        writeFileSync(join(folder, name), target === arch && changed === name ? Buffer.alloc(bytes.length) : bytes);
      }
      return [name, { bytes: bytes.length, sha256: sha256(bytes) }];
    }));
    return [target, { members, sqliteSha256: sha256(native), runtimeSbomSha256: identity.sbomSha256 }];
  }));
  const manifest = Buffer.from(canonicalize({ format: 'patrick-darwin-installer-v1', version, sourceCommit, schema, targets,
    keySha256: sha256(Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url')), entrySha256: sha256(readFileSync(entry)) }));
  writeFileSync(join(bundle, 'install-manifest.json'), manifest);
  const signer = wrongKey ? generateKeyPairSync('ed25519').privateKey : keys.privateKey;
  writeFileSync(join(bundle, 'install-manifest.ed25519'), sign(null, manifest, signer));
  return bundle;
}

describe.skipIf(process.platform !== 'darwin' || !architectures.includes(arch))('system-only Darwin installer admission', () => {
  beforeAll(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'patrick-installer-test-'));
    entry = buildDarwinInstallerEntry(root, keys.publicKey);
  }, 60_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('one universal launcher selects the native slice and verifies the release without Node on PATH', () => {
    const slices = execFileSync('/usr/bin/lipo', ['-archs', entry], { encoding: 'utf8' }).trim().split(/\s+/);
    expect(slices.sort()).toEqual(['arm64', 'x86_64']);
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', entry]);
    const result = spawnSync(entry, ['verify', fixture()], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'verified', arch, version, sourceCommit });
  });

  test.each([
    [{ wrongKey: true }, 'SIGNATURE'],
    [{ incomplete: true }, 'MANIFEST'],
    [{ omit: 'caddy' }, 'MEMBER'],
    [{ changed: 'node' }, 'DIGEST'],
    [{ wrongExecutable: 'node' }, 'ARCHITECTURE'],
    [{ wrongExecutable: 'caddy' }, 'ARCHITECTURE'],
    [{ wrongExecutable: 'patrick-host-controller' }, 'ARCHITECTURE'],
    [{ wrongAddon: true }, 'ARCHITECTURE'],
    [{ wrongSchema: true }, 'RELEASE'],
  ])('blocks %j before creating a staging destination', (options, reason) => {
    const bundle = fixture(options);
    const result = spawnSync(entry, ['stage', bundle, join(bundle, 'stage')], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('INSTALLER_' + reason);
    expect(existsSync(join(bundle, 'stage'))).toBe(false);
  });

  test('sealing checks an independent review pin and both slices before saving the signature', async () => {
    const bundle = fixture();
    const sig = join(root, 'signature');
    const pub = join(root, 'entry.pem');
    copyFileSync(join(bundle, 'install-manifest.ed25519'), sig);
    rmSync(join(bundle, 'install-manifest.ed25519'));
    copyFileSync(entry, join(bundle, 'patrick-install'));
    writeFileSync(pub, keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const pin = sha256(readFileSync(join(bundle, 'install-manifest.json')));
    await expect(sealDarwinInstaller(bundle, '0'.repeat(64), pub, sig)).rejects.toThrow('reviewed installer manifest digest');
    rmSync(join(bundle, other, 'caddy'));
    await expect(sealDarwinInstaller(bundle, pin, pub, sig)).rejects.toThrow();
    expect(existsSync(join(bundle, 'install-manifest.ed25519'))).toBe(false);
    writeFileSync(join(bundle, other, 'caddy'), machO(other, 2));
    await expect(sealDarwinInstaller(bundle, pin, pub, sig)).resolves.toMatchObject({ status: 'sealed', manifestSha256: pin });
  });
});
