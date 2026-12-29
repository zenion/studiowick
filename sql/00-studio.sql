CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY, login TEXT NOT NULL COLLATE NOCASE UNIQUE, epoch TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  role TEXT NOT NULL CHECK(role IN ('owner','lead','contributor','viewer'))
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY, memberId TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_by_member ON sessions(memberId);
CREATE TABLE IF NOT EXISTS login (
  state TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL,
  next TEXT NOT NULL DEFAULT '/'
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY, thread TEXT NOT NULL, actor TEXT NOT NULL,
  text TEXT NOT NULL, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_by_thread ON comments(thread, id);
