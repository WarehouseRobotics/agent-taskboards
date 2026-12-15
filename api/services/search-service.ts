import { createHash } from "node:crypto";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import type { DatabaseClient } from "../db/client.js";
import {
  boards,
  type Board,
  projects,
  searchDocuments,
  type SearchSourceType,
  type Task,
  type TaskComment,
  taskComments,
  tasks,
} from "../db/schema.js";
import {
  chunkEmbeddingText,
  DEFAULT_EMBEDDING_CHUNK_OPTIONS,
  EMBEDDING_CHUNKING_VERSION,
  type EmbeddingTextChunk,
} from "../embeddings/chunking.js";
import {
  LocalEmbeddingModel,
  type EmbeddingResult,
} from "../embeddings/local.js";
import type {
  LabelListQuery,
  SearchInput,
  SearchLabelMatch,
} from "../models/request-schemas.js";

const INDEXED_SOURCE_TYPES = ["board", "task", "comment"] as const;
export type IndexedSourceType = (typeof INDEXED_SOURCE_TYPES)[number];

const EMBEDDING_DIMENSIONS = 384;
const SEARCH_VECTOR_MIN_LIMIT = 50;
const SEARCH_VECTOR_INITIAL_MULTIPLIER = 16;
const SEARCH_VECTOR_MAX_LIMIT = 2_000;
const TASK_ID_SEARCH_MIN_LENGTH = 6;
const TASK_TITLE_SEARCH_MIN_LENGTH = 3;

export type EmbeddingModel = {
  embed(text: string): Promise<EmbeddingResult>;
};

type SearchDocumentVectorRow = {
  search_document_id: string;
  distance: number;
};

type SearchDocumentRow = {
  document: typeof searchDocuments.$inferSelect;
  projectArchivedAt: Date | null;
  boardArchivedAt: Date | null;
  taskArchivedAt: Date | null;
};

type TaskIdSearchRow = {
  id: string;
  projectId: string;
  boardId: string;
  title: string;
};

type LabeledTaskRow = {
  id: string;
  projectId: string;
  boardId: string;
  title: string;
  description: string | null;
  labels: string;
  priority: Task["priority"];
};

type LabelFilter = {
  labels: string[];
  mode: SearchLabelMatch;
};

export type LabelCount = {
  label: string;
  count: number;
};

type IndexedSearchDocumentRow = SearchDocumentRow & {
  document: typeof searchDocuments.$inferSelect & {
    sourceType: IndexedSourceType;
  };
};

type IndexDocumentInput = {
  sourceType: IndexedSourceType;
  sourceId: string;
  projectId: string;
  boardId: string;
  taskId: string | null;
  chunkKey: string;
  title: string | null;
  body: string;
  metadata: Record<string, unknown>;
};

type TaskIdMatchType = "exact" | "partial";

export type EmbeddingIndexResult = {
  status: "indexed" | "skipped" | "error";
  searchDocumentId?: string;
  searchDocumentIds?: string[];
  error?: string;
};

export type ReindexAllResult = {
  discovered: number;
  indexed: number;
  skipped: number;
  errored: number;
};

export type SearchResult = {
  searchDocumentId: string;
  sourceType: IndexedSourceType;
  sourceId: string;
  projectId: string | null;
  boardId: string | null;
  taskId: string | null;
  title: string | null;
  snippet: string;
  distance: number;
  metadata: unknown;
};

export class SearchService {
  private readonly db: DatabaseClient["db"];
  private readonly sqlite: DatabaseClient["sqlite"];
  private readonly embeddings: EmbeddingModel;

  constructor(
    databaseClient: DatabaseClient,
    embeddings: EmbeddingModel = new LocalEmbeddingModel(),
  ) {
    this.db = databaseClient.db;
    this.sqlite = databaseClient.sqlite;
    this.embeddings = embeddings;
  }

  async indexBoard(
    board: Board,
    options: { force?: boolean } = {},
  ): Promise<EmbeddingIndexResult> {
    return this.indexSourceDocuments(
      makeChunkedIndexDocuments({
        sourceType: "board",
        sourceId: board.id,
        projectId: board.projectId,
        boardId: board.id,
        taskId: null,
        chunkKey: "board:content",
        title: board.name,
        body: formatBoardEmbeddingText(board),
        metadata: { sourceTextField: "formatted" },
      }),
      options,
    );
  }

