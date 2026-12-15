import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabaseClient, type DatabaseClient } from "../db/client.js";
import { runMigrations } from "../db/migrate.js";
import {
  boardColumns,
  boards,
  projects,
  searchDocuments,
  taskComments,
  tasks,
} from "../db/schema.js";
import {
  formatBoardEmbeddingText,
  formatCommentEmbeddingText,
  formatTaskEmbeddingText,
  SearchService,
} from "./search-service.js";
import { createFakeEmbeddingModel } from "../testing/fake-embedding-model.js";
import type { SearchInput } from "../models/request-schemas.js";

describe("search service", () => {
  let tmpDir: string | undefined;
  let client: DatabaseClient | undefined;

  afterEach(() => {
    client?.close();
    client = undefined;

    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it("formats board, task, and comment content for natural language embedding", () => {
    expect(
      formatBoardEmbeddingText({
        name: "implementation",
        description: "Starter API work",
      }),
    ).toBe("Board: implementation\nDescription: Starter API work");

    expect(
      formatTaskEmbeddingText({
        title: "Build vector search",
        description: "Use sqlite-vec",
        labels: ["api", 42, " ", null, " search "],
        priority: "high",
      }),
    ).toBe(
      "Task: Build vector search\nDescription: Use sqlite-vec\nTags: api, search\nPriority: high",
    );

    expect(
      formatCommentEmbeddingText({ body: "Blocked on migration shape." }),
    ).toBe("Blocked on migration shape.");
  });

  it("reindexes all board, task, and comment documents", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({
        projectId: project.id,
        name: "embedding-board",
        description: "Vector work",
      })
      .returning()
      .get();
    const column = db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    const task = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Build search",
        description: "Index sqlite vectors",
        position: 0,
        labels: ["sqlite"],
      })
      .returning()
      .get();
    db.insert(taskComments)
      .values({
        projectId: project.id,
        boardId: board.id,
        taskId: task.id,
        authorType: "agent",
        body: "Vector query smoke test.",
      })
      .run();

    const search = new SearchService(client, createFakeEmbeddingModel());
    const result = await search.reindexAll({ force: true });

    expect(result).toEqual({
      discovered: 3,
      indexed: 3,
      skipped: 0,
      errored: 0,
    });
    expect(db.select().from(searchDocuments).all()).toHaveLength(3);
    expect(
      client.sqlite
        .prepare("SELECT count(*) AS count FROM search_document_vectors")
        .get(),
    ).toEqual({ count: 3 });
    const commentDocument = db
      .select()
      .from(searchDocuments)
      .where(eq(searchDocuments.sourceType, "comment"))
      .get();
    expect(commentDocument?.title).toBe("Comment on: Build search");
  });

  it("skips archived tasks and their comments during full reindex", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture(
      "archived-reindex-board",
    );
    const activeTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Active reindex task",
        position: 0,
      })
      .returning()
      .get();
    const archivedTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Archived reindex task",
        position: 1,
        archivedAt: new Date(),
      })
      .returning()
      .get();
    const archivedComment = db
      .insert(taskComments)
      .values({
        projectId: project.id,
        boardId: board.id,
        taskId: archivedTask.id,
        authorType: "agent",
        body: "Archived reindex comment.",
      })
      .returning()
      .get();
    db.insert(taskComments)
      .values({
        projectId: project.id,
        boardId: board.id,
        taskId: activeTask.id,
        authorType: "agent",
        body: "Active reindex comment.",
      })
      .run();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(archivedTask);
    await search.indexComment(archivedComment);
    expect(
      db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.taskId, archivedTask.id))
        .all(),
    ).toHaveLength(2);

    const result = await search.reindexAll({ force: true });

    expect(result).toEqual({
      discovered: 3,
      indexed: 3,
      skipped: 0,
      errored: 0,
    });
    expect(
      db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.taskId, activeTask.id))
        .all(),
    ).toHaveLength(2);
    expect(
      db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.taskId, archivedTask.id))
        .all(),
    ).toHaveLength(0);
  });

  it("indexes long task and comment text as multiple chunks with metadata", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({
        projectId: project.id,
        name: "chunk-board",
      })
      .returning()
      .get();
    const column = db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    const task = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Long sqlite search specification",
        description: makeLongText("sqlite vector task paragraph", 34),
        position: 0,
        labels: ["sqlite"],
      })
      .returning()
      .get();
    const comment = db
      .insert(taskComments)
      .values({
        projectId: project.id,
        boardId: board.id,
        taskId: task.id,
        authorType: "agent",
        body: makeLongText("blocked vector comment paragraph", 34),
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(task);
    await search.indexComment(comment);

    const documents = db.select().from(searchDocuments).all();
    const taskDocuments = documents.filter(
      (document) => document.sourceType === "task",
    );
    const commentDocuments = documents.filter(
      (document) => document.sourceType === "comment",
    );

    expect(taskDocuments.length).toBeGreaterThan(1);
    expect(commentDocuments.length).toBeGreaterThan(1);
    expect(
      taskDocuments.every((document) => document.body.startsWith("Task:")),
    ).toBe(true);
    expect(
      taskDocuments.every((document) => document.chunkKey.includes(":")),
    ).toBe(true);
    expect(taskDocuments[0]?.metadata).toMatchObject({
      chunkIndex: 0,
      chunkCount: taskDocuments.length,
      chunkingVersion: 1,
      sourceTextField: "description",
    });
    const firstTaskMetadata = taskDocuments[0]?.metadata as
      | Record<string, unknown>
      | undefined;
    expect(firstTaskMetadata?.startOffset).toBe(0);
    expect(
      task.description?.slice(
        firstTaskMetadata?.startOffset as number,
        firstTaskMetadata?.endOffset as number,
      ),
    ).toContain("sqlite vector task paragraph");
    expect(
      client.sqlite
        .prepare("SELECT count(*) AS count FROM search_document_vectors")
        .get(),
    ).toEqual({ count: documents.length });
  });

  it("removes stale chunk rows and vectors when long text shrinks", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({ projectId: project.id, name: "shrink-board" })
      .returning()
      .get();
    const column = db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    const task = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Shrink indexed text",
        description: makeLongText("sqlite migration details", 34),
        position: 0,
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(task);
    expect(db.select().from(searchDocuments).all().length).toBeGreaterThan(1);

    await search.indexTask({
      ...task,
      description: "Short sqlite note.",
    });

    const documents = db.select().from(searchDocuments).all();
    expect(documents).toHaveLength(1);
    expect(documents[0]?.chunkKey).toBe("task:content");
    expect(
      client.sqlite
        .prepare("SELECT count(*) AS count FROM search_document_vectors")
        .get(),
    ).toEqual({ count: 1 });
  });

  it("keeps old stale chunks when a partial reindex fails", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({ projectId: project.id, name: "failure-board" })
      .returning()
      .get();
    const column = db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    const task = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Preserve old chunks",
        description: makeLongText("sqlite migration old chunk", 34),
        position: 0,
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(task);
    const oldDocuments = db.select().from(searchDocuments).all();
    expect(oldDocuments.length).toBeGreaterThan(1);

    const failingSearch = new SearchService(client, {
      async embed(text) {
        if (text.includes("FAIL")) {
          throw new Error("planned embedding failure");
        }

        return createFakeEmbeddingModel().embed(text);
      },
    });
    const result = await failingSearch.indexTask({
      ...task,
      description: "FAIL before stale chunks can be deleted.",
    });

    expect(result.status).toBe("error");
    const documentsAfterFailure = db.select().from(searchDocuments).all();
    const oldChunkKeys = new Set(
      oldDocuments.map((document) => document.chunkKey),
    );
    expect(
      documentsAfterFailure.filter((document) =>
        oldChunkKeys.has(document.chunkKey),
      ),
    ).toHaveLength(oldDocuments.length);
    expect(
      client.sqlite
        .prepare("SELECT count(*) AS count FROM search_document_vectors")
        .get(),
    ).toEqual({ count: oldDocuments.length });
  });

  it("removes vector rows when search documents are deleted", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({
        projectId: project.id,
        name: "cleanup-board",
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexBoard(board);

    const document = db.select().from(searchDocuments).get();
    expect(document).toBeDefined();
    expect(
      client.sqlite
        .prepare("SELECT count(*) AS count FROM search_document_vectors")
        .get(),
    ).toEqual({ count: 1 });

    db.delete(searchDocuments)
      .where(eq(searchDocuments.id, document?.id ?? "missing"))
      .run();

    expect(
      client.sqlite
        .prepare("SELECT count(*) AS count FROM search_document_vectors")
        .get(),
    ).toEqual({ count: 0 });
  });

  it("queries sqlite-vec rows and maps them back to search documents", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({
        projectId: project.id,
        name: "search-board",
      })
      .returning()
      .get();
    const column = db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    const task = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "SQLite migration blocker",
        description: "Debug vector table migration",
        position: 0,
      })
      .returning()
      .get();
    const unrelated = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Polish navigation",
        position: 1,
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(task);
    await search.indexTask(unrelated);

    const results = await search.search({
      query: "migration sqlite",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 1,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.sourceId).toBe(task.id);
  });

  it("does not add deterministic task ID matches for short queries", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("short-id-board");
    db.insert(tasks)
      .values({
        id: "abcde-task",
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Short ID candidate",
        position: 0,
      })
      .run();

    const search = new SearchService(client, createFakeEmbeddingModel());
    const results = await search.search({
      query: "abcde",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });

    expect(results).toHaveLength(0);
  });

  it("adds deterministic task ID matches ahead of semantic results", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("id-search-board");
    const idTask = db
      .insert(tasks)
      .values({
        id: "target-deterministic-abc123",
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Target deterministic task",
        position: 0,
      })
      .returning()
      .get();
    const semanticTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Semantic text",
        description: "Mention abc123 in indexed task content.",
        position: 1,
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(semanticTask);
    const results = await search.search({
      query: "abc123",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });

    expect(results[0]).toMatchObject({
      searchDocumentId: `task-id:${idTask.id}`,
      sourceType: "task",
      sourceId: idTask.id,
      taskId: idTask.id,
      snippet: `Task ID: ${idTask.id}`,
      metadata: { sourceTextField: "taskId", matchType: "partial" },
    });
    expect(results.map((result) => result.sourceId)).toContain(
      semanticTask.id,
    );
  });

  it("ranks exact task ID matches before active-board partial matches", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "ranking-project" })
      .returning()
      .get();
    const activeBoard = createBoardWithColumn(project.id, "active-ranking");
    const otherBoard = createBoardWithColumn(project.id, "other-ranking");
    db.insert(tasks)
      .values({
        id: "xneedle123",
        projectId: project.id,
        boardId: activeBoard.board.id,
        columnId: activeBoard.column.id,
        title: "Active partial match",
        position: 0,
      })
      .run();
    db.insert(tasks)
      .values({
        id: "needle123",
        projectId: project.id,
        boardId: otherBoard.board.id,
        columnId: otherBoard.column.id,
        title: "Other exact match",
        position: 0,
      })
      .run();

    const search = new SearchService(client, createFakeEmbeddingModel());
    const results = await search.search({
      query: "needle123",
      preferredBoardId: activeBoard.board.id,
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });

    expect(results.map((result) => result.sourceId)).toEqual([
      "needle123",
      "xneedle123",
    ]);
  });

  it("ranks active-board partial task ID matches before other partial matches", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "preferred-project" })
      .returning()
      .get();
    const activeBoard = createBoardWithColumn(project.id, "active-partial");
    const otherBoard = createBoardWithColumn(project.id, "other-partial");
    db.insert(tasks)
      .values({
        id: "other-shared123",
        projectId: project.id,
        boardId: otherBoard.board.id,
        columnId: otherBoard.column.id,
        title: "Other partial match",
        position: 0,
      })
      .run();
    db.insert(tasks)
      .values({
        id: "active-shared123",
        projectId: project.id,
        boardId: activeBoard.board.id,
        columnId: activeBoard.column.id,
        title: "Active partial match",
        position: 0,
      })
      .run();

    const search = new SearchService(client, createFakeEmbeddingModel());
    const results = await search.search({
      query: "shared123",
      preferredBoardId: activeBoard.board.id,
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });

    expect(results.map((result) => result.sourceId)).toEqual([
      "active-shared123",
      "other-shared123",
    ]);
  });

  it("respects archived visibility and source type filters for task ID matches", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("archived-id-board");
    db.insert(tasks)
      .values({
        id: "archived-abc123",
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Archived ID candidate",
        position: 0,
        archivedAt: new Date(),
      })
      .run();

    const search = new SearchService(client, createFakeEmbeddingModel());
    expect(
      await search.search({
        query: "abc123",
        sourceTypes: ["task"],
        includeArchived: false,
        limit: 10,
      }),
    ).toHaveLength(0);
    expect(
      await search.search({
        query: "abc123",
        sourceTypes: ["task"],
        includeArchived: true,
        limit: 10,
      }),
    ).toHaveLength(1);
    expect(
      await search.search({
        query: "abc123",
        sourceTypes: ["comment"],
        includeArchived: true,
        limit: 10,
      }),
    ).toHaveLength(0);
  });

  it("matches task titles case-insensitively from three characters ahead of semantic results", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("title-board");
    const titleTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Fix QM-31 sqlite login",
        description: "Session cookie expires early.",
        labels: ["auth"],
        position: 0,
      })
      .returning()
      .get();
    const semanticTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Unrelated sqlite cleanup",
        position: 1,
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(titleTask);
    await search.indexTask(semanticTask);

    const results = await search.search({
      query: "qm-31",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });
    expect(results[0]).toEqual({
      searchDocumentId: `task-title:${titleTask.id}`,
      sourceType: "task",
      sourceId: titleTask.id,
      projectId: project.id,
      boardId: board.id,
      taskId: titleTask.id,
      title: "Fix QM-31 sqlite login",
      snippet:
        "Task: Fix QM-31 sqlite login Description: Session cookie expires early. Tags: auth Priority: normal",
      distance: 0,
      metadata: { sourceTextField: "title", matchType: "title" },
    });
    expect(
      results.filter((result) => result.sourceId === titleTask.id),
    ).toHaveLength(1);
    expect(results.map((result) => result.sourceId)).toContain(
      semanticTask.id,
    );

    const threeChars = await search.search({
      query: " QM- ",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });
    expect(threeChars[0]?.searchDocumentId).toBe(`task-title:${titleTask.id}`);

    const twoChars = await search.search({
      query: "qm",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });
    expect(
      twoChars.some((result) => result.searchDocumentId.startsWith("task-title:")),
    ).toBe(false);
  });

  it("ranks exact IDs, then titles, then partial IDs, each task once", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "title-ranking-project" })
      .returning()
      .get();
    const activeBoard = createBoardWithColumn(project.id, "active-titles");
    const otherBoard = createBoardWithColumn(project.id, "other-titles");
    const insertTask = (input: {
      id: string;
      title: string;
      board: { board: { id: string }; column: { id: string } };
      updatedAt: string;
    }) =>
      db
        .insert(tasks)
        .values({
          id: input.id,
          projectId: project.id,
          boardId: input.board.board.id,
          columnId: input.board.column.id,
          title: input.title,
          position: 0,
          updatedAt: new Date(input.updatedAt),
        })
        .run();
    insertTask({
      id: "zzz-partial-widget",
      title: "Unrelated partial ID",
      board: activeBoard,
      updatedAt: "2026-01-09T00:00:00Z",
    });
    insertTask({
      id: "widget",
      title: "Unrelated exact ID",
      board: otherBoard,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    insertTask({
      id: "other-contains",
      title: "Old widget on other board",
      board: otherBoard,
      updatedAt: "2026-01-08T00:00:00Z",
    });
    insertTask({
      id: "active-contains-old",
      title: "Old widget",
      board: activeBoard,
      updatedAt: "2026-01-02T00:00:00Z",
    });
    insertTask({
      id: "active-contains-new",
      title: "New widget",
      board: activeBoard,
      updatedAt: "2026-01-03T00:00:00Z",
    });
    insertTask({
      id: "active-prefix",
      title: "Widget polish",
      board: activeBoard,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    insertTask({
      id: "title-and-widget-id",
      title: "Matches widget twice",
      board: otherBoard,
      updatedAt: "2026-01-01T00:00:00Z",
    });

    const search = new SearchService(client, createFakeEmbeddingModel());
    const results = await search.search({
      query: "WIDGET",
      preferredBoardId: activeBoard.board.id,
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });

    expect(
      results.map((result) => [
        result.sourceId,
        (result.metadata as { matchType: string }).matchType,
      ]),
    ).toEqual([
      ["widget", "exact"],
      ["active-prefix", "title"],
      ["active-contains-new", "title"],
      ["active-contains-old", "title"],
      ["other-contains", "title"],
      ["title-and-widget-id", "title"],
      ["zzz-partial-widget", "partial"],
    ]);
  });

  it("escapes LIKE wildcards in title matches", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("escape-board");
    for (const [index, title] of [
      "Raise limit to 50% off",
      "Raise limit to 500 items",
      "Rename a_b flag",
      "Rename axb flag",
    ].entries()) {
      db.insert(tasks)
        .values({
          projectId: project.id,
          boardId: board.id,
          columnId: column.id,
          title,
          position: index,
        })
        .run();
    }

    const search = new SearchService(client, createFakeEmbeddingModel());
    const titleMatches = async (query: string) =>
      (
        await search.search({
          query,
          sourceTypes: ["task"],
          includeArchived: false,
          limit: 10,
        })
      )
        .filter((result) => result.searchDocumentId.startsWith("task-title:"))
        .map((result) => result.title);

    expect(await titleMatches("50%")).toEqual(["Raise limit to 50% off"]);
    expect(await titleMatches("a_b")).toEqual(["Rename a_b flag"]);
  });

  it("scopes title matches by project, archived state, source type, and labels", async () => {
    client = createMigratedClient();
    const { db } = client;
    const first = createBoardFixture("scope-title-first");
    const second = createBoardFixture("scope-title-second");
    const insertTask = (
      fixture: typeof first,
      title: string,
      values: { labels?: string[]; archivedAt?: Date } = {},
    ) =>
      db
        .insert(tasks)
        .values({
          projectId: fixture.project.id,
          boardId: fixture.board.id,
          columnId: fixture.column.id,
          title,
          position: 0,
          ...values,
        })
        .returning()
        .get();
    const tagged = insertTask(first, "Gadget tagged", { labels: ["db"] });
    const untagged = insertTask(first, "Gadget untagged", { labels: ["ui"] });
    const archived = insertTask(first, "Gadget archived", {
      archivedAt: new Date(),
    });
    const otherProject = insertTask(second, "Gadget elsewhere");

    const search = new SearchService(client, createFakeEmbeddingModel());
    const titleMatchIds = async (input: Partial<SearchInput>) =>
      (
        await search.search({
          query: "gadget",
          includeArchived: false,
          limit: 10,
          ...input,
        })
      )
        .filter((result) => result.searchDocumentId.startsWith("task-title:"))
        .map((result) => result.sourceId)
        .sort();

    expect(await titleMatchIds({ projectId: first.project.id })).toEqual(
      [tagged.id, untagged.id].sort(),
    );
    expect(
      await titleMatchIds({ projectId: first.project.id, includeArchived: true }),
    ).toEqual([tagged.id, untagged.id, archived.id].sort());
    expect(await titleMatchIds({})).toEqual(
      [tagged.id, untagged.id, otherProject.id].sort(),
    );
    expect(
      await titleMatchIds({ projectId: first.project.id, labels: ["db"] }),
    ).toEqual([tagged.id]);
    expect(await titleMatchIds({ sourceTypes: ["comment"] })).toEqual([]);
  });

  it("skips the embedding when deterministic matches fill the limit", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("no-embed-board");
    for (const index of [0, 1]) {
      db.insert(tasks)
        .values({
          projectId: project.id,
          boardId: board.id,
          columnId: column.id,
          title: `Gizmo ${index}`,
          position: index,
        })
        .run();
    }

    let embedCalls = 0;
    const fake = createFakeEmbeddingModel();
    const search = new SearchService(client, {
      async embed(text) {
        embedCalls += 1;
        return fake.embed(text);
      },
    });

    expect(
      await search.search({
        query: "gizmo",
        sourceTypes: ["task"],
        includeArchived: false,
        limit: 2,
      }),
    ).toHaveLength(2);
    expect(embedCalls).toBe(0);

    await search.search({
      query: "gizmo",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 3,
    });
    expect(embedCalls).toBe(1);
  });

  it("groups multiple matching chunks into one search result per source", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({
        projectId: project.id,
        name: "grouped-search-board",
      })
      .returning()
      .get();
    const column = db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    const longTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Long sqlite migration plan",
        description: makeLongText("sqlite migration chunk", 34),
        position: 0,
      })
      .returning()
      .get();
    const shortTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "SQLite summary",
        description: "A shorter sqlite migration note.",
        position: 1,
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexTask(longTask);
    await search.indexTask(shortTask);

    const results = await search.search({
      query: "migration sqlite",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });

    expect(
      results.filter((result) => result.sourceId === longTask.id),
    ).toHaveLength(1);
    expect(results.map((result) => result.sourceId)).toContain(shortTask.id);
    expect(new Set(results.map((result) => result.sourceId)).size).toBe(
      results.length,
    );
  });

  it("oversamples vector rows until enough unique sources are found", async () => {
    client = createMigratedClient();
    const { db } = client;
    const project = db
      .insert(projects)
      .values({ name: "project" })
      .returning()
      .get();
    const board = db
      .insert(boards)
      .values({
        projectId: project.id,
        name: "oversample-board",
      })
      .returning()
      .get();
    const column = db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    const longTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Dominant chunked task",
        position: 0,
      })
      .returning()
      .get();

    insertSearchVectorChunks({
      client,
      projectId: project.id,
      boardId: board.id,
      taskId: longTask.id,
      sourceId: longTask.id,
      chunks: 60,
      vectorValue: 1,
    });

    const otherTaskIds: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const task = db
        .insert(tasks)
        .values({
          projectId: project.id,
          boardId: board.id,
          columnId: column.id,
          title: `Other sqlite task ${index}`,
          position: index + 1,
        })
        .returning()
        .get();
      otherTaskIds.push(task.id);
      insertSearchVectorChunks({
        client,
        projectId: project.id,
        boardId: board.id,
        taskId: task.id,
        sourceId: task.id,
        chunks: 1,
        vectorValue: 0.99,
      });
    }

    const search = new SearchService(client, createConstantEmbeddingModel(1));
    const results = await search.search({
      query: "sqlite migration",
      sourceTypes: ["task"],
      includeArchived: false,
      limit: 10,
    });

    expect(results).toHaveLength(10);
    expect(
      results.filter((result) => result.sourceId === longTask.id),
    ).toHaveLength(1);
    expect(
      results.some((result) => otherTaskIds.includes(result.sourceId)),
    ).toBe(true);
  });

  it("lists tagged tasks without a text query using all or any label matching", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("label-board");
    const insertTask = (id: string, labels: unknown[], updatedAt: Date, archivedAt: Date | null = null) =>
      db
        .insert(tasks)
        .values({
          id,
          projectId: project.id,
          boardId: board.id,
          columnId: column.id,
          title: `Task ${id}`,
          description: `Details for ${id}`,
          labels,
          position: 0,
          updatedAt,
          archivedAt,
        })
        .run();
    insertTask("both-older", ["api", " ui "], new Date("2026-01-01T00:00:00Z"));
    insertTask("both-newer", ["ui", "api", 7], new Date("2026-02-01T00:00:00Z"));
    insertTask("api-only", ["api"], new Date("2026-03-01T00:00:00Z"));
    insertTask("case-differs", ["API", "UI"], new Date("2026-04-01T00:00:00Z"));
    insertTask("archived-both", ["api", "ui"], new Date("2026-05-01T00:00:00Z"), new Date());

    const search = new SearchService(client, createFakeEmbeddingModel());
    const allResults = await search.search({
      query: "",
      labels: ["api", "ui", "api"],
      includeArchived: false,
      limit: 10,
    });
    expect(allResults.map((result) => result.sourceId)).toEqual([
      "both-newer",
      "both-older",
    ]);
    expect(allResults[0]).toMatchObject({
      searchDocumentId: "task-labels:both-newer",
      sourceType: "task",
      taskId: "both-newer",
      title: "Task both-newer",
      distance: 0,
      metadata: { sourceTextField: "labels", matchType: "labels" },
    });
    expect(allResults[0]?.snippet).toContain("Tags: ui, api");

    const anyResults = await search.search({
      query: "  ",
      labels: ["api", "ui"],
      labelMatch: "any",
      includeArchived: true,
      limit: 10,
    });
    expect(anyResults.map((result) => result.sourceId)).toEqual([
      "archived-both",
      "api-only",
      "both-newer",
      "both-older",
    ]);

    expect(
      await search.search({
        query: "",
        labels: ["api"],
        includeArchived: false,
        limit: 1,
      }),
    ).toHaveLength(1);
    expect(
      await search.search({
        query: "",
        labels: ["api"],
        sourceTypes: ["comment"],
        includeArchived: false,
        limit: 10,
      }),
    ).toHaveLength(0);
  });

  it("filters semantic results to tagged tasks and their comments", async () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("sqlite-label-board");
    const taggedTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Tagged sqlite migration",
        labels: ["db"],
        position: 0,
      })
      .returning()
      .get();
    const untaggedTask = db
      .insert(tasks)
      .values({
        projectId: project.id,
        boardId: board.id,
        columnId: column.id,
        title: "Untagged sqlite migration",
        labels: ["ui"],
        position: 1,
      })
      .returning()
      .get();
    const taggedComment = db
      .insert(taskComments)
      .values({
        projectId: project.id,
        boardId: board.id,
        taskId: taggedTask.id,
        authorType: "human",
        body: "The sqlite migration is blocked.",
      })
      .returning()
      .get();
    const untaggedComment = db
      .insert(taskComments)
      .values({
        projectId: project.id,
        boardId: board.id,
        taskId: untaggedTask.id,
        authorType: "human",
        body: "Another sqlite migration note.",
      })
      .returning()
      .get();

    const search = new SearchService(client, createFakeEmbeddingModel());
    await search.indexBoard(board);
    await search.indexTask(taggedTask);
    await search.indexTask(untaggedTask);
    await search.indexComment(taggedComment);
    await search.indexComment(untaggedComment);

    const results = await search.search({
      query: "sqlite migration board",
      labels: ["db"],
      includeArchived: false,
      limit: 10,
    });
    expect(
      results.map((result) => `${result.sourceType}:${result.sourceId}`).sort(),
    ).toEqual(
      [`comment:${taggedComment.id}`, `task:${taggedTask.id}`].sort(),
    );

    expect(
      await search.search({
        query: "sqlite migration",
        labels: ["db"],
        sourceTypes: ["board"],
        includeArchived: false,
        limit: 10,
      }),
    ).toHaveLength(0);
  });

  it("lists distinct task labels with counts in scope", () => {
    client = createMigratedClient();
    const { db } = client;
    const { project, board, column } = createBoardFixture("labels-list-board");
    const other = createBoardWithColumn(project.id, "labels-list-other");
    const values = [
      { boardId: board.id, columnId: column.id, labels: ["ui", " api ", "", 3] },
      { boardId: board.id, columnId: column.id, labels: ["api", "Beta"] },
      { boardId: other.board.id, columnId: other.column.id, labels: ["alpha"] },
      { boardId: board.id, columnId: column.id, labels: ["hidden"], archivedAt: new Date() },
    ];
    for (const [index, value] of values.entries()) {
      db.insert(tasks)
        .values({
          projectId: project.id,
          title: `Label task ${index}`,
          position: index,
          ...value,
        })
        .run();
    }

    const search = new SearchService(client, createFakeEmbeddingModel());
    expect(
      search.listLabels({ projectId: project.id, includeArchived: false }),
    ).toEqual([
      { label: "alpha", count: 1 },
      { label: "api", count: 2 },
      { label: "Beta", count: 1 },
      { label: "ui", count: 1 },
    ]);
    expect(
      search.listLabels({ boardId: board.id, includeArchived: true }),
    ).toEqual([
      { label: "api", count: 2 },
      { label: "Beta", count: 1 },
      { label: "hidden", count: 1 },
      { label: "ui", count: 1 },
    ]);
  });

  function createMigratedClient() {
    tmpDir = mkdtempSync(join(tmpdir(), "taskboards-search-"));
    const databasePath = join(tmpDir, "test.sqlite");
    runMigrations({
      databasePath,
      migrationsDir: resolve(process.cwd(), "drizzle"),
    });
    return createDatabaseClient(databasePath);
  }

  function createBoardFixture(boardName: string) {
    if (!client) {
      throw new Error("Expected migrated client");
    }
    const project = client.db
      .insert(projects)
      .values({ name: `${boardName}-project` })
      .returning()
      .get();
    const { board, column } = createBoardWithColumn(project.id, boardName);
    return { project, board, column };
  }

  function createBoardWithColumn(projectId: string, boardName: string) {
    if (!client) {
      throw new Error("Expected migrated client");
    }
    const board = client.db
      .insert(boards)
      .values({
        projectId,
        name: boardName,
      })
      .returning()
      .get();
    const column = client.db
      .insert(boardColumns)
      .values({
        boardId: board.id,
        key: "ready",
        name: "Ready",
        position: 0,
      })
      .returning()
      .get();
    return { board, column };
  }

  function makeLongText(prefix: string, paragraphs: number) {
    return Array.from(
      { length: paragraphs },
      (_, index) =>
        `${prefix} ${index} includes enough formatted specification detail for chunking and retrieval across a longer body of markdown task text.`,
    ).join("\n\n");
  }

  function createConstantEmbeddingModel(value: number) {
    return {
      async embed() {
        const vector = Array.from({ length: 384 }, () => 0);
        vector[0] = value;
        return {
          modelPath: "constant-test-embedding-model",
          dimensions: 384,
          vector,
        };
      },
    };
  }

  function insertSearchVectorChunks(input: {
    client: DatabaseClient;
    projectId: string;
    boardId: string;
    taskId: string;
    sourceId: string;
    chunks: number;
    vectorValue: number;
  }) {
    for (let index = 0; index < input.chunks; index += 1) {
      const document = input.client.db
        .insert(searchDocuments)
        .values({
          sourceType: "task",
          sourceId: input.sourceId,
          projectId: input.projectId,
          boardId: input.boardId,
          taskId: input.taskId,
          chunkKey: `manual:${index}`,
          title: "Manual search document",
          body: `Manual body ${index}`,
          bodyHash: `manual-hash-${input.sourceId}-${index}`,
          embeddingModel: "manual",
          embeddingDimensions: 384,
          embeddingStatus: "indexed",
          embeddedAt: new Date(),
          metadata: {
            chunkIndex: index,
            chunkCount: input.chunks,
            sourceTextField: "formatted",
          },
        })
        .returning()
        .get();
      input.client.sqlite
        .prepare(
          `
          INSERT INTO search_document_vectors (
            project_id,
            board_id,
            task_id,
            source_type,
            search_document_id,
            embedding
          ) VALUES (?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          input.projectId,
          input.boardId,
          input.taskId,
          "task",
          document.id,
          vectorBuffer(input.vectorValue),
        );
    }
  }

  function vectorBuffer(value: number) {
    const vector = Array.from({ length: 384 }, () => 0);
    vector[0] = value;
    return Buffer.from(new Float32Array(vector).buffer);
  }
});
