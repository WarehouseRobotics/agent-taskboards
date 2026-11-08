import { AttachmentService } from "./attachment-service.js";
import { ActivityService } from "./activity-service.js";
import type { DatabaseClient } from "../db/client.js";
import { BoardService } from "./board-service.js";
import { CheckpointService } from "./checkpoint-service.js";
import { CommentService } from "./comment-service.js";
import { MaintenanceService } from "./maintenance-service.js";
import { ProjectService } from "./project-service.js";
import { PromptService } from "./prompt-service.js";
import { SearchService, type EmbeddingModel } from "./search-service.js";
import { SessionService } from "./session-service.js";
import { TaskService } from "./task-service.js";
import type { TaskIdSuffixGenerator } from "./task-id.js";

export interface ApiServices {
  projects: ProjectService;
  boards: BoardService;
  checkpoints: CheckpointService;
  tasks: TaskService;
  comments: CommentService;
  attachments: AttachmentService;
  sessions: SessionService;
  activity: ActivityService;
  search: SearchService;
  maintenance: MaintenanceService;
  prompts: PromptService;
}

export type CreateServicesOptions = {
  embeddingModel?: EmbeddingModel;
  taskIdSuffixGenerator?: TaskIdSuffixGenerator;
};

export function createServices(
  databaseClient: DatabaseClient,
  options: CreateServicesOptions = {},
): ApiServices {
  const search = new SearchService(databaseClient, options.embeddingModel);
  const projects = new ProjectService(databaseClient);
  const boards = new BoardService(databaseClient, projects, search);
  const tasks = new TaskService(databaseClient, projects, boards, search, {
    taskIdSuffixGenerator: options.taskIdSuffixGenerator,
  });
  const attachments = new AttachmentService(databaseClient, tasks);
  const sessions = new SessionService(databaseClient, tasks);
  const checkpoints = new CheckpointService(
    databaseClient,
    projects,
    boards,
    search,
  );
  const activity = new ActivityService(databaseClient, projects);
  const comments = new CommentService(
    databaseClient,
    projects,
    boards,
    tasks,
    search,
  );
  const maintenance = new MaintenanceService(databaseClient);
  const prompts = new PromptService(databaseClient);

  return {
    projects,
    boards,
    checkpoints,
    tasks,
    comments,
    attachments,
    sessions,
    activity,
    search,
    maintenance,
    prompts,
  };
}
