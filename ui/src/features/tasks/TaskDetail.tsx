import { ChangeEvent, ClipboardEvent as ReactClipboardEvent, DragEvent, FormEvent, KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Board, BoardColumn, Task, TaskAttachment, TaskContext, TaskSession } from "../../domain/types";
import { copyTextToClipboard } from "../../lib/clipboard";
import { buildTaskReferenceText } from "../../lib/task-reference";
import { apiMessage } from "../../lib/errors";
import { formatDate } from "../../lib/format";
import { formatTaskLabels, parseTaskLabels, taskLabelsEqual } from "../../lib/task-labels";
import { columnStatus } from "../../lib/task-display";
import { ConfirmDialog } from "../../components/layout";
import { Avatar, Button, EmptyState, Icon, InlineError, LabelChip, Mono, PriorityFlag, StatusIcon } from "../../components/ui";
import {
  clampDescriptionHeight,
  descriptionDefaultHeight,
  descriptionHeightMax,
  descriptionHeightMin,
  descriptionSizeTier,
  persistDescriptionHeight,
  persistDescriptionView,
  storedDescriptionHeight,
  storedDescriptionView,
  type TaskDescriptionView,
} from "./task-description-view";
import { taskAutoSaveDelayMs } from "./task-auto-save";
import { isOutsideTaskDetailSurfaces } from "./task-detail-surfaces";
import {
  mergeTaskTimeline,
  persistTaskTimelineSortOrder,
  storedTaskTimelineSortOrder,
  type TaskTimelineItem,
} from "./task-timeline-sort";
import {
  buildMetadataRows,
  collectTaskIdCandidates,
  type MetadataAtom,
  type MetadataRow,
} from "./task-metadata";
import { useMetadataTaskLinks, type MetadataTaskLink } from "./task-metadata-links";
import { formatRelativeTime, sortTaskSessions, taskSessionLocations } from "./task-sessions";

interface TaskEditFields {
  description: string;
  labelText: string;
  title: string;
}

interface TaskEditDraft {
  base: TaskEditFields;
  current: TaskEditFields;
  taskId: string;
}

const emptyTaskDraft: TaskEditDraft = {
  base: { description: "", labelText: "", title: "" },
  current: { description: "", labelText: "", title: "" },
  taskId: "",
};

const commentInputMaxHeight = 420;

function makeTaskDraft(taskId: string, title: string, description: string, labels: string[] = []): TaskEditDraft {
  const labelText = formatTaskLabels(labels);
  return {
    base: { description, labelText, title },
    current: { description, labelText, title },
    taskId,
  };
}

function isTaskDraftDirty(draft: TaskEditDraft) {
  return draft.current.title !== draft.base.title
    || draft.current.description !== draft.base.description
    || !taskLabelsEqual(parseTaskLabels(draft.current.labelText), parseTaskLabels(draft.base.labelText));
}

export function appendImageAttachmentMarkdown(description: string, attachment: TaskAttachment) {
  const prefix = description.trimEnd();
  const altText = attachment.originalName.replace(/[\[\]\n\r]/g, " ").trim() || "attachment";
  const markdown = `![${altText}](${attachment.url})`;
  return prefix ? `${prefix}\n\n${markdown}` : markdown;
}

export function isImageAttachment(attachment: Pick<TaskAttachment, "contentType">) {
  return attachment.contentType.startsWith("image/");
}

export function filesFromClipboardData(
  clipboardData: Pick<DataTransfer, "files" | "items"> | null,
) {
  if (!clipboardData) {
    return [];
  }

  const files = new Map<string, File>();
  const addFile = (file: File | null) => {
    if (!file) {
      return;
    }

    files.set(
      `${file.name}:${file.size}:${file.type}:${file.lastModified}`,
      file,
    );
  };

  for (const file of Array.from(clipboardData.files ?? [])) {
    addFile(file);
  }

  for (const item of Array.from(clipboardData.items ?? [])) {
    if (item.kind === "file") {
      addFile(item.getAsFile());
    }
  }

  return [...files.values()];
}

function isInteractivePreviewTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(
    target.closest("a, button, input, textarea, select, summary, [role='button'], [contenteditable='true']"),
  );
}

