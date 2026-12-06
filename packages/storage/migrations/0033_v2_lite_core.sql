CREATE TABLE workspace_docs (
  path TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  frontmatter_json TEXT NOT NULL DEFAULT '{}',
  sha256 TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_workspace_docs_kind ON workspace_docs(kind);

CREATE VIRTUAL TABLE docs_fts USING fts5(
  path UNINDEXED,
  kind UNINDEXED,
  title,
  summary,
  body,
  tags,
  tokenize='trigram'
);

CREATE TABLE local_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  subject TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  root TEXT,
  cause TEXT,
  generation INTEGER,
  hops INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_local_events_type_subject ON local_events(type, subject);

CREATE TABLE local_runs (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_name TEXT NOT NULL,
  rule_group TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  subject TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'awaiting_answer', 'done', 'nothing', 'failed', 'cancelled')),
  claim_id TEXT,
  claim_token TEXT,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  active_key TEXT GENERATED ALWAYS AS (
    CASE WHEN state IN ('queued', 'claimed', 'awaiting_answer') THEN rule_name || ':' || subject ELSE NULL END
  ) VIRTUAL
);

CREATE UNIQUE INDEX idx_local_runs_active_key ON local_runs(active_key) WHERE active_key IS NOT NULL;
CREATE INDEX idx_local_runs_queue ON local_runs(state, priority DESC, run_id ASC);

CREATE TABLE local_run_events (
  run_id INTEGER NOT NULL REFERENCES local_runs(run_id) ON DELETE CASCADE,
  event_seq INTEGER NOT NULL REFERENCES local_events(seq) ON DELETE CASCADE,
  PRIMARY KEY (run_id, event_seq)
);

CREATE TABLE local_cards (
  card_id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES local_runs(run_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  options_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'cancelled')),
  choice INTEGER,
  chosen TEXT,
  answer_text TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE INDEX idx_local_cards_run_state ON local_cards(run_id, state);

CREATE TABLE local_timers (
  timer_key TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES local_runs(run_id) ON DELETE CASCADE,
  about TEXT NOT NULL DEFAULT '',
  fire_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'fired', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_local_timers_due ON local_timers(state, fire_at);

CREATE TABLE work_causality (
  trace_id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  run_id INTEGER,
  parent_trace_id INTEGER,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_work_causality_work ON work_causality(work_id, generation, trace_id);

CREATE TABLE spend_logs (
  spend_id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id TEXT,
  consultation_id TEXT,
  run_id INTEGER,
  backend TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ok', 'quota_exceeded', 'error')),
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_spend_logs_created ON spend_logs(created_at DESC);
CREATE INDEX idx_spend_logs_work ON spend_logs(work_id);
