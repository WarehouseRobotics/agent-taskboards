import type {
  Board,
  BoardCheckpoint,
  BoardColumn,
  JsonArray,
  Project,
  Prompt,
  PromptCategory,
  PromptLibrary,
  Task,
  TaskActivity,
  TaskAttachment,
  TaskComment,
  TaskSession,
} from "../db/schema.js";
import type { ProjectActivityFeedItem } from "../services/activity-service.js";
import { isDefaultLibrary } from "../services/prompt-service.js";

export function serializeProject(project: Project) {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    repositoryPath: project.repositoryPath,
    defaultBranch: project.defaultBranch,
    metadata: project.metadata,
    archivedAt: serializeDate(project.archivedAt),
    createdAt: serializeDate(project.createdAt),
    updatedAt: serializeDate(project.updatedAt),
  };
}

export function serializeBoard(
  board: Board,
  includes: { columns?: BoardColumn[]; tasks?: Task[] } = {},
) {
  return {
    id: board.id,
    projectId: board.projectId,
    name: board.name,
    description: board.description,
    metadata: board.metadata,
    archivedAt: serializeDate(board.archivedAt),
    createdAt: serializeDate(board.createdAt),
    updatedAt: serializeDate(board.updatedAt),
    ...(includes.columns
      ? { columns: includes.columns.map(serializeBoardColumn) }
      : {}),
    ...(includes.tasks ? { tasks: includes.tasks.map(serializeTask) } : {}),
  };
}

export function serializeBoardColumn(column: BoardColumn) {
  return {
    id: column.id,
    boardId: column.boardId,
    key: column.key,
    name: column.name,
    position: column.position,
    isDone: column.isDone,
    createdAt: serializeDate(column.createdAt),
    updatedAt: serializeDate(column.updatedAt),
  };
}

export function serializeCheckpoint(
  checkpoint: BoardCheckpoint,
  options: { includeSnapshot?: boolean } = {},
) {
  return {
    id: checkpoint.id,
    projectId: checkpoint.projectId,
    boardId: checkpoint.boardId,
    name: checkpoint.name,
    description: checkpoint.description,
    snapshotVersion: checkpoint.snapshotVersion,
    summary: checkpoint.summary,
    creatorType: checkpoint.creatorType,
    creatorName: checkpoint.creatorName,
    creatorRef: checkpoint.creatorRef,
    metadata: checkpoint.metadata,
    createdAt: serializeDate(checkpoint.createdAt),
    ...(options.includeSnapshot ? { snapshot: checkpoint.snapshot } : {}),
  };
}

export function serializeTask(task: Task) {
  return {
    id: task.id,
    projectId: task.projectId,
    boardId: task.boardId,
    columnId: task.columnId,
    title: task.title,
    description: task.description,
    position: task.position,
    priority: task.priority,
    labels: task.labels as string[],
    externalReferences: task.externalReferences as JsonArray,
    metadata: task.metadata,
    completedAt: serializeDate(task.completedAt),
    archivedAt: serializeDate(task.archivedAt),
    createdAt: serializeDate(task.createdAt),
    updatedAt: serializeDate(task.updatedAt),
  };
}

export function serializeComment(comment: TaskComment) {
  return {
    id: comment.id,
    projectId: comment.projectId,
    boardId: comment.boardId,
    taskId: comment.taskId,
    authorType: comment.authorType,
    authorName: comment.authorName,
    authorRef: comment.authorRef,
    body: comment.body,
    metadata: comment.metadata,
    createdAt: serializeDate(comment.createdAt),
  };
}

export function serializeActivity(activity: TaskActivity) {
  return {
    id: activity.id,
    projectId: activity.projectId,
    boardId: activity.boardId,
    taskId: activity.taskId,
    actorType: activity.actorType,
    actorName: activity.actorName,
    actorRef: activity.actorRef,
    eventType: activity.eventType,
    summary: activity.summary,
    data: activity.data,
    createdAt: serializeDate(activity.createdAt),
  };
}

