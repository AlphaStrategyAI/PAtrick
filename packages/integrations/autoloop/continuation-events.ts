import { createHash } from 'node:crypto';
import { ackOutbox, assertRecoveryWriteAllowed, recoveryWriteAllowed, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import { publishHubEvent, RESUME_RULE, type HubPublisher } from './client.js';

type ContinuationScope = Readonly<{ accountId: string; domains: readonly string[] }>;

type ReadyStage = {
  event_id: string;
  data_domain: string;
  root: string;
  cause: string;
  hops: number;
  kind: 'answer.verified' | 'evidence.ready';
  work_id: string;
  generation: number;
  question_id: string;
  answer_event_id: string;
  phase: 'answer' | 'evidence_ready';
};

function stageKey(stage: ReadyStage, phase = stage.phase): string {
  const key = JSON.stringify([stage.work_id, stage.generation, stage.question_id, stage.answer_event_id, phase]);
  return `resume-${createHash('sha256').update(key).digest('hex')}`;
}

export async function dispatchContinuationEvents(db: SqliteDatabase, hub: HubPublisher, options: {
  now: () => Date;
  signal: AbortSignal;
  scope?: ContinuationScope;
  assertCurrent?: () => void;
}): Promise<void> {
  const { signal, scope } = options;
  if (signal.aborted) return;
  options.assertCurrent?.();
  const domains = scope?.domains ?? db.prepare('SELECT DISTINCT data_domain FROM work_generations').pluck().all() as string[];
  const openDomains = domains.filter(domain => recoveryWriteAllowed(db, domain));
  if (openDomains.length === 0) return;
  const stages = db.prepare(`SELECT event.event_id, work.data_domain,
      COALESCE(origin.root, ref.root_event_id, work.root_id) AS root,
      COALESCE(origin.event_id, ref.cause_event_id, event.causation_id) AS cause,
      COALESCE(origin.hops, 0) AS hops, json_extract(event.payload,'$.type') AS kind,
      resume.work_id, resume.generation, resume.question_id, resume.answer_event_id, resume.phase
    FROM outbox item
    JOIN domain_events event USING (event_id)
    JOIN resume_intents resume ON resume.question_id=event.aggregate_id
      AND resume.work_id=json_extract(event.payload,'$.work_id') AND resume.generation=json_extract(event.payload,'$.generation')
      AND resume.question_id=json_extract(event.payload,'$.question_id') AND resume.answer_event_id=json_extract(event.payload,'$.answer_event_id')
    JOIN work_generations work USING (work_id,generation)
    JOIN answer_receipts answer ON answer.work_id=work.work_id AND answer.generation=work.generation
      AND answer.account_id=work.account_id AND answer.data_domain=work.data_domain
      AND answer.question_id=resume.question_id AND answer.hub_answer_event_id=resume.answer_event_id
      AND answer.validity='verified' AND answer.disposition='proceed'
    LEFT JOIN work_refs ref ON ref.work_id=work.work_id AND ref.generation=work.generation
      AND ref.account_id=work.account_id AND ref.data_domain=work.data_domain
    LEFT JOIN hub_events origin ON origin.event_id=ref.cause_event_id AND origin.kind='work.requested'
      AND origin.generation=work.generation
    WHERE item.destination='hub' AND item.result IS NULL AND resume.state='ready'
      AND (work.control_state='running' OR (work.control_state='stopped'
        AND work.attempt_closed=1 AND work.process_tree_stopped=1 AND work.effects_reconciled=1))
      AND event.account_id=work.account_id AND event.data_domain=work.data_domain AND event.schema_version LIKE '1.%'
      AND (@account IS NULL OR work.account_id=@account)
      AND work.data_domain IN (SELECT value FROM json_each(@domains))
      AND NOT EXISTS (SELECT 1 FROM work_generations newer WHERE newer.work_id=work.work_id AND newer.generation>work.generation)
      AND ((resume.phase='answer' AND json_extract(event.payload,'$.type')='answer.verified'
        AND event.causation_id=answer.intent_id AND event.aggregate_version=answer.question_version)
      OR (resume.phase='evidence_ready' AND json_extract(event.payload,'$.type')='evidence.ready'
        AND event.causation_id=resume.answer_event_id AND event.aggregate_version=resume.generation
        AND json_extract(event.payload,'$.evidence_ref')=resume.evidence_ref))
    ORDER BY event.seq LIMIT 32`).all({ account: scope?.accountId ?? null, domains: JSON.stringify(openDomains) }) as ReadyStage[];

  for (const stage of stages) {
    if (signal.aborted) break;
    if (!recoveryWriteAllowed(db, stage.data_domain)) continue;
    function assertWritable() {
      signal.throwIfAborted();
      options.assertCurrent?.();
      assertRecoveryWriteAllowed(db, stage.data_domain);
    }
    const wireId = stageKey(stage);
    const publisher: HubPublisher = {
      async postEvent(body) {
        const acknowledgment = await hub.postEvent({ ...body, id: wireId }, signal);
        if (!acknowledgment.routed.includes(RESUME_RULE)) throw new Error('HUB_CONTINUATION_UNROUTED');
        return acknowledgment;
      },
    };
    try {
      const result = await publishHubEvent(db, publisher, {
        event_id: stage.event_id, kind: stage.kind, root: stage.root,
        cause: stage.phase === 'evidence_ready' ? stageKey(stage, 'answer') : stage.cause,
        generation: stage.generation, hops: stage.hops, stage_key: wireId,
      }, options.now().toISOString(), assertWritable);
      withImmediateTransaction(db, () => {
        assertWritable();
        ackOutbox(db, stage.event_id, 'hub', result);
      });
    } catch (error) {
      if (signal.aborted) break;
      if (!(error instanceof Error) || !['RECOVERY_WRITE_BLOCKED', 'HUB_CONTINUATION_UNROUTED'].includes(error.message)) throw error;
    }
  }
}
