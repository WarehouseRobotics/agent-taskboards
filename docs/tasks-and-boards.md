# Tasks, Boards, Projects, Comments, And Activity

This document defines the core project-management domain model for Agent
Taskboards. Lower-level storage details, JSON data conventions, timestamps, and
database-oriented types live in `docs/data.md`.

## Ownership Model

The app is single-user and local. There are no accounts, teams, tenants, or
permission boundaries in the v1 model.

The ownership hierarchy is:

```text
project -> board -> task -> comments/activity/attachments/sessions
```

A project owns boards. A board owns workflow columns and tasks. A task owns its
comments, activity entries, attachments, and registered sessions. Child records carry parent IDs so agents can cite
and validate context without relying on UI state.

## Projects

A project represents a repository, product, customer workstream, or other
developer-owned scope. Projects are the top-level unit agents use to avoid
mixing context across unrelated work.

Project concepts:

- durable ID
- URL-safe unique name
- optional description
- optional repository path
- optional default branch
- open-ended metadata for local conventions
- active or archived state
- creation and update timestamps

Projects are archived instead of hard-deleted by normal user flows. The API also
has an explicit hard-delete endpoint for deliberate cleanup; deleting a project
permanently deletes its boards, tasks, comments, activity, attachments, board
checkpoints, and search records. Project names are globally unique and may
contain only lowercase letters, numbers, underscores, and hyphens
(`^[a-z0-9_-]+$`) so agents can safely use them in URLs and API calls.

## Boards

A board organizes tasks for one project. A project may have several boards for
different efforts, such as backlog management, release work, bug triage, or an
active agent work session.

Board concepts:

- durable ID
- parent project ID
- URL-safe name and optional description
- ordered workflow columns
- open-ended metadata
- active or archived state
- creation and update timestamps

Boards are archived instead of hard-deleted by normal user flows. The API also
has an explicit hard-delete endpoint for deliberate cleanup; deleting a board
permanently deletes its columns, tasks, comments, activity, attachments,
checkpoints, and search records. Board names are unique within their parent
project and follow the same `^[a-z0-9_-]+$` URL-safe format as project names.

Boards may also have manually saved checkpoints, also called revisions. A board
checkpoint captures the board's complete task state and can later restore it,
including columns, tasks, comments, activity, attachment records, and original
object IDs where possible. Checkpoints are scoped to one board, not the whole
project. Detailed checkpoint semantics live in `docs/checkpoints.md`.

## Workflow Columns

Columns represent workflow state on a board. They are owned by a single board
and are ordered by numeric `position`.

Column concepts:

- durable ID
- parent board ID
- stable `key` for API and agent use
- human-readable name
- numeric position
- `isDone` marker

New boards receive these default columns unless callers provide their own:

```text
backlog, ready, in_progress, blocked, review, done
```

Only `done` is marked `isDone` in the default workflow. Moving a task into any
done column completes it; moving it to a non-done column clears completion.

The current starter API supports defining columns at board creation time. Editing
columns after board creation is planned but not implemented.

## Tasks

Tasks are the primary unit of work. They should be small enough for a human or
coding agent to reason about and update, while carrying enough context for
implementation and handoff.

Task concepts:

- durable ID
- parent project and board IDs
- current column ID
- title and optional description
- numeric position within the column
- priority
- labels
- external references
- attachments for supporting files and screenshots
- open-ended metadata
- optional completion timestamp
- active or archived state
- creation and update timestamps

Supported priorities are:

```text
low, normal, high, urgent
```

Tasks have no parent-task column. A subtask records its umbrella or parent task
by convention, as a bare task id in `metadata.parentTaskId`. Agents creating
subtasks are instructed to set it by `skills/tasks-management/SKILL.md`, and
the prompt picker reads it to resolve `{{PARENT_TASK}}`, and the parent's own
`parentTaskId` to resolve `{{EPIC_TASK}}`. Since `metadata` is
open-ended, older tasks also carry `parentTask`, `umbrellaTaskId`, or
`umbrella`; readers accept those as fallbacks, writers should use
`parentTaskId`.

