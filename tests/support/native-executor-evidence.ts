import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../../deploy/lib/release.mjs';

export function nativeExecutorEvidenceFixture(directory: string,
  candidate: { sourceCommit: string; packageSha256: string; manifestSha256: string }) {
  const evidenceFile = 'evidence/native-executor-acceptance.json';
  const common = ['actualLaunch', 'terminalAndTool', 'fileBoundary', 'networkBoundary', 'processTreeStop', 'usage'];

  function backend(name: string, uid: number, specific: string) {
    mkdirSync(join(directory, 'evidence', 'native-executor', name), { recursive: true });
    const readbacks = Object.fromEntries([...common, specific].map(observation => {
      const path = `evidence/native-executor/${name}/${observation}.log`;
      const bytes = Buffer.from(observation === 'actualLaunch'
        ? JSON.stringify({ backend: name, registered: { uid, gid: uid, administrator: false },
          process: { uid, gid: uid, administrator: false } })
        : `fixture: ${name} ${observation}\n`);
      writeFileSync(join(directory, path), bytes);
      return [observation, { path, sha256: sha256(bytes) }];
    }));
    return {
      status: 'verified', uid, gid: uid, generation: 'test-generation', route: 'fixture-route', operation: 'local-proposal',
      dataDomain: 'personal', version: 'test-version', binarySha256: '1'.repeat(64), profileSha256: '2'.repeat(64),
      configSha256: '3'.repeat(64), policySha256: '4'.repeat(64), fileScopeSha256: '5'.repeat(64),
      destinationScopeSha256: '6'.repeat(64), readbacks,
    };
  }

  const receipt = {
    format: 'patrick-native-executor-acceptance-v1',
    observedAt: '2026-12-01T10:00:00.000Z',
    host: {
      platform: 'darwin', architecture: 'arm64', deviceId: 'test-device', installationId: 'test-install', serviceUid: 402, desktopUid: 501,
      bootBeforeSha256: '7'.repeat(64), bootAfterSha256: '8'.repeat(64),
    },
    candidate,
    backends: {
      codex: backend('codex', 405, 'restartAndContinue'),
      grok: backend('grok', 406, 'sandboxPolicy'),
      dsh: backend('dsh', 407, 'headlessProfile'),
    },
  };

  function save() {
    const bytes = Buffer.from(JSON.stringify(receipt));
    writeFileSync(join(directory, evidenceFile), bytes);
    return { evidenceFile, evidenceSha256: sha256(bytes) };
  }

  return { receipt, evidenceFile, save };
}
