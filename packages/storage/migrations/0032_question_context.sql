CREATE TABLE question_context (
  question_id TEXT NOT NULL,
  question_version INTEGER NOT NULL CHECK(question_version >= 0),
  title TEXT,
  summary TEXT,
  recommendation TEXT,
  basis_summary TEXT,
  source_locator TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (question_id, question_version),
  FOREIGN KEY (question_id, question_version) REFERENCES question_bindings(question_id, question_version)
) STRICT;
