# Agent-Friendly API

The API is the main interface for coding agents and scripts. It exposes stable
JSON operations for managing local task state without driving the UI. The
implemented starter API covers projects, boards, board columns, tasks, task
movement, task completion, archival, comments, activity, task attachments, and
task context.

Text embedding search is implemented for boards, tasks, and comments. The
maintenance API exposes read-only database storage attribution; destructive
maintenance actions are still planned.

## API Principles

- JSON-first: request and response bodies use JSON.
- Stable IDs: resources use durable string IDs suitable for agent memory.
- Canonical writes: create, update, move, complete, archive, and comment writes
  return the canonical changed resource.
- Explicit transitions: task movement, completion, and archival are separate
  operations instead of whole-board rewrites.
- Active by default: archived projects, boards, and tasks are hidden unless a
  read endpoint supports `includeArchived=true`.
- Predictable errors: failures use a consistent JSON error shape.
- Local semantics: there are no accounts, workspaces, teams, or permission
  concepts in v1.

## Common Conventions

All examples below show response envelopes at a high level. Timestamp fields are
returned as ISO 8601 strings or `null`.

Read endpoints that support archived records accept:

```text
?includeArchived=true
```

When omitted, `includeArchived` is false.

Errors use:

```json
{
  "error": {
    "code": "not_found",
    "message": "Task not found",
    "details": {}
  }
}
```

Current stable error codes:

- `invalid_request`: request body or query parameters failed validation
- `not_found`: the requested resource or parent/child relationship was not found
- `invalid_state`: persisted state prevents the operation
- `internal_error`: unexpected server failure

## Health

`GET /api/health`

Returns API, database, and embedding model status:

```json
{
  "ok": true,
  "database": {
    "ok": true,
    "path": "/data/taskboards.sqlite",
    "migrations": {
      "applied": [],
      "skipped": ["0000_initial_schema.sql"]
    }
  },
  "embedding": {
    "modelPath": "/models/bge-small-en-v1.5-f32.gguf",
    "available": true
  }
}
```

`embedding.modelPath` is the resolved `TASKBOARDS_EMBEDDING_MODEL_PATH` and
`embedding.available` reports whether that file exists. The API starts without
the model; semantic search and indexing fail until it is present.

## Maintenance Storage

`GET /api/maintenance/storage`

Returns a read-only estimate of database storage attributed to every project
and board. The response always includes archived projects and boards. Active and
archived usage are split into canonical `dataBytes`, derived `embeddingBytes`,
and `totalBytes` buckets.

```json
{
  "calculatedAt": "2026-08-28T10:00:00.000Z",
  "database": {
    "path": "/data/taskboards.sqlite",
    "pageSizeBytes": 4096,
    "pageCount": 1024,
    "databaseBytes": 4194304,
    "freeBytes": 0,
    "attributedBytes": 3145728,
    "unattributedBytes": 1048576
  },
  "active": {
    "dataBytes": 65536,
    "embeddingBytes": 1500000,
    "totalBytes": 1565536
  },
  "archived": {
    "dataBytes": 32768,
    "embeddingBytes": 1547424,
    "totalBytes": 1580192
  },
  "projects": [
    {
      "id": "project-id",
      "name": "agent-taskboards",
      "archivedAt": null,
      "active": {},
      "archived": {},
      "totalBytes": 3145728,
      "boards": []
    }
  ]
}
```

Project totals include the project row and all descendant board data. Board
totals include the board row and its descendants. Child data inherits archive
state from its project, board, or owning task. `databaseBytes` is the SQLite
page size multiplied by the page count; `unattributedBytes` is the remainder
after scoped payload and embedding capacity are attributed.

The estimates intentionally exclude uploaded file contents, SQLite indexes,
record headers, and page padding. See `docs/data.md` for the byte-accounting
rules.

## Projects

Project fields:

- `id`
- `name`
- `description`
- `repositoryPath`
- `defaultBranch`
- `metadata`
- `archivedAt`
- `createdAt`
- `updatedAt`

Project `name` values are URL-safe slugs: lowercase letters, numbers,
underscores, and hyphens only (`^[a-z0-9_-]+$`). Project names are globally
unique, including archived projects.

### `GET /api/projects`

Lists projects, excluding archived projects by default.

Response:

```json
{
  "projects": []
}
```

### `POST /api/projects`

Creates a project.

Request:

