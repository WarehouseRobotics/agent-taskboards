import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface CurlCapture {
  args: string[];
  dataMode: string | null;
  dataArg: string | null;
  bodyContent: string | null;
}

describe("taskboards wrapper", () => {
  let tmpDir: string;
  let binDir: string;
  let curlOutputPath: string;

  const scriptPath = resolve(process.cwd(), "skills/tasks-management/scripts/taskboards");

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "taskboards-wrapper-"));
    binDir = join(tmpDir, "bin");
    curlOutputPath = join(tmpDir, "curl.json");
    mkdirSync(binDir);
    writeFileSync(
      join(binDir, "curl"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let dataMode = null;
let dataArg = null;
let bodyContent = null;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--data-raw" || args[index] === "--data-binary") {
    dataMode = args[index];
    dataArg = args[index + 1];
    if (dataArg && dataArg.startsWith("@")) {
      bodyContent = fs.readFileSync(dataArg.slice(1), "utf8");
    } else {
      bodyContent = dataArg ?? null;
    }
  }
}
fs.writeFileSync(process.env.TASKBOARDS_FAKE_CURL_OUT, JSON.stringify({
  args,
  dataMode,
  dataArg,
  bodyContent,
}, null, 2));
process.stdout.write("ok\\n");
`,
    );
    chmodSync(join(binDir, "curl"), 0o755);
    // Fake git answers only the two queries the session shortcut makes, from
    // env, so repository context is deterministic on every host.
    writeFileSync(
      join(binDir, "git"),
      `#!/usr/bin/env sh
case "$*" in
  "rev-parse --show-toplevel")
    [ -n "$FAKE_GIT_TOPLEVEL" ] || exit 128
    printf '%s\\n' "$FAKE_GIT_TOPLEVEL" ;;
  "symbolic-ref --quiet --short HEAD")
    [ -n "$FAKE_GIT_BRANCH" ] || exit 1
    printf '%s\\n' "$FAKE_GIT_BRANCH" ;;
  *) exit 1 ;;
