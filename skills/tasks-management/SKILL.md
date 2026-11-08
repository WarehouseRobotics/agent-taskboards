---
name: tasks-management
description: Manage coding tasks boards - read, create, move, comment on, and search Kanban tasks/boards/projects in coding agent taskboards.
metadata:
  author: WarehouseRobotics
  version: "0.4.0"
---

## When to use

Use this skill whenever the user wants you to track work, look up existing
tasks, leave handoff notes, or query historical project context in Agent Taskboards. 
Strong signals: the user mentions "taskboard", "the board", "this task" 
or if the tasks management skill and taskboards are mentioned in project instructions.

## The `taskboards` wrapper

All calls go through the bash wrapper at:

```text
${CLAUDE_SKILL_DIR}/scripts/taskboards
```

It absorbs base-URL detection, bearer auth, query-string encoding, JSON body
construction, and multipart attachment upload for the high-traffic shortcuts.
Do not hand-roll `curl` unless you need an endpoint or option the wrapper does
not cover.

Invocation grammar:

```text
taskboards <verb> <path-or-shortcut> [key=value ...] [--json BODY | --data FILE | --body-file FILE | --field-file FIELD=FILE]
```

- `<verb>` is `get`, `post`, `patch`, `delete`, or one of the shortcuts below.
- `<path>` is API-relative (the wrapper prepends `/api/agents/`).
- Bare `key=value` args become URL-encoded query parameters.
- `--json '<body>'` sets a small/simple JSON request body inline.
- `--data FILE` reads a complete JSON request body from a local file.
- `--body-file FILE` reads a plain text/markdown comment body from a file and
  wraps it with agent identity. Use this for long comments.
- `--field-file FIELD=FILE` reads one text field from a file. Currently use
  `description=FILE` for task description patches.

Responses are returned verbatim — markdown narrative plus a fenced TOON block
by default. Add `format=yaml|json|none` as a `key=value` arg to switch.

### Environment

Read from the shell; the wrapper handles the rest:

- `TASKBOARDS_HOST_URL` — base URL. Default `http://localhost:8142`.
- `TASKBOARDS_API_KEY` — bearer token. Empty by default; sent only when set.
- `TASKBOARDS_AGENT_NAME` — comment author name. Default `Claude Code`.
- `TASKBOARDS_AGENT_REF` — comment author ref. Default: the detected session
  id (below), else `local`.
- `TASKBOARDS_SESSION_ID` — harness session id. Default `$CLAUDE_CODE_SESSION_ID`
  (Claude Code), then `$CLAUDE_SESSION_ID`, then `$CODEX_THREAD_ID` (Codex).
- `TASKBOARDS_CLIENT_TYPE` — session client type. Default `claude-code` or
  `codex`, detected from the variables above.
- `TASKBOARDS_HARNESS_HOME` — harness home dir, stored as an absolute path.
  Default `$CLAUDE_CONFIG_DIR` or `~/.claude`; `$CODEX_HOME` or `~/.codex`.

### Shortcuts

| Shortcut                                | Resolves to                                                              |
| --------------------------------------- | ------------------------------------------------------------------------ |
| `taskboards health`                     | `GET /api/agents/health`                                                 |
| `taskboards help`                       | `GET /api/agents/help`                                                   |
| `taskboards context <taskId>`           | `GET /api/agents/tasks/<id>/context?view=full&include=comments,activity,sessions` |
| `taskboards move <taskId> <columnKey>`  | `POST /api/agents/tasks/<id>/move`                                       |
| `taskboards move-board <taskId> <boardId>` | `POST /api/agents/tasks/<id>/move`                                    |
| `taskboards complete <taskId>`          | `POST /api/agents/tasks/<id>/complete`                                   |
| `taskboards archive <taskId>`           | `POST /api/agents/tasks/<id>/archive`                                    |
| `taskboards comment <taskId> <body...>` | `POST /api/agents/tasks/<id>/comments` with auto-filled agent identity   |
| `taskboards comment <taskId> --body-file FILE` | Same, with comment body read safely from a text file              |
| `taskboards attach <taskId> <filePath>` | `POST /api/agents/tasks/<id>/attachments` with multipart `file` upload   |
| `taskboards session <taskId>`           | `POST /api/agents/tasks/<id>/sessions` registering the current session   |

