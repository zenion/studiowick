-- Disposable full-text projections. bucket is a private routing token, never
-- part of user input. Each recording is replaced and retired independently.
CREATE VIRTUAL TABLE IF NOT EXISTS studio_passages USING fts5(
  title, heading, body, keywords, bucket, kind UNINDEXED, itemId UNINDEXED,
  meta UNINDEXED, memberId UNINDEXED,
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS studio_search_state (
  bucket TEXT PRIMARY KEY,
  revision TEXT,
  ticket TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO studio_search_state(bucket) VALUES ('documents'), ('tasks');

-- These tickets are invalidated in the transaction that changes the source.
-- Workers rebuild on demand. No virtual-table writes in SQL triggers.
CREATE TRIGGER IF NOT EXISTS search_task_create AFTER INSERT ON tasks BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_task_change AFTER UPDATE ON tasks BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_task_delete AFTER DELETE ON tasks BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_task_history AFTER INSERT ON task_history WHEN NEW.note<>'' BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_task_note_change AFTER UPDATE OF note ON task_history BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_task_note_delete AFTER DELETE ON task_history WHEN OLD.note<>'' BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_login_change AFTER UPDATE OF login ON members WHEN OLD.login<>NEW.login BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_member_delete AFTER DELETE ON members BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='tasks';
END;
CREATE TRIGGER IF NOT EXISTS search_discussion AFTER INSERT ON comments BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='documents';
END;
CREATE TRIGGER IF NOT EXISTS search_discussion_change AFTER UPDATE ON comments BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='documents';
END;
CREATE TRIGGER IF NOT EXISTS search_discussion_delete AFTER DELETE ON comments BEGIN
  UPDATE studio_search_state SET revision=NULL,ticket=hex(randomblob(16)) WHERE bucket='documents';
END;
