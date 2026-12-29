-- Retain only the retired ID. Delayed audio events cannot republish a deleted session.
CREATE TABLE IF NOT EXISTS design_session_deletions (
  id TEXT PRIMARY KEY
);
