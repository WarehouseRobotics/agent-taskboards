import { relations, sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";

export const actorTypes = ["human", "agent", "system"] as const;
export type ActorType = (typeof actorTypes)[number];

export const taskPriorities = ["low", "normal", "high", "urgent"] as const;
export type TaskPriority = (typeof taskPriorities)[number];

export const searchSourceTypes = [
  "project",
  "board",
  "task",
  "comment",
  "activity",
] as const;
export type SearchSourceType = (typeof searchSourceTypes)[number];

// `stale` is reserved for future background reindex flows where canonical
// text has changed but derived vectors have not been rebuilt yet.
export const embeddingStatuses = ["pending", "indexed", "stale", "error"] as const;
export type EmbeddingStatus = (typeof embeddingStatuses)[number];

export type JsonObject = Record<string, unknown>;
export type JsonArray = unknown[];

const id = (name = "id") =>
  text(name)
    .primaryKey()
    .$defaultFn(() => nanoid());

const timestamp = (name: string) =>
  integer(name, { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date());

const updatedTimestamp = (name = "updated_at") =>
  timestamp(name).$onUpdateFn(() => new Date());

const nullableTimestamp = (name: string) =>
  integer(name, { mode: "timestamp_ms" });

const jsonObject = (name: string) =>
  text(name, { mode: "json" })
    .$type<JsonObject>()
    .notNull()
    .default(sql`'{}'`)
    .$defaultFn(() => ({}));

const jsonArray = (name: string) =>
  text(name, { mode: "json" })
    .$type<JsonArray>()
    .notNull()
    .default(sql`'[]'`)
    .$defaultFn(() => []);

export const projects = sqliteTable(
  "projects",
  {
    id: id(),
    name: text("name").notNull(),
    description: text("description"),
    repositoryPath: text("repository_path"),
    defaultBranch: text("default_branch"),
    metadata: jsonObject("metadata"),
    archivedAt: nullableTimestamp("archived_at"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    activeIdx: index("projects_active_idx").on(table.archivedAt),
    nameIdx: index("projects_name_idx").on(table.name),
    nameUnique: uniqueIndex("projects_name_unique").on(table.name),
  }),
);

export const boards = sqliteTable(
  "boards",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    metadata: jsonObject("metadata"),
    archivedAt: nullableTimestamp("archived_at"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    projectIdx: index("boards_project_idx").on(table.projectId),
    projectActiveIdx: index("boards_project_active_idx").on(
      table.projectId,
      table.archivedAt,
    ),
    projectNameUnique: uniqueIndex("boards_project_name_unique").on(
      table.projectId,
      table.name,
    ),
  }),
);

export const boardCheckpoints = sqliteTable(
  "board_checkpoints",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    snapshotVersion: integer("snapshot_version").notNull(),
    snapshot: jsonObject("snapshot"),
    summary: jsonObject("summary"),
    creatorType: text("creator_type").$type<ActorType>().notNull(),
    creatorName: text("creator_name"),
    creatorRef: text("creator_ref"),
    metadata: jsonObject("metadata"),
    createdAt: timestamp("created_at"),
  },
  (table) => ({
    projectIdx: index("board_checkpoints_project_idx").on(table.projectId),
    boardCreatedIdx: index("board_checkpoints_board_created_idx").on(
      table.boardId,
      table.createdAt,
    ),
  }),
);

export const boardColumns = sqliteTable(
  "board_columns",
  {
    id: id(),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull(),
    isDone: integer("is_done", { mode: "boolean" }).notNull().default(false),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    boardPositionIdx: index("board_columns_board_position_idx").on(
      table.boardId,
      table.position,
    ),
    boardKeyUnique: uniqueIndex("board_columns_board_key_unique").on(
      table.boardId,
      table.key,
    ),
  }),
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    columnId: text("column_id")
      .notNull()
      .references(() => boardColumns.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    position: integer("position").notNull(),
    priority: text("priority").$type<TaskPriority>().notNull().default("normal"),
    labels: jsonArray("labels"),
    externalReferences: jsonArray("external_references"),
    metadata: jsonObject("metadata"),
    completedAt: nullableTimestamp("completed_at"),
    archivedAt: nullableTimestamp("archived_at"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    projectIdx: index("tasks_project_idx").on(table.projectId),
    boardIdx: index("tasks_board_idx").on(table.boardId),
    boardColumnPositionIdx: index("tasks_board_column_position_idx").on(
      table.boardId,
      table.columnId,
      table.position,
    ),
    boardActiveIdx: index("tasks_board_active_idx").on(
      table.boardId,
      table.archivedAt,
    ),
  }),
);

