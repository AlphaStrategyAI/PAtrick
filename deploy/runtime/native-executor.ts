import { bindRegistration } from '../lib/doctor.mjs';
import { canonicalize } from '../lib/release.mjs';
import { evidenceSha256 } from '../../packages/executor/src/hash.js';
import {
  verifyNativeExecutorAdmission, type NativeExecutorAdmission, type NativeExecutorAdmissionRequest, type NativeExecutorReadback,
  type NativeExecutorSelection,
} from '../../packages/executor/src/native-admission.js';
import { probeExecutorReadiness, type ExecutorReadinessProbe } from '../../packages/executor/src/readiness.js';

export type NativeExecutorRegistration = Readonly<{
  desktopUid: number;
  requests: readonly NativeExecutorAdmissionRequest[];
  read(request: NativeExecutorAdmissionRequest, signal: AbortSignal): Promise<Readonly<{
    receipt?: unknown;
    current?: NativeExecutorReadback;
  }>>;
}>;

type Decision = NativeExecutorAdmission | Readonly<{
  status: 'blocked'; reason: 'operation_unregistered' | 'readback_unavailable';
}>;

export function bindNativeExecutor(options: {
  registration: () => NativeExecutorRegistration | undefined;
  identity: Readonly<{ accountId: string; domains: readonly string[] }>;
  selection: Omit<NativeExecutorSelection, 'desktopUid'>;
  publicKey: string;
  assertCurrent(): void;
  now?: () => Date;
}) {
  const registered = bindRegistration(options.registration);
  const configured = registered.value;
  const { accountId, domains } = options.identity;
  const allowedDomains = new Set(domains);
  const requests = new Map(configured && configured.requests.length <= 32
    ? configured.requests.filter(request => allowedDomains.has(request.dataDomain)).map(request => [canonicalize(request), request])
    : []);
  const now = options.now ?? (() => new Date());
  const publicKey = options.publicKey;
  const selected = { ...options.selection, desktopUid: configured?.desktopUid ?? 0 };
  const guard = options.assertCurrent;
  const readCurrentSelection = () => {
    guard();
    registered.validate();
    return selected;
  };

  async function observe(request: NativeExecutorAdmissionRequest, signal?: AbortSignal): Promise<{
    decision: Decision; version: string | null;
  }> {
    const expected = requests.get(canonicalize(request));
    if (!configured || !expected) return { decision: { status: 'blocked', reason: 'operation_unregistered' }, version: null };
    try { readCurrentSelection(); }
    catch { return { decision: { status: 'blocked', reason: 'selection_unavailable' }, version: null }; }
    const timeout = AbortSignal.timeout(5000);
    const stopped = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      stopped.throwIfAborted();
      const { receipt, current } = await configured.read(Object.freeze({ ...expected }), stopped);
      stopped.throwIfAborted();
      const decision = verifyNativeExecutorAdmission({ request: expected, receipt, current, now,
        authority: { publicKey, readCurrentSelection } });
      return { decision, version: decision.status === 'verified' ? current!.version : null };
    } catch {
      return { decision: { status: 'blocked', reason: 'readback_unavailable' }, version: null };
    }
  }

  const inspect: ExecutorReadinessProbe = async (scope, signal) => {
    const defaults = await probeExecutorReadiness();
    if (scope.accountId !== accountId || !allowedDomains.has(scope.dataDomain)) return defaults;
    const results = await Promise.all([...requests.values()].filter(request => request.dataDomain === scope.dataDomain)
      .map(async request => ({ request, ...await observe(request, signal) })));
    return defaults.map(item => {
      const checks = results.filter(({ request }) => request.backend === item.backend);
      if (checks.length === 0) return item;
      const ready = checks.find(({ decision }) => decision.status === 'verified');
      const operations = checks.map(({ request, decision }) => ({ operation: request.operation, mode: request.mode,
        status: decision.status, reason: decision.status === 'blocked' ? decision.reason : null }));
      const observation = JSON.stringify(operations);
      return { ...item, status: ready ? 'verified' : 'blocked', version: ready?.version ?? null,
        reason: ready ? null : operations[0]!.reason, observation, evidenceSha256: evidenceSha256(observation), operations };
    });
  };

  return Object.freeze({ inspect, async check(request: NativeExecutorAdmissionRequest, signal?: AbortSignal) {
    return (await observe(request, signal)).decision;
  } });
}