  async indexTask(
    task: Task,
    options: { force?: boolean } = {},
  ): Promise<EmbeddingIndexResult> {
    return this.indexSourceDocuments(makeTaskIndexDocuments(task), options);
  }

  async indexComment(
    comment: TaskComment,
    options: { force?: boolean } = {},
  ): Promise<EmbeddingIndexResult> {
    return this.indexSourceDocuments(
      makeChunkedIndexDocuments({
        sourceType: "comment",
        sourceId: comment.id,
        projectId: comment.projectId,
        boardId: comment.boardId,
        taskId: comment.taskId,
        chunkKey: "comment:body",
        title: this.getTaskTitle(comment.taskId),
        body: formatCommentEmbeddingText(comment),
        metadata: { sourceTextField: "body" },
      }),
      options,
    );
  }

  async reindexAll(
    options: { force?: boolean } = {},
  ): Promise<ReindexAllResult> {
    const boardRows = this.db.select().from(boards).all();
    const allTaskRows = this.db.select().from(tasks).all();
    const taskRows = allTaskRows.filter((task) => task.archivedAt === null);
    const archivedTaskIds = allTaskRows
      .filter((task) => task.archivedAt !== null)
      .map((task) => task.id);
    if (archivedTaskIds.length > 0) {
      this.db
        .delete(searchDocuments)
        .where(inArray(searchDocuments.taskId, archivedTaskIds))
        .run();
    }
    const activeTaskIds = new Set(taskRows.map((task) => task.id));
    const commentRows = this.db
      .select()
      .from(taskComments)
      .all()
      .filter((comment) => activeTaskIds.has(comment.taskId));
    const result: ReindexAllResult = {
      discovered: boardRows.length + taskRows.length + commentRows.length,
      indexed: 0,
      skipped: 0,
      errored: 0,
    };

    for (const board of boardRows) {
      countIndexResult(result, await this.indexBoard(board, options));
    }

    for (const task of taskRows) {
      countIndexResult(result, await this.indexTask(task, options));
    }

    for (const comment of commentRows) {
      countIndexResult(result, await this.indexComment(comment, options));
    }

    return result;
  }

  async search(input: SearchInput): Promise<SearchResult[]> {
    const labelFilter = makeLabelFilter(input);
    if (labelFilter && !input.query.trim()) {
      return this.searchTasksByLabels(input, labelFilter);
    }

    // Boards carry no labels, so a label filter can only keep tasks and
    // comments on tasks.
    const sourceTypes = (input.sourceTypes ?? [...INDEXED_SOURCE_TYPES]).filter(
      (sourceType) => !labelFilter || sourceType !== "board",
    );
    if (sourceTypes.length === 0) {
      return [];
    }

    const labelMatches = new Map<string, boolean>();
    const applyLabelFilter = (results: SearchResult[]) =>
      labelFilter
        ? this.filterResultsByLabels(results, labelFilter, labelMatches)
        : results;
    // Deterministic matches lead the results: exact task IDs, then task
    // titles containing the query, then partial task IDs.
    const taskIdMatches = this.searchTaskIds(input, sourceTypes);
    const deterministicMatches = dedupeBySource([
      ...applyLabelFilter(taskIdMatches.exact),
      ...this.searchTaskTitles(input, sourceTypes, labelFilter),
      ...applyLabelFilter(taskIdMatches.partial),
    ]);
    if (deterministicMatches.length >= input.limit) {
      return deterministicMatches.slice(0, input.limit);
    }

    const queryEmbedding = await this.embeddings.embed(input.query);
    validateEmbeddingDimensions(queryEmbedding);
    const queryVector = vectorBuffer(queryEmbedding.vector);
    const limit = input.limit;
    let vectorLimit = initialSearchVectorLimit(limit);
    let results: SearchResult[] = [];

    while (vectorLimit <= SEARCH_VECTOR_MAX_LIMIT) {
      results = applyLabelFilter(
        this.searchGroupedSources({
          input,
          queryVector,
          sourceTypes,
          vectorLimit,
        }),
      );
      const mergedResults = dedupeBySource([
        ...deterministicMatches,
        ...results,
      ]);

      if (
        mergedResults.length >= limit ||
        vectorLimit === SEARCH_VECTOR_MAX_LIMIT
      ) {
        return mergedResults.slice(0, limit);
      }

      vectorLimit = Math.min(vectorLimit * 2, SEARCH_VECTOR_MAX_LIMIT);
    }

    return dedupeBySource([...deterministicMatches, ...results]).slice(0, limit);
  }