export function serializeActivityFeedItem(item: ProjectActivityFeedItem) {
  const base = {
    id: item.id,
    type: item.type,
    createdAt: serializeDate(item.createdAt),
    project: {
      id: item.project.id,
      name: item.project.name,
    },
    board: {
      id: item.board.id,
      name: item.board.name,
    },
    task: {
      id: item.task.id,
      title: item.task.title,
      priority: item.task.priority,
      archivedAt: serializeDate(item.task.archivedAt),
    },
  };

  if (item.type === "comment") {
    return {
      ...base,
      authorType: item.comment.authorType,
      authorName: item.comment.authorName,
      authorRef: item.comment.authorRef,
      body: item.comment.body,
      commentId: item.comment.id,
    };
  }

  return {
    ...base,
    actorType: item.activity.actorType,
    actorName: item.activity.actorName,
    actorRef: item.activity.actorRef,
    eventType: item.activity.eventType,
    summary: item.activity.summary,
    data: item.activity.data,
    activityId: item.activity.id,
  };
}

export function serializeAttachment(attachment: TaskAttachment) {
  return {
    id: attachment.id,
    projectId: attachment.projectId,
    boardId: attachment.boardId,
    taskId: attachment.taskId,
    relativePath: attachment.relativePath,
    url: `/uploads/${attachment.relativePath}`,
    originalName: attachment.originalName,
    contentType: attachment.contentType,
    sizeBytes: attachment.sizeBytes,
    createdAt: serializeDate(attachment.createdAt),
  };
}

export function serializeAgentAttachment(attachment: TaskAttachment) {
  return {
    id: attachment.id,
    taskId: attachment.taskId,
    path: attachment.relativePath,
    originalName: attachment.originalName,
    contentType: attachment.contentType,
    sizeBytes: attachment.sizeBytes,
    createdAt: serializeDate(attachment.createdAt),
  };
}

export function serializeSession(session: TaskSession) {
  return {
    id: session.id,
    projectId: session.projectId,
    boardId: session.boardId,
    taskId: session.taskId,
    sessionId: session.sessionId,
    clientType: session.clientType,
    harnessHomeDir: session.harnessHomeDir,
    cwd: session.cwd,
    repositoryPath: session.repositoryPath,
    branch: session.branch,
    metadata: session.metadata,
    startedAt: serializeDate(session.startedAt),
    lastSeenAt: serializeDate(session.lastSeenAt),
    endedAt: serializeDate(session.endedAt),
    createdAt: serializeDate(session.createdAt),
    updatedAt: serializeDate(session.updatedAt),
  };
}

export function serializePromptLibrary(library: PromptLibrary) {
  return {
    id: library.id,
    name: library.name,
    position: library.position,
    defaultKey: library.defaultKey,
    isDefault: isDefaultLibrary(library),
    metadata: library.metadata,
    createdAt: serializeDate(library.createdAt),
    updatedAt: serializeDate(library.updatedAt),
  };
}

export function serializePromptCategory(category: PromptCategory) {
  return {
    id: category.id,
    libraryId: category.libraryId,
    name: category.name,
    description: category.description,
    position: category.position,
    defaultKey: category.defaultKey,
    metadata: category.metadata,
    createdAt: serializeDate(category.createdAt),
    updatedAt: serializeDate(category.updatedAt),
  };
}

export function serializePrompt(prompt: Prompt, categoryIds: string[]) {
  return {
    id: prompt.id,
    libraryId: prompt.libraryId,
    name: prompt.name,
    body: prompt.body,
    note: prompt.note,
    position: prompt.position,
    usageCount: prompt.usageCount,
    lastUsedAt: serializeDate(prompt.lastUsedAt),
    defaultKey: prompt.defaultKey,
    metadata: prompt.metadata,
    categoryIds,
    createdAt: serializeDate(prompt.createdAt),
    updatedAt: serializeDate(prompt.updatedAt),
  };
}

function serializeDate(value: Date | null) {
  return value?.toISOString() ?? null;
}
