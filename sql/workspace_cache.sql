-- Disposable verified Git data. Invalidating the header also evicts all
-- pages. One page per row keeps the collection below D1's per-row limit.
CREATE TABLE IF NOT EXISTS doc_cache (
  source TEXT PRIMARY KEY,
  revision TEXT,
  checked INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS doc_pages (
  source TEXT NOT NULL REFERENCES doc_cache(source) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  page TEXT NOT NULL,
  PRIMARY KEY (source, position)
);