  listLabels(input: LabelListQuery): LabelCount[] {
    const { clauses, params } = taskScopeClauses(input);
    return this.sqlite
      .prepare(
        `
        SELECT trim(label.value) AS label, COUNT(DISTINCT t.id) AS count
        FROM tasks t
        JOIN projects p ON p.id = t.project_id
        JOIN boards b ON b.id = t.board_id
        JOIN json_each(t.labels) label
        WHERE label.type = 'text'
          AND trim(label.value) <> ''
          ${clauses.map((clause) => `AND ${clause}`).join(" ")}
        GROUP BY trim(label.value)
        ORDER BY lower(trim(label.value)), trim(label.value)
      `,
      )
      .all(...params) as LabelCount[];
  }

  private searchTasksByLabels(
    input: SearchInput,
    filter: LabelFilter,
  ): SearchResult[] {
    const sourceTypes = input.sourceTypes ?? [...INDEXED_SOURCE_TYPES];
    if (!sourceTypes.includes("task")) {
      return [];
    }

    const { clauses, params } = taskScopeClauses(input);
    if (input.taskId) {
      clauses.push("t.id = ?");
      params.push(input.taskId);
    }
    clauses.push(labelMatchClause(filter));
    params.push(...filter.labels);

    const rows = this.sqlite
      .prepare(
        `
        SELECT
          t.id,
          t.project_id AS projectId,
          t.board_id AS boardId,
          t.title,
          t.description,
          t.labels,
          t.priority
        FROM tasks t
        JOIN projects p ON p.id = t.project_id
        JOIN boards b ON b.id = t.board_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY t.updated_at DESC, t.id
        LIMIT ?
      `,
      )
      .all(...params, input.limit) as LabeledTaskRow[];

    return rows.map((row) => labelSearchResult(row));
  }

  private filterResultsByLabels(
    results: SearchResult[],
    filter: LabelFilter,
    cache: Map<string, boolean>,
  ) {
    const uncachedTaskIds = [
      ...new Set(
        results.flatMap((result) =>
          result.taskId && !cache.has(result.taskId) ? [result.taskId] : [],
        ),
      ),
    ];
    if (uncachedTaskIds.length > 0) {
      const rows = this.db
        .select({ id: tasks.id, labels: tasks.labels })
        .from(tasks)
        .where(inArray(tasks.id, uncachedTaskIds))
        .all();
      for (const taskId of uncachedTaskIds) {
        cache.set(taskId, false);
      }
      for (const row of rows) {
        cache.set(row.id, matchesLabelFilter(row.labels, filter));
      }
    }

    return results.filter(
      (result) => result.taskId !== null && cache.get(result.taskId) === true,
    );
  }

  private async indexSourceDocuments(
    documents: IndexDocumentInput[],
    options: { force?: boolean },
  ): Promise<EmbeddingIndexResult> {
    if (documents.length === 0) {
      return { status: "skipped" };
    }

    const first = documents[0];
    if (!first) {
      return { status: "skipped" };
    }

    const results: EmbeddingIndexResult[] = [];
    for (const document of documents) {
      results.push(await this.indexDocumentChunk(document, options));
    }

    const aggregate = aggregateIndexResults(results);
    if (aggregate.status !== "error") {
      this.deleteStaleChunks(
        first.sourceType,
        first.sourceId,
        documents.map((document) => document.chunkKey),
      );
    }

    return aggregate;
  }