The `comment` shortcut auto-fills `authorType=agent`, `authorName`, and
`authorRef` from env. Pass `--body-file FILE` for multiline notes or generated
markdown. Pass `--data FILE` to override the whole body with explicit JSON.

The `session` shortcut builds its whole body from env and git: `sessionId`,
`clientType`, `harnessHomeDir`, `cwd` (`$PWD`), and `repositoryPath` and
`branch` when run inside a git checkout on a branch.

## Safe Text Bodies

Never paste long generated text, markdown, JSON-looking snippets, quotes,
backticks, or multiline descriptions directly into a shell command. Shell
quoting can corrupt the body before the wrapper receives it.

Use these patterns instead:

```sh
taskboards comment <taskId> --body-file /tmp/taskboards-note.md
taskboards patch tasks/<taskId> --field-file description=/tmp/taskboards-description.md
taskboards post projects/<projectNameOrId>/boards/<boardNameOrId>/tasks --data /tmp/taskboards-task.json
```

Reserve inline `taskboards comment <taskId> "short note"` and `--json '{...}'`
for brief one-line values with no special characters.

## Orientation flow (do this before substantive work)

1. `taskboards get projects/<projectNameOrId>` — find the project. If name or id is unknown, try using `taskboards get projects repositoryPath="$PWD"`. Fall
   back to `q=<name>` if no match.
2. `taskboards get projects/<projectNameOrId>/boards` — pick the board.
3. `taskboards get tasks boardId=<boardNameOrId> status=pending` — see open work
   before creating anything.

Keep the returned IDs visible in your prose so handoffs stay traceable.

## Register your session

When you start working on a task, register your harness session against it
once, from the repository you are working in:

```sh
taskboards session <taskId>
```

This records your session id, client type (`claude-code`, `codex`), harness
home directory, working directory, repository, and branch on the task, so a
human can reopen your session from the task later. It is safe to repeat: the
API keeps one record per session and task, and a repeat refreshes
`lastSeenAt`, overwrites the stored directories and branch with the current
ones, and reopens an ended session. Run it from the directory you work in.
Register on each task you work on, not just the first.

If it fails with `no harness session id found` or `could not detect the
harness`, set `TASKBOARDS_SESSION_ID` and `TASKBOARDS_CLIENT_TYPE` (and
`TASKBOARDS_HARNESS_HOME` for a harness other than Claude Code or Codex), or
skip registration and continue the work.

When picking up a task, the `context` shortcut lists the sessions that worked
on it under `## Sessions`. To find every task a session touched:

```sh
taskboards get sessions/<clientType>/<sessionId>
```

The wrapper sends paths as written, so percent-encode `clientType` or
`sessionId` if either contains anything other than letters, digits, `-`, `_`,
`.`, or `~`. Detected Claude Code and Codex ids do not need it.

## Common operations

Search before create:

```sh
taskboards get tasks q="<phrase>" semantic=true boardId=<boardNameOrId>
```

Read one task with full context (use the `context` shortcut for handoff or
implementation work):

```sh
taskboards context <taskId>
```

Create a task (`columnKey` defaults to the board's first column on the server
side). For descriptions longer than a short sentence, write the complete JSON
body to a file and pass it with `--data`:

```sh
taskboards post projects/<projectNameOrId>/boards/<boardNameOrId>/tasks \
  --data /tmp/taskboards-task.json
```

### Subtasks and umbrella tasks

When a task you create belongs to a larger "umbrella" or parent task, record
the parent's id in `metadata.parentTaskId`:

```json
{
  "title": "Add the prompt picker to task detail",
  "description": "...",
  "metadata": { "parentTaskId": "prompt-library-tools-n084qh" }
}
```

Use that exact key, and give it a bare task id as its value — not a title, URL,
or boolean. `parentTask`, `umbrellaTaskId`, and `umbrella` are still read as
fallbacks for older tasks, but new tasks should use `parentTaskId` so parent
links stay consistent and queryable across sessions.

