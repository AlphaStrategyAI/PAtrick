import { appendDomainEvent, type SqliteDatabase } from '@patrick/storage';
import type { VaultRecord } from './connection.js';

/** Close unresolved file work in the same transaction that changes its Vault binding. */
export function invalidateVaultFileEdits(db: SqliteDatabase, vault: VaultRecord, at: string): void {
  const edits = db.prepare(`UPDATE edit_intents SET closed_at=?,updated_at=?
    WHERE vault_id=? AND account_id=? AND data_domain=? AND closed_at IS NULL
      AND (SELECT file_state FROM edit_receipts WHERE edit_id=edit_intents.edit_id ORDER BY receipt_revision DESC LIMIT 1)
        IN ('preparing','awaiting_save','invalid','conflict')
    RETURNING edit_id`).all(at, at, vault.vault_id, vault.account_id, vault.data_domain) as { edit_id: string }[];
  if (!edits.length) return;

  const stopPlacement = db.prepare(`UPDATE draft_intents SET write_state='conflict',updated_at=?
    WHERE edit_id=? AND write_state='pending'`);
  const recordConflict = db.prepare(`INSERT INTO edit_receipts (edit_id,receipt_revision,file_state,file_proof_ref,
    business_state,candidate_id,result_ref,projection_state,projection_intent_id,projection_revision,superseded_by,created_at)
    SELECT edit_id,receipt_revision+1,'conflict',NULL,
      business_state,candidate_id,result_ref,projection_state,projection_intent_id,projection_revision,superseded_by,?
    FROM edit_receipts
    WHERE edit_id=? AND receipt_revision=(SELECT MAX(receipt_revision) FROM edit_receipts WHERE edit_id=?)
      AND file_state<>'conflict'
    RETURNING receipt_revision`);
  for (const { edit_id: editId } of edits) {
    stopPlacement.run(at, editId);
    const receipt = recordConflict.get(at, editId, editId) as { receipt_revision: number } | undefined;
    if (receipt) appendDomainEvent(db, {
      eventId: `edit.receipt:${editId}:${receipt.receipt_revision}`,
      aggregateId: editId,
      aggregateVersion: receipt.receipt_revision,
      accountId: vault.account_id,
      dataDomain: vault.data_domain,
      payload: { type: 'edit.receipt.changed', edit_id: editId, file_state: 'conflict' },
      destination: 'vault',
    });
  }
}