```json
{
  "name": "agent-taskboards",
  "description": "Local agent work tracking",
  "repositoryPath": "/workspace/agent-taskboards",
  "defaultBranch": "main",
  "metadata": {}
}
```

Required fields:

- `name`

Response status: `201`

Response:

```json
{
  "project": {}
}
```

### `GET /api/projects/:projectId`

Reads one project. Archived projects require `includeArchived=true`.

### `PATCH /api/projects/:projectId`

Updates project metadata. The body must contain at least one mutable field.

Mutable fields:

- `name`
- `description`
- `repositoryPath`
- `defaultBranch`
- `metadata`

### `POST /api/projects/:projectId/archive`

Archives a project by setting `archivedAt`. It does not hard-delete child
boards, tasks, comments, or activity.

### `DELETE /api/projects/:projectId`

Hard-deletes a project. This permanently deletes the project and all related
boards, columns, tasks, comments, activity, attachment records, uploaded
attachment files, board checkpoint rows and snapshots, search documents, and
search vectors.

## Boards

Board fields:

- `id`
- `projectId`
- `name`
- `description`
- `metadata`
- `archivedAt`
- `createdAt`
- `updatedAt`
- optional `columns`
- optional `tasks`

Board `name` values use the same URL-safe slug format as project names. Board
names are unique within a project, including archived boards.

Column fields:

- `id`
- `boardId`
- `key`
- `name`
- `position`
- `isDone`
- `createdAt`
- `updatedAt`

### `GET /api/projects/:projectId/boards`

Lists boards for a project, excluding archived boards by default.

### `POST /api/projects/:projectId/boards`

Creates a board. If no `columns` array is provided, the API creates the default
workflow columns:

```text
backlog, ready, in_progress, blocked, review, done
```

The `done` column has `isDone: true`; all other default columns have
`isDone: false`.

Request:

```json
{
  "name": "implementation",
  "description": "Starter API work",
  "metadata": {},
  "columns": [
    { "key": "todo", "name": "Todo" },
    { "key": "done", "name": "Done", "isDone": true }
  ]
}
```

Required fields:

- `name`

Column keys must be unique within the board and match lowercase letters,
numbers, underscores, and hyphens after an initial lowercase letter or number.

Response status: `201`

Response includes the created board and columns.

### `GET /api/projects/:projectId/boards/:boardId`

Reads one board and includes its ordered columns.

Optional query:

```text
?includeTasks=true
```

When `includeTasks=true`, the response includes task summaries for the board.
Archived tasks are included only when `includeArchived=true` is also present.

### `PATCH /api/projects/:projectId/boards/:boardId`

Updates board metadata. The body must contain at least one mutable field.

Mutable fields:

- `name`
- `description`
- `metadata`

Workflow column editing is not implemented yet.

### `POST /api/projects/:projectId/boards/:boardId/archive`

Archives a board by setting `archivedAt`. It does not hard-delete tasks,
comments, or activity.

### `DELETE /api/projects/:projectId/boards/:boardId`

Hard-deletes a board. This permanently deletes the board and all related
columns, tasks, comments, activity, attachment records, uploaded attachment
files, checkpoint rows and snapshots, search documents, and search vectors. The
parent project is not deleted.

## Board Checkpoints

Board checkpoints, also called revisions, are manual snapshots of one
board's task state. They are scoped to a board and can save, read, restore, and
delete checkpoint rows without making checkpoints project-wide resources.

JSON API routes:

- `GET /api/projects/:projectId/boards/:boardId/checkpoints`
- `POST /api/projects/:projectId/boards/:boardId/checkpoints`
- `GET /api/projects/:projectId/boards/:boardId/checkpoints/:checkpointId`
- `POST /api/projects/:projectId/boards/:boardId/checkpoints/:checkpointId/restore`
- `DELETE /api/projects/:projectId/boards/:boardId/checkpoints/:checkpointId`

See `docs/checkpoints.md` for snapshot scope, restore behavior, ID collision
handling, attachment record semantics, and UI expectations.

## Tasks

Task fields:

- `id`
- `projectId`
- `boardId`
- `columnId`
- `title`
- `description`
- `position`
- `priority`
- `labels`
- `externalReferences`
- `metadata`
- `completedAt`
- `archivedAt`
- `createdAt`
- `updatedAt`

Supported priorities:

```text
low, normal, high, urgent
```