export const taskComments = sqliteTable(
  "task_comments",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    authorType: text("author_type").$type<ActorType>().notNull(),
    authorName: text("author_name"),
    authorRef: text("author_ref"),
    body: text("body").notNull(),
    metadata: jsonObject("metadata"),
    createdAt: timestamp("created_at"),
  },
  (table) => ({
    taskCreatedIdx: index("task_comments_task_created_idx").on(
      table.taskId,
      table.createdAt,
    ),
    projectCreatedIdx: index("task_comments_project_created_idx").on(
      table.projectId,
      table.createdAt,
    ),
  }),
);

export const taskActivity = sqliteTable(
  "task_activity",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    actorType: text("actor_type").$type<ActorType>().notNull().default("system"),
    actorName: text("actor_name"),
    actorRef: text("actor_ref"),
    eventType: text("event_type").notNull(),
    summary: text("summary").notNull(),
    data: jsonObject("data"),
    createdAt: timestamp("created_at"),
  },
  (table) => ({
    taskCreatedIdx: index("task_activity_task_created_idx").on(
      table.taskId,
      table.createdAt,
    ),
    projectCreatedIdx: index("task_activity_project_created_idx").on(
      table.projectId,
      table.createdAt,
    ),
    eventTypeIdx: index("task_activity_event_type_idx").on(table.eventType),
  }),
);

export const taskAttachments = sqliteTable(
  "task_attachments",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    relativePath: text("relative_path").notNull(),
    originalName: text("original_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: timestamp("created_at"),
  },
  (table) => ({
    taskCreatedIdx: index("task_attachments_task_created_idx").on(
      table.taskId,
      table.createdAt,
    ),
    projectCreatedIdx: index("task_attachments_project_created_idx").on(
      table.projectId,
      table.createdAt,
    ),
    relativePathUnique: uniqueIndex("task_attachments_relative_path_unique").on(
      table.relativePath,
    ),
  }),
);

// One row per (task, clientType, sessionId): an agent harness session that
// registered itself against a task. Re-registering upserts the same row.
export const taskSessions = sqliteTable(
  "task_sessions",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    clientType: text("client_type").notNull(),
    harnessHomeDir: text("harness_home_dir").notNull(),
    cwd: text("cwd"),
    repositoryPath: text("repository_path"),
    branch: text("branch"),
    metadata: jsonObject("metadata"),
    startedAt: timestamp("started_at"),
    lastSeenAt: timestamp("last_seen_at"),
    endedAt: nullableTimestamp("ended_at"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    taskCreatedIdx: index("task_sessions_task_created_idx").on(
      table.taskId,
      table.createdAt,
    ),
    clientSessionIdx: index("task_sessions_client_session_idx").on(
      table.clientType,
      table.sessionId,
    ),
    taskClientSessionUnique: uniqueIndex(
      "task_sessions_task_client_session_unique",
    ).on(table.taskId, table.clientType, table.sessionId),
  }),
);

// Prompt libraries own categories and prompts. The Default library is the
// one whose default_key is 'default'; it is seeded from
// api/models/default-prompts.ts on startup and cannot be renamed or deleted.
export const promptLibraries = sqliteTable(
  "prompt_libraries",
  {
    id: id(),
    name: text("name").notNull(),
    position: integer("position").notNull(),
    defaultKey: text("default_key"),
    metadata: jsonObject("metadata"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    nameUnique: uniqueIndex("prompt_libraries_name_unique").on(table.name),
    defaultKeyUnique: uniqueIndex("prompt_libraries_default_key_unique").on(
      table.defaultKey,
    ),
    positionIdx: index("prompt_libraries_position_idx").on(table.position),
  }),
);

