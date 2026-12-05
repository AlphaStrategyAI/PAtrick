CREATE TABLE approved_http_targets (
  account_id TEXT NOT NULL,
  data_domain TEXT NOT NULL,
  connector_type TEXT NOT NULL CHECK(connector_type IN ('rss', 'webpage')),
  normalized_url TEXT NOT NULL CHECK(length(normalized_url) > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, data_domain, connector_type, normalized_url)
) STRICT;

CREATE TABLE source_schedule (
  source_id TEXT PRIMARY KEY REFERENCES source_configs(source_id),
  account_id TEXT NOT NULL,
  data_domain TEXT NOT NULL,
  connector_type TEXT NOT NULL CHECK(connector_type IN ('github', 'directory', 'rss', 'webpage')),
  config_revision INTEGER NOT NULL CHECK(config_revision > 0),
  lease_token TEXT,
  lease_until TEXT,
  next_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((lease_token IS NULL) = (lease_until IS NULL))
) STRICT;

CREATE INDEX source_schedule_due
  ON source_schedule(account_id, data_domain, next_at);

CREATE TABLE delivery_targets (
  target_id TEXT PRIMARY KEY CHECK(length(target_id) > 0),
  account_id TEXT NOT NULL,
  data_domain TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('github')),
  repo_owner TEXT NOT NULL CHECK(length(repo_owner) > 0),
  repo_name TEXT NOT NULL CHECK(length(repo_name) > 0),
  repo_id TEXT NOT NULL CHECK(length(repo_id) > 0),
  base_ref TEXT NOT NULL CHECK(length(base_ref) > 0),
  write_policy TEXT NOT NULL CHECK(write_policy IN ('ruleset', 'pat-single-branch')),
  ruleset_id INTEGER CHECK(ruleset_id IS NULL OR ruleset_id > 0),
  app_id INTEGER CHECK(app_id IS NULL OR app_id > 0),
  credential_ref TEXT,
  config_revision INTEGER NOT NULL CHECK(config_revision >= 1),
  status TEXT NOT NULL CHECK(status IN ('enabled', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, data_domain, provider)
) STRICT;