### `GET /api/projects/:projectId/boards/:boardId/tasks`

Lists tasks for a board, excluding archived tasks by default.

Tasks are ordered by column, then position, then creation time.

### `POST /api/projects/:projectId/boards/:boardId/tasks`

Creates a task and appends a `task.created` activity entry.

Request:

```json
{
  "title": "Build starter API",
  "description": "Expose project, board, task, and comment routes.",
  "columnKey": "ready",
  "priority": "high",
  "labels": ["api", "starter"],
  "externalReferences": [],
  "metadata": {}
}
```

Required fields:

- `title`

Column selection:

- provide `columnId`, or
- provide `columnKey`, or
- omit both to use the board's first column by position

`columnId` and `columnKey` are mutually exclusive. New tasks are placed at the
end of the destination column. If the destination column has `isDone: true`, the
task is created with `completedAt` set.

Response status: `201`

Response:

```json
{
  "task": {},
  "activity": {}
}
```

### `GET /api/tasks/:taskId`

Reads one task. Archived tasks require `includeArchived=true`.

### `PATCH /api/tasks/:taskId`

Updates task fields and appends a `task.updated` activity entry. The body must
contain at least one mutable field.

Mutable fields:

- `title`
- `description`
- `priority`
- `labels`
- `externalReferences`
- `metadata`

### `POST /api/tasks/:taskId/move`

Moves a task to another column, or to another active board in the same project,
with an optional position. The operation transactionally reorders affected
tasks, preserves child context, and appends a `task.moved` activity entry.

Request:

```json
{
  "boardId": "board_456",
  "columnKey": "blocked",
  "position": 0
}
```

`boardId` is optional and defaults to the task's current board. Column selection
uses either `columnId` or `columnKey`. For a cross-board move that omits both,
the API matches the source column key and falls back to the destination board's
first column. `position` is optional; when omitted, the task moves to the end of
the destination column. Destination boards must be active and belong to the
task's project.

Moving into an `isDone` column sets `completedAt` if it is not already set.
Moving to a non-done column clears `completedAt`.

### `POST /api/tasks/:taskId/complete`

Sets `completedAt` and appends a `task.completed` activity entry. This does not
move the task to a done column.

### `POST /api/tasks/:taskId/archive`

Sets `archivedAt`, appends a `task.archived` activity entry, and deletes
task-scoped search documents and vectors.

## Task Attachments

Attachment fields:

- `id`
- `projectId`
- `boardId`
- `taskId`
- `relativePath`
- `url`
- `originalName`
- `contentType`
- `sizeBytes`
- `createdAt`

### `GET /api/tasks/:taskId/attachments`

Lists attachments for a task in creation order.

### `POST /api/tasks/:taskId/attachments`

Uploads an attachment to an active task and appends an `attachment.created`
activity entry. The request must be `multipart/form-data` with a required
`file` field. Uploads are limited to 25 MiB.

Response status: `201`

Response:

```json
{
  "attachment": {},
  "activity": {}
}
```

### `DELETE /api/tasks/:taskId/attachments/:attachmentId`

Deletes an attachment record for the task, removes the uploaded file
best-effort, and appends an `attachment.deleted` activity entry.

## Task Sessions

A task session records an agent harness session registered against a task. Rows
are unique per `(taskId, clientType, sessionId)`. See `docs/tasks-and-boards.md`
for the model and `docs/agent-api.md` for the agent routes, including the
reverse lookup from a session to its tasks.

Session fields:

- `id`
- `projectId`
- `boardId`
- `taskId`
- `sessionId`
- `clientType`
- `harnessHomeDir`
- `cwd`
- `repositoryPath`
- `branch`
- `metadata`
- `startedAt`
- `lastSeenAt`
- `endedAt`
- `createdAt`
- `updatedAt`

### `GET /api/tasks/:taskId/sessions`

Lists sessions registered on a task in registration order.

### `POST /api/tasks/:taskId/sessions`

Registers a session on an active task, or refreshes the existing row for the
same `clientType` and `sessionId`.

Request:

```json
{
  "sessionId": "0f6c3c1e-…",
  "clientType": "claude-code",
  "harnessHomeDir": "~/.claude",
  "cwd": "/Users/me/src/repo",
  "repositoryPath": "/Users/me/src/repo",
  "branch": "main",
  "startedAt": "2026-11-08T10:00:00.000Z",
  "metadata": {}
}
```