  private async indexDocumentChunk(
    document: IndexDocumentInput,
    options: { force?: boolean },
  ): Promise<EmbeddingIndexResult> {
    const bodyHash = hashText(document.body);
    const existing = this.db
      .select()
      .from(searchDocuments)
      .where(
        and(
          eq(searchDocuments.sourceType, document.sourceType),
          eq(searchDocuments.sourceId, document.sourceId),
          eq(searchDocuments.chunkKey, document.chunkKey),
        ),
      )
      .get();

    if (
      existing &&
      !options.force &&
      existing.bodyHash === bodyHash &&
      existing.embeddingStatus === "indexed"
    ) {
      return { status: "skipped", searchDocumentId: existing.id };
    }

    const searchDocument = existing
      ? this.db
          .update(searchDocuments)
          .set({
            projectId: document.projectId,
            boardId: document.boardId,
            taskId: document.taskId,
            title: document.title,
            body: document.body,
            bodyHash,
            embeddingModel: null,
            embeddingDimensions: null,
            embeddingStatus: "pending",
            embeddedAt: null,
            embeddingError: null,
            metadata: document.metadata,
          })
          .where(eq(searchDocuments.id, existing.id))
          .returning()
          .get()
      : this.db
          .insert(searchDocuments)
          .values({
            sourceType: document.sourceType,
            sourceId: document.sourceId,
            projectId: document.projectId,
            boardId: document.boardId,
            taskId: document.taskId,
            chunkKey: document.chunkKey,
            title: document.title,
            body: document.body,
            bodyHash,
            embeddingStatus: "pending",
            metadata: document.metadata,
          })
          .returning()
          .get();

    try {
      const embedding = await this.embeddings.embed(document.body);
      validateEmbeddingDimensions(embedding);

      this.sqlite
        .prepare(
          "DELETE FROM search_document_vectors WHERE search_document_id = ?",
        )
        .run(searchDocument.id);
      this.sqlite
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
          document.projectId,
          document.boardId,
          vectorTaskId(document.taskId),
          document.sourceType,
          searchDocument.id,
          vectorBuffer(embedding.vector),
        );

      this.db
        .update(searchDocuments)
        .set({
          embeddingModel: embedding.modelPath,
          embeddingDimensions: embedding.dimensions,
          embeddingStatus: "indexed",
          embeddedAt: new Date(),
          embeddingError: null,
        })
        .where(eq(searchDocuments.id, searchDocument.id))
        .run();

      return { status: "indexed", searchDocumentId: searchDocument.id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.sqlite
        .prepare(
          "DELETE FROM search_document_vectors WHERE search_document_id = ?",
        )
        .run(searchDocument.id);
      this.db
        .update(searchDocuments)
        .set({
          embeddingStatus: "error",
          embeddedAt: null,
          embeddingError: message,
        })
        .where(eq(searchDocuments.id, searchDocument.id))
        .run();

      return {
        status: "error",
        searchDocumentId: searchDocument.id,
        error: message,
      };
    }
  }

  private deleteStaleChunks(
    sourceType: IndexedSourceType,
    sourceId: string,
    chunkKeys: string[],
  ) {
    this.db
      .delete(searchDocuments)
      .where(
        and(
          eq(searchDocuments.sourceType, sourceType),
          eq(searchDocuments.sourceId, sourceId),
          notInArray(searchDocuments.chunkKey, chunkKeys),
        ),
      )
      .run();
  }