esac
`,
    );
    chmodSync(join(binDir, "git"), 0o755);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function taskboardsEnv() {
    return {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      TASKBOARDS_AGENT_NAME: "Codex",
      TASKBOARDS_AGENT_REF: "session-123",
      TASKBOARDS_FAKE_CURL_OUT: curlOutputPath,
      TASKBOARDS_HOST_URL: "http://taskboards.test",
    };
  }

  function runTaskboards(args: string[]) {
    execFileSync(scriptPath, args, {
      env: taskboardsEnv(),
      encoding: "utf8",
    });
    return JSON.parse(readFileSync(curlOutputPath, "utf8")) as CurlCapture;
  }

  const harnessEnvKeys = [
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_SESSION_ID",
    "CLAUDE_CONFIG_DIR",
    "CODEX_THREAD_ID",
    "CODEX_HOME",
    "TASKBOARDS_SESSION_ID",
    "TASKBOARDS_CLIENT_TYPE",
    "TASKBOARDS_HARNESS_HOME",
    "TASKBOARDS_AGENT_REF",
    "FAKE_GIT_TOPLEVEL",
    "FAKE_GIT_BRANCH",
  ];

  // Wrapper env with every harness detection variable cleared, so tests do not
  // pick up the session of the agent running them.
  function harnessEnv(extra: Record<string, string>) {
    const env: NodeJS.ProcessEnv = { ...taskboardsEnv() };
    for (const key of harnessEnvKeys) {
      delete env[key];
    }
    return { ...env, HOME: join(tmpDir, "home"), ...extra };
  }

  function runSession(extra: Record<string, string>, args: string[] = []) {
    const result = spawnSync(scriptPath, ["session", "task_123", ...args], {
      cwd: tmpDir,
      env: harnessEnv(extra),
      encoding: "utf8",
    });
    return result;
  }

  function sessionBody() {
    const capture = JSON.parse(readFileSync(curlOutputPath, "utf8")) as CurlCapture;
    return { capture, body: JSON.parse(capture.bodyContent ?? "") };
  }

  it("exits zero for successful calls that do not create temporary files", () => {
    const result = spawnSync(scriptPath, ["health"], {
      env: taskboardsEnv(),
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ok\n");
    expect(result.stderr).toBe("");
  });

  it("keeps short inline comments working", () => {
    const capture = runTaskboards([
      "comment",
      "task_123",
      "Implementation",
      "started;",
      "see",
      "commit",
      "abc123.",
    ]);

    expect(capture.dataMode).toBe("--data-raw");
    expect(capture.args).toContain("http://taskboards.test/api/agents/tasks/task_123/comments");
    expect(JSON.parse(capture.bodyContent ?? "")).toEqual({
      authorType: "agent",
      authorName: "Codex",
      authorRef: "session-123",
      body: "Implementation started; see commit abc123.",
    });
  });

  it("includes sessions in the context shortcut", () => {
    const capture = runTaskboards(["context", "task_123"]);

    expect(capture.args).toContain(
      "http://taskboards.test/api/agents/tasks/task_123/context?view=full&include=comments%2Cactivity%2Csessions",
    );
  });

  it("moves a task to another board", () => {
    const capture = runTaskboards([
      "move-board",
      "task_123",
      "board_456",
    ]);

    expect(capture.args).toContain(
      "http://taskboards.test/api/agents/tasks/task_123/move",
    );
    expect(JSON.parse(capture.bodyContent ?? "")).toEqual({
      boardId: "board_456",
    });
  });

  it("reports move-board usage when the destination is missing", () => {
    const result = spawnSync(scriptPath, ["move-board", "task_123"], {
      env: taskboardsEnv(),
      encoding: "utf8",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "move-board: usage 'move-board <taskId> <boardId>'",
    );
  });

  it("uses --body-file to preserve multiline markdown and special characters", () => {
    const notePath = join(tmpDir, "note.md");
    const note = [
      "## Handoff",
      "",
      '- Quote: "shells are sharp"',
      "- JSON-ish: {\"ok\": true}",
      "- Backticks: `TASKBOARDS_AGENT_REF=$value`",
      "",
    ].join("\n");
    writeFileSync(notePath, note);

    const capture = runTaskboards(["comment", "task_123", "--body-file", notePath]);

    expect(capture.dataMode).toBe("--data-binary");
    expect(capture.dataArg).toMatch(/^@/);
    expect(JSON.parse(capture.bodyContent ?? "")).toEqual({
      authorType: "agent",
      authorName: "Codex",
      authorRef: "session-123",
      body: note,
    });
  });

  it("uses --field-file to build a task description patch body", () => {
    const descriptionPath = join(tmpDir, "description.md");
    const description = "Line one\n\n- includes quotes \"here\"\n- includes `{ braces }`\n";
    writeFileSync(descriptionPath, description);

    const capture = runTaskboards([
      "patch",
      "tasks/task_123",
      "--field-file",
      `description=${descriptionPath}`,
    ]);

    expect(capture.dataMode).toBe("--data-binary");
    expect(JSON.parse(capture.bodyContent ?? "")).toEqual({ description });
  });

  it("passes --data files to curl without expanding them into argv", () => {
    const jsonPath = join(tmpDir, "task.json");
    const jsonBody = '{"title":"Safe file payload","description":"Long body stays in a file"}';
    writeFileSync(jsonPath, jsonBody);

    const capture = runTaskboards([
      "post",
      "projects/agent-taskboards/boards/api/tasks",
      "--data",
      jsonPath,
    ]);

    expect(capture.dataMode).toBe("--data-binary");
    expect(capture.dataArg).toBe(`@${jsonPath}`);
    expect(capture.args).not.toContain(jsonBody);
    expect(capture.bodyContent).toBe(jsonBody);
  });

  it("registers a Claude Code session with repository context", () => {
    const result = runSession({
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "claude-session-1",
      CLAUDE_CONFIG_DIR: "/opt/claude-config/",
      FAKE_GIT_TOPLEVEL: "/src/repo",
      FAKE_GIT_BRANCH: "feature/sessions",
    }, ["format=none"]);

    expect(result.status).toBe(0);
    const { capture, body } = sessionBody();
    expect(capture.args).toContain(
      "http://taskboards.test/api/agents/tasks/task_123/sessions?format=none",
    );
    expect(capture.args).toContain("POST");
    expect(body).toEqual({
      sessionId: "claude-session-1",
      clientType: "claude-code",
      harnessHomeDir: "/opt/claude-config",
      cwd: realpathSync(tmpDir),
      repositoryPath: "/src/repo",
      branch: "feature/sessions",
    });
  });

  it("defaults the Claude Code home to ~/.claude and omits git context outside a repository", () => {
    const result = runSession({ CLAUDE_CODE_SESSION_ID: "claude-session-2" });

    expect(result.status).toBe(0);
    expect(sessionBody().body).toEqual({
      sessionId: "claude-session-2",
      clientType: "claude-code",
      harnessHomeDir: join(tmpDir, "home", ".claude"),
      cwd: realpathSync(tmpDir),
    });
  });

  it("omits the branch on a detached HEAD", () => {
    const result = runSession({
      CLAUDE_CODE_SESSION_ID: "claude-session-3",
      FAKE_GIT_TOPLEVEL: "/src/repo",
    });

    expect(result.status).toBe(0);
    const { body } = sessionBody();
    expect(body.repositoryPath).toBe("/src/repo");
    expect(body).not.toHaveProperty("branch");
  });

  it("detects a Codex session and its home", () => {
    const result = runSession({ CODEX_THREAD_ID: "codex-thread-1" });

    expect(result.status).toBe(0);
    expect(sessionBody().body).toMatchObject({
      sessionId: "codex-thread-1",
      clientType: "codex",
      harnessHomeDir: join(tmpDir, "home", ".codex"),
    });
  });

  it("lets TASKBOARDS_* variables override detection and expands ~ in the home", () => {
    const result = runSession({
      CLAUDE_CODE_SESSION_ID: "claude-session-4",
      TASKBOARDS_SESSION_ID: "custom-session",
      TASKBOARDS_CLIENT_TYPE: "cursor",
      TASKBOARDS_HARNESS_HOME: "~/.cursor",
    });

    expect(result.status).toBe(0);
    expect(sessionBody().body).toMatchObject({
      sessionId: "custom-session",
      clientType: "cursor",
      harnessHomeDir: join(tmpDir, "home", ".cursor"),
    });
  });

  it("refuses to register without a harness session id", () => {
    const result = runSession({});

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("session: no harness session id found");
    expect(result.stderr).toContain("TASKBOARDS_SESSION_ID");
  });

  it("asks for a client type when only TASKBOARDS_SESSION_ID is set", () => {
    const result = runSession({ TASKBOARDS_SESSION_ID: "custom-session" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("set TASKBOARDS_CLIENT_TYPE");
  });

  it("rejects explicit body options on the session shortcut", () => {
    const result = runSession(
      { CLAUDE_CODE_SESSION_ID: "claude-session-5" },
      ["--json", "{}"],
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("session: use key=value options only");
  });

  it("escapes control characters in generated JSON bodies", () => {
    const result = runSession({ CLAUDE_CODE_SESSION_ID: "a\bb\fc\u0001d" });

    expect(result.status).toBe(0);
    const { capture, body } = sessionBody();
    expect(capture.bodyContent).toContain("a\\u0008b\\u000Cc\\u0001d");
    expect(body.sessionId).toBe("a\bb\fc\u0001d");

    const inline = runTaskboards(["comment", "task_123", "bell\u0007here"]);
    expect(JSON.parse(inline.bodyContent ?? "").body).toBe("bell\u0007here");
  });

  it("defaults the comment authorRef to the detected session id", () => {
    const result = spawnSync(scriptPath, ["comment", "task_123", "hello"], {
      env: harnessEnv({ CLAUDE_CODE_SESSION_ID: "claude-session-6" }),
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(sessionBody().body).toMatchObject({ authorRef: "claude-session-6" });
  });

  it("suggests file-backed comment bodies when the body is missing", () => {
    const result = spawnSync(scriptPath, ["comment", "task_123"], {
      env: taskboardsEnv(),
      encoding: "utf8",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("comment: missing body");
    expect(result.stderr).toContain("--body-file FILE");
    expect(result.stderr).toContain("--data FILE");
  });
});