export const promptCategories = sqliteTable(
  "prompt_categories",
  {
    id: id(),
    libraryId: text("library_id")
      .notNull()
      .references(() => promptLibraries.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    position: integer("position").notNull(),
    defaultKey: text("default_key"),
    metadata: jsonObject("metadata"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    libraryNameUnique: uniqueIndex("prompt_categories_library_name_unique").on(
      table.libraryId,
      table.name,
    ),
    defaultKeyUnique: uniqueIndex("prompt_categories_default_key_unique").on(
      table.defaultKey,
    ),
    libraryPositionIdx: index("prompt_categories_library_position_idx").on(
      table.libraryId,
      table.position,
    ),
  }),
);

export const prompts = sqliteTable(
  "prompts",
  {
    id: id(),
    libraryId: text("library_id")
      .notNull()
      .references(() => promptLibraries.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    body: text("body").notNull(),
    note: text("note"),
    position: integer("position").notNull(),
    usageCount: integer("usage_count").notNull().default(0),
    lastUsedAt: nullableTimestamp("last_used_at"),
    defaultKey: text("default_key"),
    metadata: jsonObject("metadata"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    // Global on purpose: only the Default library ever carries default keys.
    defaultKeyUnique: uniqueIndex("prompts_default_key_unique").on(
      table.defaultKey,
    ),
    libraryPositionIdx: index("prompts_library_position_idx").on(
      table.libraryId,
      table.position,
    ),
    lastUsedIdx: index("prompts_last_used_idx").on(table.lastUsedAt),
  }),
);

export const promptCategoryLinks = sqliteTable(
  "prompt_category_links",
  {
    id: id(),
    promptId: text("prompt_id")
      .notNull()
      .references(() => prompts.id, { onDelete: "cascade" }),
    categoryId: text("category_id")
      .notNull()
      .references(() => promptCategories.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at"),
  },
  (table) => ({
    promptCategoryUnique: uniqueIndex(
      "prompt_category_links_prompt_category_unique",
    ).on(table.promptId, table.categoryId),
    categoryIdx: index("prompt_category_links_category_idx").on(
      table.categoryId,
    ),
  }),
);

export const searchDocuments = sqliteTable(
  "search_documents",
  {
    id: id(),
    sourceType: text("source_type").$type<SearchSourceType>().notNull(),
    sourceId: text("source_id").notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    boardId: text("board_id").references(() => boards.id, {
      onDelete: "cascade",
    }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "cascade",
    }),
    chunkKey: text("chunk_key").notNull(),
    title: text("title"),
    body: text("body").notNull(),
    bodyHash: text("body_hash").notNull(),
    embeddingModel: text("embedding_model"),
    embeddingDimensions: integer("embedding_dimensions"),
    embeddingStatus: text("embedding_status")
      .$type<EmbeddingStatus>()
      .notNull()
      .default("pending"),
    embeddedAt: nullableTimestamp("embedded_at"),
    embeddingError: text("embedding_error"),
    metadata: jsonObject("metadata"),
    createdAt: timestamp("created_at"),
    updatedAt: updatedTimestamp(),
  },
  (table) => ({
    sourceIdx: index("search_documents_source_idx").on(
      table.sourceType,
      table.sourceId,
    ),
    sourceChunkUnique: uniqueIndex("search_documents_source_chunk_unique").on(
      table.sourceType,
      table.sourceId,
      table.chunkKey,
    ),
    projectIdx: index("search_documents_project_idx").on(table.projectId),
    boardIdx: index("search_documents_board_idx").on(table.boardId),
    taskIdx: index("search_documents_task_idx").on(table.taskId),
    statusIdx: index("search_documents_status_idx").on(table.embeddingStatus),
  }),
);

export const projectsRelations = relations(projects, ({ many }) => ({
  boards: many(boards),
  checkpoints: many(boardCheckpoints),
  tasks: many(tasks),
  comments: many(taskComments),
  activity: many(taskActivity),
  attachments: many(taskAttachments),
  sessions: many(taskSessions),
  searchDocuments: many(searchDocuments),
}));

export const boardsRelations = relations(boards, ({ one, many }) => ({
  project: one(projects, {
    fields: [boards.projectId],
    references: [projects.id],
  }),
  checkpoints: many(boardCheckpoints),
  columns: many(boardColumns),
  tasks: many(tasks),
  comments: many(taskComments),
  activity: many(taskActivity),
  attachments: many(taskAttachments),
  sessions: many(taskSessions),
  searchDocuments: many(searchDocuments),
}));

export const boardCheckpointsRelations = relations(
  boardCheckpoints,
  ({ one }) => ({
    project: one(projects, {
      fields: [boardCheckpoints.projectId],
      references: [projects.id],
    }),
    board: one(boards, {
      fields: [boardCheckpoints.boardId],
      references: [boards.id],
    }),
  }),
);

export const boardColumnsRelations = relations(boardColumns, ({ one, many }) => ({
  board: one(boards, {
    fields: [boardColumns.boardId],
    references: [boards.id],
  }),
  tasks: many(tasks),
}));

export const tasksRelations = relations(tasks, ({ one, many }) => ({
  project: one(projects, {
    fields: [tasks.projectId],
    references: [projects.id],
  }),
  board: one(boards, {
    fields: [tasks.boardId],
    references: [boards.id],
  }),
  column: one(boardColumns, {
    fields: [tasks.columnId],
    references: [boardColumns.id],
  }),
  comments: many(taskComments),
  activity: many(taskActivity),
  attachments: many(taskAttachments),
  sessions: many(taskSessions),
  searchDocuments: many(searchDocuments),
}));

export const taskCommentsRelations = relations(taskComments, ({ one }) => ({
  project: one(projects, {
    fields: [taskComments.projectId],
    references: [projects.id],
  }),
  board: one(boards, {
    fields: [taskComments.boardId],
    references: [boards.id],
  }),
  task: one(tasks, {
    fields: [taskComments.taskId],
    references: [tasks.id],
  }),
}));

export const taskActivityRelations = relations(taskActivity, ({ one }) => ({
  project: one(projects, {
    fields: [taskActivity.projectId],
    references: [projects.id],
  }),
  board: one(boards, {
    fields: [taskActivity.boardId],
    references: [boards.id],
  }),
  task: one(tasks, {
    fields: [taskActivity.taskId],
    references: [tasks.id],
  }),
}));

export const taskAttachmentsRelations = relations(taskAttachments, ({ one }) => ({
  project: one(projects, {
    fields: [taskAttachments.projectId],
    references: [projects.id],
  }),
  board: one(boards, {
    fields: [taskAttachments.boardId],
    references: [boards.id],
  }),
  task: one(tasks, {
    fields: [taskAttachments.taskId],
    references: [tasks.id],
  }),
}));

export const taskSessionsRelations = relations(taskSessions, ({ one }) => ({
  project: one(projects, {
    fields: [taskSessions.projectId],
    references: [projects.id],
  }),
  board: one(boards, {
    fields: [taskSessions.boardId],
    references: [boards.id],
  }),
  task: one(tasks, {
    fields: [taskSessions.taskId],
    references: [tasks.id],
  }),
}));

export const promptLibrariesRelations = relations(
  promptLibraries,
  ({ many }) => ({
    categories: many(promptCategories),
    prompts: many(prompts),
  }),
);

export const promptCategoriesRelations = relations(
  promptCategories,
  ({ one, many }) => ({
    library: one(promptLibraries, {
      fields: [promptCategories.libraryId],
      references: [promptLibraries.id],
    }),
    links: many(promptCategoryLinks),
  }),
);

export const promptsRelations = relations(prompts, ({ one, many }) => ({
  library: one(promptLibraries, {
    fields: [prompts.libraryId],
    references: [promptLibraries.id],
  }),
  links: many(promptCategoryLinks),
}));

export const promptCategoryLinksRelations = relations(
  promptCategoryLinks,
  ({ one }) => ({
    prompt: one(prompts, {
      fields: [promptCategoryLinks.promptId],
      references: [prompts.id],
    }),
    category: one(promptCategories, {
      fields: [promptCategoryLinks.categoryId],
      references: [promptCategories.id],
    }),
  }),
);

export const searchDocumentsRelations = relations(searchDocuments, ({ one }) => ({
  project: one(projects, {
    fields: [searchDocuments.projectId],
    references: [projects.id],
  }),
  board: one(boards, {
    fields: [searchDocuments.boardId],
    references: [boards.id],
  }),
  task: one(tasks, {
    fields: [searchDocuments.taskId],
    references: [tasks.id],
  }),
}));

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;

export type Board = typeof boards.$inferSelect;
export type NewBoard = typeof boards.$inferInsert;

export type BoardCheckpoint = typeof boardCheckpoints.$inferSelect;
export type NewBoardCheckpoint = typeof boardCheckpoints.$inferInsert;

export type BoardColumn = typeof boardColumns.$inferSelect;
export type NewBoardColumn = typeof boardColumns.$inferInsert;

export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;

export type TaskComment = typeof taskComments.$inferSelect;
export type NewTaskComment = typeof taskComments.$inferInsert;

export type TaskActivity = typeof taskActivity.$inferSelect;
export type NewTaskActivity = typeof taskActivity.$inferInsert;

export type TaskAttachment = typeof taskAttachments.$inferSelect;
export type NewTaskAttachment = typeof taskAttachments.$inferInsert;

export type TaskSession = typeof taskSessions.$inferSelect;
export type NewTaskSession = typeof taskSessions.$inferInsert;

export type SearchDocument = typeof searchDocuments.$inferSelect;
export type NewSearchDocument = typeof searchDocuments.$inferInsert;

export type PromptLibrary = typeof promptLibraries.$inferSelect;
export type NewPromptLibrary = typeof promptLibraries.$inferInsert;

export type PromptCategory = typeof promptCategories.$inferSelect;
export type NewPromptCategory = typeof promptCategories.$inferInsert;

export type Prompt = typeof prompts.$inferSelect;
export type NewPrompt = typeof prompts.$inferInsert;

export type PromptCategoryLink = typeof promptCategoryLinks.$inferSelect;
export type NewPromptCategoryLink = typeof promptCategoryLinks.$inferInsert;
