import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hasAutoloopHub } from '../lib/deployment-templates.mjs';
import { requireCurrentRuntimeInventory, stageVerifiedEmittedRuntime, verifyEmittedRuntimeCandidate, withStagedDeployment } from '../lib/emitted-release.mjs';
import { admitReadRoot, readRegularFile } from '../lib/release.mjs';
import { installerCaddy, installerNode } from './runtime-lock.mjs';

async function checkRuntime() {
  const root = process.cwd();
  const [, , arch, controller] = process.argv;
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, arch);
  assert.equal(process.version, installerNode.version);
  assert.equal(process.versions.modules, installerNode.modules);
  const readRoot = admitReadRoot(root, { allowAncestorEntriesChange: true });
  const pins = JSON.parse(await readRegularFile(join(root, 'pins.json'), 256 << 10, readRoot));
  const staging = { withExclusiveReadRoot: use => use(root), withExclusiveWriteRoot: use => use(root) };
  const receipt = await verifyEmittedRuntimeCandidate(join(root, 'runtime.signed.json'), { ...pins, staging });
  requireCurrentRuntimeInventory(receipt);
  assert.equal(receipt.target.arch, arch);
  assert.ok(hasAutoloopHub(receipt.materials.map(file => file.path)));
  const token = await stageVerifiedEmittedRuntime(receipt, { staging, destination: join(root, 'materials') });
  const sqlite = await withStagedDeployment(receipt, token, async ({ entrypoints }) => {
    const { createFirstInstallCli, registerFirstInstallRoleJobs } = await import(pathToFileURL(entrypoints.cli).href);
    assert.equal(typeof createFirstInstallCli, 'function');
    assert.equal(typeof registerFirstInstallRoleJobs, 'function');
    const Database = createRequire(entrypoints.cli)('better-sqlite3');
    const db = new Database(':memory:');
    try {
      return db.prepare('SELECT sqlite_version() AS version').get().version;
    } finally {
      db.close();
    }
  });
  const options = { cwd: root, env: process.env, timeout: 5_000, maxBuffer: 16 << 10, encoding: 'utf8' };
  const caddy = spawnSync(join(root, 'caddy'), ['version'], options);
  assert.equal(caddy.status, 0);
  assert.equal(caddy.stdout.trim().split(/\s+/)[0], 'v' + installerCaddy);
  const host = spawnSync(controller, [], options);
  assert.equal(host.status, 64);
  await writeFile(join(root, 'runtime-probe.json'), JSON.stringify({
    arch, node: process.version, modules: process.versions.modules, sqlite, caddy: caddy.stdout.trim(),
    controllerUsageExit: host.status, firstInstallCli: 'loaded', packageSha256: receipt.packageSha256,
  }) + '\n', { flag: 'wx', mode: 0o400 });
}

try {
  await checkRuntime();
} catch {
  console.error('INSTALLER_RUNTIME_PROBE_FAILED');
  process.exitCode = 1;
}
