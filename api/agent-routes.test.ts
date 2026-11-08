import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createDatabaseClient, type DatabaseClient } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { createFakeEmbeddingModel } from "./testing/fake-embedding-model.js";

describe("agent markdown API", () => {
  let tmpDir: string | undefined;
  let client: DatabaseClient | undefined;
  let server: Server | undefined;
  let baseUrl: string;
  let previousUploadsPath: string | undefined;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "taskboards-agent-api-"));
    const databasePath = join(tmpDir, "test.sqlite");
    previousUploadsPath = process.env.TASKBOARDS_UPLOADS_PATH;
    process.env.TASKBOARDS_UPLOADS_PATH = join(tmpDir, "uploads");
    const migrationResult = runMigrations({
      databasePath,
      migrationsDir: resolve(process.cwd(), "drizzle"),
    });

    client = createDatabaseClient(databasePath);
    const app = createApp({
      databaseClient: client,
      migrationResult,
      embeddingModel: createFakeEmbeddingModel(),
    });

    await new Promise<void>((resolveServer) => {
      server = app.listen(0, "127.0.0.1", resolveServer);
    });

    const runningServer = server;
    if (!runningServer) {
      throw new Error("API test server did not start");
    }

    const address = runningServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolveClose, rejectClose) => {
        server?.close((error) => {
          if (error) {
            rejectClose(error);
            return;
          }

          resolveClose();
        });
      });
      server = undefined;
    }

    client?.close();
    client = undefined;

    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }

    if (previousUploadsPath === undefined) {
      delete process.env.TASKBOARDS_UPLOADS_PATH;
    } else {
      process.env.TASKBOARDS_UPLOADS_PATH = previousUploadsPath;
    }
    previousUploadsPath = undefined;
  });

  it("serves markdown help with format controls and markdown errors", async () => {
    const help = await api("GET", "/api/agents/help");
    expect(help.status).toBe(200);
    expect(help.contentType).toContain("text/markdown");
    expect(help.text).toContain("```toon");
    expect(help.text).toContain("GET /api/agents/tasks");

    const jsonHelp = await api("GET", "/api/agents/help?format=json");
    expect(jsonHelp.text).toContain("```json");
    expect(arrayProp(jsonBlock(jsonHelp.text), "endpoints")).toContain(
      "GET /api/agents/tasks",
    );

    const proseOnly = await api("GET", "/api/agents/help?format=none");
    expect(proseOnly.text).not.toContain("```");
    expect(proseOnly.text).toContain("## Next calls");

    const missing = await api("GET", "/api/agents/tasks/missing-task");
    expect(missing.status).toBe(404);
    expect(missing.contentType).toContain("text/markdown");
    expect(missing.text).toContain("`not_found`: Task not found.");
  });

  it("reports embedding model availability through agent health", async () => {
    const previousModelPath = process.env.TASKBOARDS_EMBEDDING_MODEL_PATH;
    const modelPath = join(tmpDir ?? tmpdir(), "models", "embedding.gguf");
    process.env.TASKBOARDS_EMBEDDING_MODEL_PATH = modelPath;

    try {
      const missing = await api("GET", "/api/agents/health?format=json");
      expect(missing.status).toBe(200);
      expect(missing.text).toContain("Embedding model file is missing at");
      const missingEmbedding = objectProp(jsonBlock(missing.text), "embedding");
      expect(stringProp(missingEmbedding, "modelPath")).toBe(resolve(modelPath));
      expect(booleanProp(missingEmbedding, "available")).toBe(false);

      mkdirSync(dirname(modelPath), { recursive: true });
      writeFileSync(modelPath, "gguf");

      const present = await api("GET", "/api/agents/health?format=json");
      expect(present.status).toBe(200);
      expect(present.text).toContain("Embedding model is available at");
      const presentEmbedding = objectProp(jsonBlock(present.text), "embedding");
      expect(booleanProp(presentEmbedding, "available")).toBe(true);
    } finally {
      if (previousModelPath === undefined) {
        delete process.env.TASKBOARDS_EMBEDDING_MODEL_PATH;
      } else {
        process.env.TASKBOARDS_EMBEDDING_MODEL_PATH = previousModelPath;
      }
    }
  });

  it("discovers projects and boards and reports bounded board tasks", async () => {
    const project = objectProp(
      jsonBlock(
        (
          await api("POST", "/api/agents/projects?format=json", {
            name: "agent-taskboards",
            repositoryPath: "/workspace/agent-taskboards",
          })
        ).text,
      ),
      "project",
    );
    const projectId = stringProp(project, "id");

    const board = objectProp(
      jsonBlock(
        (
          await api(
            "POST",
            "/api/agents/projects/agent-taskboards/boards?format=json",
            { name: "implementation" },
          )
        ).text,
      ),
      "board",
    );
    expect(stringProp(board, "name")).toBe("implementation");

    await api(
      "POST",
      "/api/agents/projects/agent-taskboards/boards/implementation/tasks",
      { title: "First API task", columnKey: "ready" },
    );
    await api(
      "POST",
      "/api/agents/projects/agent-taskboards/boards/implementation/tasks",
      { title: "Second API task", columnKey: "ready" },
    );

    const projects = await api(
      "GET",
      "/api/agents/projects?repositoryPath=/workspace/agent-taskboards&format=json",
    );
    const projectRows = arrayProp(jsonBlock(projects.text), "projects").map(
      asObject,
    );
    expect(stringProp(projectRows[0], "id")).toBe(projectId);

    const boardRead = await api(
      "GET",
      "/api/agents/projects/agent-taskboards/boards/implementation?includeTasks=true&perColumnLimit=1&format=json",
    );
    expect(boardRead.text).toContain("Some columns were truncated");
    expect(boardRead.text).toContain("GET /api/agents/tasks?boardId=");
    const data = jsonBlock(boardRead.text);
    expect(booleanProp(objectProp(data, "result"), "truncated")).toBe(true);
  });

  it("discovers tasks with filters, text search, semantic search, and archive visibility", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const readyTask = await createTask(projectId, boardId, {
      title: "Ready API endpoint",
      description: "Build markdown responses",
      columnKey: "ready",
      priority: "high",
      labels: ["api", "agent"],
    });
    const blockedTask = await createTask(projectId, boardId, {
      title: "Vector search blocker",
      description: "Debug sqlite vector search filtering",
      columnKey: "blocked",
      priority: "urgent",
      labels: ["api", "search"],
    });
    const doneTask = await createTask(projectId, boardId, {
      title: "Done task",
      columnKey: "ready",
    });
    await api("POST", `/api/agents/tasks/${doneTask}/move`, {
      columnKey: "done",
    });
    const archivedTask = await createTask(projectId, boardId, {
      title: "Archived task",
      columnKey: "ready",
    });
    await api("POST", `/api/agents/tasks/${archivedTask}/archive`);

    expect(
      taskIds(
        await api(
          "GET",
          "/api/agents/tasks?boardId=test-board&columnKey=blocked&format=json",
        ),
      ),
    ).toEqual([blockedTask]);

    expect(
      taskIds(
        await api(
          "GET",
          "/api/agents/tasks?projectId=test-project&boardId=test-board&priority=high&labels=api,agent&q=markdown&format=json",
        ),
      ),
    ).toEqual([readyTask]);

    expect(
      taskIds(
        await api(
          "GET",
          "/api/agents/tasks?boardId=test-board&status=done&format=json",
        ),
      ),
    ).toEqual([doneTask]);

    expect(
      taskIds(
        await api(
          "GET",
          "/api/agents/tasks?boardId=test-board&status=archived&format=json",
        ),
      ),
    ).toEqual([archivedTask]);

    expect(
      taskIds(
        await api(
          "GET",
          "/api/agents/tasks?boardId=test-board&q=vector&semantic=true&format=json",
        ),
      ),
    ).toContain(blockedTask);
  });

  it("requires project context for ambiguous board names", async () => {
    await api("POST", "/api/agents/projects", { name: "alpha" });
    await api("POST", "/api/agents/projects", { name: "beta" });
    await api("POST", "/api/agents/projects/alpha/boards", { name: "shared" });
    await api("POST", "/api/agents/projects/beta/boards", { name: "shared" });

    const ambiguous = await api(
      "GET",
      "/api/agents/tasks?boardId=shared&format=json",
    );

    expect(ambiguous.status).toBe(400);
    expect(ambiguous.text).toContain("Board name is ambiguous");
  });

  it("runs the agent write workflow and exposes context, comments, activity, and search", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskId = await createTask(projectId, boardId, {
      title: "SQLite migration blocker",
      description: "Debug sqlite-vec virtual table setup",
      columnKey: "ready",
      priority: "urgent",
      labels: ["sqlite", "vector"],
    });

    const move = await api("POST", `/api/agents/tasks/${taskId}/move?format=json`, {
      columnKey: "blocked",
    });
    expect(move.text).toContain("Moving into a done column");
    expect(stringProp(objectProp(jsonBlock(move.text), "activity"), "eventType")).toBe(
      "task.moved",
    );

    await api("POST", `/api/agents/tasks/${taskId}/complete`, {});
    const comment = await api(
      "POST",
      `/api/agents/tasks/${taskId}/comments?format=json`,
      {
        authorType: "agent",
        authorName: "Codex",
        body: "Blocked on vector search result filtering.\n\n## Next finding\n\nThe matcher needs another pass.",
      },
    );
    expect(stringProp(objectProp(jsonBlock(comment.text), "activity"), "eventType")).toBe(
      "comment.created",
    );

    const context = await api(
      "GET",
      `/api/agents/tasks/${taskId}/context?view=full&include=comments,activity&format=json`,
    );
    expect(context.text).not.toContain("```json");
    expect(context.text).toContain(
      `Loaded context for project \`test-project\`, board \`test-board\`, task \`${taskId}\`.`,
    );
    expect(context.text).toContain(`- Parent project: \`${projectId}\` test-project.`);
    expect(context.text).toContain(`- Parent board: \`${boardId}\` test-board.`);
    expect(context.text).toContain(
      "- Task: SQLite migration blocker.\nDebug sqlite-vec virtual table setup",
    );
    expect(context.text).toContain("## Comments");
    expect(context.text).toContain("Author: agent Codex");
    expect(context.text).toContain("## Next finding");
    expect(context.text).toContain("## Activity");
    expect(context.text).toContain("task.completed: Task was completed");

    const details = await api(
      "GET",
      `/api/agents/tasks/${taskId}?view=full&format=json`,
    );
    expect(details.text).toContain(
      "- Task: SQLite migration blocker.\nDebug sqlite-vec virtual table setup",
    );

    const comments = await api(
      "GET",
      `/api/agents/tasks/${taskId}/comments?format=json`,
    );
    expect(arrayProp(jsonBlock(comments.text), "comments")).toHaveLength(1);

    const activity = await api(
      "GET",
      `/api/agents/tasks/${taskId}/activity?format=json`,
    );
    expect(arrayProp(jsonBlock(activity.text), "activity").length).toBeGreaterThanOrEqual(
      4,
    );

    const searchGet = await api(
      "GET",
      "/api/agents/search?q=sqlite%20migration&sourceTypes=task&format=json",
    );
    expect(searchIds(searchGet)).toContain(taskId);

    const searchPost = await api("POST", "/api/agents/search?format=json", {
      query: "blocked vector filtering",
      sourceTypes: ["comment"],
      boardId: "test-board",
    });
    expect(
      arrayProp(jsonBlock(searchPost.text), "results")
        .map(asObject)
        .map((result) => stringProp(result, "sourceType")),
    ).toContain("comment");

    const archive = await api("POST", `/api/agents/tasks/${taskId}/archive`);
    expect(archive.text).toContain("Comments and activity remain attached.");
  });

  it("returns the newest comments and activity first and honors view=full in context", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskId = await createTask(projectId, boardId, { title: "Chatty task" });
    for (const body of ["Comment alpha", "Comment bravo", "Comment charlie"]) {
      await api("POST", `/api/agents/tasks/${taskId}/comments`, {
        authorType: "agent",
        body,
      });
    }
    const commentBodies = (text: string) =>
      arrayProp(jsonBlock(text), "comments")
        .map(asObject)
        .map((comment) => stringProp(comment, "body"));

    const included = await api(
      "GET",
      `/api/agents/tasks/${taskId}?include=comments&commentLimit=2&format=json`,
    );
    expect(commentBodies(included.text)).toEqual(["Comment charlie", "Comment bravo"]);

    const full = await api(
      "GET",
      `/api/agents/tasks/${taskId}?view=full&commentLimit=2&activityLimit=1&format=json`,
    );
    expect(commentBodies(full.text)).toEqual(["Comment charlie", "Comment bravo"]);
    expect(
      arrayProp(jsonBlock(full.text), "activity")
        .map(asObject)
        .map((entry) => stringProp(entry, "summary")),
    ).toEqual(["Comment was added"]);

    const context = await api(
      "GET",
      `/api/agents/tasks/${taskId}/context?view=full&commentLimit=2&activityLimit=2`,
    );
    expect(context.text).toContain("## Comments");
    expect(context.text).toContain("## Activity");
    expect(context.text).toContain("- Comments returned (newest first): 2 of 3.");
    expect(context.text).toContain("- Activity returned (newest first): 2 of 4.");
    expect(context.text.indexOf("Comment charlie")).toBeLessThan(
      context.text.indexOf("Comment bravo"),
    );
    expect(context.text).not.toContain("Comment alpha");
    expect(context.text).not.toContain("task.created");
    expect(context.text).toContain(
      `Continue with \`GET /api/agents/tasks/${taskId}/comments?offset=2&limit=2\``,
    );

    const normalContext = await api("GET", `/api/agents/tasks/${taskId}/context`);
    expect(normalContext.text).toContain("- Comments returned (newest first): 0 of 3.");
    expect(normalContext.text).not.toContain("## Comments");
    expect(normalContext.text).not.toContain("## Activity");

    const olderComments = await api(
      "GET",
      `/api/agents/tasks/${taskId}/comments?offset=2&limit=2&format=json`,
    );
    expect(commentBodies(olderComments.text)).toEqual(["Comment alpha"]);

    const activity = await api(
      "GET",
      `/api/agents/tasks/${taskId}/activity?format=json`,
    );
    const eventTypes = arrayProp(jsonBlock(activity.text), "activity")
      .map(asObject)
      .map((entry) => stringProp(entry, "eventType"));
    expect(eventTypes[0]).toBe("comment.created");
    expect(eventTypes.at(-1)).toBe("task.created");
  });

  it("moves a task to a sibling board and reports the resulting context", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const targetBoard = objectProp(
      jsonBlock(
        (
          await api(
            "POST",
            `/api/agents/projects/${projectId}/boards?format=json`,
            { name: "delivery" },
          )
        ).text,
      ),
      "board",
    );
    const targetBoardId = stringProp(targetBoard, "id");
    const taskId = await createTask(projectId, boardId, {
      title: "Move this task",
      columnKey: "ready",
    });

    const move = await api(
      "POST",
      `/api/agents/tasks/${taskId}/move?format=json`,
      { boardId: targetBoardId },
    );

    expect(move.status).toBe(200);
    expect(move.text).toContain(
      `Task is now on board \`delivery\` (\`${targetBoardId}\`).`,
    );
    expect(move.text).toContain("Task is now in column `ready`.");
    const movedTask = objectProp(jsonBlock(move.text), "task");
    expect(stringProp(movedTask, "boardId")).toBe(targetBoardId);
    expect(stringProp(movedTask, "boardName")).toBe("delivery");
  });

  it("uploads and exposes task attachment paths to agents without an agent delete endpoint", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskId = await createTask(projectId, boardId, {
      title: "Inspect uploaded files",
      columnKey: "ready",
    });

    const missingFile = await fetch(
      `${baseUrl}/api/agents/tasks/${taskId}/attachments?format=json`,
      { method: "POST", body: new FormData() },
    );
    expect(missingFile.status).toBe(400);
    expect(await missingFile.text()).toContain("invalid_request");

    const upload = await uploadFile(
      `/api/agents/tasks/${taskId}/attachments?format=json`,
      "trace.txt",
      "agent readable attachment",
      "text/plain",
    );
    expect(upload.status).toBe(201);
    expect(upload.contentType).toContain("text/markdown");
    const uploadBlock = jsonBlock(upload.text);
    const uploadedAttachment = objectProp(uploadBlock, "attachment");
    expect(stringProp(objectProp(uploadBlock, "task"), "id")).toBe(taskId);
    expect(stringProp(uploadedAttachment, "path")).toMatch(/^tasks\//);
    expect(uploadedAttachment.url).toBeUndefined();
    expect(
      stringProp(objectProp(uploadBlock, "activity"), "eventType"),
    ).toBe("attachment.created");

    const attachments = await api(
      "GET",
      `/api/agents/tasks/${taskId}/attachments?format=json`,
    );
    const attachment = asObject(
      arrayProp(jsonBlock(attachments.text), "attachments")[0],
    );
    expect(stringProp(attachment, "path")).toMatch(/^tasks\//);
    expect(attachment.url).toBeUndefined();

    const context = await api(
      "GET",
      `/api/agents/tasks/${taskId}/context?format=json`,
    );
    expect(context.text).toContain("## Attachments");
    expect(context.text).toContain("trace.txt");

    const deleteAttempt = await api(
      "DELETE",
      `/api/agents/tasks/${taskId}/attachments/${stringProp(attachment, "id")}`,
    );
    expect(deleteAttempt.status).toBe(404);
  });

  it("registers sessions idempotently, ends them, and looks tasks up by session", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const firstTaskId = await createTask(projectId, boardId, {
      title: "First session task",
    });
    const secondTaskId = await createTask(projectId, boardId, {
      title: "Second session task",
    });
    const registration = {
      sessionId: "sess-1",
      clientType: "claude-code",
      harnessHomeDir: "~/.claude",
    };

    const created = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions?format=json`,
      {
        ...registration,
        cwd: "/repo",
        branch: "main",
        metadata: { model: "opus" },
      },
    );
    expect(created.status).toBe(201);
    const createdBlock = jsonBlock(created.text);
    expect(booleanProp(createdBlock, "created")).toBe(true);
    const createdSession = objectProp(createdBlock, "session");
    expect(stringProp(createdSession, "taskId")).toBe(firstTaskId);
    expect(createdSession.endedAt).toBeNull();
    expect(createdSession.repositoryPath).toBeNull();
    const registeredActivity = objectProp(createdBlock, "activity");
    expect(stringProp(registeredActivity, "eventType")).toBe("session.registered");
    expect(stringProp(registeredActivity, "actorType")).toBe("agent");
    expect(stringProp(registeredActivity, "actorRef")).toBe("sess-1");

    // Re-registering is a heartbeat: same row, merged fields, no new activity.
    const refreshed = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions?format=json`,
      { ...registration, branch: null },
    );
    expect(refreshed.status).toBe(200);
    const refreshedBlock = jsonBlock(refreshed.text);
    expect(booleanProp(refreshedBlock, "created")).toBe(false);
    expect(refreshedBlock).not.toHaveProperty("activity");
    const refreshedSession = objectProp(refreshedBlock, "session");
    expect(stringProp(refreshedSession, "id")).toBe(
      stringProp(createdSession, "id"),
    );
    expect(refreshedSession.cwd).toBe("/repo");
    expect(refreshedSession.branch).toBeNull();
    expect(refreshedSession.metadata).toEqual({ model: "opus" });
    expect(stringProp(refreshedSession, "startedAt")).toBe(
      stringProp(createdSession, "startedAt"),
    );
    expect(
      Date.parse(stringProp(refreshedSession, "lastSeenAt")),
    ).toBeGreaterThanOrEqual(Date.parse(stringProp(createdSession, "lastSeenAt")));

    // The identity key includes clientType, so another harness gets its own row.
    const otherClient = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions?format=json`,
      { ...registration, clientType: "codex", harnessHomeDir: "~/.codex" },
    );
    expect(otherClient.status).toBe(201);
    const onSecondTask = await api(
      "POST",
      `/api/agents/tasks/${secondTaskId}/sessions?format=json`,
      registration,
    );
    expect(onSecondTask.status).toBe(201);

    const listed = await api(
      "GET",
      `/api/agents/tasks/${firstTaskId}/sessions?format=json`,
    );
    expect(listed.status).toBe(200);
    const listedSessions = arrayProp(jsonBlock(listed.text), "sessions").map(
      asObject,
    );
    expect(listedSessions.map((session) => session.clientType)).toEqual([
      "codex",
      "claude-code",
    ]);

    const activity = await api(
      "GET",
      `/api/agents/tasks/${firstTaskId}/activity?format=json&limit=100`,
    );
    const eventTypes = arrayProp(jsonBlock(activity.text), "activity").map(
      (entry) => stringProp(entry, "eventType"),
    );
    expect(eventTypes.filter((type) => type === "session.registered")).toHaveLength(2);

    const context = await api(
      "GET",
      `/api/agents/tasks/${firstTaskId}/context`,
    );
    expect(context.text).toContain("- Sessions: 2.");
    expect(context.text).toContain("## Sessions");
    expect(context.text).toContain("`claude-code` `sess-1`: home `~/.claude`, cwd `/repo`");

    const plainRead = jsonBlock(
      (await api("GET", `/api/agents/tasks/${firstTaskId}?format=json`)).text,
    );
    expect(plainRead).not.toHaveProperty("sessions");
    expect(objectProp(plainRead, "task").sessions).toBe(2);
    const sessionRead = jsonBlock(
      (
        await api(
          "GET",
          `/api/agents/tasks/${firstTaskId}?format=json&include=sessions`,
        )
      ).text,
    );
    expect(arrayProp(sessionRead, "sessions")).toHaveLength(2);

    const lookup = await api(
      "GET",
      "/api/agents/sessions/claude-code/sess-1?format=json",
    );
    expect(lookup.status).toBe(200);
    const lookupTasks = arrayProp(jsonBlock(lookup.text), "tasks").map(asObject);
    expect(lookupTasks.map((task) => task.id).sort()).toEqual(
      [firstTaskId, secondTaskId].sort(),
    );
    expect(stringProp(lookupTasks[0], "projectName")).toBe("test-project");

    const ended = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions/claude-code/sess-1/end?format=json`,
    );
    expect(ended.status).toBe(200);
    const endedBlock = jsonBlock(ended.text);
    expect(objectProp(endedBlock, "session").endedAt).not.toBeNull();
    expect(stringProp(objectProp(endedBlock, "activity"), "eventType")).toBe(
      "session.ended",
    );

    const endedAgain = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions/claude-code/sess-1/end?format=json`,
    );
    expect(endedAgain.status).toBe(200);
    expect(jsonBlock(endedAgain.text)).not.toHaveProperty("activity");
    expect(endedAgain.text).toContain("already ended");

    const reopened = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions?format=json`,
      registration,
    );
    expect(objectProp(jsonBlock(reopened.text), "session").endedAt).toBeNull();

    const missing = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions/claude-code/unknown/end`,
    );
    expect(missing.status).toBe(404);
    expect(missing.text).toContain("not_found");

    const invalid = await api(
      "POST",
      `/api/agents/tasks/${firstTaskId}/sessions`,
      { sessionId: "sess-2", clientType: "claude-code" },
    );
    expect(invalid.status).toBe(400);
    expect(invalid.text).toContain("invalid_request");

    await api("POST", `/api/agents/tasks/${secondTaskId}/archive`);
    const onArchived = await api(
      "POST",
      `/api/agents/tasks/${secondTaskId}/sessions`,
      registration,
    );
    expect(onArchived.status).toBe(404);
    const activeLookup = arrayProp(
      jsonBlock(
        (await api("GET", "/api/agents/sessions/claude-code/sess-1?format=json"))
          .text,
      ),
      "tasks",
    );
    expect(activeLookup.map((task) => asObject(task).id)).toEqual([firstTaskId]);
    const archivedLookup = arrayProp(
      jsonBlock(
        (
          await api(
            "GET",
            "/api/agents/sessions/claude-code/sess-1?format=json&includeArchived=true",
          )
        ).text,
      ),
      "tasks",
    );
    expect(archivedLookup).toHaveLength(2);
  });

  it("round-trips session ids that need URL encoding", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskId = await createTask(projectId, boardId, { title: "Encoded" });
    const sessionId = "run 42/attempt#1";

    const created = await api(
      "POST",
      `/api/agents/tasks/${taskId}/sessions?format=json`,
      { sessionId, clientType: "custom harness", harnessHomeDir: "/home/me/.h" },
    );
    expect(created.status).toBe(201);
    expect(created.text).toContain(
      `/sessions/custom%20harness/${encodeURIComponent(sessionId)}/end`,
    );

    const lookup = await api(
      "GET",
      `/api/agents/sessions/${encodeURIComponent("custom harness")}/${encodeURIComponent(sessionId)}?format=json`,
    );
    expect(arrayProp(jsonBlock(lookup.text), "tasks")).toHaveLength(1);

    const ended = await api(
      "POST",
      `/api/agents/tasks/${taskId}/sessions/${encodeURIComponent("custom harness")}/${encodeURIComponent(sessionId)}/end`,
    );
    expect(ended.status).toBe(200);
  });

  async function createProjectAndBoard() {
    const project = objectProp(
      jsonBlock(
        (
          await api("POST", "/api/agents/projects?format=json", {
            name: "test-project",
          })
        ).text,
      ),
      "project",
    );
    const projectId = stringProp(project, "id");
    const board = objectProp(
      jsonBlock(
        (
          await api(
            "POST",
            `/api/agents/projects/${projectId}/boards?format=json`,
            { name: "test-board" },
          )
        ).text,
      ),
      "board",
    );

    return {
      projectId,
      boardId: stringProp(board, "id"),
    };
  }

  async function createTask(
    projectId: string,
    boardId: string,
    body: Record<string, unknown>,
  ) {
    const response = await api(
      "POST",
      `/api/agents/projects/${projectId}/boards/${boardId}/tasks?format=json`,
      body,
    );
    return stringProp(objectProp(jsonBlock(response.text), "task"), "id");
  }

  async function uploadFile(
    path: string,
    fileName: string,
    body: string,
    contentType: string,
  ) {
    const formData = new FormData();
    formData.set("file", new Blob([body], { type: contentType }), fileName);
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      body: formData,
    });

    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      text: await response.text(),
    };
  }

  async function api(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });

    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      text: await response.text(),
    };
  }
});

function jsonBlock(text: string) {
  const match = /```json\n([\s\S]*?)\n```/.exec(text);
  expect(match).not.toBeNull();
  return JSON.parse(match?.[1] ?? "{}") as unknown;
}

function taskIds(response: Awaited<ReturnType<TestApi>>) {
  return arrayProp(jsonBlock(response.text), "groups")
    .map(asObject)
    .flatMap((group) => arrayProp(group, "tasks").map(asObject))
    .map((task) => stringProp(task, "id"));
}

function searchIds(response: Awaited<ReturnType<TestApi>>) {
  return arrayProp(jsonBlock(response.text), "results")
    .map(asObject)
    .map((result) => stringProp(result, "sourceId"));
}

type TestApi = (
  method: string,
  path: string,
  body?: Record<string, unknown>,
) => Promise<{ status: number; contentType: string; text: string }>;

function asObject(value: unknown) {
  expect(typeof value).toBe("object");
  expect(value).not.toBeNull();
  return value as Record<string, unknown>;
}

function objectProp(value: unknown, key: string) {
  const object = asObject(value);
  return asObject(object[key]);
}

function arrayProp(value: unknown, key: string) {
  const object = asObject(value);
  expect(Array.isArray(object[key])).toBe(true);
  return object[key] as unknown[];
}

function stringProp(value: unknown, key: string) {
  const object = asObject(value);
  expect(typeof object[key]).toBe("string");
  return object[key] as string;
}

function booleanProp(value: unknown, key: string) {
  const object = asObject(value);
  expect(typeof object[key]).toBe("boolean");
  return object[key] as boolean;
}
