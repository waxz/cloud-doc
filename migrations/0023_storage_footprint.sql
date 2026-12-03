-- Rebuild pages_fts with detail='column' (omits per-token position lists from the FTS5 inverted index
-- while preserving prefix search, BM25 ranking, and snippet() highlighting).
CREATE VIRTUAL TABLE pages_fts_v2 USING fts5 (
  page_id UNINDEXED,
  project_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2',
  detail = 'column'
);
INSERT INTO pages_fts_v2 (page_id, project_id, title, body)
  SELECT page_id, project_id, title, body FROM pages_fts;
DROP TABLE pages_fts;
ALTER TABLE pages_fts_v2 RENAME TO pages_fts;