`sessionId`, `clientType`, and `harnessHomeDir` are required; `clientType` is a
free string such as `claude-code` or `codex`. Like other text fields, values are
trimmed of surrounding whitespace; paths are otherwise stored as sent, without
`~` expansion. `startedAt` is an optional ISO timestamp used only by the first
registration and defaults to the registration time.

Response status: `201` for a first registration, `200` for a re-registration.

Response:

```json
{
  "session": {},
  "created": true,
  "activity": {}
}
```

A first registration appends a `session.registered` activity entry. A
re-registration updates `lastSeenAt`, returns `activity: null`, keeps omitted
optional fields, clears fields sent as `null`, replaces `metadata` when it is
provided, and reopens an ended session by clearing `endedAt`.

### `POST /api/tasks/:taskId/sessions/:clientType/:sessionId/end`

Sets `endedAt` and `lastSeenAt` on the session and appends a `session.ended`
activity entry. Ending an already-ended session changes nothing and returns
`activity: null`. Unknown sessions return `404`.

## Comments, Activity, And Context

Comment fields:

- `id`
- `projectId`
- `boardId`
- `taskId`
- `authorType`
- `authorName`
- `authorRef`
- `body`
- `metadata`
- `createdAt`

Supported author and actor types:

```text
human, agent, system
```

Activity fields:

- `id`
- `projectId`
- `boardId`
- `taskId`
- `actorType`
- `actorName`
- `actorRef`
- `eventType`
- `summary`
- `data`
- `createdAt`

### `GET /api/tasks/:taskId/comments`

Lists comments for a task in creation order.

### `POST /api/tasks/:taskId/comments`

Creates a comment and appends a `comment.created` activity entry.

Request:

```json
{
  "authorType": "agent",
  "authorName": "Codex",
  "authorRef": "local-session",
  "body": "Implementation started.",
  "metadata": {}
}
```

Required fields:

- `authorType`
- `body`

Response status: `201`

Response:

```json
{
  "comment": {},
  "activity": {}
}
```

### `DELETE /api/tasks/:taskId/comments/:commentId`

Hard-deletes one comment from an active task, removes its search index
documents, and appends a `comment.deleted` activity entry. The comment must
belong to the task in the path.

Response:

```json
{
  "comment": {},
  "activity": {}
}
```

### `GET /api/tasks/:taskId/activity`

Lists task activity entries in creation order.

Current generated event types:

- `task.created`
- `task.updated`
- `task.moved`
- `task.completed`
- `task.archived`
- `comment.created`
- `comment.deleted`

### `GET /api/tasks/:taskId/context`

Fetches combined task context for agent handoff or UI detail views.

Response:

```json
{
  "project": {},
  "board": {},
  "task": {},
  "comments": [],
  "activity": [],
  "attachments": [],
  "sessions": []
}
```

The `board` object includes ordered columns.

## Activity Feed

`GET /api/activity`

Lists a merged chronological feed of task activity and comments for one or more
projects. The endpoint is intended for the human UI's project activity view.

Query parameters:

- `projectId`: optional; may be repeated to include multiple projects. When
  omitted, the feed covers all active projects.
- `limit`: default `50`, maximum `100`.
- `offset`: default `0`.
- `sort`: `desc` by default; accepts `desc` or `asc`.
- `includeArchived`: default `false`.

The feed includes:

- `activity` items for task changes from `task_activity`, excluding
  `comment.created` so comments do not appear twice
- `comment` items from `task_comments`, including the comment body for inline
  preview
- compact parent context for each item: project, board, and task id/title data

Response:

```json
{
  "items": [],
  "hasMore": false,
  "limit": 50,
  "offset": 0,
  "sort": "desc"
}
```

## Search

`POST /api/search`

Runs local semantic search over indexed board, task, and comment documents.
Search uses local embeddings and `sqlite-vec`; it does not call hosted services.

Request:

```json
{
  "query": "blocked tasks about sqlite migrations",
  "projectId": "optional",
  "boardId": "optional",
  "preferredBoardId": "optional",
  "taskId": "optional",
  "sourceTypes": ["board", "task", "comment"],
  "labels": ["optional", "tags"],
  "labelMatch": "all",
  "includeArchived": false,
  "limit": 10
}
```

Required fields:

- `query`, unless `labels` is non-empty

