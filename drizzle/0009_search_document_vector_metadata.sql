-- Rebuild search_document_vectors with one partition per source type and the
-- search document ID as its primary key.
--
-- 0001 made project_id, board_id, task_id and source_type all vec0 partition
-- keys. vec0 gives every distinct partition its own chunk preallocated for
-- 1024 vectors, so each task got its own ~1.5 MB chunk holding a handful of
-- vectors, and a KNN query without a task_id constraint read every chunk.
-- project_id, board_id and task_id become metadata columns, which vec0 still
-- filters during KNN. Metadata TEXT columns reject NULL, so board vectors
-- store '' as their task_id.
--
-- search_document_id becomes the vec0 TEXT primary key. As an auxiliary
-- column, every DELETE ... WHERE search_document_id = ? scanned all vectors;
-- as the primary key it is a unique index lookup, and a document can hold
-- only one vector.
--
-- vec0 tables cannot be renamed, so the vectors are staged in a plain table,
-- the vec0 table is recreated under the same name, and the vectors are copied
-- back without re-embedding. Vectors whose search document no longer exists
-- are dropped, and only the first vector of any duplicated document is kept.
-- The freed pages stay in the file until VACUUM (npm run db:vacuum).
CREATE TABLE `search_document_vectors_rebuild` AS
SELECT
  `source_type`,
  `project_id`,
  `board_id`,
  COALESCE(`task_id`, '') AS `task_id`,
  `search_document_id`,
  `embedding`
FROM `search_document_vectors`
WHERE `search_document_id` IN (SELECT `id` FROM `search_documents`);

DROP TABLE `search_document_vectors`;

CREATE VIRTUAL TABLE `search_document_vectors` USING vec0(
  search_document_id TEXT PRIMARY KEY,
  source_type TEXT PARTITION KEY,
  project_id TEXT,
  board_id TEXT,
  task_id TEXT,
  embedding FLOAT[384]
);

INSERT INTO `search_document_vectors` (
  `source_type`,
  `project_id`,
  `board_id`,
  `task_id`,
  `search_document_id`,
  `embedding`
)
SELECT
  `source_type`,
  `project_id`,
  `board_id`,
  `task_id`,
  `search_document_id`,
  `embedding`
FROM `search_document_vectors_rebuild`
WHERE `rowid` IN (
  SELECT MIN(`rowid`)
  FROM `search_document_vectors_rebuild`
  GROUP BY `search_document_id`
);

DROP TABLE `search_document_vectors_rebuild`;
