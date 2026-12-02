import type { SqliteDatabase } from '@patrick/storage';

export type ScopeDecision = 'once' | 'project' | 'reject';
export type ScopeProposal = {
  proposal_id: string;
  intent_id: string;
  caller_id: string;
  auth_epoch: number;
  preview_hash: string;
  project_hash: string;
  work_revision: number;
  decision: ScopeDecision;
  authorization_expires_at: string | null;
  stage_command_id: string;
  apply_command_id: string | null;
  control_receipt_id: string | null;
  mandate_id: string | null;
  applied_at: string | null;
  consumed_at: string | null;
};

export function scopeResult(row: ScopeProposal | undefined) {
  if (!row?.control_receipt_id || !row.applied_at) return null;
  return { decision: row.decision, control_receipt_id: row.control_receipt_id, mandate_id: row.mandate_id,
    applied_at: row.applied_at, consumed_at: row.consumed_at, authorization_expires_at: row.authorization_expires_at };
}

export function isWorkScopeMandate(db: SqliteDatabase, mandateId: string): boolean {
  return !!db.prepare('SELECT 1 FROM work_scope_proposals WHERE mandate_id=?').get(mandateId);
}

export function workScopeDecision(db: SqliteDatabase, input: {
  accountId: string; domain: string; intentId: string; previewHash: string; projectHash: string; resource: string;
  typeId: string; configVersion: number; action: string; now: string;
}): { state: 'awaiting_approval' | 'approved' | 'expired' | 'rejected'; proposal?: ScopeProposal } {
  const currentOwner = `JOIN control_proposals p USING (proposal_id)
    JOIN accounts a ON a.account_id=p.account_id AND a.auth_epoch=s.auth_epoch AND a.policy_revision=p.base_revision
    JOIN caller_scopes c ON c.account_id=a.account_id AND c.caller_id=s.caller_id AND c.permission='owner'
      AND c.data_domain=p.scope AND c.revoked_at IS NULL`;
  const exact = db.prepare(`SELECT s.* FROM work_scope_proposals s ${currentOwner}
    WHERE p.account_id=@accountId AND p.scope=@domain AND s.intent_id=@intentId AND s.preview_hash=@previewHash
      AND s.applied_at IS NOT NULL ORDER BY s.applied_at DESC,s.rowid DESC LIMIT 1`).get({ ...input }) as ScopeProposal | undefined;
  if (exact?.decision === 'reject') return { state: 'rejected', proposal: exact };
  if (exact?.decision === 'once' && Date.parse(exact.authorization_expires_at!) > Date.parse(input.now)) {
    return { state: 'approved', proposal: exact };
  }

  const project = db.prepare(`SELECT s.* FROM work_scope_proposals s ${currentOwner}
    JOIN mandates m ON m.mandate_id=s.mandate_id AND m.account_id=p.account_id AND m.data_domain=p.scope
    WHERE p.account_id=@accountId AND p.scope=@domain AND s.project_hash=@projectHash AND s.authorization_expires_at>@now
      AND m.type_id=@typeId AND m.config_version=@configVersion AND m.status='active' AND m.expires_at=s.authorization_expires_at
      AND m.budget_micros=0 AND m.actions_json=json_array(@action) AND m.effects_json=json_array(@action)
      AND m.resources_json=json_array(@resource) AND m.domains_json=json_array(@domain)
    ORDER BY s.applied_at DESC,s.rowid DESC LIMIT 1`).get({ ...input }) as ScopeProposal | undefined;
  if (project) return { state: 'approved', proposal: project };
  if (exact?.authorization_expires_at && Date.parse(exact.authorization_expires_at) <= Date.parse(input.now)) {
    return { state: 'expired', proposal: exact };
  }
  const staged = db.prepare(`SELECT p.expires_at FROM work_scope_proposals s ${currentOwner}
    WHERE p.account_id=@accountId AND p.scope=@domain AND s.intent_id=@intentId AND s.preview_hash=@previewHash
      AND s.applied_at IS NULL ORDER BY s.rowid DESC LIMIT 1`).get({ ...input }) as { expires_at: string } | undefined;
  if (staged && staged.expires_at <= input.now) return { state: 'expired' };
  return { state: 'awaiting_approval' };
}

export function publishedWorkScope(db: SqliteDatabase, intentId: string): ScopeProposal | undefined {
  return db.prepare(`SELECT s.* FROM effect_dispatches d JOIN work_scope_proposals s USING (control_receipt_id)
    WHERE d.intent_id=? AND d.phase='create_pr'`).get(intentId) as ScopeProposal | undefined;
}
