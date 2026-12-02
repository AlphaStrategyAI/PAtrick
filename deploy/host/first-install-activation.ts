import { canonicalize } from '../lib/release.mjs';
import type { ExclusiveRuntimeStaging } from '../lib/emitted-release.mjs';
import {
  createGenerationReader, installedGenerationOrder, type GenerationEnrollment, type GenerationRecordSigner,
} from '../runtime/lifecycle-generation.js';

type StartedRoles = Readonly<{ pids: Readonly<Record<string, number>> }>;
type SelectedGeneration = Readonly<{ status: 'selected'; generationId: string; selectionSha256: string; roles: StartedRoles }>;
type GenerationSelectionStore = { select(envelope: string): Promise<{ current?: { order: { generation: { id: string }; previous: string | null }; sha256: string } | null }> };
export type FirstInstallActivationRegistration = Readonly<{
  enrollment: GenerationEnrollment;
  owner?: ExclusiveRuntimeStaging;
  signer: GenerationRecordSigner;
  operationId: string;
  generationId: string;
  selectionStore?: GenerationSelectionStore;
  observe?(): Promise<Awaited<ReturnType<ReturnType<typeof createGenerationReader>['observe']>>>;
  startRoles(selection: Readonly<{ generationId: string; selectionSha256: string }>): Promise<StartedRoles>;
}>;

function requireActivation(condition: unknown): asserts condition {
  if (!condition) throw new Error('FIRST_INSTALL_ACTIVATION_FAILED');
}

/** Selects the prepared first generation under its writer fences, then starts the registered roles once. */
export function createDarwinFirstInstallActivation(registration: FirstInstallActivationRegistration) {
  const { enrollment, owner, signer, operationId, generationId, startRoles } = registration;
  const suppliedStore = registration.selectionStore;
  requireActivation(suppliedStore);
  const store = suppliedStore;
  requireActivation(store);
  const reader = registration.observe ?? (() => createGenerationReader(enrollment, owner).observe());
  let roles: StartedRoles | undefined;

  async function activate(): Promise<SelectedGeneration> {
    const observed = await reader();
    const current = observed.current;
    if (current) {
      requireActivation(!observed.pending && current.order.previous === null && current.order.operationId === operationId &&
        current.order.generation.id === generationId && roles);
      return { status: 'selected', generationId, selectionSha256: current.sha256, roles };
    }
    requireActivation(!roles && !observed.pending);
    const order = installedGenerationOrder(enrollment, operationId, null, generationId);
    const signature = await signer.signRecord(Buffer.from(canonicalize(order)));
    const selected = await store.select(canonicalize({ order, signature }));
    const selectedCurrent = selected.current;
    requireActivation(selectedCurrent?.order.generation.id === generationId && selectedCurrent.order.previous === null);
    const selectionSha256 = selectedCurrent.sha256;
    roles = await startRoles(Object.freeze({ generationId, selectionSha256 }));
    requireActivation(Object.values(roles.pids).every(pid => Number.isInteger(pid) && pid > 0));
    return { status: 'selected', generationId, selectionSha256, roles };
  }

  return Object.freeze({ activate });
}