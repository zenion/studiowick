CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'task' CHECK (type IN ('bug', 'feature', 'task', 'idea')),
  status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox', 'todo', 'in_progress', 'done')),
  priority TEXT NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high')),
  area TEXT NOT NULL DEFAULT '',
  assigneeId TEXT,
  docPath TEXT NOT NULL DEFAULT '',
  section TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  writeKey TEXT NOT NULL UNIQUE,
  createdBy TEXT NOT NULL,
  requestId TEXT,
  fingerprint TEXT,
  UNIQUE (createdBy, requestId)
) STRICT;

CREATE TABLE IF NOT EXISTS task_history (
  taskId INTEGER NOT NULL REFERENCES tasks(id),
  version INTEGER NOT NULL,
  at TEXT NOT NULL,
  source TEXT NOT NULL,
  changes TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (taskId, version)
) STRICT;
