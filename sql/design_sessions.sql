-- Session material stays out of general activity. The reader checks access separately.
CREATE TABLE IF NOT EXISTS design_sessions (
  id TEXT PRIMARY KEY,
  recordedAt TEXT NOT NULL,
  manifest TEXT NOT NULL,
  total INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','ready','failed'))
);
CREATE TABLE IF NOT EXISTS design_parts (
  sessionId TEXT NOT NULL REFERENCES design_sessions(id) ON DELETE CASCADE,
  part TEXT NOT NULL,
  segments TEXT NOT NULL,
  PRIMARY KEY(sessionId, part)
);
CREATE TABLE IF NOT EXISTS design_reviews (
  sessionId TEXT NOT NULL REFERENCES design_sessions(id) ON DELETE CASCADE,
  memberId TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  itemId TEXT NOT NULL,
  selected INTEGER NOT NULL,
  note TEXT NOT NULL,
  PRIMARY KEY(sessionId, memberId, itemId)
);