Defaults:

- `sourceTypes`: all indexed source types
- `labelMatch`: `all`
- `includeArchived`: `false`
- `limit`: `10`

`labels` (up to 20) filters by task labels: `labelMatch: "all"` keeps tasks
carrying every listed label and `"any"` keeps tasks carrying at least one.
Labels match exactly and case-sensitively after trimming, like the agent task
list's `labels` filter. With a non-empty `query`, results keep only tasks that
match and comments on those tasks, and boards are dropped. With an empty or
omitted `query`, search skips embeddings and lists matching tasks by
`updatedAt`, newest first, up to `limit`. Those results carry `distance: 0`,
`searchDocumentId: "task-labels:<taskId>"`, and
`metadata: { "sourceTextField": "labels", "matchType": "labels" }`, and they
are empty when `sourceTypes` excludes `task`. `POST /api/agents/search` accepts
the same body.

Task searches also include deterministic matches ahead of semantic results,
because most searches are for a piece of a task title or ID:

- task ID substring matches, for queries with six or more trimmed characters,
  case-insensitive, with `searchDocumentId: "task-id:<taskId>"`,
  `snippet: "Task ID: <taskId>"`, and
  `metadata: { "sourceTextField": "taskId", "matchType": "exact" | "partial" }`
- task title substring matches, for queries with three or more trimmed
  characters, using SQLite `LIKE` (ASCII letters match in either case; `%` and
  `_` in the query match literally), with
  `searchDocumentId: "task-title:<taskId>"`, `distance: 0`, the task snippet
  semantic results use, and
  `metadata: { "sourceTextField": "title", "matchType": "title" }`

Results are ordered exact ID matches, then title matches, then partial ID
matches, then semantic results, and each task appears once, at its first
position. ID matches from `preferredBoardId` come first within the exact and
partial groups. Title matches put `preferredBoardId` first, then titles that
start with the query, then the most recently updated. Deterministic matches
respect the same project, board, task, archived, and label filters as semantic
results; when they fill `limit`, search skips the embedding entirely.
`preferredBoardId` only affects ranking; `boardId` remains the board filter.

Response:

```json
{
  "query": "blocked tasks about sqlite migrations",
  "results": [
    {
      "searchDocumentId": "doc-id",
      "sourceType": "task",
      "sourceId": "task-id",
      "projectId": "project-id",
      "boardId": "board-id",
      "taskId": "task-id",
      "title": "SQLite migration blocker",
      "snippet": "Task: SQLite migration blocker ...",
      "distance": 0.123,
      "metadata": {}
    }
  ]
}
```

Archived projects and boards are excluded unless `includeArchived: true` is
provided. Archiving a task deletes task-scoped search documents and vectors, so
archived task and comment content is available through direct archived reads,
not semantic search. Comments inherit archive visibility from their parent task,
board, and project when indexed.

## Labels

`GET /api/labels`

Lists the distinct task labels in use with the number of tasks carrying each,
for tag pickers. Optional query parameters: `projectId`, `boardId`, and
`includeArchived=true`. Tasks in archived projects or boards, and archived
tasks, are skipped unless `includeArchived=true`. Labels are trimmed, empty and
non-string entries are skipped, and the list is sorted case-insensitively.

```json
{
  "labels": [
    { "label": "api", "count": 12 },
    { "label": "ui", "count": 7 }
  ]
}
```

## Prompt Library

Prompts and prompt categories are global resources for the prompt library and
prompt picker UI: they are not scoped to projects or boards. They are grouped
into prompt libraries, and every prompt and category belongs to exactly one
library, chosen at creation. See `docs/prompts.md` for the product behavior
and token contract.

Library rules:

- The Default library (`defaultKey: "default"`, `isDefault: true`) holds the
  shipped catalog. The API seeds it on startup when it is empty. It cannot be
  renamed or deleted, and no other library may be named "Default" (compared
  trimmed and case-insensitively).
- Library names are trimmed, free-form (emoji allowed), and unique; a
  duplicate returns `409 invalid_state`.
- `libraryId` is immutable. `PATCH` on a prompt or category that names
  `libraryId`, even with its current value, returns `400 invalid_request`.
  Moving rows between libraries is not supported.
- A prompt links only to categories in its own library. A `categoryIds`
  entry from another library returns `400 invalid_request`.
- Category names are unique per library. Prompt order and category order are
  per library, and reorders rewrite only the moved row's library.

