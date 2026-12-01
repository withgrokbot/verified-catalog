-- 0036 crawl-level last-seen marker for term history (written by scripts/weekly-crawl/term_history.py).
-- Additive and idempotent. Does not alter or delete term_history rows.
--
-- One row (id=1): crawled_at is the latest terms crawl that was applied. Unchanged terms no longer bump
-- per-row last_seen; the Worker derives last_checked for a still-open term from this receipt's timestamp
-- (and first_seen / last_seen already stored on term_history rows). When terms change, the writer stamps
-- the previous row's last_seen from the previous crawl's observation of that endpoint when available.
CREATE TABLE IF NOT EXISTS term_history_crawl (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  crawled_at TEXT NOT NULL,
  observed INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
