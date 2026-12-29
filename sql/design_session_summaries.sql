-- The parent tracks transcript availability. This row tracks the optional summary.
CREATE TABLE IF NOT EXISTS design_session_summaries (
  sessionId TEXT PRIMARY KEY REFERENCES design_sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('summarizing','ready','summary_failed','transcribed','no_speech'))
);
