export type Theme = "dark" | "light";

export type View = "activity" | "board" | "projects" | "search" | "prompts" | "maintenance" | "settings";

export type TaskPriority = "low" | "normal" | "high" | "urgent";

export type ActorType = "human" | "agent" | "system";

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

export interface Project {
  id: string;
  name: string;
  description: string | null;
  repositoryPath: string | null;
  defaultBranch: string | null;
  metadata: Record<string, unknown>;
  archivedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface BoardColumn {
  id: string;
  boardId: string;
  key: string;
  name: string;
  position: number;
  isDone: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface Board {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  metadata: Record<string, unknown>;
  archivedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  columns?: BoardColumn[];
  tasks?: Task[];
}

export interface BoardCheckpointSummary {
  columns?: number;
  tasks?: number;
  archivedTasks?: number;
  comments?: number;
  activity?: number;
  attachments?: number;
  [key: string]: unknown;
}

export interface BoardCheckpoint {
  id: string;
  projectId: string;
  boardId: string;
  name: string;
  description: string | null;
  snapshotVersion: number;
  summary: BoardCheckpointSummary;
  creatorType: ActorType;
  creatorName: string | null;
  creatorRef: string | null;
  metadata: Record<string, unknown>;
  createdAt: string | null;
  snapshot?: unknown;
}

export interface BoardCheckpointWarning {
  type: string;
  message: string;
  [key: string]: unknown;
}

export type BoardCheckpointIdMappings = Record<string, Record<string, string>>;

export interface BoardCheckpointRestoreResponse {
  checkpoint: BoardCheckpoint;
  board: Board;
  warnings: BoardCheckpointWarning[];
  idMappings: BoardCheckpointIdMappings;
}

export interface Task {
  id: string;
  projectId: string;
  boardId: string;
  columnId: string;
  title: string;
  description: string | null;
  position: number;
  priority: TaskPriority;
  labels: string[];
  externalReferences: unknown[];
  metadata: Record<string, unknown>;
  completedAt: string | null;
  archivedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface TaskComment {
  id: string;
  projectId: string;
  boardId: string;
  taskId: string;
  authorType: ActorType;
  authorName: string | null;
  authorRef: string | null;
  body: string;
  metadata: Record<string, unknown>;
  createdAt: string | null;
}

export interface TaskActivity {
  id: string;
  projectId: string;
  boardId: string;
  taskId: string;
  actorType: ActorType;
  actorName: string | null;
  actorRef: string | null;
  eventType: string;
  summary: string;
  data: Record<string, unknown>;
  createdAt: string | null;
}

export interface TaskAttachment {
  id: string;
  projectId: string;
  boardId: string;
  taskId: string;
  relativePath: string;
  url: string;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string | null;
}

export interface TaskSession {
  id: string;
  projectId: string;
  boardId: string;
  taskId: string;
  sessionId: string;
  clientType: string;
  harnessHomeDir: string;
  cwd: string | null;
  repositoryPath: string | null;
  branch: string | null;
  metadata: Record<string, unknown>;
  startedAt: string | null;
  lastSeenAt: string | null;
  endedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface Health {
  ok: boolean;
  database?: {
    ok: boolean;
    path?: string;
    error?: string;
    migrations?: {
      applied: string[];
      skipped: string[];
    };
  };
}

export interface StorageSizeBucket {
  dataBytes: number;
  embeddingBytes: number;
  totalBytes: number;
}

export interface StorageUsageSplit {
  active: StorageSizeBucket;
  archived: StorageSizeBucket;
  totalBytes: number;
}

export interface BoardStorageUsage extends StorageUsageSplit {
  id: string;
  name: string;
  archivedAt: string | null;
}

export interface ProjectStorageUsage extends StorageUsageSplit {
  id: string;
  name: string;
  archivedAt: string | null;
  boards: BoardStorageUsage[];
}

export interface MaintenanceStorageReport {
  calculatedAt: string;
  database: {
    path: string;
    pageSizeBytes: number;
    pageCount: number;
    databaseBytes: number;
    freeBytes: number;
    attributedBytes: number;
    unattributedBytes: number;
  };
  active: StorageSizeBucket;
  archived: StorageSizeBucket;
  projects: ProjectStorageUsage[];
}

export interface ProjectTreeItem {
  project: Project;
  boards: Board[];
  taskCount: number | null;
}

export type SearchSourceType = "board" | "task" | "comment";

export type LabelMatchMode = "all" | "any";

export interface LabelCount {
  label: string;
  count: number;
}

export interface SearchInput {
  query: string;
  labels?: string[];
  labelMatch?: LabelMatchMode;
  projectId?: string;
  boardId?: string;
  preferredBoardId?: string;
  taskId?: string;
  sourceTypes?: SearchSourceType[];
  includeArchived?: boolean;
  limit?: number;
}

export interface SearchResult {
  searchDocumentId: string;
  sourceType: SearchSourceType;
  sourceId: string;
  projectId: string | null;
  boardId: string | null;
  taskId: string | null;
  title: string | null;
  snippet: string;
  distance: number;
  metadata: unknown;
}

export interface SearchResponse {
  query: string;
  results: SearchResult[];
}

export interface PromptLibrary {
  id: string;
  name: string;
  position: number;
  defaultKey: string | null;
  isDefault: boolean;
  metadata: Record<string, unknown>;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface PromptLibraryDeleteResponse {
  library: PromptLibrary;
  deleted: { prompts: number; categories: number };
}

export interface PromptCategory {
  id: string;
  libraryId: string;
  name: string;
  description: string | null;
  position: number;
  defaultKey: string | null;
  metadata: Record<string, unknown>;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface Prompt {
  id: string;
  libraryId: string;
  name: string;
  body: string;
  note: string | null;
  position: number;
  usageCount: number;
  lastUsedAt: string | null;
  defaultKey: string | null;
  metadata: Record<string, unknown>;
  categoryIds: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

// The export file format. Array order is position order; `prompt.categories`
// order is the link order. Ids, timestamps, default keys, and usage are not
// part of it.
export interface PromptLibraryExportCategory {
  name: string;
  description: string | null;
  metadata: Record<string, unknown>;
}

export interface PromptLibraryExportPrompt {
  name: string;
  body: string;
  note: string | null;
  metadata: Record<string, unknown>;
  categories: string[];
}

export interface PromptLibraryExport {
  format: "taskboards-prompt-library";
  version: 1;
  exportedAt: string;
  library: { name: string; metadata: Record<string, unknown> };
  categories: PromptLibraryExportCategory[];
  prompts: PromptLibraryExportPrompt[];
}

export type PromptLibraryImportMode = "append" | "replace" | "copy";

export interface PromptLibraryImportResult {
  library: PromptLibrary;
  mode: "create" | PromptLibraryImportMode;
  created: { categories: number; prompts: number };
  updated: { categories: number; prompts: number };
  skipped: { prompts: number };
}

export interface PromptLibraryExportDownload {
  blob: Blob;
  // From the Content-Disposition header; null when the header is missing.
  fileName: string | null;
}

export interface PromptRestoreDefaultsResponse {
  restored: string[];
  library: PromptLibrary;
  categories: PromptCategory[];
  prompts: Prompt[];
}

export interface TaskContext {
  project: Project;
  board: Board;
  task: Task;
  comments: TaskComment[];
  activity: TaskActivity[];
  attachments: TaskAttachment[];
  sessions: TaskSession[];
}

export type ActivitySort = "asc" | "desc";

interface ActivityParentContext {
  project: Pick<Project, "id" | "name">;
  board: Pick<Board, "id" | "name">;
  task: Pick<Task, "id" | "title" | "priority" | "archivedAt">;
}

export type ProjectActivityItem =
  | (ActivityParentContext & {
      id: string;
      type: "activity";
      activityId: string;
      actorType: ActorType;
      actorName: string | null;
      actorRef: string | null;
      eventType: string;
      summary: string;
      data: Record<string, unknown>;
      createdAt: string | null;
    })
  | (ActivityParentContext & {
      id: string;
      type: "comment";
      commentId: string;
      authorType: ActorType;
      authorName: string | null;
      authorRef: string | null;
      body: string;
      createdAt: string | null;
    });

export interface ProjectActivityResponse {
  items: ProjectActivityItem[];
  hasMore: boolean;
  limit: number;
  offset: number;
  sort: ActivitySort;
}