  private searchGroupedSources(input: {
    queryVector: Buffer;
    input: SearchInput;
    sourceTypes: IndexedSourceType[];
    vectorLimit: number;
  }) {
    const vectorRows: SearchDocumentVectorRow[] = [];

    for (const sourceType of input.sourceTypes) {
      vectorRows.push(
        ...this.searchVectors({
          queryVector: input.queryVector,
          limit: input.vectorLimit,
          sourceType,
          projectId: input.input.projectId,
          boardId: input.input.boardId,
          taskId: input.input.taskId,
        }),
      );
    }

    const byDocumentId = new Map<string, number>();
    for (const row of vectorRows) {
      const existingDistance = byDocumentId.get(row.search_document_id);
      if (existingDistance === undefined || row.distance < existingDistance) {
        byDocumentId.set(row.search_document_id, row.distance);
      }
    }

    const rows = this.loadSearchDocuments([...byDocumentId.keys()]);
    const candidates = rows
      .filter((row) => row.document.embeddingStatus === "indexed")
      .filter(hasIndexedSourceType)
      .filter((row) => input.input.includeArchived || isActiveSearchRow(row))
      .map((row) => ({
        searchDocumentId: row.document.id,
        sourceType: row.document.sourceType,
        sourceId: row.document.sourceId,
        projectId: row.document.projectId,
        boardId: row.document.boardId,
        taskId: row.document.taskId,
        title: row.document.title,
        snippet: makeSnippet(row.document.body),
        distance: byDocumentId.get(row.document.id) ?? Number.POSITIVE_INFINITY,
        metadata: row.document.metadata,
      }))
      .sort((left, right) => left.distance - right.distance);

    const bySource = new Map<string, SearchResult>();
    for (const candidate of candidates) {
      const key = `${candidate.sourceType}:${candidate.sourceId}`;
      if (!bySource.has(key)) {
        bySource.set(key, candidate);
      }
    }

    return [...bySource.values()];
  }

  private searchVectors(input: {
    queryVector: Buffer;
    limit: number;
    sourceType: IndexedSourceType;
    projectId?: string;
    boardId?: string;
    taskId?: string;
  }) {
    const clauses = ["embedding MATCH ?", "k = ?", "source_type = ?"];
    const params: unknown[] = [
      input.queryVector,
      input.limit,
      input.sourceType,
    ];

    if (input.projectId) {
      clauses.push("project_id = ?");
      params.push(input.projectId);
    }

    if (input.boardId) {
      clauses.push("board_id = ?");
      params.push(input.boardId);
    }

    if (input.taskId) {
      clauses.push("task_id = ?");
      params.push(input.taskId);
    }

    return this.sqlite
      .prepare(
        `
        SELECT search_document_id, distance
        FROM search_document_vectors
        WHERE ${clauses.join(" AND ")}
        ORDER BY distance
      `,
      )
      .all(...params) as SearchDocumentVectorRow[];
  }