export function TaskDetail({
  autoSaveTaskChanges,
  boards,
  boardTasks,
  columns,
  companionPanelRef,
  context,
  loading,
  onArchiveTask,
  onClose,
  onCompleteTask,
  onDeleteComment,
  onDeleteTaskAttachment,
  onMoveTask,
  onMoveTaskToBoard,
  onNavigateToTask,
  onPostComment,
  onSearchTag,
  onTaskDraftChange,
  onTogglePromptPicker,
  onUpdateTask,
  onUploadTaskAttachment,
  promptPickerOpen = false,
}: {
  autoSaveTaskChanges: boolean;
  boards: Board[];
  boardTasks: Task[];
  columns: BoardColumn[];
  companionPanelRef?: RefObject<HTMLElement | null>;
  context?: TaskContext;
  loading: boolean;
  onArchiveTask: (taskId: string) => Promise<void>;
  onClose: () => void;
  onCompleteTask: (taskId: string) => Promise<void>;
  onDeleteComment: (taskId: string, commentId: string) => Promise<void>;
  onDeleteTaskAttachment: (taskId: string, attachmentId: string) => Promise<void>;
  onMoveTask: (taskId: string, input: { columnId?: string; position?: number }) => Promise<void>;
  onMoveTaskToBoard: (taskId: string, boardId: string) => Promise<boolean>;
  onNavigateToTask: (projectId: string, boardId: string, taskId: string) => void;
  onPostComment: (taskId: string, body: string) => Promise<void>;
  onSearchTag?: (label: string) => void;
  onTaskDraftChange: (taskId: string, fields: { title?: string; description?: string | null; labels?: string[] } | null) => void;
  onTogglePromptPicker?: () => void;
  onUpdateTask: (taskId: string, input: { title?: string; description?: string | null; labels?: string[] }) => Promise<void>;
  onUploadTaskAttachment: (taskId: string, file: File) => Promise<TaskAttachment>;
  promptPickerOpen?: boolean;
}) {
  const [comment, setComment] = useState("");
  const [draft, setDraft] = useState<TaskEditDraft>(emptyTaskDraft);
  const [editError, setEditError] = useState<string | null>(null);
  const [detailToast, setDetailToast] = useState<{ message: string; tone: "success" | "warning" } | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const [deletingAttachmentId, setDeletingAttachmentId] = useState<string | null>(null);
  const [pendingDeleteComment, setPendingDeleteComment] = useState<CommentTimelineItem | null>(null);
  const [saving, setSaving] = useState(false);
  const [movingBoard, setMovingBoard] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [timelineSortOrder, setTimelineSortOrder] = useState(storedTaskTimelineSortOrder);
  const [taskIdCopyBlink, setTaskIdCopyBlink] = useState(false);
  const [descriptionView, setDescriptionView] = useState<TaskDescriptionView>(() => storedDescriptionView());
  const [descriptionHeight, setDescriptionHeight] = useState<number | null>(() => storedDescriptionHeight());
  const [resizingDescription, setResizingDescription] = useState(false);
  const detailRef = useRef<HTMLElement | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
  const descriptionInputRef = useRef<HTMLTextAreaElement | null>(null);
  const descriptionResizeStart = useRef<{ pointerId: number; startHeight: number; startY: number } | null>(null);
  const autoSaveTimeout = useRef<number | null>(null);
  const autoSaveFailedDraftSignature = useRef<string | null>(null);
  const saveTaskEditRef = useRef<((source?: "autosave" | "manual", draftSignature?: string) => Promise<boolean>) | null>(null);
  const detailToastTimeout = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const taskIdCopyBlinkTimeout = useRef<number | null>(null);
  const lastPreviewTap = useRef(0);

  const changeDescriptionView = useCallback((mode: TaskDescriptionView) => {
    setDescriptionView(mode);
    persistDescriptionView(mode);
  }, []);
  const focusDescriptionInput = useCallback(() => {
    window.requestAnimationFrame(() => descriptionInputRef.current?.focus());
  }, []);
  const switchDescriptionPreviewToEdit = useCallback(() => {
    changeDescriptionView("edit");
    focusDescriptionInput();
  }, [changeDescriptionView, focusDescriptionInput]);
  const syncCommentInputHeight = useCallback(() => {
    const input = commentInputRef.current;
    if (!input) {
      return;
    }

    input.style.height = "auto";
    const nextHeight = Math.min(input.scrollHeight, commentInputMaxHeight);
    input.style.height = `${nextHeight}px`;
    input.style.overflowY = input.scrollHeight > commentInputMaxHeight ? "auto" : "hidden";
  }, []);
  const task = context?.task;
  const taskId = task?.id ?? "";
  const serverTitle = task?.title ?? "";
  const serverDescription = task?.description ?? "";
  const serverLabels = task?.labels ?? [];
  const serverLabelText = formatTaskLabels(serverLabels);
  const boardColumns = columns.length ? columns : (context?.board.columns ?? []);
  const column = boardColumns.find((item) => item.id === task?.columnId);
  const doneColumn = boardColumns.find((item) => item.isDone);
  const entries = useMemo(
    () => mergeTaskTimeline(
      context?.comments ?? [],
      showActivity ? context?.activity ?? [] : [],
      timelineSortOrder,
    ),
    [context?.activity, context?.comments, showActivity, timelineSortOrder],
  );
  const activeDraft = task && draft.taskId === task.id
    ? draft
    : makeTaskDraft(task?.id ?? "", serverTitle, serverDescription, serverLabels);
  const editDirty = task ? isTaskDraftDirty(activeDraft) : false;
  const hasPendingChanges = editDirty || Boolean(comment.trim());
  const attachments = context?.attachments ?? [];
  const trimmedTitle = activeDraft.current.title.trim();
  const trimmedDescription = activeDraft.current.description.trim();
  const currentLabels = useMemo(
    () => parseTaskLabels(activeDraft.current.labelText),
    [activeDraft.current.labelText],
  );
  const titleError = editDirty && !trimmedTitle ? "Title is required" : null;
  const canSave = editDirty && Boolean(trimmedTitle) && !saving;
  const taskEditLocked = saving;
  const activeDescriptionHeight = descriptionHeight ?? descriptionDefaultHeight(activeDraft.current.description);
  const descriptionStyle = { "--task-desc-height": `${activeDescriptionHeight}px` } as CSSProperties;
  const autoSaveDraftSignature = task
    ? [
        task.id,
        activeDraft.current.title,
        activeDraft.current.description,
        currentLabels.join("\u0000"),
      ].join("\u0001")
    : "";

  const showDetailToast = useCallback((message: string, tone: "success" | "warning" = "success") => {
    setDetailToast({ message, tone });
    if (detailToastTimeout.current) {
      window.clearTimeout(detailToastTimeout.current);
    }
    detailToastTimeout.current = window.setTimeout(() => setDetailToast(null), 2400);
  }, []);

  const clearAutoSaveTimer = useCallback(() => {
    if (autoSaveTimeout.current) {
      window.clearTimeout(autoSaveTimeout.current);
      autoSaveTimeout.current = null;
    }
  }, []);

  const saveTaskEdit = useCallback(
    async (source: "autosave" | "manual" = "manual", draftSignature = autoSaveDraftSignature) => {
      if (!taskId || taskEditLocked) {
        return false;
      }
      if (!trimmedTitle) {
        setEditError("Title is required");
        return false;
      }
      if (!editDirty) {
        return false;
      }

      clearAutoSaveTimer();
      setSaving(true);
      setEditError(null);
      if (source === "manual") {
        autoSaveFailedDraftSignature.current = null;
      }

      try {
        await onUpdateTask(taskId, {
          title: trimmedTitle,
          description: trimmedDescription || null,
          labels: currentLabels,
        });
        setDraft(makeTaskDraft(taskId, trimmedTitle, trimmedDescription, currentLabels));
        autoSaveFailedDraftSignature.current = null;
        showDetailToast(source === "autosave" ? "Task auto-saved" : "Task updated");
        return true;
      } catch (err) {
        setEditError(apiMessage(err));
        if (source === "autosave") {
          autoSaveFailedDraftSignature.current = draftSignature;
          showDetailToast("Auto-save failed", "warning");
        }
        return false;
      } finally {
        setSaving(false);
      }
    },
    [
      autoSaveDraftSignature,
      clearAutoSaveTimer,
      currentLabels,
      editDirty,
      onUpdateTask,
      showDetailToast,
      taskId,
      taskEditLocked,
      trimmedDescription,
      trimmedTitle,
    ],
  );

  useEffect(() => {
    saveTaskEditRef.current = saveTaskEdit;
  }, [saveTaskEdit]);

  const flashTaskIdCopy = useCallback(() => {
    if (taskIdCopyBlinkTimeout.current) {
      window.clearTimeout(taskIdCopyBlinkTimeout.current);
    }

    setTaskIdCopyBlink(false);
    window.requestAnimationFrame(() => {
      setTaskIdCopyBlink(true);
      taskIdCopyBlinkTimeout.current = window.setTimeout(() => setTaskIdCopyBlink(false), 850);
    });
  }, []);

  const requestClose = useCallback(() => {
    if (hasPendingChanges) {
      showDetailToast("Changes pending", "warning");
      return;
    }

    onClose();
  }, [hasPendingChanges, onClose, showDetailToast]);

  useEffect(() => {
    if (!taskId) {
      return;
    }

    autoSaveFailedDraftSignature.current = null;
    clearAutoSaveTimer();
  }, [clearAutoSaveTimer, taskId]);

  useEffect(() => {
    if (!taskId) {
      return;
    }

    setDraft((current) => {
      const nextDraft = makeTaskDraft(taskId, serverTitle, serverDescription, serverLabels);
      if (current.taskId !== taskId) {
        return nextDraft;
      }

      return isTaskDraftDirty(current) ? current : nextDraft;
    });
    setEditError(null);
  }, [serverDescription, serverLabelText, serverLabels, serverTitle, taskId]);

  useEffect(() => {
    setComment("");
    setDetailToast(null);
    setPendingDeleteComment(null);
    setShowActivity(false);
    setTaskIdCopyBlink(false);
  }, [taskId]);

  useLayoutEffect(() => {
    syncCommentInputHeight();
  }, [comment, syncCommentInputHeight, taskId]);

  useEffect(() => {
    if (!taskId) {
      return;
    }

    return () => onTaskDraftChange(taskId, null);
  }, [onTaskDraftChange, taskId]);

  useEffect(() => {
    if (!taskId || draft.taskId !== taskId) {
      return;
    }

    const draftDirty = isTaskDraftDirty(draft);
    onTaskDraftChange(
      taskId,
      draftDirty
        ? {
            description: draft.current.description,
            labels: parseTaskLabels(draft.current.labelText),
            title: draft.current.title,
          }
        : null,
    );
  }, [
    draft.base.description,
    draft.base.labelText,
    draft.base.title,
    draft.current.description,
    draft.current.labelText,
    draft.current.title,
    draft.taskId,
    onTaskDraftChange,
    taskId,
  ]);

  useEffect(() => {
    return () => {
      clearAutoSaveTimer();
      if (detailToastTimeout.current) {
        window.clearTimeout(detailToastTimeout.current);
      }
      if (taskIdCopyBlinkTimeout.current) {
        window.clearTimeout(taskIdCopyBlinkTimeout.current);
      }
    };
  }, [clearAutoSaveTimer]);

  useEffect(() => {
    clearAutoSaveTimer();

    if (
      !autoSaveTaskChanges
      || !taskId
      || !editDirty
      || !trimmedTitle
      || saving
      || autoSaveFailedDraftSignature.current === autoSaveDraftSignature
    ) {
      return;
    }

    const draftSignature = autoSaveDraftSignature;
    autoSaveTimeout.current = window.setTimeout(() => {
      autoSaveTimeout.current = null;
      void saveTaskEditRef.current?.("autosave", draftSignature);
    }, taskAutoSaveDelayMs);

    return clearAutoSaveTimer;
  }, [
    autoSaveDraftSignature,
    autoSaveTaskChanges,
    clearAutoSaveTimer,
    editDirty,
    saving,
    taskId,
    trimmedTitle,
  ]);

  useEffect(() => {
    if (!taskId) {
      return;
    }

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const outside = isOutsideTaskDetailSurfaces(
        [detailRef.current, companionPanelRef?.current ?? null],
        event.target,
      );
      if (!outside) {
        return;
      }
      if (pendingDeleteComment) {
        return;
      }

      if (hasPendingChanges) {
        event.preventDefault();
        event.stopPropagation();
        showDetailToast("Changes pending", "warning");
        return;
      }

      onClose();
    };

    document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    return () => document.removeEventListener("pointerdown", handleOutsidePointerDown, true);
  }, [companionPanelRef, hasPendingChanges, onClose, pendingDeleteComment, showDetailToast, taskId]);

  // Metadata rows render below the built-in properties; both hooks run on
  // every render so they stay above the loading and missing-context returns.
  const metadataRows = useMemo(() => buildMetadataRows(task?.metadata), [task?.metadata]);
  const metadataTaskIds = useMemo(() => collectTaskIdCandidates(metadataRows), [metadataRows]);
  const metadataTaskLinks = useMetadataTaskLinks(metadataTaskIds, boardTasks);
  const sessions = useMemo(() => sortTaskSessions(context?.sessions ?? []), [context?.sessions]);

  if (loading && !context) {
    return (
      <aside className="task-detail" ref={detailRef}>
        <div className="detail-skeleton" />
      </aside>
    );
  }

  if (!context || !task) {
    return (
      <aside className="task-detail" ref={detailRef}>
        <button className="icon-btn task-detail__close" onClick={onClose} title="Close task">
          <Icon name="close" />
        </button>
        <EmptyState title="Task context unavailable" body="Select another task or sync the board." />
      </aside>
    );
  }

  const status = columnStatus(column);

  const resetDraft = () => {
    clearAutoSaveTimer();
    autoSaveFailedDraftSignature.current = null;
    setDraft(makeTaskDraft(task.id, serverTitle, serverDescription, serverLabels));
    setEditError(null);
  };

  const removeLabel = (labelToRemove: string) => {
    if (taskEditLocked) {
      return;
    }

    const nextLabels = currentLabels.filter((label) => label !== labelToRemove);
    setDraft({
      ...activeDraft,
      current: { ...activeDraft.current, labelText: formatTaskLabels(nextLabels) },
      taskId: task.id,
    });
    setEditError(null);
  };

  const clearLabels = () => {
    if (taskEditLocked) {
      return;
    }

    setDraft({
      ...activeDraft,
      current: { ...activeDraft.current, labelText: "" },
      taskId: task.id,
    });
    setEditError(null);
  };

  const updateDescriptionHeight = (height: number) => {
    const nextHeight = clampDescriptionHeight(height);
    setDescriptionHeight(nextHeight);
    persistDescriptionHeight(nextHeight);
  };

  const startDescriptionResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    descriptionResizeStart.current = {
      pointerId: event.pointerId,
      startHeight: activeDescriptionHeight,
      startY: event.clientY,
    };
    setResizingDescription(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveDescriptionResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = descriptionResizeStart.current;
    if (!start || start.pointerId !== event.pointerId) {
      return;
    }

    event.preventDefault();
    updateDescriptionHeight(start.startHeight + event.clientY - start.startY);
  };

  const stopDescriptionResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = descriptionResizeStart.current;
    if (!start || start.pointerId !== event.pointerId) {
      return;
    }

    descriptionResizeStart.current = null;
    setResizingDescription(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const resizeDescriptionWithKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 32 : 8;

    if (event.key === "ArrowUp") {
      event.preventDefault();
      updateDescriptionHeight(activeDescriptionHeight - step);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      updateDescriptionHeight(activeDescriptionHeight + step);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      updateDescriptionHeight(descriptionHeightMin);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      updateDescriptionHeight(descriptionHeightMax);
    }
  };

  const switchPreviewOnDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isInteractivePreviewTarget(event.target)) {
      return;
    }

    switchDescriptionPreviewToEdit();
  };

  const switchPreviewOnDoubleTap = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" || isInteractivePreviewTarget(event.target)) {
      return;
    }

    const now = Date.now();
    if (now - lastPreviewTap.current <= 320) {
      event.preventDefault();
      lastPreviewTap.current = 0;
      switchDescriptionPreviewToEdit();
      return;
    }

    lastPreviewTap.current = now;
  };

  const submitTaskEdit = async (event?: FormEvent) => {
    event?.preventDefault();
    await saveTaskEdit("manual");
  };

  const saveOnShortcut = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submitTaskEdit();
    }
  };

  const submitComment = async (event: FormEvent) => {
    event.preventDefault();
    if (!comment.trim()) {
      return;
    }
    await onPostComment(task.id, comment.trim());
    setComment("");
  };

  const markTaskDone = async () => {
    if (doneColumn && task.columnId !== doneColumn.id) {
      await onMoveTask(task.id, { columnId: doneColumn.id });
      return;
    }

    await onCompleteTask(task.id);
  };

  const uploadAttachmentFiles = async (files: File[]) => {
    if (files.length === 0 || uploadingAttachment) {
      return;
    }

    setUploadingAttachment(true);
    setEditError(null);
    let uploaded = 0;
    let images = 0;
    try {
      for (const file of files) {
        const attachment = await onUploadTaskAttachment(task.id, file);
        uploaded += 1;
        if (isImageAttachment(attachment)) {
          images += 1;
          setDraft((current) => {
            const source =
              current.taskId === task.id
                ? current
                : makeTaskDraft(task.id, serverTitle, serverDescription, serverLabels);
            return {
              ...source,
              current: {
                ...source.current,
                description: appendImageAttachmentMarkdown(
                  source.current.description,
                  attachment,
                ),
              },
              taskId: task.id,
            };
          });
        }
      }

      if (images > 0) {
        changeDescriptionView("edit");
        showDetailToast(
          images === 1 ? "Image link added to draft" : "Image links added to draft",
        );
      } else {
        showDetailToast(uploaded === 1 ? "Attachment uploaded" : "Attachments uploaded");
      }
    } catch (err) {
      setEditError(apiMessage(err));
    } finally {
      setUploadingAttachment(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  const selectAttachmentFile = (event: ChangeEvent<HTMLInputElement>) => {
    void uploadAttachmentFiles(Array.from(event.target.files ?? []));
  };

  const dropAttachmentFile = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDropActive(false);
    void uploadAttachmentFiles(Array.from(event.dataTransfer.files ?? []));
  };

  const pasteAttachmentFile = (event: ReactClipboardEvent<HTMLElement>) => {
    const files = filesFromClipboardData(event.clipboardData);
    if (files.length === 0) {
      return;
    }

    event.preventDefault();
    void uploadAttachmentFiles(files);
  };

  const deleteAttachment = async (attachmentId: string) => {
    setDeletingAttachmentId(attachmentId);
    setEditError(null);
    try {
      await onDeleteTaskAttachment(task.id, attachmentId);
      showDetailToast("Attachment deleted");
    } catch (err) {
      setEditError(apiMessage(err));
    } finally {
      setDeletingAttachmentId(null);
    }
  };

  const confirmDeleteComment = async () => {
    if (!pendingDeleteComment) {
      return;
    }

    await onDeleteComment(task.id, pendingDeleteComment.id);
    setPendingDeleteComment(null);
    showDetailToast("Comment deleted");
  };

  const copyTaskReference = async () => {
    const referenceText = buildTaskReferenceText(activeDraft.current.title, serverTitle, task.id);
    if (await copyTextToClipboard(referenceText)) {
      flashTaskIdCopy();
      return;
    }

    showDetailToast("Unable to copy task reference", "warning");
  };

  return (
    <>
    <aside className="task-detail" onPaste={pasteAttachmentFile} ref={detailRef}>
      <div className="task-detail__top">
        <div className="detail-meta">
          <PriorityFlag priority={task.priority} />
          <button
            aria-label={`Copy reference for task ${task.id}`}
            className={taskIdCopyBlink ? "task-id-copy task-id-copy--copied mono" : "task-id-copy mono"}
            onClick={() => void copyTaskReference()}
            title="Copy task reference"
            type="button"
          >
            {task.id}
          </button>
          <span>created {formatDate(task.createdAt)}</span>
          <span>updated {formatDate(task.updatedAt)}</span>
        </div>
        {onTogglePromptPicker && (
          <button
            aria-pressed={promptPickerOpen}
            className={promptPickerOpen ? "icon-btn task-detail__prompts-toggle task-detail__prompts-toggle--open" : "icon-btn task-detail__prompts-toggle"}
            onClick={onTogglePromptPicker}
            title={promptPickerOpen ? "Close prompt picker" : "Open prompt picker"}
          >
            <Icon name="prompt" />
          </button>
        )}
        <button className="icon-btn" onClick={requestClose} title="Close task">
          <Icon name="close" />
        </button>
        {detailToast && (
          <div className={`detail-toast detail-toast--${detailToast.tone}`} role="status" aria-live="polite">
            {detailToast.message}
          </div>
        )}
      </div>
      <form className="task-edit-form" onSubmit={submitTaskEdit}>
        <textarea
          aria-label="Task title"
          className="task-title-input"
          onChange={(event) => {
            setDraft({
              ...activeDraft,
              current: { ...activeDraft.current, title: event.target.value },
              taskId: task.id,
            });
            setEditError(null);
          }}
          onKeyDown={saveOnShortcut}
          readOnly={taskEditLocked}
          rows={2}
          value={activeDraft.current.title}
        />
        <div className="task-label-editor">
          <div className="task-label-editor__heading">
            <label htmlFor={`task-labels-${task.id}`}>Labels</label>
            {currentLabels.length > 0 && (
              <button
                className="task-label-editor__clear"
                disabled={taskEditLocked}
                onClick={clearLabels}
                type="button"
              >
                Clear all
              </button>
            )}
          </div>
          <input
            aria-describedby={`task-labels-preview-${task.id}`}
            id={`task-labels-${task.id}`}
            onChange={(event) => {
              setDraft({
                ...activeDraft,
                current: { ...activeDraft.current, labelText: event.target.value },
                taskId: task.id,
              });
              setEditError(null);
            }}
            onKeyDown={saveOnShortcut}
            placeholder="labels, comma separated"
            readOnly={taskEditLocked}
            value={activeDraft.current.labelText}
          />
          <div className="task-label-editor__chips" id={`task-labels-preview-${task.id}`}>
            {currentLabels.length ? currentLabels.map((label) => (
              <span className="editable-label-chip" key={label}>
                <LabelChip label={label} />
                <button
                  aria-label={`Remove label ${label}`}
                  className="label-chip__remove"
                  disabled={taskEditLocked}
                  onClick={() => removeLabel(label)}
                  title="Remove label"
                  type="button"
                >
                  <Icon name="close" size={11} />
                </button>
              </span>
            )) : <span className="task-label-editor__empty">No labels</span>}
          </div>
        </div>
        <div
          className={`detail-section task-description task-description--${descriptionSizeTier(activeDraft.current.description)}`}
          style={descriptionStyle}
        >
          <div className="detail-section__heading">
            <h2>Description</h2>
            <div className="segmented" role="tablist" aria-label="Description view">
              <button
                type="button"
                role="tab"
                aria-selected={descriptionView === "edit"}
                className={descriptionView === "edit" ? "segmented__item segmented__item--active" : "segmented__item"}
                onClick={() => changeDescriptionView("edit")}
              >
                Edit
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={descriptionView === "preview"}
                className={descriptionView === "preview" ? "segmented__item segmented__item--active" : "segmented__item"}
                onClick={() => changeDescriptionView("preview")}
              >
                Preview
              </button>
            </div>
          </div>
          {descriptionView === "edit" ? (
            <textarea
              aria-label="Task description"
              className="task-description-input"
              onChange={(event) => {
                setDraft({
                  ...activeDraft,
                  current: { ...activeDraft.current, description: event.target.value },
                  taskId: task.id,
                });
                setEditError(null);
              }}
              onKeyDown={saveOnShortcut}
              placeholder="No description yet."
              readOnly={taskEditLocked}
              ref={descriptionInputRef}
              value={activeDraft.current.description}
            />
          ) : (
            <div
              className="task-description-preview"
              aria-label="Task description preview"
              onDoubleClick={switchPreviewOnDoubleClick}
              onPointerUp={switchPreviewOnDoubleTap}
            >
              {activeDraft.current.description.trim() ? (
                <ReactMarkdown remarkPlugins={[remarkGfm]}>
                  {activeDraft.current.description}
                </ReactMarkdown>
              ) : (
                <p className="task-description-preview__placeholder">No description yet.</p>
              )}
            </div>
          )}
          <div
            aria-label="Resize description"
            aria-orientation="horizontal"
            aria-valuemax={descriptionHeightMax}
            aria-valuemin={descriptionHeightMin}
            aria-valuenow={activeDescriptionHeight}
            className={resizingDescription ? "task-description-resize task-description-resize--active" : "task-description-resize"}
            onKeyDown={resizeDescriptionWithKeyboard}
            onPointerCancel={stopDescriptionResize}
            onPointerDown={startDescriptionResize}
            onPointerMove={moveDescriptionResize}
            onPointerUp={stopDescriptionResize}
            role="separator"
            tabIndex={0}
            title="Resize description"
          >
            <span />
          </div>
        </div>
        <InlineError message={editError ?? titleError} />
        <div className="form-actions">
          <Button type="button" variant="ghost" onClick={resetDraft} disabled={!editDirty || saving}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!canSave} title="Save task">
            {saving ? "Saving" : "Save"}
          </Button>
        </div>
      </form>
      <div className="detail-status-row">
        <span><StatusIcon status={status} size={12} /> {column?.name ?? "Unknown"}</span>
        <span>{task.priority}</span>
        {task.completedAt && <span>completed {formatDate(task.completedAt)}</span>}
      </div>
      <div className="detail-actions">
        <select
          aria-label="Move task to board"
          disabled={movingBoard}
          value={task.boardId}
          onChange={async (event) => {
            const boardId = event.target.value;
            if (boardId === task.boardId) {
              return;
            }
            setMovingBoard(true);
            try {
              await onMoveTaskToBoard(task.id, boardId);
            } finally {
              setMovingBoard(false);
            }
          }}
        >
          {boards.map((board) => (
            <option key={board.id} value={board.id}>{board.name}</option>
          ))}
        </select>
        <select
          aria-label="Move task to column"
          value={task.columnId}
          onChange={(event) => onMoveTask(task.id, { columnId: event.target.value })}
        >
          {boardColumns.map((item) => (
            <option key={item.id} value={item.id}>{item.name}</option>
          ))}
        </select>
        <Button icon={<Icon name="check" />} onClick={markTaskDone} variant="outline">Done</Button>
        <Button icon={<Icon name="archive" />} onClick={() => onArchiveTask(task.id)} variant="danger">Archive</Button>
      </div>
      <section className="detail-section">
        <div className="detail-section__heading">
          <h2>Attachments</h2>
          <Mono faded>{attachments.length} {attachments.length === 1 ? "file" : "files"}</Mono>
        </div>
        <div
          className={dropActive ? "attachment-dropzone attachment-dropzone--active" : "attachment-dropzone"}
          onDragEnter={(event) => {
            event.preventDefault();
            setDropActive(true);
          }}
          onDragLeave={(event) => {
            event.preventDefault();
            setDropActive(false);
          }}
          onDragOver={(event) => event.preventDefault()}
          onDrop={dropAttachmentFile}
        >
          <Icon name="upload" size={16} />
          <span>{uploadingAttachment ? "Uploading" : "Drop or paste a file here"}</span>
          <Button
            disabled={uploadingAttachment}
            icon={<Icon name="plus" />}
            onClick={() => fileInputRef.current?.click()}
            type="button"
            variant="outline"
          >
            Select file
          </Button>
          <input
            className="attachment-input"
            multiple
            onChange={selectAttachmentFile}
            ref={fileInputRef}
            type="file"
          />
        </div>
        {attachments.length > 0 && (
          <div className="attachment-list">
            {attachments.map((attachment) => (
              <div className="attachment-row" key={attachment.id}>
                {isImageAttachment(attachment) ? (
                  <img
                    alt={attachment.originalName}
                    className="attachment-thumb"
                    decoding="async"
                    loading="lazy"
                    src={attachment.url}
                  />
                ) : (
                  <Icon name="link" />
                )}
                <a href={attachment.url} target="_blank" rel="noreferrer">
                  {attachment.originalName}
                </a>
                <Mono faded>{formatBytes(attachment.sizeBytes)}</Mono>
                <button
                  className="icon-btn"
                  disabled={deletingAttachmentId === attachment.id}
                  onClick={() => void deleteAttachment(attachment.id)}
                  title="Delete attachment"
                  type="button"
                >
                  <Icon name="trash" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="detail-section">
        <h2>Properties</h2>
        <div className="prop-grid">
          <span>Project</span><strong>{context.project.name}</strong>
          <span>Board</span><strong>{context.board.name}</strong>
          <span>Labels</span>
          <strong className="detail-labels">
            {task.labels.length
              ? task.labels.map((label) => (
                <LabelChip key={label} label={label} onClick={onSearchTag} title={`Search tasks tagged ${label}`} />
              ))
              : "none"}
          </strong>
          <span>API</span>
          <code>GET /api/tasks/{task.id}/context</code>
        </div>
      </section>
      {metadataRows.length > 0 && (
        <section className="detail-section">
          <h2>Metadata</h2>
          <div className="meta-grid">
            {metadataRows.map((row) => (
              <MetadataProperty
                key={row.key}
                links={metadataTaskLinks}
                onNavigateToTask={onNavigateToTask}
                row={row}
              />
            ))}
          </div>
        </section>
      )}
      {sessions.length > 0 && (
        <section className="detail-section">
          <div className="detail-section__heading">
            <h2>Sessions</h2>
            <Mono faded>{sessions.length} {sessions.length === 1 ? "session" : "sessions"}</Mono>
          </div>
          <div className="session-list">
            {sessions.map((session) => (
              <TaskSessionRow
                key={session.id}
                onCopyFailed={() => showDetailToast("Unable to copy session id", "warning")}
                session={session}
              />
            ))}
          </div>
        </section>
      )}
      <section className="detail-section">
        <div className="detail-section__heading detail-section__heading--timeline">
          <h2>Activity & Comments</h2>
          <button
            aria-label={timelineSortOrder === "asc"
              ? "Timeline sorted oldest first; sort newest first"
              : "Timeline sorted newest first; sort oldest first"}
            aria-pressed={timelineSortOrder === "desc"}
            className="detail-section__sort"
            onClick={() => {
              const nextOrder = timelineSortOrder === "asc" ? "desc" : "asc";
              setTimelineSortOrder(nextOrder);
              persistTaskTimelineSortOrder(nextOrder);
            }}
            title={timelineSortOrder === "asc" ? "Sort newest first" : "Sort oldest first"}
            type="button"
          >
            <span>Sort</span>
            <Icon
              className={timelineSortOrder === "desc" ? "detail-section__sort-icon detail-section__sort-icon--up" : "detail-section__sort-icon"}
              name="down"
              size={12}
            />
          </button>
          <label className="detail-section__toggle">
            <input
              checked={showActivity}
              onChange={(event) => setShowActivity(event.target.checked)}
              type="checkbox"
            />
            <span>Show Activity</span>
          </label>
          <Mono faded>{entries.length} {entries.length === 1 ? "entry" : "entries"}</Mono>
        </div>
        <div className="timeline">
          {entries.map((entry) => (
            <TimelineEntry
              entry={entry}
              key={`${entry.kind}-${entry.id}`}
              onRequestDeleteComment={setPendingDeleteComment}
            />
          ))}
        </div>
        <form className="comment-form" onSubmit={submitComment}>
          <div className="comment-form__author">
            <Avatar kind="human" name="you" />
            <Mono faded>commenting as human · authorType=human</Mono>
          </div>
          <textarea
            className="comment-form__input"
            ref={commentInputRef}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            placeholder="Add a comment, decision, or handoff note..."
          />
          <div className="form-actions">
            <Button type="submit" variant="primary">Comment</Button>
          </div>
        </form>
      </section>
    </aside>
    {pendingDeleteComment && (
      <ConfirmDialog
        confirmLabel="Delete"
        danger
        message={<p>This permanently deletes the comment from this task.</p>}
        onCancel={() => setPendingDeleteComment(null)}
        onConfirm={confirmDeleteComment}
        title="Delete comment?"
      />
    )}
    </>
  );
}

type CommentTimelineItem = Extract<TaskTimelineItem, { kind: "comment" }>;

function TimelineEntry({
  entry,
  onRequestDeleteComment,
}: {
  entry: TaskTimelineItem;
  onRequestDeleteComment: (entry: CommentTimelineItem) => void;
}) {
  const kind = entry.kind === "comment" ? entry.authorType : entry.actorType;
  const name = entry.kind === "comment" ? entry.authorName : entry.actorName;
  return (
    <div className="timeline-entry">
      <Avatar kind={kind} name={name} size={22} />
      <div className={`timeline-entry__body timeline-entry__body--${kind}`}>
        <div className="timeline-entry__meta">
          <strong>{name || kind}</strong>
          <span className={`kind-chip kind-chip--${kind}`}>{kind}</span>
          {entry.kind === "activity" && <Mono faded>{entry.eventType}</Mono>}
          <span className="timeline-entry__spacer" />
          {entry.kind === "comment" && (
            <button
              aria-label="Delete comment"
              className="icon-btn timeline-entry__delete"
              onClick={() => onRequestDeleteComment(entry)}
              title="Delete comment"
              type="button"
            >
              <Icon name="trash" />
            </button>
          )}
          <Mono faded>{formatDate(entry.at)}</Mono>
        </div>
        <div className={entry.kind === "comment" ? "timeline-entry__comment" : "timeline-entry__summary"}>
          {entry.kind === "comment" ? (
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {entry.body}
            </ReactMarkdown>
          ) : entry.summary}
        </div>
      </div>
    </div>
  );
}

// One registered harness session. The session id is the handle a human
// reopens the session with, so it is a copy button like the task id.
function TaskSessionRow({
  onCopyFailed,
  session,
}: {
  onCopyFailed: () => void;
  session: TaskSession;
}) {
  const [copyBlink, setCopyBlink] = useState(false);
  const copyBlinkTimeout = useRef<number | null>(null);
  const ended = Boolean(session.endedAt);
  const locations = taskSessionLocations(session);
  const seenText = `${ended ? "ended" : "seen"} ${formatRelativeTime(session.lastSeenAt)}`;
  const timesTitle = [
    `Started ${formatDate(session.startedAt)}`,
    `Last seen ${formatDate(session.lastSeenAt)}`,
    ...(ended ? [`Ended ${formatDate(session.endedAt)}`] : []),
  ].join("\n");

  useEffect(() => () => {
    if (copyBlinkTimeout.current) {
      window.clearTimeout(copyBlinkTimeout.current);
    }
  }, []);

  const copySessionId = async () => {
    if (!(await copyTextToClipboard(session.sessionId))) {
      onCopyFailed();
      return;
    }

    if (copyBlinkTimeout.current) {
      window.clearTimeout(copyBlinkTimeout.current);
    }
    setCopyBlink(false);
    window.requestAnimationFrame(() => {
      setCopyBlink(true);
      copyBlinkTimeout.current = window.setTimeout(() => setCopyBlink(false), 850);
    });
  };

  return (
    <div className={ended ? "session-row session-row--ended" : "session-row"}>
      <div className="session-row__head">
        <span className="kind-chip kind-chip--agent session-row__client">{session.clientType}</span>
        <button
          aria-label={`Copy session id ${session.sessionId}`}
          className={copyBlink ? "task-id-copy task-id-copy--copied mono session-row__id" : "task-id-copy mono session-row__id"}
          onClick={() => void copySessionId()}
          title="Copy session id"
          type="button"
        >
          {session.sessionId}
        </button>
        <span className="session-row__seen mono" title={timesTitle}>{seenText}</span>
      </div>
      <dl className="session-row__locations">
        {locations.map((location) => (
          <div className="session-row__location" key={location.label}>
            <dt>{location.label}</dt>
            <dd className="mono" title={location.value}>{location.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// One metadata key and its value(s). Rendered as a fragment so the pair drops
// straight into the two columns of the metadata grid.
function MetadataProperty({
  links,
  onNavigateToTask,
  row,
}: {
  links: Map<string, MetadataTaskLink>;
  onNavigateToTask: (projectId: string, boardId: string, taskId: string) => void;
  row: MetadataRow;
}) {
  return (
    <>
      <span className="meta-grid__key">{row.key}</span>
      {row.kind === "json" ? (
        <details className="meta-json">
          {/* Collapsed by default: a nested object can be long enough to push
              everything below it out of the rail. */}
          <summary>{(row.json ?? "").replace(/\s+/g, " ")}</summary>
          <pre>{row.json}</pre>
        </details>
      ) : row.empty ? (
        <strong className="meta-empty">&mdash;</strong>
      ) : (
        <strong className="meta-values">
          {row.atoms.map((atom, index) => (
            <MetadataValue
              atom={atom}
              key={`${atom.text}-${index}`}
              link={links.get(atom.text)}
              onNavigateToTask={onNavigateToTask}
            />
          ))}
        </strong>
      )}
    </>
  );
}

function MetadataValue({
  atom,
  link,
  onNavigateToTask,
}: {
  atom: MetadataAtom;
  link: MetadataTaskLink | undefined;
  onNavigateToTask: (projectId: string, boardId: string, taskId: string) => void;
}) {
  if (atom.kind === "taskId" && link) {
    return (
      <button
        className="meta-link"
        onClick={() => onNavigateToTask(link.projectId, link.boardId, link.taskId)}
        title={link.taskId}
        type="button"
      >
        {link.title || link.taskId}
      </button>
    );
  }

  // Either an ordinary value, or an id-shaped one whose task could not be
  // reached. Keeping the raw text visible means it stays copy-pasteable.
  return (
    <span className={atom.kind === "taskId" ? "meta-value meta-value--id" : "meta-value"}>
      {atom.text}
    </span>
  );
}

function formatBytes(value: number) {
  if (value < 1024) {
    return `${value} B`;
  }

  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KB`;
  }

  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
