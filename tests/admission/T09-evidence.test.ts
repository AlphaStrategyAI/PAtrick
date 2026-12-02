import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { evidenceSha256 } from '../../packages/executor/src/hash.js';

test('the archived executor observations identify their historical Lima environment', () => {
  const file = new URL('../../docs/operations/evidence/executor-admission-guest.json', import.meta.url);
  const receipt = JSON.parse(readFileSync(file, 'utf8'));
  expect(receipt).toMatchObject({ kind: 'executor-admission', guest: 'lima-guest', guestMarkerPresent: true });
  expect(receipt.backends.map((record: { backend: string }) => record.backend)).toEqual(['codex', 'grok', 'dsh']);
  for (const record of receipt.backends) {
    expect(record).toMatchObject({
      status: 'verified', isolated: true, liveTerminal: true, liveToolCall: true,
      installedVersion: expect.stringMatching(/\S/), command: expect.stringMatching(/\S/),
    });
    expect(record.observation).toMatch(/\S/);
    expect(record.evidenceSha256).toBe(evidenceSha256(record.observation));
  }
});
