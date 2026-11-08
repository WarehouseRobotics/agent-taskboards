CREATE TABLE `task_sessions` (
  `id` TEXT PRIMARY KEY NOT NULL,
  `project_id` TEXT NOT NULL,
  `board_id` TEXT NOT NULL,
  `task_id` TEXT NOT NULL,
  `session_id` TEXT NOT NULL,
  `client_type` TEXT NOT NULL,
  `harness_home_dir` TEXT NOT NULL,
  `cwd` TEXT,
  `repository_path` TEXT,
  `branch` TEXT,
  `metadata` TEXT NOT NULL DEFAULT '{}',
  `started_at` INTEGER NOT NULL DEFAULT (CAST(unixepoch() * 1000 AS INTEGER)),
  `last_seen_at` INTEGER NOT NULL DEFAULT (CAST(unixepoch() * 1000 AS INTEGER)),
  `ended_at` INTEGER,
  `created_at` INTEGER NOT NULL DEFAULT (CAST(unixepoch() * 1000 AS INTEGER)),
  `updated_at` INTEGER NOT NULL DEFAULT (CAST(unixepoch() * 1000 AS INTEGER)),
  FOREIGN KEY (`project_id`) REFERENCES `projects` (`id`) ON UPDATE NO ACTION ON DELETE CASCADE,
  FOREIGN KEY (`board_id`) REFERENCES `boards` (`id`) ON UPDATE NO ACTION ON DELETE CASCADE,
  FOREIGN KEY (`task_id`) REFERENCES `tasks` (`id`) ON UPDATE NO ACTION ON DELETE CASCADE
);

CREATE INDEX `task_sessions_task_created_idx` ON `task_sessions` (`task_id`, `created_at`);
CREATE INDEX `task_sessions_client_session_idx` ON `task_sessions` (`client_type`, `session_id`);
CREATE UNIQUE INDEX `task_sessions_task_client_session_unique` ON `task_sessions` (`task_id`, `client_type`, `session_id`);