### `GET /api/prompt-libraries`

Lists libraries ordered by `position`, then `name`. Default comes first.

```json
{
  "libraries": [
    {
      "id": "prompt-library-default",
      "name": "Default",
      "position": 0,
      "defaultKey": "default",
      "isDefault": true,
      "metadata": {},
      "createdAt": "2026-09-28T12:00:00.000Z",
      "updatedAt": "2026-09-28T12:00:00.000Z"
    }
  ]
}
```

### `POST /api/prompt-libraries`

Creates a library at the end of the list and returns `201` with
`{ library }`. A name equal to "Default" returns `400 invalid_request`.

```json
{
  "name": "🧪 Experiments"
}
```

### `PATCH /api/prompt-libraries/:libraryId`

Renames the library with `{ "name": "..." }` and returns `{ library }`. The
same name rules apply. Renaming Default returns `400 invalid_request`.

### `DELETE /api/prompt-libraries/:libraryId`

Hard-deletes the library with all of its categories, prompts, and category
links, and returns the deleted library with the counts removed. Deleting
Default returns `400 invalid_request`.

```json
{
  "library": {},
  "deleted": { "prompts": 3, "categories": 2 }
}
```

### `GET /api/prompt-libraries/:libraryId/export`

Returns the library as the export document described in `docs/prompts.md`,
with `Content-Type: application/json` and
`Content-Disposition: attachment; filename="<slug>.prompt-library.json"`. Ids,
timestamps, default keys, and usage counters are not part of it, so Default
exports like any other library. An unknown library returns `404 not_found`.

```json
{
  "format": "taskboards-prompt-library",
  "version": 1,
  "exportedAt": "2026-09-28T12:00:00.000Z",
  "library": { "name": "Team", "metadata": {} },
  "categories": [{ "name": "Planning", "description": null, "metadata": {} }],
  "prompts": [
    {
      "name": "Plan a task",
      "body": "...",
      "note": null,
      "metadata": {},
      "categories": ["Planning"]
    }
  ]
}
```

### `POST /api/prompt-libraries/import`

Takes an export document as the JSON body, plus an optional `onConflict` of
`"append"`, `"replace"`, or `"copy"`. This route accepts bodies up to 5 MB;
the rest of the API keeps the 100 KB default, and a larger body returns
`413 invalid_request`. Missing `metadata`, `description`, and `note` default
to `{}` and `null`; `exportedAt` is ignored.

The whole document is validated, then written in one transaction; any
failure writes nothing. Shape failures return `400 invalid_request` with the
zod `issues` in `details`: unknown `format`, a `version` other than `1`, a
blank library, category, or prompt name, an empty prompt body, duplicate
category names, a prompt category that is not listed in `categories`, the
same category twice on one prompt, `metadata` that is not an object, or an
`onConflict` outside the three values.

When no library has the file's name (trimmed; "Default" in any casing
matches the Default library), a new library is created at the end of the
list and `onConflict` is ignored. When the name is taken:

- without `onConflict`: `409 invalid_state` with
  `details: { "conflict": "library_exists", "libraryId": "...", "name": "..." }`
- `"copy"`: a new library named `<name> (n)` with the smallest free `n >= 2`
- `"append"`: categories and prompts whose names are missing from the target
  are added after its last position, in file order; matched prompts are
  skipped
- `"replace"`: like append, and matched prompts get the file's `body`,
  `note`, `metadata`, and category links while keeping their id, position,
  usage counters, and `defaultKey`; matched categories get the file's
  `description` and `metadata`

`append` and `replace` require prompt names to be unique in the file and in
the target library, and otherwise return `409 invalid_state` with
`details: { "conflict": "ambiguous_prompt_names", "inFile": [...], "inLibrary": [...] }`.
Neither mode deletes or reorders rows the file does not mention.

The response is `201` for a created library (`mode` `"create"` or `"copy"`)
and `200` for a merge (`"append"` or `"replace"`); `library` is the created
or target library. `updated` is all zeros outside `replace`, and `skipped` is
nonzero only in `append`.

```json
{
  "library": { "id": "...", "name": "Team", "isDefault": false },
  "mode": "append",
  "created": { "categories": 1, "prompts": 4 },
  "updated": { "categories": 0, "prompts": 0 },
  "skipped": { "prompts": 3 }
}
```

