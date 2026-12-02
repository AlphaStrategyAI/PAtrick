import { bindRegistration } from '../lib/doctor.mjs';
import { canonicalize } from '../lib/release.mjs';
import { evidenceSha256 } from '../../packages/executor/src/hash.js';
import { consultationBackendAdmitted, type ConsultationBackend } from '../../packages/executor/src/consultation.js';
import {
  verifyNativeExecutorAdmission, type NativeExecutorAdmission, type NativeExecutorAdmissionRequest, type NativeExecutorReadback,
  type NativeExecutorSelection,
} from '../../packages/executor/src/native-admission.js';
import { probeExecutorReadiness, type ExecutorReadinessProbe } from '../../packages/executor/src/readiness.js';

type ConsultationSend = Parameters<ConsultationBackend['send']>[0];

export type NativeExecutorRegistration = Readonly<{
  desktopUid: number;
  requests: readonly NativeExecutorAdmissionRequest[];
  read(request: NativeExecutorAdmissionRequest, signal: AbortSignal): Promise<Readonly<{
    receipt?: unknown;
    current?: NativeExecutorReadback;
  }>>;
  consultation?: Readonly<{
    request: NativeExecutorAdmissionRequest;
    prepare(input: Pick<ConsultationSend, 'requestId' | 'resultVersion' | 'signal'>,
      expected: NativeExecutorReadback): Promise<Readonly<{
        runtime: NativeExecutorReadback;
        start(input: Omit<ConsultationSend, 'assertDispatchAllowed'>): ReturnType<ConsultationBackend['send']>;
        close(): void;
      }>>;
  }>;
}>;

type Decision = NativeExecutorAdmission | Readonly<{
  status: 'blocked'; reason: 'operation_unregistered' | 'readback_unavailable';
}>;

type Observation = { decision: Decision; readback?: { receipt: unknown; current: NativeExecutorReadback } };

export function nativeConsultationRouteSha256(backend: ConsultationBackend): string {
  return evidenceSha256(canonicalize({
    backend: backend.admission.backend, scope: backend.scope, routeId: backend.routeId, route: backend.route,
    quoteSha256: backend.pricing.evidenceSha256,
  }));
}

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

  function verify(request: NativeExecutorAdmissionRequest, receipt: unknown, current: NativeExecutorReadback | undefined) {
    return verifyNativeExecutorAdmission({ request, receipt, current, now, authority: { publicKey, readCurrentSelection } });
  }

  async function observe(request: NativeExecutorAdmissionRequest, signal?: AbortSignal): Promise<Observation> {
    const expected = requests.get(canonicalize(request));
    if (!configured || !expected) return { decision: { status: 'blocked', reason: 'operation_unregistered' } };
    try { readCurrentSelection(); }
    catch { return { decision: { status: 'blocked', reason: 'selection_unavailable' } }; }
    const timeout = AbortSignal.timeout(5000);
    const stopped = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => { abort = () => reject(stopped.reason); });
    stopped.addEventListener('abort', abort, { once: true });
    try {
      stopped.throwIfAborted();
      const readback = await Promise.race([cancelled, configured.read(Object.freeze({ ...expected }), stopped)]);
      stopped.throwIfAborted();
      const { receipt, current } = readback;
      const decision = verify(expected, receipt, current);
      return decision.status === 'verified' && current
        ? { decision, readback: { receipt: structuredClone(receipt), current: structuredClone(current) } }
        : { decision };
    } catch {
      return { decision: { status: 'blocked', reason: 'readback_unavailable' } };
    } finally {
      stopped.removeEventListener('abort', abort);
    }
  }

  function bindConsultation(readBackend: () => ConsultationBackend | undefined): ConsultationBackend | undefined {
    const port = configured?.consultation;
    const owner = bindRegistration(readBackend);
    const backend = owner.value;
    if (!port || !backend || !consultationBackendAdmitted(backend)) return;
    const { request } = port;
    const quote = backend.pricing;
    if (accountId !== backend.scope.accountId || request.dataDomain !== backend.scope.dataDomain ||
        request.operation !== 'consult' || request.mode !== 'start' || request.backend !== backend.admission.backend ||
        request.authRouteSha256 !== nativeConsultationRouteSha256(backend) || !requests.has(canonicalize(request))) return;

    const assertCurrentRoute = () => {
      owner.validate();
      if (!consultationBackendAdmitted(backend) || request.authRouteSha256 !== nativeConsultationRouteSha256(backend)) {
        throw new Error('NATIVE_EXECUTOR_LAUNCH_BLOCKED');
      }
    };

    return {
      ...backend,
      async preflight(signal) {
        try {
          assertCurrentRoute();
          const { decision } = await observe(request, signal);
          assertCurrentRoute();
          return decision.status === 'verified';
        } catch {
          return false;
        }
      },
      async send(input) {
        if (input.accountId !== accountId || input.dataDomain !== request.dataDomain ||
            input.fixedQuote.chargeMicros !== quote.terms.chargeMicros ||
            input.fixedQuote.providerQuoteRef !== quote.terms.providerQuoteRef ||
            input.fixedQuote.evidenceSha256 !== quote.evidenceSha256) throw new Error('NATIVE_EXECUTOR_LAUNCH_BLOCKED');
        const { readback } = await observe(request, input.signal);
        if (!readback) throw new Error('NATIVE_EXECUTOR_LAUNCH_BLOCKED');
        const { receipt, current } = readback;
        const { assertDispatchAllowed, ...dispatch } = input;
        assertCurrentRoute();
        assertDispatchAllowed();
        const prepared = await port.prepare({
          requestId: dispatch.requestId, resultVersion: dispatch.resultVersion, signal: dispatch.signal,
        }, structuredClone(current));
        try {
          input.signal.throwIfAborted();
          assertCurrentRoute();
          assertDispatchAllowed();
          if (verify(request, receipt, prepared.runtime).status !== 'verified') throw new Error('NATIVE_EXECUTOR_LAUNCH_BLOCKED');
          return await prepared.start(dispatch);
        } finally {
          prepared.close();
        }
      },
    };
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
      return { ...item, status: ready ? 'verified' : 'blocked', version: ready?.readback?.current.version ?? null,
        reason: ready ? null : operations[0]!.reason, observation, evidenceSha256: evidenceSha256(observation), operations };
    });
  };

  return Object.freeze({ inspect, bindConsultation, async check(request: NativeExecutorAdmissionRequest, signal?: AbortSignal) {
    return (await observe(request, signal)).decision;
  } });
}
