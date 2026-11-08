import { and, asc, desc, eq, isNull, type SQL } from "drizzle-orm";
import type { DatabaseClient } from "../db/client.js";
import {
  boards,
  projects,
  taskActivity,
  taskSessions,
  tasks,
  type Board,
  type Project,
  type Task,
  type TaskActivity,
  type TaskSession,
} from "../db/schema.js";
import { ApiError } from "../http/errors.js";
import type { SessionRegisterInput } from "../models/request-schemas.js";
import type { TaskService } from "./task-service.js";

export type SessionRegistration = {
  session: TaskSession;
  created: boolean;
  // Only a first registration writes activity; re-registration is a heartbeat.
  activity: TaskActivity | null;
};

export type SessionEnd = {
  session: TaskSession;
  // Null when the session had already ended.
  activity: TaskActivity | null;
};

export type SessionLookupRow = {
  session: TaskSession;
  task: Task;
  board: Board;
  project: Project;
};

export class SessionService {
  private readonly db: DatabaseClient["db"];

  constructor(
    databaseClient: DatabaseClient,
    private readonly taskService: TaskService,
  ) {
    this.db = databaseClient.db;
  }

  listForTask(taskId: string, includeArchived = true) {
    this.taskService.getTask(taskId, includeArchived);
    return this.db
      .select()
      .from(taskSessions)
      .where(eq(taskSessions.taskId, taskId))
      .orderBy(asc(taskSessions.createdAt), asc(taskSessions.id))
      .all();
  }

  // Upserts on (taskId, clientType, sessionId). An omitted optional field
  // keeps its stored value, null clears it, and re-registering an ended
  // session reopens it.
  register(taskId: string, input: SessionRegisterInput): SessionRegistration {
    const task = this.taskService.getTask(taskId, false);
    const now = new Date();

    return this.db.transaction((tx) => {
      const existing = tx
        .select()
        .from(taskSessions)
        .where(sessionKey(task.id, input.clientType, input.sessionId))
        .get();

      if (existing) {
        const session = tx
          .update(taskSessions)
          .set({
            harnessHomeDir: input.harnessHomeDir,
            ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
            ...(input.repositoryPath !== undefined
              ? { repositoryPath: input.repositoryPath }
              : {}),
            ...(input.branch !== undefined ? { branch: input.branch } : {}),
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
            lastSeenAt: now,
            endedAt: null,
          })
          .where(eq(taskSessions.id, existing.id))
          .returning()
          .get();

        return { session, created: false, activity: null };
      }

      const session = tx
        .insert(taskSessions)
        .values({
          projectId: task.projectId,
          boardId: task.boardId,
          taskId: task.id,
          sessionId: input.sessionId,
          clientType: input.clientType,
          harnessHomeDir: input.harnessHomeDir,
          cwd: input.cwd ?? null,
          repositoryPath: input.repositoryPath ?? null,
          branch: input.branch ?? null,
          metadata: input.metadata ?? {},
          startedAt: input.startedAt ? new Date(input.startedAt) : now,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();

      const activity = tx
        .insert(taskActivity)
        .values({
          ...sessionActivityBase(task, session),
          eventType: "session.registered",
          summary: `Session ${session.clientType} ${session.sessionId} was registered`,
          data: sessionActivityData(session),
        })
        .returning()
        .get();

      return { session, created: true, activity };
    });
  }

  end(taskId: string, clientType: string, sessionId: string): SessionEnd {
    const task = this.taskService.getTask(taskId, false);

    return this.db.transaction((tx) => {
      const existing = tx
        .select()
        .from(taskSessions)
        .where(sessionKey(task.id, clientType, sessionId))
        .get();

      if (!existing) {
        throw new ApiError(404, "not_found", "Session not found");
      }

      if (existing.endedAt) {
        return { session: existing, activity: null };
      }

      const now = new Date();
      const session = tx
        .update(taskSessions)
        .set({ endedAt: now, lastSeenAt: now })
        .where(eq(taskSessions.id, existing.id))
        .returning()
        .get();

      const activity = tx
        .insert(taskActivity)
        .values({
          ...sessionActivityBase(task, session),
          eventType: "session.ended",
          summary: `Session ${session.clientType} ${session.sessionId} ended`,
          data: sessionActivityData(session),
        })
        .returning()
        .get();

      return { session, activity };
    });
  }

  // Reverse lookup: every task the session registered on, most recently seen
  // first. Archived tasks, boards, and projects are hidden unless requested.
  findBySession(
    clientType: string,
    sessionId: string,
    includeArchived: boolean,
  ): SessionLookupRow[] {
    const conditions: SQL[] = [
      eq(taskSessions.clientType, clientType),
      eq(taskSessions.sessionId, sessionId),
    ];

    if (!includeArchived) {
      conditions.push(
        isNull(projects.archivedAt),
        isNull(boards.archivedAt),
        isNull(tasks.archivedAt),
      );
    }

    return this.db
      .select({
        session: taskSessions,
        task: tasks,
        board: boards,
        project: projects,
      })
      .from(taskSessions)
      .innerJoin(tasks, eq(tasks.id, taskSessions.taskId))
      .innerJoin(boards, eq(boards.id, taskSessions.boardId))
      .innerJoin(projects, eq(projects.id, taskSessions.projectId))
      .where(and(...conditions))
      .orderBy(desc(taskSessions.lastSeenAt), asc(taskSessions.id))
      .all();
  }
}

function sessionKey(taskId: string, clientType: string, sessionId: string) {
  return and(
    eq(taskSessions.taskId, taskId),
    eq(taskSessions.clientType, clientType),
    eq(taskSessions.sessionId, sessionId),
  );
}

function sessionActivityBase(task: Task, session: TaskSession) {
  return {
    projectId: task.projectId,
    boardId: task.boardId,
    taskId: task.id,
    actorType: "agent" as const,
    actorName: session.clientType,
    actorRef: session.sessionId,
  };
}

function sessionActivityData(session: TaskSession) {
  return {
    taskSessionId: session.id,
    sessionId: session.sessionId,
    clientType: session.clientType,
    harnessHomeDir: session.harnessHomeDir,
  };
}
