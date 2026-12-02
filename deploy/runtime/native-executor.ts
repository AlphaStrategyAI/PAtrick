import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { bindRegistration } from '../lib/doctor.mjs';
import { canonicalize } from '../lib/release.mjs';
import { assertRunAdmission } from '../../packages/executor/src/admission.js';
import type { ExecutionGrant } from '../../packages/domain/src/delegation.js';
import { evidenceSha256 } from '../../packages/executor/src/hash.js';
import { consultationBackendAdmitted, type ConsultationBackend } from '../../packages/executor/src/consultation.js';
import { ledgerPath, persistRecord } from '../../packages/executor/src/ledger.js';
import {
  verifyNativeExecutorAdmission, type NativeExecutorAdmission, type NativeExecutorAdmissionRequest, type NativeExecutorReadback,
  type NativeExecutorSelection, type NativeWorkDispatch, type NativeWorkRunner,
} from '../../packages/executor/src/native-admission.js';
import { probeExecutorReadiness, type ExecutorReadinessProbe } from '../../packages/executor/src/readiness.js';
import { runAttempt, type AttemptInvocation, type AttemptLauncher, type FrozenRun } from '../../packages/executor/src/wrapper.js';

type ConsultationSend = Parameters<ConsultationBackend['send']>[0];
type WorkPermit = Parameters<AttemptLauncher>[1]['permit'];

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
  work?: Readonly<{
    prepare(input: Readonly<{
      workId: string;
      generation: number;
      attemptId: string;
      invocation: AttemptInvocation;
      signal: AbortSignal;
    }>, expected: NativeExecutorReadback): Promise<Readonly<{
      runtime: NativeExecutorReadback;
      start(permit: WorkPermit): ReturnType<AttemptLauncher>;
      close(): void;
    }>>;
  }>;
  /** Dedicated-account paths and the config hash frozen when this operation was admitted. */
  workspace?: Readonly<{ home: string; cwd: string; configSha256: string }>;
}>;