### `GET /api/prompt-categories`

Lists categories ordered by `position`, then `name`. Each category includes
its `libraryId`. Query parameters:

- `libraryId`: only categories in that library. An unknown library returns
  `404 not_found`. When omitted, categories from every library are returned.

### `POST /api/prompt-categories`

Creates a category in `libraryId`, which is required. An unknown library
returns `404 not_found`. Names are free-form (emoji allowed) but must be
unique within the library; a duplicate name returns `409 invalid_state`.

```json
{
  "libraryId": "prompt-library-default",
  "name": "☂️ Umbrella",
  "description": "optional"
}
```

### `PATCH /api/prompt-categories/:categoryId`

Updates `name` and/or `description`. `libraryId` is rejected.

### `DELETE /api/prompt-categories/:categoryId`

Hard-deletes the category and its prompt links. Prompts survive and fall back
to the root level of their library.

### `POST /api/prompt-categories/:categoryId/reorder`

Moves the category to `position` in its library's category list and returns
it. Same semantics as the prompt reorder below.

```json
{
  "position": 0
}
```

### `GET /api/prompts`

Lists prompts ordered by `position`, then `name`. Each prompt includes its
`libraryId` and `categoryIds`. Query parameters:

- `libraryId`: only prompts in that library. An unknown library returns
  `404 not_found`. When omitted, prompts from every library are returned.
- `categoryId`: only prompts linked to that category.
- `q`: case-insensitive substring match on name and body. The `note` is not
  matched.

### `POST /api/prompts`

Creates a prompt in `libraryId`, which is required. An unknown library
returns `404 not_found`. `categoryIds` is optional; an empty or missing list
makes a root-level prompt, and every id must belong to the same library.
`note` is the optional author's note: omit it or send `null` for no note; an
empty string is rejected with `400 invalid_request`.

```json
{
  "libraryId": "prompt-library-default",
  "name": "☂️ Umbrella Task Implement",
  "body": "...prompt text with {{TASK}} tokens...",
  "note": "optional help text from the prompt's author",
  "categoryIds": ["optional-category-id"]
}
```

### `GET /api/prompts/:promptId`

Returns one prompt with its `categoryIds`.

### `PATCH /api/prompts/:promptId`

Updates `name`, `body`, `note`, and/or `categoryIds`. When `categoryIds` is
supplied it replaces the entire link set; when omitted, links are unchanged.
`note: null` clears the note; `note: ""` is rejected. `libraryId` is
rejected, and `categoryIds` must stay within the prompt's library.

### `DELETE /api/prompts/:promptId`

Hard-deletes the prompt and its category links.

### `POST /api/prompts/:promptId/reorder`

Moves the prompt to `position` in its library's prompt order and returns it.
Each library has one prompt order; a category view is only a projection of
it, so reordering from inside a category rewrites the same list. Other
libraries are untouched.

```json
{
  "position": 3
}
```

`position` is resolved against the list with the moved prompt already taken
out, which mirrors `POST /api/tasks/:taskId/move`: passing the target row's
index in the current list makes the moved prompt take that row's slot whether
it travelled up or down. Values past the end clamp to the end, and the whole
list is rewritten as `0..n-1` in one transaction, so the gaps left by deletes
and `restore-defaults` heal on the first reorder. `usageCount` and
`lastUsedAt` are untouched.

### `POST /api/prompts/:promptId/use`

Increments `usageCount`, sets `lastUsedAt`, and returns the prompt. The UI
calls this when a prompt is copied from the prompt picker.

### `POST /api/prompts/restore-defaults`

Reconciles the Default library's prompts and categories to the shipped
catalog, keyed on their stable `defaultKey`. It restores exact names, bodies,
notes, order, and category links; removes obsolete system defaults; and
preserves user-created rows inside Default, ordered after the system
defaults. Same-named rows in Default without a default key are adopted to
avoid duplicates when an existing database gains a new system default. Other
libraries are never read or written. Repeated calls are idempotent.

The response carries the Default library and its full category and prompt
lists after the reconcile:

```json
{
  "restored": ["prompt:task-implementation"],
  "library": { "id": "prompt-library-default", "isDefault": true },
  "categories": [],
  "prompts": []
}
```

## Planned API Areas

The following areas are documented as product direction but are not implemented
in the starter API yet:

- workflow column editing after board creation
- hard deletion and purge operations
