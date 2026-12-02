import { expect, test, vi } from 'vitest';
import { runCommand } from '../../packages/executor/src/command.js';
import { probeExecutorReadiness } from '../../packages/executor/src/readiness.js';

vi.mock('../../packages/executor/src/command.js', () => ({
  runCommand: vi.fn(async () => ({ exitCode: 0, stdout: '1.2.3', stderr: '', error: null })),
}));

test('an unregistered installation reports each executor blocked without invoking a CLI', async () => {
  const results = await probeExecutorReadiness();

  expect(runCommand).not.toHaveBeenCalled();
  expect(results.map(({ backend, status, version, reason }) => ({ backend, status, version, reason }))).toEqual(
    ['codex', 'grok', 'dsh'].map(backend => ({ backend, status: 'blocked', version: null,
      reason: 'native executor capability not verified' })),
  );
});
