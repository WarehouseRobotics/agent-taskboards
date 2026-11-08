import { describe, expect, it } from "vitest";
import type { TaskSession } from "../../domain/types";
import { formatRelativeTime, sortTaskSessions, taskSessionLocations } from "./task-sessions";

describe("task session sorting", () => {
  it("lists the most recently seen session first", () => {
    const sessions = [
      makeSession({ id: "old", lastSeenAt: "2026-11-01T00:00:00.000Z" }),
      makeSession({ id: "new", lastSeenAt: "2026-11-03T00:00:00.000Z" }),
      makeSession({ id: "mid", lastSeenAt: "2026-11-02T00:00:00.000Z" }),
    ];

    expect(sortTaskSessions(sessions).map((session) => session.id)).toEqual(["new", "mid", "old"]);
  });

  it("does not group ended sessions apart from open ones", () => {
    const sessions = [
      makeSession({ id: "open", lastSeenAt: "2026-11-01T00:00:00.000Z" }),
      makeSession({ endedAt: "2026-11-02T00:00:00.000Z", id: "ended", lastSeenAt: "2026-11-02T00:00:00.000Z" }),
    ];

    expect(sortTaskSessions(sessions).map((session) => session.id)).toEqual(["ended", "open"]);
  });

  it("breaks ties by start time, then id, and puts missing timestamps last", () => {
    const seen = "2026-11-02T00:00:00.000Z";
    const sessions = [
      makeSession({ id: "missing", lastSeenAt: null }),
      makeSession({ id: "b", lastSeenAt: seen, startedAt: "2026-11-01T00:00:00.000Z" }),
      makeSession({ id: "a", lastSeenAt: seen, startedAt: "2026-11-01T00:00:00.000Z" }),
      makeSession({ id: "later-start", lastSeenAt: seen, startedAt: "2026-11-01T12:00:00.000Z" }),
    ];

    expect(sortTaskSessions(sessions).map((session) => session.id)).toEqual(["later-start", "a", "b", "missing"]);
  });

  it("leaves the input array untouched", () => {
    const sessions = [
      makeSession({ id: "old", lastSeenAt: "2026-11-01T00:00:00.000Z" }),
      makeSession({ id: "new", lastSeenAt: "2026-11-03T00:00:00.000Z" }),
    ];

    sortTaskSessions(sessions);
    expect(sessions.map((session) => session.id)).toEqual(["old", "new"]);
  });
});

describe("task session locations", () => {
  it("shows branch, cwd, and harness home, hiding a repository equal to cwd", () => {
    expect(taskSessionLocations(makeSession({
      branch: "main",
      cwd: "/src/app",
      harnessHomeDir: "/home/dev/.claude",
      repositoryPath: "/src/app",
    }))).toEqual([
      { label: "branch", value: "main" },
      { label: "cwd", value: "/src/app" },
      { label: "home", value: "/home/dev/.claude" },
    ]);
  });

  it("shows the repository when the session works in a subdirectory", () => {
    expect(taskSessionLocations(makeSession({
      cwd: "/src/app/ui",
      repositoryPath: "/src/app",
    })).map((location) => location.label)).toEqual(["cwd", "repo", "home"]);
  });

  it("keeps only the harness home when no optional context was registered", () => {
    expect(taskSessionLocations(makeSession({ harnessHomeDir: "/home/dev/.codex" }))).toEqual([
      { label: "home", value: "/home/dev/.codex" },
    ]);
  });
});

describe("relative time formatting", () => {
  const now = Date.parse("2026-11-08T12:00:00.000Z");

  it("formats recent times compactly", () => {
    expect(formatRelativeTime("2026-11-08T11:59:30.000Z", now)).toBe("just now");
    expect(formatRelativeTime("2026-11-08T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatRelativeTime("2026-11-08T09:00:00.000Z", now)).toBe("3h ago");
    expect(formatRelativeTime("2026-11-06T12:00:00.000Z", now)).toBe("2d ago");
  });

  it("treats a timestamp slightly in the future as just now", () => {
    expect(formatRelativeTime("2026-11-08T12:00:05.000Z", now)).toBe("just now");
  });

  it("falls back to a calendar date after a week", () => {
    const expected = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
      .format(new Date("2026-10-01T12:00:00.000Z"));
    expect(formatRelativeTime("2026-10-01T12:00:00.000Z", now)).toBe(expected);
  });

  it("includes the year for dates in another year", () => {
    const expected = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" })
      .format(new Date("2025-06-01T12:00:00.000Z"));
    expect(formatRelativeTime("2025-06-01T12:00:00.000Z", now)).toBe(expected);
  });

  it("handles missing and malformed timestamps", () => {
    expect(formatRelativeTime(null, now)).toBe("never");
    expect(formatRelativeTime("not a date", now)).toBe("unknown");
  });
});

function makeSession(overrides: Partial<TaskSession> = {}): TaskSession {
  return {
    boardId: "board_1",
    branch: null,
    clientType: "claude-code",
    createdAt: "2026-11-01T00:00:00.000Z",
    cwd: null,
    endedAt: null,
    harnessHomeDir: "/home/dev/.claude",
    id: "session_row",
    lastSeenAt: "2026-11-01T00:00:00.000Z",
    metadata: {},
    projectId: "project_1",
    repositoryPath: null,
    sessionId: "0f6c3c1e-0000-4000-8000-000000000000",
    startedAt: "2026-11-01T00:00:00.000Z",
    taskId: "task_1",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}
