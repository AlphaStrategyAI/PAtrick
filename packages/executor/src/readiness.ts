import { evidenceSha256 } from './hash.js';
import type { BackendId } from './types.js';

export type ExecutorReadiness = {
  backend: BackendId;
  status: 'verified' | 'blocked';
  command: string;
  version: string | null;
  reason: string | null;
  observation: string;
  evidenceSha256: string;
};

export async function probeExecutorReadiness(): Promise<ExecutorReadiness[]> {
  const reason = 'native executor capability not verified';
  return (['codex', 'grok', 'dsh'] as const).map(backend => {
    const observation = `${backend}: ${reason}`;
    return { backend, status: 'blocked', command: backend, version: null, reason, observation,
      evidenceSha256: evidenceSha256(observation) };
  });
}