The UI reads this key to fill the `{{PARENT_TASK}}` token when a human copies a
prompt from the task detail's prompt picker, and reads the parent's own
`parentTaskId` to fill `{{EPIC_TASK}}`, so set it on umbrella tasks that belong
to an epic too. A subtask created without it
resolves its parent only by guesswork over the description text, which silently
picks the wrong task when the description mentions any other task id.

`patch` replaces the whole `metadata` object instead of merging into it, so
adding a parent to an existing task means reading the current metadata first
and sending it back with the new key included:

```sh
taskboards get tasks/<taskId> include=metadata
taskboards patch tasks/<taskId> --data /tmp/taskboards-metadata.json
```

Move a task — the shortcut sends `{"columnKey":"<key>"}`. Moving into a done
column sets `completedAt`; moving out clears it.

```sh
taskboards move <taskId> in_progress
taskboards move-board <taskId> <boardId>
```

`move-board` preserves the task and its context, moves it to an active sibling
board in the same project, and matches the current column key there. If the
destination board has no matching key, the task moves to its first column.

Comment (identity auto-filled from env). Use inline text only for short,
single-line notes:

```sh
taskboards comment <taskId> "Implementation started; see commit abc123."
taskboards comment <taskId> --body-file /tmp/taskboards-note.md
```

Attach evidence such as a screenshot, log, or trace file:

```sh
taskboards attach <taskId> ./screenshot.png
```

Update fields (`title`, `description`, `priority`, `labels`,
`externalReferences`, `metadata`):

```sh
taskboards patch tasks/<taskId> --json '{"priority":"high"}'
taskboards patch tasks/<taskId> --field-file description=/tmp/taskboards-description.md
```

Complete (sets `completedAt` without moving columns) and archive:

```sh
taskboards complete <taskId>
taskboards archive <taskId>
```

Semantic search across boards, tasks, and comments:

```sh
taskboards get search q="<phrase>" projectId=<projectNameOrId> limit=10
```

When you do not remember a route, run `taskboards help`.

## Using names instead of IDs

For projects and boards you can use their URL-compliant names instead of IDs. Tasks still require an ID.

## Response controls (token cost knobs)

Pass these as bare `key=value` args:

- `format=toon|yaml|json|none` — default `toon`.
- `view=brief|normal|full` — default `normal`. Use `brief` for scans, `full`
  only when you actually need descriptions/metadata.
- `include=description,comments,activity,metadata,externalReferences` —
  opt-in; explicit `include` overrides `view`.
- `limit` (default 25, search 10), `offset`, `perColumnLimit` (20),
  `commentLimit` (5), `activityLimit` (10). Comments and activity come back
  newest first, so the limits keep the most recent entries.
- `includeArchived=true` — required to see archived projects/boards/tasks.

Truncated responses always carry exact follow-up calls in their `Next calls`
section — read and use them instead of guessing.

## Workflow rules

- Search before create. On a clear match, update or comment on the existing
  task instead of duplicating.
- Move tasks explicitly when their state changes. Do not rely on `complete` as
  a substitute for moving to a done column unless the user asked for that.
- Leave a comment for blockers, decisions, and handoffs — comments are the
  durable record, chat is not.
- Archive instead of deleting; there is no hard-delete endpoint. Confirm with
  the user before archiving anything they did not ask to archive.
- When creating a subtask of an umbrella or parent task, set
  `metadata.parentTaskId` to the parent's id at create time.
- Prefer using names for projects and boards, rather than IDs. Taskboards project and board names can sometimes be found in project instructions.
- When mentioning tasks, mention at least the name and ID (not just the ID alone)
- Keep object IDs or names (`project_…`, `board_…`, `task_…`) visible in your replies.

## Errors

Errors arrive as markdown with a fenced block carrying a stable code:
`invalid_request`, `not_found`, `invalid_state`, `internal_error`. The
response usually includes a `Next calls` section — follow it (e.g. retry with
`includeArchived=true`, or run `taskboards help`).