  private searchTaskIds(
    input: SearchInput,
    sourceTypes: IndexedSourceType[],
  ): { exact: SearchResult[]; partial: SearchResult[] } {
    const query = input.query.trim().toLowerCase();
    if (
      query.length < TASK_ID_SEARCH_MIN_LENGTH ||
      !sourceTypes.includes("task")
    ) {
      return { exact: [], partial: [] };
    }

    const { clauses, params } = taskScopeClauses(input);
    clauses.push("lower(t.id) LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(query)}%`);

    if (input.taskId) {
      clauses.push("t.id = ?");
      params.push(input.taskId);
    }

    const rows = this.sqlite
      .prepare(
        `
        SELECT
          t.id,
          t.project_id AS projectId,
          t.board_id AS boardId,
          t.title
        FROM tasks t
        JOIN projects p ON p.id = t.project_id
        JOIN boards b ON b.id = t.board_id
        WHERE ${clauses.join(" AND ")}
      `,
      )
      .all(...params) as TaskIdSearchRow[];

    const ranked = rows
      .map((row) => {
        const matchType: TaskIdMatchType =
          row.id.toLowerCase() === query ? "exact" : "partial";
        const preferredBoardMatch = row.boardId === input.preferredBoardId;
        return {
          matchType,
          result: taskIdSearchResult(row, matchType),
          rank: preferredBoardMatch ? 0 : 1,
        };
      })
      .sort((left, right) => {
        if (left.rank !== right.rank) {
          return left.rank - right.rank;
        }
        return left.result.sourceId.localeCompare(right.result.sourceId);
      });

    return {
      exact: ranked
        .filter((match) => match.matchType === "exact")
        .map((match) => match.result),
      partial: ranked
        .filter((match) => match.matchType === "partial")
        .map((match) => match.result),
    };
  }

  // Most searches are for a piece of a task title, which a small embedding
  // model ranks poorly when the piece is a short code such as `QM-31`.
  // SQLite's LIKE folds ASCII case only, so non-ASCII letters match as typed.
  private searchTaskTitles(
    input: SearchInput,
    sourceTypes: IndexedSourceType[],
    labelFilter: LabelFilter | null,
  ): SearchResult[] {
    const query = input.query.trim();
    if (
      query.length < TASK_TITLE_SEARCH_MIN_LENGTH ||
      !sourceTypes.includes("task")
    ) {
      return [];
    }

    const escaped = escapeLike(query);
    const { clauses, params } = taskScopeClauses(input);
    clauses.push("t.title LIKE ? ESCAPE '\\'");
    params.push(`%${escaped}%`);

    if (input.taskId) {
      clauses.push("t.id = ?");
      params.push(input.taskId);
    }

    if (labelFilter) {
      clauses.push(labelMatchClause(labelFilter));
      params.push(...labelFilter.labels);
    }

    const rows = this.sqlite
      .prepare(
        `
        SELECT
          t.id,
          t.project_id AS projectId,
          t.board_id AS boardId,
          t.title,
          t.description,
          t.labels,
          t.priority
        FROM tasks t
        JOIN projects p ON p.id = t.project_id
        JOIN boards b ON b.id = t.board_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY
          CASE WHEN t.board_id = ? THEN 0 ELSE 1 END,
          CASE WHEN t.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
          t.updated_at DESC,
          t.id
        LIMIT ?
      `,
      )
      .all(
        ...params,
        input.preferredBoardId ?? null,
        `${escaped}%`,
        input.limit,
      ) as LabeledTaskRow[];

    return rows.map((row) => taskTitleSearchResult(row));
  }

  private getTaskTitle(taskId: string) {
    const task = this.db
      .select({ title: tasks.title })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();

    return task ? `Comment on: ${task.title}` : null;
  }

  private loadSearchDocuments(searchDocumentIds: string[]) {
    if (searchDocumentIds.length === 0) {
      return [];
    }

    return this.db
      .select({
        document: searchDocuments,
        projectArchivedAt: projects.archivedAt,
        boardArchivedAt: boards.archivedAt,
        taskArchivedAt: tasks.archivedAt,
      })
      .from(searchDocuments)
      .leftJoin(projects, eq(projects.id, searchDocuments.projectId))
      .leftJoin(boards, eq(boards.id, searchDocuments.boardId))
      .leftJoin(tasks, eq(tasks.id, searchDocuments.taskId))
      .where(inArray(searchDocuments.id, searchDocumentIds))
      .all();
  }
}

// search_document_vectors keeps task_id as a vec0 metadata column, and vec0
// metadata TEXT columns reject NULL, so vectors without a task store ''.
export function vectorTaskId(taskId: string | null) {
  return taskId ?? "";
}

export function formatBoardEmbeddingText(
  board: Pick<Board, "name" | "description">,
) {
  return joinEmbeddingLines([
    `Board: ${board.name}`,
    board.description ? `Description: ${board.description}` : undefined,
  ]);
}

export function formatTaskEmbeddingText(
  task: Pick<Task, "title" | "description" | "labels" | "priority">,
) {
  const labels = normalizeLabels(task.labels);
  return joinEmbeddingLines([
    `Task: ${task.title}`,
    task.description ? `Description: ${task.description}` : undefined,
    labels.length > 0 ? `Tags: ${labels.join(", ")}` : undefined,
    `Priority: ${task.priority}`,
  ]);
}

export function formatCommentEmbeddingText(comment: Pick<TaskComment, "body">) {
  return comment.body;
}

function makeChunkedIndexDocuments(document: IndexDocumentInput) {
  const chunks = chunkEmbeddingText(document.body);
  return chunks.map((chunk) =>
    makeIndexDocumentChunk(document, chunk, chunk.count === 1),
  );
}

function makeTaskIndexDocuments(task: Task) {
  const base: IndexDocumentInput = {
    sourceType: "task",
    sourceId: task.id,
    projectId: task.projectId,
    boardId: task.boardId,
    taskId: task.id,
    chunkKey: "task:content",
    title: task.title,
    body: formatTaskEmbeddingText(task),
    metadata: { sourceTextField: "formatted" },
  };
  const fullChunks = chunkEmbeddingText(base.body);
  if (fullChunks.length === 1 || !task.description?.trim()) {
    return makeChunkedIndexDocuments(base);
  }

  const labels = normalizeLabels(task.labels);
  const context = joinEmbeddingLines([
    `Task: ${task.title}`,
    labels.length > 0 ? `Tags: ${labels.join(", ")}` : undefined,
    `Priority: ${task.priority}`,
  ]);
  const descriptionPrefix = `${context}\nDescription:\n`;
  const maxBodyChars = embeddingMaxChars();
  const descriptionChunks = chunkEmbeddingText(task.description, {
    maxChars: Math.max(400, maxBodyChars - descriptionPrefix.length),
  });

  const chunkedDocuments = descriptionChunks.map((chunk) =>
    makeIndexDocumentChunk(
      {
        ...base,
        body: `${descriptionPrefix}${chunk.text}`,
        metadata: { sourceTextField: "description" },
      },
      {
        ...chunk,
        text: `${descriptionPrefix}${chunk.text}`,
      },
      descriptionChunks.length === 1,
    ),
  );

  if (
    chunkedDocuments.some((document) => document.body.length > maxBodyChars)
  ) {
    return makeChunkedIndexDocuments(base);
  }

  return chunkedDocuments;
}

function taskIdSearchResult(
  row: TaskIdSearchRow,
  matchType: TaskIdMatchType,
): SearchResult {
  return {
    searchDocumentId: `task-id:${row.id}`,
    sourceType: "task",
    sourceId: row.id,
    projectId: row.projectId,
    boardId: row.boardId,
    taskId: row.id,
    title: row.title,
    snippet: `Task ID: ${row.id}`,
    distance: matchType === "exact" ? 0 : 0.001,
    metadata: { sourceTextField: "taskId", matchType },
  };
}

function makeLabelFilter(input: SearchInput): LabelFilter | null {
  const labels = [...new Set(normalizeLabels(input.labels ?? []))];
  return labels.length > 0
    ? { labels, mode: input.labelMatch ?? "all" }
    : null;
}

function matchesLabelFilter(taskLabels: readonly unknown[], filter: LabelFilter) {
  const labels = new Set(normalizeLabels(taskLabels));
  return filter.mode === "any"
    ? filter.labels.some((label) => labels.has(label))
    : filter.labels.every((label) => labels.has(label));
}

function labelMatchClause(filter: LabelFilter) {
  const placeholders = filter.labels.map(() => "?").join(", ");
  const matchingLabels = `
    SELECT COUNT(DISTINCT trim(label.value))
    FROM json_each(t.labels) label
    WHERE label.type = 'text' AND trim(label.value) IN (${placeholders})
  `;
  return filter.mode === "any"
    ? `(${matchingLabels}) > 0`
    : `(${matchingLabels}) = ${filter.labels.length}`;
}

function taskScopeClauses(input: {
  projectId?: string;
  boardId?: string;
  includeArchived: boolean;
}) {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (input.projectId) {
    clauses.push("t.project_id = ?");
    params.push(input.projectId);
  }

  if (input.boardId) {
    clauses.push("t.board_id = ?");
    params.push(input.boardId);
  }

  if (!input.includeArchived) {
    clauses.push("t.archived_at IS NULL");
    clauses.push("p.archived_at IS NULL");
    clauses.push("b.archived_at IS NULL");
  }

  return { clauses, params };
}

function labelSearchResult(row: LabeledTaskRow): SearchResult {
  return {
    searchDocumentId: `task-labels:${row.id}`,
    ...taskRowSearchFields(row),
    distance: 0,
    metadata: { sourceTextField: "labels", matchType: "labels" },
  };
}

function taskTitleSearchResult(row: LabeledTaskRow): SearchResult {
  return {
    searchDocumentId: `task-title:${row.id}`,
    ...taskRowSearchFields(row),
    distance: 0,
    metadata: { sourceTextField: "title", matchType: "title" },
  };
}

function taskRowSearchFields(row: LabeledTaskRow) {
  return {
    sourceType: "task" as const,
    sourceId: row.id,
    projectId: row.projectId,
    boardId: row.boardId,
    taskId: row.id,
    title: row.title,
    snippet: makeSnippet(
      formatTaskEmbeddingText({
        title: row.title,
        description: row.description,
        labels: parseLabelsColumn(row.labels),
        priority: row.priority,
      }),
    ),
  };
}

function parseLabelsColumn(value: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Keeps the first, best-ranked result for each source.
function dedupeBySource(results: SearchResult[]) {
  const seen = new Set<string>();
  return results.filter((result) => {
    const key = `${result.sourceType}:${result.sourceId}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function makeIndexDocumentChunk(
  document: IndexDocumentInput,
  chunk: EmbeddingTextChunk,
  isOnlyChunk: boolean,
): IndexDocumentInput {
  return {
    ...document,
    chunkKey: isOnlyChunk
      ? document.chunkKey
      : `${document.chunkKey}:${String(chunk.index + 1).padStart(4, "0")}`,
    body: chunk.text,
    metadata: {
      ...document.metadata,
      chunkIndex: chunk.index,
      chunkCount: chunk.count,
      startOffset: chunk.startOffset,
      endOffset: chunk.endOffset,
      chunkingVersion: EMBEDDING_CHUNKING_VERSION,
    },
  };
}

function embeddingMaxChars() {
  return (
    DEFAULT_EMBEDDING_CHUNK_OPTIONS.charsPerToken *
    DEFAULT_EMBEDDING_CHUNK_OPTIONS.maxTokens
  );
}

function initialSearchVectorLimit(limit: number) {
  return Math.min(
    Math.max(limit * SEARCH_VECTOR_INITIAL_MULTIPLIER, SEARCH_VECTOR_MIN_LIMIT),
    SEARCH_VECTOR_MAX_LIMIT,
  );
}

function joinEmbeddingLines(lines: Array<string | undefined>) {
  return lines.filter((line): line is string => Boolean(line)).join("\n");
}

function countIndexResult(
  counts: ReindexAllResult,
  result: EmbeddingIndexResult,
) {
  if (result.status === "indexed") {
    counts.indexed += 1;
  } else if (result.status === "skipped") {
    counts.skipped += 1;
  } else {
    counts.errored += 1;
  }
}

function aggregateIndexResults(
  results: EmbeddingIndexResult[],
): EmbeddingIndexResult {
  const searchDocumentIds = results.flatMap((result) =>
    result.searchDocumentId ? [result.searchDocumentId] : [],
  );
  const errored = results.find((result) => result.status === "error");
  if (errored) {
    return {
      status: "error",
      searchDocumentId: errored.searchDocumentId ?? searchDocumentIds[0],
      searchDocumentIds,
      error: errored.error,
    };
  }

  const indexed = results.find((result) => result.status === "indexed");
  if (indexed) {
    return {
      status: "indexed",
      searchDocumentId: indexed.searchDocumentId ?? searchDocumentIds[0],
      searchDocumentIds,
    };
  }

  return {
    status: "skipped",
    searchDocumentId: searchDocumentIds[0],
    searchDocumentIds,
  };
}

function hashText(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function vectorBuffer(vector: readonly number[]) {
  return Buffer.from(new Float32Array(vector).buffer);
}

function validateEmbeddingDimensions(embedding: EmbeddingResult) {
  if (embedding.dimensions !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS} embedding dimensions, received ${embedding.dimensions}`,
    );
  }
}

function isActiveSearchRow(row: SearchDocumentRow) {
  return (
    row.projectArchivedAt === null &&
    row.boardArchivedAt === null &&
    row.taskArchivedAt === null
  );
}

function hasIndexedSourceType(
  row: SearchDocumentRow,
): row is IndexedSearchDocumentRow {
  return isIndexedSourceType(row.document.sourceType);
}

function normalizeLabels(labels: readonly unknown[]) {
  return labels.flatMap((label) => {
    if (typeof label !== "string") {
      return [];
    }

    const trimmed = label.trim();
    return trimmed ? [trimmed] : [];
  });
}

function makeSnippet(body: string) {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (normalized.length <= 240) {
    return normalized;
  }

  return `${normalized.slice(0, 237).trimEnd()}...`;
}

export function isIndexedSourceType(
  sourceType: SearchSourceType,
): sourceType is IndexedSourceType {
  return INDEXED_SOURCE_TYPES.includes(sourceType as IndexedSourceType);
}