Task movement is an explicit state transition. Clients move a task by
destination column and optional position; they do not rewrite the whole board.
The system reorders affected tasks in the source and destination columns. A
move may also name another active board in the same project. Cross-board moves
preserve the task and its child context, match the source column key when no
destination column is supplied, and fall back to the target board's first
column when that key is absent.

Completing a task and moving a task to a done column are related but distinct:

- `complete` sets `completedAt` without changing columns.
- `move` into an `isDone` column sets `completedAt`.
- `move` to a non-done column clears `completedAt`.

Tasks are archived instead of hard-deleted by normal user and API flows.

## Attachments

Attachments are durable files associated with a task. They preserve supporting
context such as screenshots, logs, exported artifacts, and other evidence that
would be awkward to keep inline in the task description or comments.

Attachment concepts:

- durable ID
- parent project, board, and task IDs
- durable relative upload path and UI URL
- original filename
- content type
- file size in bytes
- creation timestamp

The UI may preview attachments when the content type is useful for direct
inspection. In particular, `image/*` attachments render as compact thumbnails in
the task detail panel using the original uploaded file.

## Sessions

A session record links an AI agent harness session, such as a Claude Code or
Codex session, to a task it worked on. It lets a human reopen the session from
the task, and lets an agent find the tasks a session touched. A session that
works on several tasks registers once per task.

Session concepts:

- durable row ID
- parent project, board, and task IDs
- harness `sessionId` and free-form `clientType` (for example `claude-code`)
- `harnessHomeDir`: the harness home directory, for example `~/.claude`
- optional `cwd`, `repositoryPath`, and `branch`
- open-ended metadata for harness-specific extras
- `startedAt`, `lastSeenAt`, and optional `endedAt` timestamps
- creation and update timestamps

A task has at most one record per `(clientType, sessionId)`. Registering again
updates that record and its `lastSeenAt` instead of adding a row, and reopens a
session that had ended. Ending a session sets `endedAt`. Registering and ending
need an active task. Sessions are not search documents. They move with their
task between boards, are included in board checkpoints, and are deleted only
with their task, board, or project.

## Comments

Comments are durable notes authored by humans or agents. They preserve context
such as progress, blockers, decisions, handoffs, and implementation notes.

Comment concepts:

- durable ID
- parent project, board, and task IDs
- author type
- optional author name
- optional author reference
- body
- open-ended metadata
- creation timestamp

Supported author types are:

```text
human, agent, system
```

Comments are primarily append-oriented. The regular API creates and lists
comments, and can individually hard-delete comments when deliberate cleanup is
needed. It does not edit comments.

## Activity

Activity entries are structured history generated by the system for important
task changes. Activity gives agents and humans a stable audit trail without
having to infer changes from current task state.

Activity concepts:

- durable ID
- parent project, board, and task IDs
- actor type
- optional actor name
- optional actor reference
- event type
- human-readable summary
- structured data payload
- creation timestamp

Current generated event types:

- `task.created`
- `task.updated`
- `task.moved`
- `task.completed`
- `task.archived`
- `comment.created`
- `comment.deleted`
- `attachment.created`
- `attachment.deleted`
- `session.registered` (first registration of a session on the task only)
- `session.ended`

Session activity is attributed to the agent: `actorType` is `agent`,
`actorName` is the session's `clientType`, and `actorRef` is its `sessionId`.

Supported actor types are:

```text
human, agent, system
```

Activity is append-oriented and system-generated in the starter API. Checkpoint
restore is the special exception: restoring a board checkpoint replaces the
board's activity entries with the checkpointed activity and does not append a
restore activity entry.

## Archival And Deletion

Archive is the default removal path for projects, boards, and tasks. Archived
objects are excluded from normal active views unless a caller explicitly asks to
include archived content.

Hard deletion can exist later as a maintenance operation, but it should remain
deliberate because archived task context may still be useful for direct reads,
handoffs, and audit history.