type ClaimedNativeWork = Readonly<{
  accountId: string;
  dataDomain: string;
  workId: string;
  generation: number;
  nextAction: string;
  basisHash: string;
  evidenceWatermark: number;
  resumePhase: 'answer' | 'evidence_ready' | null;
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

export function nativeWorkRouteSha256({ backend, paid }: Pick<FrozenRun, 'backend' | 'paid'>,
  scope: Readonly<{ accountId: string; dataDomain: string }>): string {
  return evidenceSha256(canonicalize({
    backend, scope, billing: paid ? { routeId: paid.call.routeId, route: paid.route } : 'subscription',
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

  let workRunning = false;
  const runWork: NativeWorkRunner = async (input, runtime) => {
    const port = configured?.work;
    const { signal } = input;
    const request = { ...input.request };
    const grant = structuredClone(input.grant);
    const source = input.snapshot;
    const resume = source.resume?.requested === true;
    if (!port || workRunning || signal.aborted || runtime.principal.account_id !== accountId || source.controller !== 'run' ||
        source.subject.kind !== 'work' || request.backend !== source.backend || request.operation !== grant.next_action ||
        resume !== (source.session_id !== null) || request.mode !== (resume ? 'resume' : 'start') ||
        !requests.has(canonicalize(request))) return;
    try {
      if (assertRunAdmission(runtime, grant) !== request.dataDomain) return;
    } catch {
      return;
    }
    const { paid, subject, deliveryPlan, ...snapshotFields } = source;
    const snapshot: FrozenRun = {
      ...snapshotFields, subject: structuredClone(subject), resume: structuredClone(source.resume),
      paid: paid && { bridge: paid.bridge, call: { ...paid.call }, route: { ...paid.route } },
      deliveryPlan: structuredClone(deliveryPlan),
    };
    if (request.authRouteSha256 !== nativeWorkRouteSha256(snapshot, { accountId, dataDomain: request.dataDomain })) return;
    const { ledger_dir: ledgerRoot } = snapshot;
    if (existsSync(ledgerPath(ledgerRoot, 'native_dispatch_claim', grant.attempt_id)) ||
        existsSync(ledgerPath(ledgerRoot, 'terminal', grant.attempt_id))) return;
    workRunning = true;
    try {
      const { readback } = await observe(request, signal);
      if (!readback || readback.current.configSha256 !== snapshot.config_hash) return;
      const { receipt, current } = readback;
      return await runAttempt(snapshot, grant, {
        ...runtime,
        dataDomain: request.dataDomain,
        assertCurrent() {
          signal.throwIfAborted();
          if (runtime.principal.account_id !== accountId) throw new Error('NATIVE_EXECUTOR_LAUNCH_BLOCKED');
          readCurrentSelection();
        },
        async launch(invocation, control) {
          if (verify(request, receipt, current).status !== 'verified') throw new Error('NATIVE_EXECUTOR_LAUNCH_BLOCKED');
          const prepared = await port.prepare({
            workId: grant.work_id, generation: grant.generation, attemptId: grant.attempt_id,
            invocation: structuredClone(invocation), signal,
          }, structuredClone(current));
          function assertPrepared() {
            control.assertAllowed();
            if (verify(request, receipt, prepared.runtime).status !== 'verified') throw new Error('NATIVE_EXECUTOR_LAUNCH_BLOCKED');
          }
          try {
            assertPrepared();
            persistRecord(ledgerRoot, 'native_dispatch_claim', grant.attempt_id, {
              grantId: grant.grant_id, workId: grant.work_id, generation: grant.generation,
              selectionSha256: selected.selectionSha256, request, permit: control.permit,
            });
            assertPrepared();
            return await prepared.start(control.permit);
          } finally {
            prepared.close();
          }
        },
      });
    } finally {
      workRunning = false;
    }
  };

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

  function claimedRequest(target: ClaimedNativeWork): NativeExecutorAdmissionRequest | undefined {
    return [...requests.values()].find((item) => item.dataDomain === target.dataDomain
      && item.operation === target.nextAction && item.mode === 'start');
  }

  async function inspectClaim(target: ClaimedNativeWork, signal?: AbortSignal): Promise<'ready' | 'changed' | 'unavailable'> {
    const workspace = configured?.workspace;
    const request = claimedRequest(target);
    if (!workspace || !configured?.work || !request || !isAbsolute(workspace.home) || !isAbsolute(workspace.cwd)
      || workspace.home === workspace.cwd || workspace.configSha256.length !== 64) return 'unavailable';
    const subscription = nativeWorkRouteSha256({ backend: request.backend, paid: null },
      { accountId: target.accountId, dataDomain: request.dataDomain });
    if (request.authRouteSha256 !== subscription) return 'unavailable';
    const observed = await observe(request, signal);
    if (observed.decision.status !== 'verified' || !observed.readback) return 'unavailable';
    const current = observed.readback.current;
    if (current.configSha256 !== workspace.configSha256 || current.administrator || current.uid === current.selection.desktopUid
      || current.invocation.fileScopeSha256 !== request.fileScopeSha256
      || current.invocation.destinationScopeSha256 !== request.destinationScopeSha256
      || current.invocation.operation !== target.nextAction || current.invocation.dataDomain !== target.dataDomain) return 'changed';
    return 'ready';
  }

  async function prepareClaim(target: ClaimedNativeWork, grant: ExecutionGrant, signal: AbortSignal): Promise<NativeWorkDispatch | undefined> {
    if (grant.work_id !== target.workId || grant.generation !== target.generation || grant.next_action !== target.nextAction
      || grant.basis_hash !== target.basisHash || await inspectClaim(target, signal) !== 'ready') return undefined;
    const request = claimedRequest(target);
    const workspace = configured?.workspace;
    if (!request || !workspace) return undefined;
    const snapshot: FrozenRun = {
      backend: request.backend,
      subject: {
        kind: 'work', work_id: target.workId, generation: target.generation, next_action: grant.next_action,
        judgment_basis: { hash: target.basisHash, evidence_watermark: target.evidenceWatermark }, resume_phase: target.resumePhase,
      },
      home: workspace.home, config_hash: workspace.configSha256, cwd: workspace.cwd, session_id: null, bundle_present: true,
      controller: 'run', resume: null, ledger_dir: workspace.cwd, paid: null,
    };
    return { request, snapshot, grant, signal };
  }

  return Object.freeze({ inspect, bindConsultation, runWork, inspectClaim, prepareClaim, async check(request: NativeExecutorAdmissionRequest, signal?: AbortSignal) {
    return (await observe(request, signal)).decision;
  } });
}
