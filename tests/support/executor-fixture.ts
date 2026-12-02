import { join } from 'node:path';
import { runClosed } from '../../packages/executor/src/command.js';
import type { AttemptLauncher } from '../../packages/executor/src/wrapper.js';

export function fixtureLauncher(directory: string): AttemptLauncher {
  return async ({ command, args, ...options }, { assertAllowed }) => {
    const terminal = await runClosed(join(directory, command), args, { ...options, beforeSpawn: assertAllowed });
    return { terminal, usage: null };
  };
}
