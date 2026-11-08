# Task Management Skill


This skill teaches coding agents how to use Agent Taskboards as local
task memory and workflow state. It is a design target for the future skill and
bash control script; it is not yet a final executable skill.

## Purpose

Agents should use the taskboard API to:

- identify the active project and board
- find relevant existing tasks before creating new ones
- create tasks for discovered work
- move tasks through explicit workflow states
- append comments for progress, blockers, decisions, and handoffs
- search prior tasks and comments as long-term project memory

The skill should make taskboard usage reliable for agents such as Codex and
Claude Code without requiring them to manually construct every API call.

There should be a concise idiomatic surface for most common tasks, to ensure efficient tool-call token usage.

## Control Script Contract

The skill ships with a thin bash wrapper at
`skills/tasks-management/scripts/taskboards`. It is the single entry point
agents should use; raw `curl` against `/api/agents` is reserved for cases the
wrapper does not cover.

Invocation grammar:

```text
taskboards <verb> <path-or-shortcut> [key=value ...] [--json BODY | --data FILE | --body-file FILE | --field-file FIELD=FILE]
```

`<verb>` is one of `get`, `post`, `patch`, `delete`, or one of the shortcuts
below. `<path>` is API-relative (the wrapper prepends
`$TASKBOARDS_HOST_URL/api/agents/`). Bare `key=value` arguments become
URL-encoded query string entries. `--json` sets a small/simple JSON body
inline; `--data` reads a complete JSON body from a local file. For generated
markdown or multiline task text, agents should avoid shell argv and use
`--body-file FILE` for comments or `--field-file description=FILE` for task
description patches.

Built-in shortcuts:

- `taskboards health` and `taskboards help` for orientation
- `taskboards context <taskId>` for a full task view with comments, activity,
  and registered sessions
- `taskboards move <taskId> <columnKey>` for column transitions
- `taskboards move-board <taskId> <boardId>` for same-project board transfers
- `taskboards complete <taskId>` and `taskboards archive <taskId>` for task
  state changes
- `taskboards comment <taskId> <body...>` to append a brief one-line agent
  comment with identity auto-filled from env
- `taskboards comment <taskId> --body-file FILE` to append a multiline or
  generated markdown comment safely
- `taskboards patch tasks/<taskId> --field-file description=FILE` to update a
  long task description safely
- `taskboards attach <taskId> <filePath>` to upload an attachment such as a
  screenshot, log, or trace file
- `taskboards session <taskId>` to register the agent's current harness
  session against a task, with the body built from env and git

Responses are passed through verbatim. The agentic API already returns markdown
with TOON, YAML, JSON, or no structured block depending on `format=`, so agents
can request the form they want without wrapper-side reshaping. Atomic mutations
(move, complete, archive, patch, comment-create, attachment-create) still emit
a TOON block with the new IDs that agents can scan or pipe into other tooling.

Wrapper environment:

- `TASKBOARDS_HOST_URL` — base URL (default `http://localhost:8142`).
- `TASKBOARDS_API_KEY` — bearer token; sent only when non-empty.
- `TASKBOARDS_AGENT_NAME` — comment author name (default `Claude Code`).
- `TASKBOARDS_AGENT_REF` — comment author reference (default: the detected
  session id, else `local`).
- `TASKBOARDS_SESSION_ID` — harness session id (default
  `$CLAUDE_CODE_SESSION_ID`, then `$CLAUDE_SESSION_ID`, then
  `$CODEX_THREAD_ID`).
- `TASKBOARDS_CLIENT_TYPE` — session client type (default `claude-code` or
  `codex`, detected from the variables above).
- `TASKBOARDS_HARNESS_HOME` — harness home directory, stored as an absolute
  path (default `$CLAUDE_CONFIG_DIR` or `~/.claude` for Claude Code,
  `$CODEX_HOME` or `~/.codex` for Codex).

## Session Registration

Agents register their harness session once when they start working on a task,
with `taskboards session <taskId>`. The wrapper fills `sessionId`, `clientType`,
`harnessHomeDir`, and `cwd` from the environment, and `repositoryPath` and
`branch` from git when the working directory is a checkout on a branch; outside
a repository or on a detached HEAD those two fields are omitted, so a repeat
registration keeps the stored values. The API upserts per
`(taskId, clientType, sessionId)`, so repeating the command is safe.

The shortcut refuses to register when no session id can be detected instead of
sending a placeholder, since a shared placeholder id would merge unrelated
sessions into one record. The comment shortcut's `authorRef` uses the same
detected id, so a session's comments and its session record can be matched.
Ending a session and the reverse lookup from a session to its tasks are not
shortcuts; agents use the passthrough verbs for them.

## Safe Text Bodies

Agents should never paste long generated text, markdown, JSON-looking snippets,
quotes, backticks, or multiline descriptions directly into a shell command.
Those bodies should be written to a local file first, then sent with:

```sh
taskboards comment <taskId> --body-file /tmp/taskboards-note.md
taskboards patch tasks/<taskId> --field-file description=/tmp/taskboards-description.md
taskboards post projects/<projectId>/boards/<boardId>/tasks --data /tmp/taskboards-task.json
```

Inline `taskboards comment <taskId> "short note"` and `--json '{...}'` are for
brief one-line values only.



## Agent Workflow

Before starting substantial work, an agent should:

1. confirm the taskboard API is reachable
2. identify the relevant project and board
3. search for existing tasks or historical context
4. create or select the task it is working on
5. register its session on that task with `taskboards session <taskId>`
6. append comments when it discovers important context
7. move the task when its state changes

The skill should prefer updating existing tasks over creating duplicates when
search finds an obvious match.

## Expected Semantics

The skill should preserve the API's core semantics:

- projects contain boards
- boards contain tasks
- task movement is an explicit operation
- comments are append-oriented durable context
- activity is system-generated history
- search covers boards, tasks, and comments
- archived content is excluded by default unless requested

The script should not hide IDs from the agent. Stable IDs are important for
handoffs, comments, and follow-up API calls.

## Safety

Potentially destructive maintenance commands, especially purge operations,
should require explicit confirmation arguments. The skill should guide agents to
archive before purging and to leave comments before handing off incomplete work.
