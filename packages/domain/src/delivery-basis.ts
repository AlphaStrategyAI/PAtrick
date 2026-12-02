import type { SqliteDatabase } from '@patrick/storage';

export type DeliveryBasis = {
  source_event_id: string;
  source_id: string;
  source_target: string;
  revision_id: string;
  content_hash: string;
  config_revision: number;
  basis_hash: string;
  evidence_watermark: number;
  attempt_id: string | null;
  created_at: string;
};

export function readCurrentDeliveryBasis(db: SqliteDatabase, scope: {
  workId: string; generation: number; accountId: string; domain: string;
}): DeliveryBasis | undefined {
  return db.prepare(`SELECT e.event_id AS source_event_id,s.source_id,s.normalized_target AS source_target,
    sr.revision_id,sr.content_hash,s.config_revision,b.basis_hash,b.evidence_watermark,
    w.current_attempt_id AS attempt_id,w.created_at
    FROM work_generations w JOIN judgment_bases b ON b.work_id=w.work_id AND b.generation=w.generation
    LEFT JOIN work_refs ref ON ref.work_id=w.work_id
    JOIN domain_events e ON e.event_id=COALESCE(ref.cause_event_id,w.root_id)
      AND e.account_id=w.account_id AND e.data_domain=w.data_domain
    JOIN outbox o ON o.event_id=e.event_id AND o.destination='source-work'
    JOIN source_revisions sr ON e.event_id='work:' || sr.revision_id AND sr.object_id=e.aggregate_id AND sr.observed_seq=e.aggregate_version
    JOIN source_objects so ON so.source_id=sr.source_id AND so.object_id=sr.object_id AND so.observed_seq=sr.observed_seq
    JOIN source_configs s ON s.source_id=sr.source_id
    WHERE w.work_id=@workId AND w.generation=@generation AND w.account_id=@accountId AND w.data_domain=@domain
      AND b.account_id=w.account_id AND b.data_domain=w.data_domain
      AND sr.account_id=w.account_id AND sr.data_domain=w.data_domain
      AND s.account_id=w.account_id AND s.data_domain=w.data_domain AND s.enabled=1
      AND sr.tombstone=0 AND so.tombstone=0 AND json_extract(e.payload, '$.admitted')=1
      AND ((ref.work_id IS NULL AND w.work_id=e.event_id) OR (
        ref.account_id=w.account_id AND ref.data_domain=w.data_domain AND ref.generation=w.generation
        AND ref.source_id=sr.source_id AND ref.object_id=sr.object_id AND ref.source_revision=sr.revision_id
        AND s.status='enabled'
      ))`).get(scope) as DeliveryBasis | undefined;
}
