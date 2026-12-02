ALTER TABLE effect_dispatches ADD COLUMN control_receipt_id TEXT REFERENCES control_receipts(receipt_id);
ALTER TABLE execution_grants ADD COLUMN delivery_plan_only INTEGER NOT NULL DEFAULT 0
  CHECK (delivery_plan_only IN (0, 1) AND (delivery_plan_only = 0 OR
    (subject_kind = 'work' AND phase = 'delivery' AND next_action = 'publish_pr')));

CREATE TABLE work_scope_proposals (
  proposal_id TEXT PRIMARY KEY REFERENCES control_proposals(proposal_id),
  intent_id TEXT NOT NULL REFERENCES effect_intents(intent_id),
  caller_id TEXT NOT NULL,
  auth_epoch INTEGER NOT NULL CHECK(auth_epoch >= 0),
  preview_hash TEXT NOT NULL CHECK(length(preview_hash) = 64),
  project_hash TEXT NOT NULL CHECK(length(project_hash) = 64),
  work_revision INTEGER NOT NULL CHECK(work_revision >= 0),
  decision TEXT NOT NULL CHECK(decision IN ('once', 'project', 'reject')),
  authorization_expires_at TEXT,
  stage_command_id TEXT NOT NULL UNIQUE REFERENCES command_inbox(command_id),
  apply_command_id TEXT UNIQUE REFERENCES command_inbox(command_id),
  control_receipt_id TEXT UNIQUE REFERENCES control_receipts(receipt_id),
  mandate_id TEXT UNIQUE REFERENCES mandates(mandate_id),
  applied_at TEXT,
  consumed_dispatch_seq INTEGER UNIQUE REFERENCES effect_dispatches(dispatch_seq),
  consumed_at TEXT,
  CHECK ((decision = 'reject') = (authorization_expires_at IS NULL)),
  CHECK ((apply_command_id IS NULL) = (control_receipt_id IS NULL)),
  CHECK ((apply_command_id IS NULL) = (applied_at IS NULL)),
  CHECK ((decision = 'project' AND applied_at IS NOT NULL) = (mandate_id IS NOT NULL)),
  CHECK ((consumed_dispatch_seq IS NULL) = (consumed_at IS NULL)),
  CHECK (consumed_at IS NULL OR (decision = 'once' AND applied_at IS NOT NULL))
) STRICT;

CREATE INDEX work_scope_proposals_exact ON work_scope_proposals(intent_id, preview_hash) WHERE applied_at IS NOT NULL;
CREATE INDEX work_scope_proposals_project ON work_scope_proposals(project_hash) WHERE mandate_id IS NOT NULL;
