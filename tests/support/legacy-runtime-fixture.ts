import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { EmittedReleaseExpectation, EmittedReleaseTrustPolicy } from '../../deploy/lib/emitted-release.mjs';
import { sha256 } from '../../deploy/lib/release.mjs';

// Frozen with the packer at 45545c864453107b49c8c285790746dcca6d8d89 using a fixture-only signing key.
// Contains synthetic execution records and runtime stubs, plus the original template and pinned Hub source.
export function readLegacyRuntimeFixture() {
  const archive = gunzipSync(readFileSync(new URL('./fixtures/legacy-runtime-v4.json.gz', import.meta.url)));
  const { expected, policy } = JSON.parse(readFileSync(new URL('./fixtures/legacy-runtime-v4.pins.json', import.meta.url), 'utf8')) as {
    expected: EmittedReleaseExpectation; policy: EmittedReleaseTrustPolicy;
  };
  if (sha256(archive) !== expected.packageSha256) throw new Error('frozen legacy runtime digest mismatch');
  return { archive, expected, policy };
}
