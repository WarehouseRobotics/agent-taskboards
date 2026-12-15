import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createDatabaseClient, type DatabaseClient } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import {
  boardColumns,
  boardCheckpoints,
  boards,
  projects,
  searchDocuments,
  taskActivity,
  taskAttachments,
  taskComments,
  taskSessions,
  tasks,
} from "./db/schema.js";
import {
  defaultPromptCategories,
  defaultPrompts,
} from "./models/default-prompts.js";
import { DEFAULT_PROMPT_LIBRARY_ID } from "./services/prompt-service.js";
import { createFakeEmbeddingModel } from "./testing/fake-embedding-model.js";

// Inserted by 0007_prompt_libraries.sql, which moves the 0006 seed into it.
const CUSTOM_PROMPT_LIBRARY_ID = "prompt-library-custom";

describe("starter API", () => {
  let tmpDir: string | undefined;
  let client: DatabaseClient | undefined;
  let server: Server | undefined;
  let baseUrl: string;
  let previousUploadsPath: string | undefined;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "taskboards-api-"));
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

  it("reports the embedding model path and availability through health", async () => {
    const previousModelPath = process.env.TASKBOARDS_EMBEDDING_MODEL_PATH;
    const modelPath = join(tmpDir ?? tmpdir(), "models", "embedding.gguf");
    process.env.TASKBOARDS_EMBEDDING_MODEL_PATH = modelPath;

    try {
      const missing = await api("GET", "/api/health");
      expect(missing.status).toBe(200);
      expect(booleanProp(missing.body, "ok")).toBe(true);
      const missingEmbedding = objectProp(missing.body, "embedding");
      expect(stringProp(missingEmbedding, "modelPath")).toBe(resolve(modelPath));
      expect(booleanProp(missingEmbedding, "available")).toBe(false);

      mkdirSync(dirname(modelPath), { recursive: true });
      writeFileSync(modelPath, "gguf");

      const present = await api("GET", "/api/health");
      expect(present.status).toBe(200);
      const presentEmbedding = objectProp(present.body, "embedding");
      expect(stringProp(presentEmbedding, "modelPath")).toBe(resolve(modelPath));
      expect(booleanProp(presentEmbedding, "available")).toBe(true);
    } finally {
      if (previousModelPath === undefined) {
        delete process.env.TASKBOARDS_EMBEDDING_MODEL_PATH;
      } else {
        process.env.TASKBOARDS_EMBEDDING_MODEL_PATH = previousModelPath;
      }
    }
  });

  it("reports database storage through the maintenance endpoint", async () => {
    const response = await api("GET", "/api/maintenance/storage");

    expect(response.status).toBe(200);
    const database = objectProp(response.body, "database");
    expect(numberProp(database, "databaseBytes")).toBeGreaterThan(0);
    expect(numberProp(database, "attributedBytes")).toBe(0);
    expect(arrayProp(response.body, "projects")).toEqual([]);
  });

  it("lists the Default and Custom prompt libraries after startup", async () => {
    const response = await api("GET", "/api/prompt-libraries");
    expect(response.status).toBe(200);
    const libraries = arrayProp(response.body, "libraries").map(asObject);
    expect(libraries.map((library) => stringProp(library, "id"))).toEqual([
      DEFAULT_PROMPT_LIBRARY_ID,
      CUSTOM_PROMPT_LIBRARY_ID,
    ]);
    expect(stringProp(libraries[0], "name")).toBe("Default");
    expect(stringProp(libraries[0], "defaultKey")).toBe("default");
    expect(booleanProp(libraries[0], "isDefault")).toBe(true);
    expect(stringProp(libraries[1], "name")).toBe("Custom");
    expect(libraries[1].defaultKey).toBeNull();
    expect(booleanProp(libraries[1], "isDefault")).toBe(false);

    // createApp seeds Default from the catalog; the 0006 seed rows were moved
    // into Custom without their default keys.
    const defaultPromptsResponse = await api(
      "GET",
      `/api/prompts?libraryId=${DEFAULT_PROMPT_LIBRARY_ID}`,
    );
    expect(
      arrayProp(defaultPromptsResponse.body, "prompts").map((item) =>
        stringProp(asObject(item), "defaultKey"),
      ),
    ).toEqual(defaultPrompts.map((prompt) => prompt.defaultKey));

    const customPrompts = arrayProp(
      (await api("GET", `/api/prompts?libraryId=${CUSTOM_PROMPT_LIBRARY_ID}`))
        .body,
      "prompts",
    ).map(asObject);
    expect(customPrompts.length).toBeGreaterThan(0);
    expect(
      customPrompts.every(
        (prompt) =>
          prompt.defaultKey === null &&
          prompt.libraryId === CUSTOM_PROMPT_LIBRARY_ID,
      ),
    ).toBe(true);

    const allPrompts = arrayProp((await api("GET", "/api/prompts")).body, "prompts");
    expect(allPrompts).toHaveLength(defaultPrompts.length + customPrompts.length);
  });

  it("manages the prompt library through the REST routes", async () => {
    const seededPrompts = await api(
      "GET",
      `/api/prompts?libraryId=${DEFAULT_PROMPT_LIBRARY_ID}`,
    );
    expect(seededPrompts.status).toBe(200);
    expect(
      arrayProp(seededPrompts.body, "prompts").map((item) =>
        stringProp(asObject(item), "defaultKey"),
      ),
    ).toEqual(defaultPrompts.map((prompt) => prompt.defaultKey));

    const seededCategories = await api(
      "GET",
      `/api/prompt-categories?libraryId=${DEFAULT_PROMPT_LIBRARY_ID}`,
    );
    expect(seededCategories.status).toBe(200);
    const seededCategoryItems = arrayProp(
      seededCategories.body,
      "categories",
    ).map(asObject);
    expect(
      seededCategoryItems.map((category) => stringProp(category, "name")),
    ).toEqual(defaultPromptCategories.map((category) => category.name));
    expect(
      seededCategoryItems.every(
        (category) => category.libraryId === DEFAULT_PROMPT_LIBRARY_ID,
      ),
    ).toBe(true);

    const categoryResponse = await api("POST", "/api/prompt-categories", {
      libraryId: DEFAULT_PROMPT_LIBRARY_ID,
      name: "🔧 Fixes",
      description: "Prompts for bug fixing",
    });
    expect(categoryResponse.status).toBe(201);
    const createdCategory = objectProp(categoryResponse.body, "category");
    const categoryId = stringProp(createdCategory, "id");
    expect(stringProp(createdCategory, "libraryId")).toBe(
      DEFAULT_PROMPT_LIBRARY_ID,
    );

    const duplicateCategory = await api("POST", "/api/prompt-categories", {
      libraryId: DEFAULT_PROMPT_LIBRARY_ID,
      name: "🔧 Fixes",
    });
    expect(duplicateCategory.status).toBe(409);

    // Category names are unique per library, not globally.
    const sameNameElsewhere = await api("POST", "/api/prompt-categories", {
      libraryId: CUSTOM_PROMPT_LIBRARY_ID,
      name: "🔧 Fixes",
    });
    expect(sameNameElsewhere.status).toBe(201);

    const categoryWithoutLibrary = await api("POST", "/api/prompt-categories", {
      name: "📦 Orphan",
    });
    expect(categoryWithoutLibrary.status).toBe(400);

    const promptResponse = await api("POST", "/api/prompts", {
      libraryId: DEFAULT_PROMPT_LIBRARY_ID,
      name: "Fix the bug",
      body: "Please fix {{TASK}} on the current branch.",
      categoryIds: [categoryId],
    });
    expect(promptResponse.status).toBe(201);
    const createdPrompt = objectProp(promptResponse.body, "prompt");
    const promptId = stringProp(createdPrompt, "id");
    expect(stringProp(createdPrompt, "libraryId")).toBe(
      DEFAULT_PROMPT_LIBRARY_ID,
    );
    expect(arrayProp(createdPrompt, "categoryIds")).toEqual([categoryId]);

    const invalidPrompt = await api("POST", "/api/prompts", {
      libraryId: DEFAULT_PROMPT_LIBRARY_ID,
      name: "No body",
      body: "   ",
    });
    expect(invalidPrompt.status).toBe(400);

    const promptWithoutLibrary = await api("POST", "/api/prompts", {
      name: "No library",
      body: "Body",
    });
    expect(promptWithoutLibrary.status).toBe(400);

    const filtered = await api("GET", `/api/prompts?categoryId=${categoryId}`);
    expect(
      arrayProp(filtered.body, "prompts").map((item) =>
        stringProp(asObject(item), "id"),
      ),
    ).toEqual([promptId]);

    const patched = await api("PATCH", `/api/prompts/${promptId}`, {
      name: "Fix the bug carefully",
      categoryIds: [],
    });
    expect(patched.status).toBe(200);
    const patchedPrompt = objectProp(patched.body, "prompt");
    expect(stringProp(patchedPrompt, "name")).toBe("Fix the bug carefully");
    expect(arrayProp(patchedPrompt, "categoryIds")).toEqual([]);

    const noted = await api("PATCH", `/api/prompts/${promptId}`, {
      note: "Author's note: run the tests first.",
    });
    expect(noted.status).toBe(200);
    expect(stringProp(objectProp(noted.body, "prompt"), "note")).toBe(
      "Author's note: run the tests first.",
    );

    // A blank note is a 400; the UI clears a note by sending null.
    const blankNote = await api("PATCH", `/api/prompts/${promptId}`, {
      note: "",
    });
    expect(blankNote.status).toBe(400);

    const clearedNote = await api("PATCH", `/api/prompts/${promptId}`, {
      note: null,
    });
    expect(clearedNote.status).toBe(200);
    expect(objectProp(clearedNote.body, "prompt").note).toBeNull();

    const used = await api("POST", `/api/prompts/${promptId}/use`);
    expect(used.status).toBe(200);
    expect(numberProp(objectProp(used.body, "prompt"), "usageCount")).toBe(1);

    const missingPrompt = await api("GET", "/api/prompts/not-a-prompt");
    expect(missingPrompt.status).toBe(404);

    const seededPromptId = stringProp(
      asObject(arrayProp(seededPrompts.body, "prompts")[0]),
      "id",
    );
    const deletedDefault = await api("DELETE", `/api/prompts/${seededPromptId}`);
    expect(deletedDefault.status).toBe(200);

    const restoreResponse = await api("POST", "/api/prompts/restore-defaults");
    expect(restoreResponse.status).toBe(200);
    expect(arrayProp(restoreResponse.body, "restored")).toEqual([
      `prompt:${defaultPrompts[0].defaultKey}`,
    ]);
    const restoredLibrary = objectProp(restoreResponse.body, "library");
    expect(stringProp(restoredLibrary, "id")).toBe(DEFAULT_PROMPT_LIBRARY_ID);
    expect(booleanProp(restoredLibrary, "isDefault")).toBe(true);
    // The response covers Default only: the catalog plus the user rows kept
    // inside it, never the Custom library's rows.
    const restoredPrompts = arrayProp(restoreResponse.body, "prompts").map(
      asObject,
    );
    expect(restoredPrompts).toHaveLength(defaultPrompts.length + 1);
    expect(
      restoredPrompts.every(
        (prompt) => prompt.libraryId === DEFAULT_PROMPT_LIBRARY_ID,
      ),
    ).toBe(true);
    const restoredCategories = arrayProp(
      restoreResponse.body,
      "categories",
    ).map(asObject);
    expect(
      restoredCategories.map((category) => stringProp(category, "id")),
    ).toContain(categoryId);
    expect(
      restoredCategories.every(
        (category) => category.libraryId === DEFAULT_PROMPT_LIBRARY_ID,
      ),
    ).toBe(true);

    const restoreAgain = await api("POST", "/api/prompts/restore-defaults");
    expect(arrayProp(restoreAgain.body, "restored")).toEqual([]);

    const deletedCategory = await api(
      "DELETE",
      `/api/prompt-categories/${categoryId}`,
    );
    expect(deletedCategory.status).toBe(200);
    const promptAfterCategoryDelete = await api(
      "GET",
      `/api/prompts/${promptId}`,
    );
    expect(promptAfterCategoryDelete.status).toBe(200);
  });

  it("reorders prompts and prompt categories through the REST routes", async () => {
    const promptIds = async (libraryId = DEFAULT_PROMPT_LIBRARY_ID) =>
      arrayProp(
        (await api("GET", `/api/prompts?libraryId=${libraryId}`)).body,
        "prompts",
      ).map((item) => stringProp(asObject(item), "id"));

    const seeded = await promptIds();
    expect(seeded).toHaveLength(defaultPrompts.length);
    const customBefore = await promptIds(CUSTOM_PROMPT_LIBRARY_ID);

    const moved = await api("POST", `/api/prompts/${seeded[2]}/reorder`, {
      position: 0,
    });
    expect(moved.status).toBe(200);
    expect(numberProp(objectProp(moved.body, "prompt"), "position")).toBe(0);
    expect(await promptIds()).toEqual([
      seeded[2],
      seeded[0],
      seeded[1],
      ...seeded.slice(3),
    ]);
    // Reorders rewrite the moved row's library only.
    expect(await promptIds(CUSTOM_PROMPT_LIBRARY_ID)).toEqual(customBefore);

    // `position` counts the list without the moved prompt, so this lands on
    // the last slot rather than one before it.
    await api("POST", `/api/prompts/${seeded[2]}/reorder`, { position: 2 });
    expect(await promptIds()).toEqual(seeded);

    const categoryIds = async (libraryId = DEFAULT_PROMPT_LIBRARY_ID) =>
      arrayProp(
        (await api("GET", `/api/prompt-categories?libraryId=${libraryId}`))
          .body,
        "categories",
      ).map((item) => stringProp(asObject(item), "id"));

    const seededCategories = await categoryIds();
    const customCategoriesBefore = await categoryIds(CUSTOM_PROMPT_LIBRARY_ID);
    const category = await api("POST", "/api/prompt-categories", {
      libraryId: DEFAULT_PROMPT_LIBRARY_ID,
      name: "🚀 Release",
    });
    const categoryId = stringProp(objectProp(category.body, "category"), "id");
    const reorderedCategory = await api(
      "POST",
      `/api/prompt-categories/${categoryId}/reorder`,
      { position: 0 },
    );
    expect(reorderedCategory.status).toBe(200);
    expect(await categoryIds()).toEqual([categoryId, ...seededCategories]);
    expect(await categoryIds(CUSTOM_PROMPT_LIBRARY_ID)).toEqual(
      customCategoriesBefore,
    );

    const negative = await api("POST", `/api/prompts/${seeded[0]}/reorder`, {
      position: -1,
    });
    expect(negative.status).toBe(400);

    const fractional = await api("POST", `/api/prompts/${seeded[0]}/reorder`, {
      position: 1.5,
    });
    expect(fractional.status).toBe(400);

    const missingPrompt = await api("POST", "/api/prompts/not-a-prompt/reorder", {
      position: 0,
    });
    expect(missingPrompt.status).toBe(404);

    const missingCategory = await api(
      "POST",
      "/api/prompt-categories/not-a-category/reorder",
      { position: 0 },
    );
    expect(missingCategory.status).toBe(404);
  });

  it("creates, renames, and deletes prompt libraries through the REST routes", async () => {
    const created = await api("POST", "/api/prompt-libraries", {
      name: "  🧪 Experiments  ",
    });
    expect(created.status).toBe(201);
    const library = objectProp(created.body, "library");
    const libraryId = stringProp(library, "id");
    expect(stringProp(library, "name")).toBe("🧪 Experiments");
    expect(library.defaultKey).toBeNull();
    expect(booleanProp(library, "isDefault")).toBe(false);

    const listed = await api("GET", "/api/prompt-libraries");
    expect(
      arrayProp(listed.body, "libraries").map((item) =>
        stringProp(asObject(item), "id"),
      ),
    ).toEqual([DEFAULT_PROMPT_LIBRARY_ID, CUSTOM_PROMPT_LIBRARY_ID, libraryId]);

    const duplicate = await api("POST", "/api/prompt-libraries", {
      name: "🧪 Experiments",
    });
    expect(duplicate.status).toBe(409);

    for (const name of ["Default", " default ", "DEFAULT"]) {
      const reserved = await api("POST", "/api/prompt-libraries", { name });
      expect(reserved.status).toBe(400);
    }

    const missingName = await api("POST", "/api/prompt-libraries", {});
    expect(missingName.status).toBe(400);

    const renamed = await api("PATCH", `/api/prompt-libraries/${libraryId}`, {
      name: "🧪 Lab",
    });
    expect(renamed.status).toBe(200);
    expect(stringProp(objectProp(renamed.body, "library"), "name")).toBe(
      "🧪 Lab",
    );

    const renamedToReserved = await api(
      "PATCH",
      `/api/prompt-libraries/${libraryId}`,
      { name: "default" },
    );
    expect(renamedToReserved.status).toBe(400);

    const renamedToTaken = await api(
      "PATCH",
      `/api/prompt-libraries/${libraryId}`,
      { name: "Custom" },
    );
    expect(renamedToTaken.status).toBe(409);

    const renamedDefault = await api(
      "PATCH",
      `/api/prompt-libraries/${DEFAULT_PROMPT_LIBRARY_ID}`,
      { name: "System" },
    );
    expect(renamedDefault.status).toBe(400);

    const renamedMissing = await api(
      "PATCH",
      "/api/prompt-libraries/not-a-library",
      { name: "Anything" },
    );
    expect(renamedMissing.status).toBe(404);

    const deletedDefault = await api(
      "DELETE",
      `/api/prompt-libraries/${DEFAULT_PROMPT_LIBRARY_ID}`,
    );
    expect(deletedDefault.status).toBe(400);

    const deletedMissing = await api(
      "DELETE",
      "/api/prompt-libraries/not-a-library",
    );
    expect(deletedMissing.status).toBe(404);

    // Fill the new library so the delete has something to cascade over.
    const categoryIdsFor = async (count: number) => {
      const ids: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const category = await api("POST", "/api/prompt-categories", {
          libraryId,
          name: `Category ${index}`,
        });
        ids.push(stringProp(objectProp(category.body, "category"), "id"));
      }
      return ids;
    };
    const labCategoryIds = await categoryIdsFor(2);
    for (let index = 0; index < 3; index += 1) {
      const prompt = await api("POST", "/api/prompts", {
        libraryId,
        name: `Prompt ${index}`,
        body: "Look at {{TASK}}.",
        categoryIds: labCategoryIds,
      });
      expect(prompt.status).toBe(201);
    }

    const deleted = await api("DELETE", `/api/prompt-libraries/${libraryId}`);
    expect(deleted.status).toBe(200);
    expect(stringProp(objectProp(deleted.body, "library"), "id")).toBe(
      libraryId,
    );
    expect(objectProp(deleted.body, "deleted")).toEqual({
      prompts: 3,
      categories: 2,
    });

    const afterDelete = await api("GET", "/api/prompt-libraries");
    expect(
      arrayProp(afterDelete.body, "libraries").map((item) =>
        stringProp(asObject(item), "id"),
      ),
    ).toEqual([DEFAULT_PROMPT_LIBRARY_ID, CUSTOM_PROMPT_LIBRARY_ID]);
    const deletedCategory = await api(
      "PATCH",
      `/api/prompt-categories/${labCategoryIds[0]}`,
      { name: "Gone" },
    );
    expect(deletedCategory.status).toBe(404);
  });

  it("exports a prompt library as a downloadable JSON document", async () => {
    const response = await fetch(
      `${baseUrl}/api/prompt-libraries/${CUSTOM_PROMPT_LIBRARY_ID}/export`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="custom.prompt-library.json"',
    );
    const body = asObject(await response.json());
    expect(stringProp(body, "format")).toBe("taskboards-prompt-library");
    expect(numberProp(body, "version")).toBe(1);
    expect(objectProp(body, "library")).toEqual({ name: "Custom", metadata: {} });
    expect(arrayProp(body, "categories").length).toBeGreaterThan(0);
    const firstPrompt = asObject(arrayProp(body, "prompts")[0]);
    expect(Object.keys(firstPrompt).sort()).toEqual([
      "body",
      "categories",
      "metadata",
      "name",
      "note",
    ]);

    const missing = await api("GET", "/api/prompt-libraries/nope/export");
    expect(missing.status).toBe(404);
  });

  it("imports a prompt library and reports name conflicts", async () => {
    const document = {
      format: "taskboards-prompt-library",
      version: 1,
      exportedAt: "2026-09-28T12:00:00.000Z",
      library: { name: "Team" },
      categories: [{ name: "Planning" }],
      prompts: [
        { name: "Plan", body: "Plan {{TASK}}", categories: ["Planning"] },
        { name: "Loose", body: "x" },
      ],
    };

    const created = await api("POST", "/api/prompt-libraries/import", document);
    expect(created.status).toBe(201);
    expect(stringProp(created.body, "mode")).toBe("create");
    expect(objectProp(created.body, "created")).toEqual({ categories: 1, prompts: 2 });
    expect(objectProp(created.body, "updated")).toEqual({ categories: 0, prompts: 0 });
    expect(objectProp(created.body, "skipped")).toEqual({ prompts: 0 });
    const library = objectProp(created.body, "library");
    expect(stringProp(library, "name")).toBe("Team");
    expect(booleanProp(library, "isDefault")).toBe(false);

    const conflict = await api("POST", "/api/prompt-libraries/import", document);
    expect(conflict.status).toBe(409);
    const conflictError = objectProp(conflict.body, "error");
    expect(stringProp(conflictError, "code")).toBe("invalid_state");
    expect(objectProp(conflictError, "details")).toEqual({
      conflict: "library_exists",
      libraryId: stringProp(library, "id"),
      name: "Team",
    });

    const appended = await api("POST", "/api/prompt-libraries/import", {
      ...document,
      onConflict: "append",
    });
    expect(appended.status).toBe(200);
    expect(stringProp(appended.body, "mode")).toBe("append");
    expect(objectProp(appended.body, "skipped")).toEqual({ prompts: 2 });
    expect(stringProp(objectProp(appended.body, "library"), "id")).toBe(
      stringProp(library, "id"),
    );

    const copied = await api("POST", "/api/prompt-libraries/import", {
      ...document,
      onConflict: "copy",
    });
    expect(copied.status).toBe(201);
    expect(stringProp(copied.body, "mode")).toBe("copy");
    expect(stringProp(objectProp(copied.body, "library"), "name")).toBe("Team (2)");

    const ambiguous = await api("POST", "/api/prompt-libraries/import", {
      ...document,
      onConflict: "replace",
      prompts: [
        { name: "Plan", body: "a" },
        { name: "Plan", body: "b" },
      ],
    });
    expect(ambiguous.status).toBe(409);
    expect(objectProp(objectProp(ambiguous.body, "error"), "details")).toEqual({
      conflict: "ambiguous_prompt_names",
      inFile: ["Plan"],
      inLibrary: [],
    });

    const badShape = await api("POST", "/api/prompt-libraries/import", {
      ...document,
      library: { name: "Other" },
      prompts: [{ name: "Plan", body: "x", categories: ["Missing"] }],
    });
    expect(badShape.status).toBe(400);
    const issues = arrayProp(
      objectProp(objectProp(badShape.body, "error"), "details"),
      "issues",
    );
    expect(asObject(issues[0]).path).toEqual(["prompts", 0, "categories", 0]);

    const wrongMode = await api("POST", "/api/prompt-libraries/import", {
      ...document,
      onConflict: "merge",
    });
    expect(wrongMode.status).toBe(400);

    const libraries = await api("GET", "/api/prompt-libraries");
    expect(
      arrayProp(libraries.body, "libraries").map((item) =>
        stringProp(asObject(item), "name"),
      ),
    ).toEqual(["Default", "Custom", "Team", "Team (2)"]);
  });

  it("caps the import body at 5 MB and answers bad JSON with 400", async () => {
    const big = await fetch(`${baseUrl}/api/prompt-libraries/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        format: "taskboards-prompt-library",
        version: 1,
        library: { name: "Huge" },
        categories: [],
        prompts: [{ name: "Big", body: "x".repeat(5 * 1024 * 1024 + 1) }],
      }),
    });
    expect(big.status).toBe(413);
    const bigError = objectProp(await big.json(), "error");
    expect(stringProp(bigError, "code")).toBe("invalid_request");
    expect(objectProp(bigError, "details")).toEqual({ type: "entity.too.large" });

    // Under the import cap but over the app-wide default, to show the two
    // parsers are separate.
    const medium = await api("POST", "/api/prompt-libraries/import", {
      format: "taskboards-prompt-library",
      version: 1,
      library: { name: "Medium" },
      categories: [],
      prompts: [{ name: "Big", body: "x".repeat(200 * 1024) }],
    });
    expect(medium.status).toBe(201);
    // Express accepts a trailing slash and any casing for the same route, so
    // the larger parser must apply to those spellings too.
    const mediumVariant = await api("POST", "/API/Prompt-Libraries/Import/", {
      format: "taskboards-prompt-library",
      version: 1,
      library: { name: "Medium variant" },
      categories: [],
      prompts: [{ name: "Big", body: "x".repeat(200 * 1024) }],
    });
    expect(mediumVariant.status).toBe(201);
    const tooBigElsewhere = await api("POST", "/api/prompt-libraries", {
      name: "x".repeat(200 * 1024),
    });
    expect(tooBigElsewhere.status).toBe(413);

    const malformed = await fetch(`${baseUrl}/api/prompt-libraries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
    expect(
      stringProp(objectProp(await malformed.json(), "error"), "message"),
    ).toBe("Request body is not valid JSON");
  });

  it("keeps prompts and categories inside the library they were created in", async () => {
    const missingLibraryPrompt = await api("POST", "/api/prompts", {
      libraryId: "not-a-library",
      name: "Lost",
      body: "Body",
    });
    expect(missingLibraryPrompt.status).toBe(404);

    const missingLibraryCategory = await api("POST", "/api/prompt-categories", {
      libraryId: "not-a-library",
      name: "Lost",
    });
    expect(missingLibraryCategory.status).toBe(404);

    const missingLibraryPrompts = await api(
      "GET",
      "/api/prompts?libraryId=not-a-library",
    );
    expect(missingLibraryPrompts.status).toBe(404);

    const missingLibraryCategories = await api(
      "GET",
      "/api/prompt-categories?libraryId=not-a-library",
    );
    expect(missingLibraryCategories.status).toBe(404);

    const customCategory = await api("POST", "/api/prompt-categories", {
      libraryId: CUSTOM_PROMPT_LIBRARY_ID,
      name: "🧰 Custom tools",
    });
    const customCategoryId = stringProp(
      objectProp(customCategory.body, "category"),
      "id",
    );

    // A prompt may only link to categories of its own library.
    const crossLibraryCreate = await api("POST", "/api/prompts", {
      libraryId: DEFAULT_PROMPT_LIBRARY_ID,
      name: "Cross-library",
      body: "Body",
      categoryIds: [customCategoryId],
    });
    expect(crossLibraryCreate.status).toBe(400);

    const defaultPrompt = await api("POST", "/api/prompts", {
      libraryId: DEFAULT_PROMPT_LIBRARY_ID,
      name: "Stays in Default",
      body: "Body",
    });
    const defaultPromptId = stringProp(
      objectProp(defaultPrompt.body, "prompt"),
      "id",
    );

    const crossLibraryUpdate = await api(
      "PATCH",
      `/api/prompts/${defaultPromptId}`,
      { categoryIds: [customCategoryId] },
    );
    expect(crossLibraryUpdate.status).toBe(400);

    // libraryId is fixed at creation, so updates naming a library are refused
    // even when the value is the row's current library.
    for (const libraryId of [CUSTOM_PROMPT_LIBRARY_ID, DEFAULT_PROMPT_LIBRARY_ID]) {
      const movedPrompt = await api("PATCH", `/api/prompts/${defaultPromptId}`, {
        name: "Moved",
        libraryId,
      });
      expect(movedPrompt.status).toBe(400);
      expect(stringProp(objectProp(movedPrompt.body, "error"), "code")).toBe(
        "invalid_request",
      );
    }

    const movedCategory = await api(
      "PATCH",
      `/api/prompt-categories/${customCategoryId}`,
      { libraryId: DEFAULT_PROMPT_LIBRARY_ID },
    );
    expect(movedCategory.status).toBe(400);

    const unchangedPrompt = await api("GET", `/api/prompts/${defaultPromptId}`);
    const unchanged = objectProp(unchangedPrompt.body, "prompt");
    expect(stringProp(unchanged, "name")).toBe("Stays in Default");
    expect(stringProp(unchanged, "libraryId")).toBe(DEFAULT_PROMPT_LIBRARY_ID);

    const customCategories = await api(
      "GET",
      `/api/prompt-categories?libraryId=${CUSTOM_PROMPT_LIBRARY_ID}`,
    );
    const customCategoryItems = arrayProp(
      customCategories.body,
      "categories",
    ).map(asObject);
    expect(
      customCategoryItems.map((category) => stringProp(category, "id")),
    ).toContain(customCategoryId);
    expect(
      customCategoryItems.every(
        (category) => category.libraryId === CUSTOM_PROMPT_LIBRARY_ID,
      ),
    ).toBe(true);
  });

  it("creates projects, boards with default columns, tasks, comments, and context", async () => {
    const projectResponse = await api("POST", "/api/projects", {
      name: "agent-taskboards",
      description: "Local agent work tracking",
      repositoryPath: "/workspace/agent-taskboards",
      defaultBranch: "main",
      metadata: { owner: "local" },
    });

    expect(projectResponse.status).toBe(201);
    const project = objectProp(projectResponse.body, "project");
    const projectId = stringProp(project, "id");
    expect(stringProp(project, "name")).toBe("agent-taskboards");

    const boardResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards`,
      {
        name: "implementation",
      },
    );

    expect(boardResponse.status).toBe(201);
    const board = objectProp(boardResponse.body, "board");
    const boardId = stringProp(board, "id");
    const columns = arrayProp(board, "columns").map(asObject);
    expect(columns.map((column) => stringProp(column, "key"))).toEqual([
      "backlog",
      "ready",
      "in_progress",
      "blocked",
      "review",
      "done",
    ]);
    expect(booleanProp(columns[5], "isDone")).toBe(true);

    const taskResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Build starter API",
        description: "Expose project, board, task, and comment routes.",
        columnKey: "ready",
        priority: "high",
        labels: ["api", "starter"],
      },
    );

    expect(taskResponse.status).toBe(201);
    const task = objectProp(taskResponse.body, "task");
    const taskId = stringProp(task, "id");
    expect(numberProp(task, "position")).toBe(0);
    expect(stringProp(task, "priority")).toBe("high");

    const commentResponse = await api("POST", `/api/tasks/${taskId}/comments`, {
      authorType: "agent",
      authorName: "Codex",
      body: "First implementation pass is underway.",
    });

    expect(commentResponse.status).toBe(201);
    expect(
      stringProp(objectProp(commentResponse.body, "comment"), "body"),
    ).toBe("First implementation pass is underway.");

    const activityResponse = await api("GET", `/api/tasks/${taskId}/activity`);
    expect(activityResponse.status).toBe(200);
    expect(
      arrayProp(activityResponse.body, "activity").map((item) =>
        stringProp(asObject(item), "eventType"),
      ),
    ).toEqual(["task.created", "comment.created"]);

    const contextResponse = await api("GET", `/api/tasks/${taskId}/context`);
    expect(contextResponse.status).toBe(200);
    expect(stringProp(objectProp(contextResponse.body, "project"), "id")).toBe(
      projectId,
    );
    expect(stringProp(objectProp(contextResponse.body, "board"), "id")).toBe(
      boardId,
    );
    expect(stringProp(objectProp(contextResponse.body, "task"), "id")).toBe(
      taskId,
    );
    expect(arrayProp(contextResponse.body, "comments")).toHaveLength(1);
    expect(arrayProp(contextResponse.body, "activity")).toHaveLength(2);

    if (!client) {
      throw new Error("Expected test database client");
    }

    const indexedDocuments = client.db.select().from(searchDocuments).all();
    expect(
      indexedDocuments.map((document) => document.sourceType).sort(),
    ).toEqual(["board", "comment", "task"]);
    expect(
      indexedDocuments.every(
        (document) => document.embeddingStatus === "indexed",
      ),
    ).toBe(true);
  });

  it("deletes individual task comments with audit activity and search cleanup", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Delete stale comment",
      },
    );
    const taskId = stringProp(objectProp(taskResponse.body, "task"), "id");
    const commentResponse = await api("POST", `/api/tasks/${taskId}/comments`, {
      authorType: "agent",
      authorName: "Codex",
      authorRef: "local-session",
      body: "This note should be deleted.",
    });
    const commentId = stringProp(
      objectProp(commentResponse.body, "comment"),
      "id",
    );

    if (!client) {
      throw new Error("Expected test database client");
    }

    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.sourceId, commentId))
        .all(),
    ).toHaveLength(1);
    expect(searchVectorCount()).toBe(3);

    const wrongTaskResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Wrong task",
      },
    );
    const wrongTaskId = stringProp(
      objectProp(wrongTaskResponse.body, "task"),
      "id",
    );
    const wrongDelete = await api(
      "DELETE",
      `/api/tasks/${wrongTaskId}/comments/${commentId}`,
    );
    expect(wrongDelete.status).toBe(404);

    const deleted = await api(
      "DELETE",
      `/api/tasks/${taskId}/comments/${commentId}`,
    );
    expect(deleted.status).toBe(200);
    expect(stringProp(objectProp(deleted.body, "comment"), "id")).toBe(
      commentId,
    );
    expect(
      stringProp(objectProp(deleted.body, "activity"), "eventType"),
    ).toBe("comment.deleted");

    const afterDeleteComments = await api("GET", `/api/tasks/${taskId}/comments`);
    expect(arrayProp(afterDeleteComments.body, "comments")).toHaveLength(0);

    const activityResponse = await api("GET", `/api/tasks/${taskId}/activity`);
    expect(
      arrayProp(activityResponse.body, "activity").map((item) =>
        stringProp(asObject(item), "eventType"),
      ),
    ).toEqual(["task.created", "comment.created", "comment.deleted"]);
    const deleteActivity = objectProp(deleted.body, "activity");
    const activityData = objectProp(deleteActivity, "data");
    expect(stringProp(activityData, "commentId")).toBe(commentId);
    expect(stringProp(activityData, "authorType")).toBe("agent");
    expect(stringProp(activityData, "authorName")).toBe("Codex");
    expect(activityData).not.toHaveProperty("body");

    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.sourceId, commentId))
        .all(),
    ).toHaveLength(0);
    expect(searchVectorCount()).toBe(3);
  });

  it("lists a merged project activity feed with filters, pagination, and archive visibility", async () => {
    const alpha = await createNamedProjectAndBoard("activity-alpha", "alpha-board");
    const beta = await createNamedProjectAndBoard("activity-beta", "beta-board");

    const alphaTaskResponse = await api(
      "POST",
      `/api/projects/${alpha.projectId}/boards/${alpha.boardId}/tasks`,
      { title: "Alpha task" },
    );
    const alphaTask = objectProp(alphaTaskResponse.body, "task");
    const alphaTaskId = stringProp(alphaTask, "id");
    const alphaCreateActivityId = stringProp(
      objectProp(alphaTaskResponse.body, "activity"),
      "id",
    );

    const alphaCommentResponse = await api(
      "POST",
      `/api/tasks/${alphaTaskId}/comments`,
      {
        authorType: "agent",
        authorName: "Codex",
        body: "Alpha handoff note.",
      },
    );
    const alphaCommentId = stringProp(
      objectProp(alphaCommentResponse.body, "comment"),
      "id",
    );
    const alphaCommentActivityId = stringProp(
      objectProp(alphaCommentResponse.body, "activity"),
      "id",
    );

    const betaTaskResponse = await api(
      "POST",
      `/api/projects/${beta.projectId}/boards/${beta.boardId}/tasks`,
      { title: "Beta task" },
    );
    const betaTaskId = stringProp(objectProp(betaTaskResponse.body, "task"), "id");
    const betaCreateActivityId = stringProp(
      objectProp(betaTaskResponse.body, "activity"),
      "id",
    );
    const betaUpdateResponse = await api("PATCH", `/api/tasks/${betaTaskId}`, {
      title: "Beta task updated",
    });
    const betaUpdateActivityId = stringProp(
      objectProp(betaUpdateResponse.body, "activity"),
      "id",
    );

    const archivedTaskResponse = await api(
      "POST",
      `/api/projects/${alpha.projectId}/boards/${alpha.boardId}/tasks`,
      { title: "Archived task" },
    );
    const archivedTaskId = stringProp(
      objectProp(archivedTaskResponse.body, "task"),
      "id",
    );
    const archivedCreateActivityId = stringProp(
      objectProp(archivedTaskResponse.body, "activity"),
      "id",
    );
    const archivedResponse = await api("POST", `/api/tasks/${archivedTaskId}/archive`);
    const archivedActivityId = stringProp(
      objectProp(archivedResponse.body, "activity"),
      "id",
    );

    setActivityCreatedAt(alphaCreateActivityId, "2026-01-01T00:00:00.000Z");
    setCommentCreatedAt(alphaCommentId, "2026-01-02T00:00:00.000Z");
    setActivityCreatedAt(alphaCommentActivityId, "2026-01-02T00:00:00.000Z");
    setActivityCreatedAt(betaCreateActivityId, "2026-01-01T12:00:00.000Z");
    setActivityCreatedAt(betaUpdateActivityId, "2026-01-03T00:00:00.000Z");
    setActivityCreatedAt(archivedCreateActivityId, "2026-01-04T00:00:00.000Z");
    setActivityCreatedAt(archivedActivityId, "2026-01-05T00:00:00.000Z");

    const feed = await api("GET", "/api/activity?limit=10");
    expect(feed.status).toBe(200);
    const items = arrayProp(feed.body, "items").map(asObject);
    expect(items.map((item) => stringProp(item, "id"))).toEqual([
      betaUpdateActivityId,
      alphaCommentId,
      betaCreateActivityId,
      alphaCreateActivityId,
    ]);
    expect(items.map((item) => stringProp(item, "type"))).toEqual([
      "activity",
      "comment",
      "activity",
      "activity",
    ]);
    expect(items.map((item) => item.eventType)).not.toContain("comment.created");
    expect(stringProp(items[1], "body")).toBe("Alpha handoff note.");
    expect(stringProp(objectProp(items[1], "project"), "name")).toBe(
      "activity-alpha",
    );
    expect(stringProp(objectProp(items[2], "project"), "name")).toBe(
      "activity-beta",
    );

    const alphaOnly = await api(
      "GET",
      `/api/activity?projectId=${alpha.projectId}&limit=10`,
    );
    expect(
      arrayProp(alphaOnly.body, "items")
        .map(asObject)
        .every((item) => stringProp(objectProp(item, "project"), "id") === alpha.projectId),
    ).toBe(true);

    const pageOne = await api("GET", "/api/activity?limit=2&offset=0");
    expect(arrayProp(pageOne.body, "items")).toHaveLength(2);
    expect(booleanProp(pageOne.body, "hasMore")).toBe(true);
    expect(numberProp(pageOne.body, "limit")).toBe(2);
    expect(numberProp(pageOne.body, "offset")).toBe(0);

    const pageTwo = await api("GET", "/api/activity?limit=2&offset=2");
    expect(arrayProp(pageTwo.body, "items")).toHaveLength(2);
    expect(booleanProp(pageTwo.body, "hasMore")).toBe(false);

    const withArchived = await api(
      "GET",
      `/api/activity?projectId=${alpha.projectId}&includeArchived=true&limit=10`,
    );
    expect(
      arrayProp(withArchived.body, "items")
        .map(asObject)
        .map((item) => stringProp(item, "id")),
    ).toContain(archivedActivityId);

    const oversizedOffset = await api("GET", "/api/activity?offset=10001");
    expect(oversizedOffset.status).toBe(400);
    expect(stringProp(objectProp(oversizedOffset.body, "error"), "code")).toBe(
      "invalid_request",
    );
  });

  it("moves tasks by column key, reorders positions, and updates completion state", async () => {
    const { projectId, boardId } = await createProjectAndBoard();

    const first = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          {
            title: "First task",
            columnKey: "ready",
          },
        )
      ).body,
      "task",
    );
    const second = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          {
            title: "Second task",
            columnKey: "ready",
          },
        )
      ).body,
      "task",
    );
    const firstTaskId = stringProp(first, "id");
    const secondTaskId = stringProp(second, "id");

    const moveResponse = await api("POST", `/api/tasks/${secondTaskId}/move`, {
      columnKey: "ready",
      position: 0,
    });

    expect(moveResponse.status).toBe(200);
    expect(numberProp(objectProp(moveResponse.body, "task"), "position")).toBe(
      0,
    );

    const tasksResponse = await api(
      "GET",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
    );
    const taskRows = arrayProp(tasksResponse.body, "tasks").map(asObject);
    expect(taskRows.map((task) => stringProp(task, "id"))).toEqual([
      secondTaskId,
      firstTaskId,
    ]);
    expect(taskRows.map((task) => numberProp(task, "position"))).toEqual([
      0, 1,
    ]);

    const doneResponse = await api("POST", `/api/tasks/${secondTaskId}/move`, {
      columnKey: "done",
    });

    expect(doneResponse.status).toBe(200);
    expect(typeof objectProp(doneResponse.body, "task").completedAt).toBe(
      "string",
    );

    const blockedResponse = await api(
      "POST",
      `/api/tasks/${secondTaskId}/move`,
      {
        columnKey: "blocked",
      },
    );

    expect(blockedResponse.status).toBe(200);
    expect(objectProp(blockedResponse.body, "task").completedAt).toBeNull();
  });

  it("moves tasks between boards while preserving children and search scope", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const targetBoard = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "target-board",
        })
      ).body,
      "board",
    );
    const targetBoardId = stringProp(targetBoard, "id");
    const targetReadyColumn = arrayProp(targetBoard, "columns")
      .map(asObject)
      .find((column) => stringProp(column, "key") === "ready");
    if (!targetReadyColumn) {
      throw new Error("Expected target ready column");
    }

    const destinationTask = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${targetBoardId}/tasks`,
          { title: "Destination task", columnKey: "ready" },
        )
      ).body,
      "task",
    );
    const sourceTask = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          { title: "Transfer task", columnKey: "ready" },
        )
      ).body,
      "task",
    );
    const sourceTaskId = stringProp(sourceTask, "id");
    const comment = objectProp(
      (
        await api("POST", `/api/tasks/${sourceTaskId}/comments`, {
          authorType: "agent",
          body: "Preserve this context.",
        })
      ).body,
      "comment",
    );
    const attachment = objectProp(
      (
        await uploadFile(
          `/api/tasks/${sourceTaskId}/attachments`,
          "transfer.txt",
          "preserve this file",
          "text/plain",
        )
      ).body,
      "attachment",
    );

    const moveResponse = await api("POST", `/api/tasks/${sourceTaskId}/move`, {
      boardId: targetBoardId,
      position: 0,
    });

    expect(moveResponse.status).toBe(200);
    const movedTask = objectProp(moveResponse.body, "task");
    expect(stringProp(movedTask, "id")).toBe(sourceTaskId);
    expect(stringProp(movedTask, "boardId")).toBe(targetBoardId);
    expect(stringProp(movedTask, "columnId")).toBe(
      stringProp(targetReadyColumn, "id"),
    );
    expect(numberProp(movedTask, "position")).toBe(0);

    const targetTasks = arrayProp(
      (
        await api(
          "GET",
          `/api/projects/${projectId}/boards/${targetBoardId}/tasks`,
        )
      ).body,
      "tasks",
    ).map(asObject);
    expect(targetTasks.map((task) => stringProp(task, "id"))).toEqual([
      sourceTaskId,
      stringProp(destinationTask, "id"),
    ]);

    if (!client) {
      throw new Error("Expected test database client");
    }
    expect(
      client.db
        .select()
        .from(taskComments)
        .where(eq(taskComments.id, stringProp(comment, "id")))
        .get()?.boardId,
    ).toBe(targetBoardId);
    expect(
      client.db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.id, stringProp(attachment, "id")))
        .get()?.boardId,
    ).toBe(targetBoardId);
    expect(
      client.db
        .select()
        .from(taskActivity)
        .where(eq(taskActivity.taskId, sourceTaskId))
        .all()
        .every((entry) => entry.boardId === targetBoardId),
    ).toBe(true);
    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.taskId, sourceTaskId))
        .all()
        .every((document) => document.boardId === targetBoardId),
    ).toBe(true);
    expect(
      client.sqlite
        .prepare(
          "SELECT DISTINCT board_id AS boardId FROM search_document_vectors WHERE task_id = ?",
        )
        .all(sourceTaskId),
    ).toEqual([{ boardId: targetBoardId }]);

    const activity = objectProp(moveResponse.body, "activity");
    const activityData = objectProp(activity, "data");
    expect(stringProp(activityData, "fromBoardId")).toBe(boardId);
    expect(stringProp(activityData, "toBoardId")).toBe(targetBoardId);
  });

  it("falls back to the first target column and supports explicit cross-board columns", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const targetBoard = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "custom-workflow",
          columns: [
            { key: "triage", name: "Triage", position: 0, isDone: false },
            { key: "shipped", name: "Shipped", position: 1, isDone: true },
          ],
        })
      ).body,
      "board",
    );
    const targetBoardId = stringProp(targetBoard, "id");
    const targetColumns = arrayProp(targetBoard, "columns").map(asObject);
    const triageColumn = targetColumns[0];
    const shippedColumn = targetColumns[1];

    const fallbackTask = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          { title: "Fallback transfer", columnKey: "ready" },
        )
      ).body,
      "task",
    );
    const fallbackMove = await api(
      "POST",
      `/api/tasks/${stringProp(fallbackTask, "id")}/move`,
      { boardId: targetBoardId },
    );
    expect(stringProp(objectProp(fallbackMove.body, "task"), "columnId")).toBe(
      stringProp(triageColumn, "id"),
    );

    const explicitTask = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          { title: "Explicit transfer", columnKey: "ready" },
        )
      ).body,
      "task",
    );
    const explicitMove = await api(
      "POST",
      `/api/tasks/${stringProp(explicitTask, "id")}/move`,
      { boardId: targetBoardId, columnId: stringProp(shippedColumn, "id") },
    );
    expect(stringProp(objectProp(explicitMove.body, "task"), "columnId")).toBe(
      stringProp(shippedColumn, "id"),
    );
    expect(objectProp(explicitMove.body, "task").completedAt).toEqual(
      expect.any(String),
    );
  });

  it("rejects invalid cross-board destinations without moving the task", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const task = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          { title: "Do not transfer", columnKey: "ready" },
        )
      ).body,
      "task",
    );
    const taskId = stringProp(task, "id");
    const otherProject = await createNamedProjectAndBoard(
      "other-project",
      "other-board",
    );

    const crossProject = await api("POST", `/api/tasks/${taskId}/move`, {
      boardId: otherProject.boardId,
    });
    expect(crossProject.status).toBe(404);

    const archivedBoard = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "archived-target",
        })
      ).body,
      "board",
    );
    const archivedBoardId = stringProp(archivedBoard, "id");
    await api(
      "POST",
      `/api/projects/${projectId}/boards/${archivedBoardId}/archive`,
    );
    const archivedMove = await api("POST", `/api/tasks/${taskId}/move`, {
      boardId: archivedBoardId,
    });
    expect(archivedMove.status).toBe(404);

    const unchangedTask = objectProp(
      (await api("GET", `/api/tasks/${taskId}`)).body,
      "task",
    );
    expect(stringProp(unchangedTask, "boardId")).toBe(boardId);
    expect(stringProp(unchangedTask, "columnId")).toBe(
      stringProp(task, "columnId"),
    );
  });

  it("updates task title and description and records activity", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const task = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          {
            title: "Original title",
            description: "Original description",
          },
        )
      ).body,
      "task",
    );
    const taskId = stringProp(task, "id");

    const updateResponse = await api("PATCH", `/api/tasks/${taskId}`, {
      title: "Updated title",
      description: null,
    });

    expect(updateResponse.status).toBe(200);
    const updatedTask = objectProp(updateResponse.body, "task");
    expect(stringProp(updatedTask, "title")).toBe("Updated title");
    expect(updatedTask.description).toBeNull();
    expect(
      stringProp(objectProp(updateResponse.body, "activity"), "eventType"),
    ).toBe("task.updated");

    const blankTitle = await api("PATCH", `/api/tasks/${taskId}`, {
      title: " ",
    });
    expect(blankTitle.status).toBe(400);

    const activityResponse = await api("GET", `/api/tasks/${taskId}/activity`);
    expect(
      arrayProp(activityResponse.body, "activity").map((item) =>
        stringProp(asObject(item), "eventType"),
      ),
    ).toEqual(["task.created", "task.updated"]);
  });

  it("uploads, serves, lists, and deletes task attachments", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const task = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          {
            title: "Attach evidence",
          },
        )
      ).body,
      "task",
    );
    const taskId = stringProp(task, "id");

    const missingFile = await fetch(
      `${baseUrl}/api/tasks/${taskId}/attachments`,
      { method: "POST", body: new FormData() },
    );
    expect(missingFile.status).toBe(400);

    const upload = await uploadFile(
      `/api/tasks/${taskId}/attachments`,
      "notes.txt",
      "hello attachment",
      "text/plain",
    );
    expect(upload.status).toBe(201);
    const attachment = objectProp(upload.body, "attachment");
    const attachmentId = stringProp(attachment, "id");
    const relativePath = stringProp(attachment, "relativePath");
    expect(stringProp(attachment, "url")).toBe(`/uploads/${relativePath}`);
    expect(numberProp(attachment, "sizeBytes")).toBe("hello attachment".length);

    const uploadsPath = process.env.TASKBOARDS_UPLOADS_PATH;
    if (!uploadsPath) {
      throw new Error("Expected uploads path for test");
    }
    const storedPath = join(uploadsPath, relativePath);
    expect(readFileSync(storedPath, "utf8")).toBe("hello attachment");

    const served = await fetch(`${baseUrl}/uploads/${relativePath}`);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("hello attachment");

    const list = await api("GET", `/api/tasks/${taskId}/attachments`);
    expect(arrayProp(list.body, "attachments")).toHaveLength(1);

    const context = await api("GET", `/api/tasks/${taskId}/context`);
    expect(arrayProp(context.body, "attachments")).toHaveLength(1);

    const wrongTask = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          {
            title: "Wrong task",
          },
        )
      ).body,
      "task",
    );
    const wrongDelete = await api(
      "DELETE",
      `/api/tasks/${stringProp(wrongTask, "id")}/attachments/${attachmentId}`,
    );
    expect(wrongDelete.status).toBe(404);

    const deleted = await api(
      "DELETE",
      `/api/tasks/${taskId}/attachments/${attachmentId}`,
    );
    expect(deleted.status).toBe(200);
    expect(
      stringProp(objectProp(deleted.body, "activity"), "eventType"),
    ).toBe("attachment.deleted");
    expect(existsSync(storedPath)).toBe(false);

    const afterDelete = await api("GET", `/api/tasks/${taskId}/attachments`);
    expect(arrayProp(afterDelete.body, "attachments")).toHaveLength(0);

    const activityResponse = await api("GET", `/api/tasks/${taskId}/activity`);
    expect(
      arrayProp(activityResponse.body, "activity").map((item) =>
        stringProp(asObject(item), "eventType"),
      ),
    ).toEqual(["task.created", "attachment.created", "attachment.deleted"]);
  });

  it("archives active resources and hides them unless includeArchived is true", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const task = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          {
            title: "Archive me",
          },
        )
      ).body,
      "task",
    );
    const taskId = stringProp(task, "id");

    const archiveResponse = await api("POST", `/api/tasks/${taskId}/archive`);
    expect(archiveResponse.status).toBe(200);
    expect(typeof objectProp(archiveResponse.body, "task").archivedAt).toBe(
      "string",
    );

    const activeTasks = await api(
      "GET",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
    );
    expect(arrayProp(activeTasks.body, "tasks")).toHaveLength(0);

    const allTasks = await api(
      "GET",
      `/api/projects/${projectId}/boards/${boardId}/tasks?includeArchived=true`,
    );
    expect(arrayProp(allTasks.body, "tasks")).toHaveLength(1);

    const activeRead = await api("GET", `/api/tasks/${taskId}`);
    expect(activeRead.status).toBe(404);

    const archivedRead = await api(
      "GET",
      `/api/tasks/${taskId}?includeArchived=true`,
    );
    expect(archivedRead.status).toBe(200);
  });

  it("hard-deletes boards and projects with related rows, vectors, and attachment files", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const task = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/tasks`,
          {
            title: "Delete the whole board",
            description: "This task should disappear with the board.",
          },
        )
      ).body,
      "task",
    );
    const taskId = stringProp(task, "id");
    await api("POST", `/api/tasks/${taskId}/comments`, {
      authorType: "agent",
      body: "This comment should cascade away.",
    });

    const upload = await uploadFile(
      `/api/tasks/${taskId}/attachments`,
      "board-notes.txt",
      "board attachment",
      "text/plain",
    );
    const boardAttachmentPath = stringProp(
      objectProp(upload.body, "attachment"),
      "relativePath",
    );
    const uploadsPath = process.env.TASKBOARDS_UPLOADS_PATH;
    if (!uploadsPath) {
      throw new Error("Expected uploads path for test");
    }
    const boardAttachmentFile = join(uploadsPath, boardAttachmentPath);
    expect(existsSync(boardAttachmentFile)).toBe(true);

    const deletedBoard = await api(
      "DELETE",
      `/api/projects/${projectId}/boards/${boardId}`,
    );
    expect(deletedBoard.status).toBe(200);
    expect(stringProp(objectProp(deletedBoard.body, "board"), "id")).toBe(
      boardId,
    );
    expect(
      numberProp(objectProp(deletedBoard.body, "deleted"), "attachmentFiles"),
    ).toBe(1);
    expect(existsSync(boardAttachmentFile)).toBe(false);

    const missingBoard = await api(
      "GET",
      `/api/projects/${projectId}/boards/${boardId}?includeArchived=true`,
    );
    expect(missingBoard.status).toBe(404);
    const missingTask = await api(
      "GET",
      `/api/tasks/${taskId}?includeArchived=true`,
    );
    expect(missingTask.status).toBe(404);

    if (!client) {
      throw new Error("Expected test database client");
    }
    expect(
      client.db.select().from(projects).where(eq(projects.id, projectId)).all(),
    ).toHaveLength(1);
    expect(
      client.db.select().from(boards).where(eq(boards.id, boardId)).all(),
    ).toHaveLength(0);
    expect(
      client.db
        .select()
        .from(boardColumns)
        .where(eq(boardColumns.boardId, boardId))
        .all(),
    ).toHaveLength(0);
    expect(
      client.db.select().from(tasks).where(eq(tasks.id, taskId)).all(),
    ).toHaveLength(0);
    expect(
      client.db
        .select()
        .from(taskComments)
        .where(eq(taskComments.taskId, taskId))
        .all(),
    ).toHaveLength(0);
    expect(
      client.db
        .select()
        .from(taskActivity)
        .where(eq(taskActivity.taskId, taskId))
        .all(),
    ).toHaveLength(0);
    expect(
      client.db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, taskId))
        .all(),
    ).toHaveLength(0);
    expect(client.db.select().from(searchDocuments).all()).toHaveLength(0);
    expect(searchVectorCount()).toBe(0);

    const deletedProject = objectProp(
      (await api("POST", "/api/projects", { name: "project-delete" })).body,
      "project",
    );
    const deletedProjectId = stringProp(deletedProject, "id");
    const deletedProjectBoard = objectProp(
      (
        await api("POST", `/api/projects/${deletedProjectId}/boards`, {
          name: "project-delete-board",
        })
      ).body,
      "board",
    );
    const deletedProjectBoardId = stringProp(deletedProjectBoard, "id");
    const deletedProjectTask = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${deletedProjectId}/boards/${deletedProjectBoardId}/tasks`,
          { title: "Delete with project" },
        )
      ).body,
      "task",
    );
    const deletedProjectTaskId = stringProp(deletedProjectTask, "id");
    await api("POST", `/api/tasks/${deletedProjectTaskId}/comments`, {
      authorType: "agent",
      body: "Project-level delete should remove this too.",
    });
    const projectUpload = await uploadFile(
      `/api/tasks/${deletedProjectTaskId}/attachments`,
      "project-notes.txt",
      "project attachment",
      "text/plain",
    );
    const projectAttachmentPath = stringProp(
      objectProp(projectUpload.body, "attachment"),
      "relativePath",
    );
    const projectAttachmentFile = join(uploadsPath, projectAttachmentPath);
    expect(existsSync(projectAttachmentFile)).toBe(true);

    const deleted = await api("DELETE", `/api/projects/${deletedProjectId}`);
    expect(deleted.status).toBe(200);
    expect(stringProp(objectProp(deleted.body, "project"), "id")).toBe(
      deletedProjectId,
    );
    expect(
      numberProp(objectProp(deleted.body, "deleted"), "attachmentFiles"),
    ).toBe(1);
    expect(existsSync(projectAttachmentFile)).toBe(false);

    expect(
      client.db
        .select()
        .from(projects)
        .where(eq(projects.id, deletedProjectId))
        .all(),
    ).toHaveLength(0);
    expect(
      client.db
        .select()
        .from(boards)
        .where(eq(boards.projectId, deletedProjectId))
        .all(),
    ).toHaveLength(0);
    expect(
      client.db
        .select()
        .from(tasks)
        .where(eq(tasks.projectId, deletedProjectId))
        .all(),
    ).toHaveLength(0);
    expect(
      client.db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.projectId, deletedProjectId))
        .all(),
    ).toHaveLength(0);
    expect(client.db.select().from(searchDocuments).all()).toHaveLength(0);
    expect(searchVectorCount()).toBe(0);
  });

  it("keeps unrelated projects and boards when hard-deleting scoped resources", async () => {
    const project = objectProp(
      (await api("POST", "/api/projects", { name: "scoped-delete" })).body,
      "project",
    );
    const projectId = stringProp(project, "id");
    const targetBoard = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "target-board",
        })
      ).body,
      "board",
    );
    const targetBoardId = stringProp(targetBoard, "id");
    const siblingBoard = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "sibling-board",
        })
      ).body,
      "board",
    );
    const siblingBoardId = stringProp(siblingBoard, "id");

    const otherProject = objectProp(
      (await api("POST", "/api/projects", { name: "unrelated-project" })).body,
      "project",
    );
    const otherProjectId = stringProp(otherProject, "id");
    const otherBoard = objectProp(
      (
        await api("POST", `/api/projects/${otherProjectId}/boards`, {
          name: "unrelated-board",
        })
      ).body,
      "board",
    );
    const otherBoardId = stringProp(otherBoard, "id");

    const uploadsPath = process.env.TASKBOARDS_UPLOADS_PATH;
    if (!uploadsPath) {
      throw new Error("Expected uploads path for test");
    }

    const target = await createTaskCommentAndAttachment(
      projectId,
      targetBoardId,
      "Delete only this board",
      "target.txt",
    );
    const sibling = await createTaskCommentAndAttachment(
      projectId,
      siblingBoardId,
      "Keep this sibling board",
      "sibling.txt",
    );
    const other = await createTaskCommentAndAttachment(
      otherProjectId,
      otherBoardId,
      "Keep this other project",
      "other.txt",
    );

    const targetAttachmentFile = join(uploadsPath, target.attachmentPath);
    const siblingAttachmentFile = join(uploadsPath, sibling.attachmentPath);
    const otherAttachmentFile = join(uploadsPath, other.attachmentPath);
    expect(existsSync(targetAttachmentFile)).toBe(true);
    expect(existsSync(siblingAttachmentFile)).toBe(true);
    expect(existsSync(otherAttachmentFile)).toBe(true);

    const deletedBoard = await api(
      "DELETE",
      `/api/projects/${projectId}/boards/${targetBoardId}`,
    );
    expect(deletedBoard.status).toBe(200);
    expect(existsSync(targetAttachmentFile)).toBe(false);

    if (!client) {
      throw new Error("Expected test database client");
    }

    expect(
      client.db.select().from(boards).where(eq(boards.id, siblingBoardId)).all(),
    ).toHaveLength(1);
    expect(
      client.db.select().from(tasks).where(eq(tasks.id, sibling.taskId)).all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(taskComments)
        .where(eq(taskComments.id, sibling.commentId))
        .all(),
    ).toHaveLength(1);
    expect(
      client.db.select().from(boards).where(eq(boards.id, otherBoardId)).all(),
    ).toHaveLength(1);
    expect(
      client.db.select().from(tasks).where(eq(tasks.id, other.taskId)).all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.sourceId, siblingBoardId))
        .all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.sourceId, other.taskId))
        .all(),
    ).toHaveLength(1);
    expect(existsSync(siblingAttachmentFile)).toBe(true);
    expect(existsSync(otherAttachmentFile)).toBe(true);

    const deletedProject = await api("DELETE", `/api/projects/${projectId}`);
    expect(deletedProject.status).toBe(200);
    expect(existsSync(siblingAttachmentFile)).toBe(false);

    expect(
      client.db
        .select()
        .from(projects)
        .where(eq(projects.id, otherProjectId))
        .all(),
    ).toHaveLength(1);
    expect(
      client.db.select().from(boards).where(eq(boards.id, otherBoardId)).all(),
    ).toHaveLength(1);
    expect(
      client.db.select().from(tasks).where(eq(tasks.id, other.taskId)).all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(taskComments)
        .where(eq(taskComments.id, other.commentId))
        .all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, other.taskId))
        .all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.sourceId, otherBoardId))
        .all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.sourceId, other.taskId))
        .all(),
    ).toHaveLength(1);
    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.sourceId, other.commentId))
        .all(),
    ).toHaveLength(1);
    expect(searchVectorCount()).toBe(3);
    expect(existsSync(otherAttachmentFile)).toBe(true);
  });

  it("creates, lists, reads, and deletes board checkpoints", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Snapshot this task",
      },
    );
    const taskId = stringProp(objectProp(taskResponse.body, "task"), "id");
    await api("POST", `/api/tasks/${taskId}/comments`, {
      authorType: "agent",
      body: "Checkpoint-worthy note.",
    });
    await uploadFile(
      `/api/tasks/${taskId}/attachments`,
      "checkpoint.txt",
      "checkpoint evidence",
      "text/plain",
    );

    const createResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
      {
        name: "Before agent refactor",
        description: "Saved before broad API edits.",
        creatorType: "human",
        creatorName: "Denis",
        metadata: { reason: "test" },
      },
    );
    expect(createResponse.status).toBe(201);
    const created = objectProp(createResponse.body, "checkpoint");
    const checkpointId = stringProp(created, "id");
    expect(stringProp(created, "name")).toBe("Before agent refactor");
    expect(created).not.toHaveProperty("snapshot");
    expect(numberProp(objectProp(created, "summary"), "tasks")).toBe(1);
    expect(numberProp(objectProp(created, "summary"), "attachments")).toBe(1);

    const listResponse = await api(
      "GET",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
    );
    expect(listResponse.status).toBe(200);
    const listed = arrayProp(listResponse.body, "checkpoints").map(asObject);
    expect(listed).toHaveLength(1);
    expect(stringProp(listed[0], "id")).toBe(checkpointId);
    expect(listed[0]).not.toHaveProperty("snapshot");

    const readResponse = await api(
      "GET",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}`,
    );
    expect(readResponse.status).toBe(200);
    const readCheckpoint = objectProp(readResponse.body, "checkpoint");
    const snapshot = objectProp(readCheckpoint, "snapshot");
    expect(numberProp(snapshot, "version")).toBe(2);
    expect(arrayProp(snapshot, "columns")).toHaveLength(6);
    expect(arrayProp(snapshot, "tasks")).toHaveLength(1);
    expect(arrayProp(snapshot, "comments")).toHaveLength(1);
    expect(arrayProp(snapshot, "attachments")).toHaveLength(1);

    const deleteResponse = await api(
      "DELETE",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}`,
    );
    expect(deleteResponse.status).toBe(200);
    expect(
      arrayProp(
        (
          await api(
            "GET",
            `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
          )
        ).body,
        "checkpoints",
      ),
    ).toHaveLength(0);
  });

  it("restores checkpointed board state and reports missing attachments", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const upload = await createTaskCommentAndAttachment(
      projectId,
      boardId,
      "Restore archived task",
      "restore.txt",
    );
    await api("POST", `/api/tasks/${upload.taskId}/archive`);

    const createResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
      {
        name: "Before destructive changes",
      },
    );
    const checkpointId = stringProp(
      objectProp(createResponse.body, "checkpoint"),
      "id",
    );

    const uploadsPath = process.env.TASKBOARDS_UPLOADS_PATH;
    if (!uploadsPath) {
      throw new Error("Expected uploads path for test");
    }
    rmSync(join(uploadsPath, upload.attachmentPath), { force: true });

    await api("PATCH", `/api/projects/${projectId}/boards/${boardId}`, {
      description: "Changed after checkpoint",
    });
    const extraTask = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
          title: "This task should disappear",
        })
      ).body,
      "task",
    );
    const extraTaskId = stringProp(extraTask, "id");
    await api("POST", `/api/tasks/${extraTaskId}/comments`, {
      authorType: "agent",
      body: "This comment should disappear too.",
    });

    const restoreResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}/restore`,
    );
    expect(restoreResponse.status).toBe(200);
    expect(objectProp(restoreResponse.body, "idMappings")).toEqual({});
    const warnings = arrayProp(restoreResponse.body, "warnings").map(asObject);
    expect(warnings).toHaveLength(1);
    expect(stringProp(warnings[0], "type")).toBe("attachment.missing_file");

    const restoredBoardResponse = await api(
      "GET",
      `/api/projects/${projectId}/boards/${boardId}?includeTasks=true&includeArchived=true`,
    );
    const restoredBoard = objectProp(restoredBoardResponse.body, "board");
    expect(restoredBoard["description"]).toBe(null);
    const restoredTasks = arrayProp(restoredBoard, "tasks").map(asObject);
    expect(restoredTasks.map((task) => stringProp(task, "id"))).toEqual([
      upload.taskId,
    ]);
    expect(restoredTasks[0]["archivedAt"]).not.toBeNull();

    const commentsResponse = await api(
      "GET",
      `/api/tasks/${upload.taskId}/comments`,
    );
    expect(arrayProp(commentsResponse.body, "comments")).toHaveLength(1);
    const activityResponse = await api(
      "GET",
      `/api/tasks/${upload.taskId}/activity`,
    );
    expect(
      arrayProp(activityResponse.body, "activity").map((item) =>
        stringProp(asObject(item), "eventType"),
      ),
    ).toEqual([
      "task.created",
      "comment.created",
      "attachment.created",
      "task.archived",
    ]);
    expect(
      arrayProp(
        (await api("GET", `/api/tasks/${upload.taskId}/attachments`)).body,
        "attachments",
      ),
    ).toHaveLength(0);

    if (!client) {
      throw new Error("Expected test database client");
    }
    expect(
      client.db.select().from(tasks).where(eq(tasks.id, extraTaskId)).all(),
    ).toHaveLength(0);
    expect(
      client.db.select().from(searchDocuments).where(eq(searchDocuments.boardId, boardId)).all(),
    ).toHaveLength(1);
    expect(searchVectorCount()).toBe(1);
  });

  it("remaps restored IDs after a checkpointed task moves to another board", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Task ID should be remapped",
      },
    );
    const taskId = stringProp(objectProp(taskResponse.body, "task"), "id");
    const commentResponse = await api("POST", `/api/tasks/${taskId}/comments`, {
      authorType: "agent",
      body: "This comment should follow the remapped task.",
    });
    const commentId = stringProp(
      objectProp(commentResponse.body, "comment"),
      "id",
    );
    const checkpointId = stringProp(
      objectProp(
        (
          await api(
            "POST",
            `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
            { name: "Before task collision" },
          )
        ).body,
        "checkpoint",
      ),
      "id",
    );

    const otherBoard = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "collision-board",
        })
      ).body,
      "board",
    );
    const otherBoardId = stringProp(otherBoard, "id");
    const moveResponse = await api("POST", `/api/tasks/${taskId}/move`, {
      boardId: otherBoardId,
    });
    expect(moveResponse.status).toBe(200);

    const restoreResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}/restore`,
    );
    expect(restoreResponse.status).toBe(200);
    const taskMappings = objectProp(
      objectProp(restoreResponse.body, "idMappings"),
      "tasks",
    );
    const remappedTaskId = stringProp(taskMappings, taskId);
    expect(remappedTaskId).not.toBe(taskId);

    const commentsResponse = await api(
      "GET",
      `/api/tasks/${remappedTaskId}/comments`,
    );
    const comments = arrayProp(commentsResponse.body, "comments").map(asObject);
    expect(comments).toHaveLength(1);
    expect(stringProp(comments[0], "id")).not.toBe(commentId);
    expect(stringProp(comments[0], "taskId")).toBe(remappedTaskId);
    if (!client) {
      throw new Error("Expected test database client");
    }
    expect(
      stringProp(
        client.db.select().from(tasks).where(eq(tasks.id, taskId)).get(),
        "boardId",
      ),
    ).toBe(otherBoardId);
  });

  it("rejects corrupt checkpoint snapshots before mutating board state", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
      title: "Keep me intact",
    });
    const checkpointId = stringProp(
      objectProp(
        (
          await api(
            "POST",
            `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
            { name: "Corrupt me" },
          )
        ).body,
        "checkpoint",
      ),
      "id",
    );
    const markerTaskId = stringProp(
      objectProp(
        (
          await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
            title: "Still here after failed restore",
          })
        ).body,
        "task",
      ),
      "id",
    );

    if (!client) {
      throw new Error("Expected test database client");
    }
    const checkpoint = client.db
      .select()
      .from(boardCheckpoints)
      .where(eq(boardCheckpoints.id, checkpointId))
      .get();
    if (!checkpoint) {
      throw new Error("Expected checkpoint row");
    }
    const snapshot = asObject(checkpoint.snapshot);
    const columns = arrayProp(snapshot, "columns");
    client.db
      .update(boardCheckpoints)
      .set({ snapshot: { ...snapshot, columns: [...columns, columns[0]] } })
      .where(eq(boardCheckpoints.id, checkpointId))
      .run();

    const restoreResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}/restore`,
    );
    expect(restoreResponse.status).toBe(409);
    expect(
      client.db.select().from(tasks).where(eq(tasks.id, markerTaskId)).all(),
    ).toHaveLength(1);
  });

  it("registers task sessions through the REST routes and includes them in context", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskId = stringProp(
      objectProp(
        (
          await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
            title: "Session task",
          })
        ).body,
        "task",
      ),
      "id",
    );
    const registration = {
      sessionId: "sess-rest",
      clientType: "codex",
      harnessHomeDir: "~/.codex",
      repositoryPath: "/repo",
      startedAt: "2026-11-01T10:00:00.000Z",
    };

    const created = await api("POST", `/api/tasks/${taskId}/sessions`, registration);
    expect(created.status).toBe(201);
    expect(booleanProp(created.body, "created")).toBe(true);
    const session = objectProp(created.body, "session");
    expect(stringProp(session, "startedAt")).toBe("2026-11-01T10:00:00.000Z");
    expect(stringProp(session, "projectId")).toBe(projectId);
    expect(stringProp(session, "boardId")).toBe(boardId);
    expect(session.cwd).toBeNull();
    expect(session.metadata).toEqual({});
    expect(
      stringProp(objectProp(created.body, "activity"), "eventType"),
    ).toBe("session.registered");

    const again = await api("POST", `/api/tasks/${taskId}/sessions`, {
      ...registration,
      startedAt: "2026-11-02T10:00:00.000Z",
    });
    expect(again.status).toBe(200);
    expect(asObject(again.body).activity).toBeNull();
    // startedAt is fixed at first registration.
    expect(stringProp(objectProp(again.body, "session"), "startedAt")).toBe(
      "2026-11-01T10:00:00.000Z",
    );

    const invalid = await api("POST", `/api/tasks/${taskId}/sessions`, {
      ...registration,
      startedAt: "yesterday",
    });
    expect(invalid.status).toBe(400);

    const listed = await api("GET", `/api/tasks/${taskId}/sessions`);
    expect(arrayProp(listed.body, "sessions")).toHaveLength(1);

    const ended = await api(
      "POST",
      `/api/tasks/${taskId}/sessions/codex/sess-rest/end`,
    );
    expect(ended.status).toBe(200);
    expect(objectProp(ended.body, "session").endedAt).not.toBeNull();
    expect(stringProp(objectProp(ended.body, "activity"), "eventType")).toBe(
      "session.ended",
    );

    const context = await api("GET", `/api/tasks/${taskId}/context`);
    const contextSessions = arrayProp(context.body, "sessions").map(asObject);
    expect(contextSessions.map((item) => item.sessionId)).toEqual(["sess-rest"]);
    expect(
      arrayProp(context.body, "activity").map((item) =>
        stringProp(asObject(item), "eventType"),
      ),
    ).toEqual(["task.created", "session.registered", "session.ended"]);

    if (!client) {
      throw new Error("Expected test database client");
    }
    expect(
      client.db.select().from(taskSessions).where(eq(taskSessions.taskId, taskId)).all(),
    ).toHaveLength(1);
  });

  it("keeps sessions with their task across board moves and checkpoint restores", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskId = stringProp(
      objectProp(
        (
          await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
            title: "Checkpointed session task",
          })
        ).body,
        "task",
      ),
      "id",
    );
    await api("POST", `/api/tasks/${taskId}/sessions`, {
      sessionId: "kept",
      clientType: "claude-code",
      harnessHomeDir: "~/.claude",
      metadata: { note: "before checkpoint" },
    });

    const checkpoint = objectProp(
      (
        await api(
          "POST",
          `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
          { name: "With sessions" },
        )
      ).body,
      "checkpoint",
    );
    expect(numberProp(objectProp(checkpoint, "summary"), "sessions")).toBe(1);
    const checkpointId = stringProp(checkpoint, "id");

    await api("POST", `/api/tasks/${taskId}/sessions/claude-code/kept/end`);
    await api("POST", `/api/tasks/${taskId}/sessions`, {
      sessionId: "dropped",
      clientType: "claude-code",
      harnessHomeDir: "~/.claude",
    });

    const restore = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}/restore`,
    );
    expect(restore.status).toBe(200);
    const restored = arrayProp(
      (await api("GET", `/api/tasks/${taskId}/sessions`)).body,
      "sessions",
    ).map(asObject);
    expect(restored.map((item) => item.sessionId)).toEqual(["kept"]);
    expect(restored[0].endedAt).toBeNull();
    expect(restored[0].metadata).toEqual({ note: "before checkpoint" });

    const otherBoardId = stringProp(
      objectProp(
        (
          await api("POST", `/api/projects/${projectId}/boards`, {
            name: "session-target",
          })
        ).body,
        "board",
      ),
      "id",
    );
    const move = await api("POST", `/api/tasks/${taskId}/move`, {
      boardId: otherBoardId,
    });
    expect(move.status).toBe(200);
    if (!client) {
      throw new Error("Expected test database client");
    }
    expect(
      client.db
        .select({ boardId: taskSessions.boardId })
        .from(taskSessions)
        .where(eq(taskSessions.taskId, taskId))
        .all(),
    ).toEqual([{ boardId: otherBoardId }]);

    // Restoring the old board again remaps the moved task, and its session
    // follows the new task id instead of colliding with the moved row.
    const remapRestore = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}/restore`,
    );
    expect(remapRestore.status).toBe(200);
    const mappings = objectProp(remapRestore.body, "idMappings");
    const remappedTaskId = stringProp(objectProp(mappings, "tasks"), taskId);
    expect(objectProp(mappings, "sessions")).toBeDefined();
    const remappedSessions = arrayProp(
      (await api("GET", `/api/tasks/${remappedTaskId}/sessions`)).body,
      "sessions",
    ).map(asObject);
    expect(remappedSessions.map((item) => item.sessionId)).toEqual(["kept"]);
    expect(stringProp(remappedSessions[0], "boardId")).toBe(boardId);
  });

  it("restores version 1 checkpoints as having no sessions", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const taskId = stringProp(
      objectProp(
        (
          await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
            title: "Legacy checkpoint task",
          })
        ).body,
        "task",
      ),
      "id",
    );
    const checkpointId = stringProp(
      objectProp(
        (
          await api(
            "POST",
            `/api/projects/${projectId}/boards/${boardId}/checkpoints`,
            { name: "Legacy" },
          )
        ).body,
        "checkpoint",
      ),
      "id",
    );

    if (!client) {
      throw new Error("Expected test database client");
    }
    const checkpoint = client.db
      .select()
      .from(boardCheckpoints)
      .where(eq(boardCheckpoints.id, checkpointId))
      .get();
    if (!checkpoint) {
      throw new Error("Expected checkpoint row");
    }
    const legacySnapshot: Record<string, unknown> = {
      ...asObject(checkpoint.snapshot),
    };
    delete legacySnapshot.sessions;
    client.db
      .update(boardCheckpoints)
      .set({ snapshot: { ...legacySnapshot, version: 1 }, snapshotVersion: 1 })
      .where(eq(boardCheckpoints.id, checkpointId))
      .run();

    await api("POST", `/api/tasks/${taskId}/sessions`, {
      sessionId: "after-legacy",
      clientType: "claude-code",
      harnessHomeDir: "~/.claude",
    });

    const restore = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/checkpoints/${checkpointId}/restore`,
    );
    expect(restore.status).toBe(200);
    expect(
      arrayProp((await api("GET", `/api/tasks/${taskId}/sessions`)).body, "sessions"),
    ).toHaveLength(0);
  });

  it("searches indexed boards, tasks, and comments and respects archived filters", async () => {
    const projectResponse = await api("POST", "/api/projects", {
      name: "search-project",
    });
    const projectId = stringProp(
      objectProp(projectResponse.body, "project"),
      "id",
    );
    const boardResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards`,
      {
        name: "vector-search-board",
        description: "SQLite migration planning",
      },
    );
    const board = objectProp(boardResponse.body, "board");
    const boardId = stringProp(board, "id");
    const taskResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "SQLite migration blocker",
        description: "Debug sqlite-vec virtual table setup",
        priority: "urgent",
        labels: ["sqlite", "vector"],
      },
    );
    const task = objectProp(taskResponse.body, "task");
    const taskId = stringProp(task, "id");
    await api("POST", `/api/tasks/${taskId}/comments`, {
      authorType: "agent",
      body: "Blocked on vector search result filtering.",
    });

    const taskSearch = await api("POST", "/api/search", {
      query: "sqlite migration",
      sourceTypes: ["task"],
      limit: 1,
    });

    expect(taskSearch.status).toBe(200);
    const taskResults = arrayProp(taskSearch.body, "results").map(asObject);
    expect(taskResults).toHaveLength(1);
    expect(stringProp(taskResults[0], "sourceId")).toBe(taskId);

    const commentSearch = await api("POST", "/api/search", {
      query: "blocked vector filtering",
      sourceTypes: ["comment"],
      boardId,
    });
    expect(commentSearch.status).toBe(200);
    expect(
      stringProp(
        asObject(arrayProp(commentSearch.body, "results")[0]),
        "sourceType",
      ),
    ).toBe("comment");

    if (!client) {
      throw new Error("Expected test database client");
    }
    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.taskId, taskId))
        .all(),
    ).toHaveLength(2);
    expect(searchVectorCount()).toBe(3);

    await api("POST", `/api/tasks/${taskId}/archive`);

    const activeSearch = await api("POST", "/api/search", {
      query: "sqlite migration",
      sourceTypes: ["task"],
    });
    expect(arrayProp(activeSearch.body, "results")).toHaveLength(0);

    const archivedSearch = await api("POST", "/api/search", {
      query: "sqlite migration",
      sourceTypes: ["task"],
      includeArchived: true,
    });
    // Archiving drops the task's vectors, so only the title match finds it.
    const archivedResults = arrayProp(archivedSearch.body, "results").map(
      asObject,
    );
    expect(archivedResults).toHaveLength(1);
    expect(stringProp(archivedResults[0], "searchDocumentId")).toBe(
      `task-title:${taskId}`,
    );

    const archivedCommentSearch = await api("POST", "/api/search", {
      query: "blocked vector filtering",
      sourceTypes: ["comment"],
      includeArchived: true,
    });
    expect(arrayProp(archivedCommentSearch.body, "results")).toHaveLength(0);

    expect(
      client.db
        .select()
        .from(searchDocuments)
        .where(eq(searchDocuments.taskId, taskId))
        .all(),
    ).toHaveLength(0);
    expect(searchVectorCount()).toBe(1);

    const archivedRead = await api(
      "GET",
      `/api/tasks/${taskId}?includeArchived=true`,
    );
    expect(archivedRead.status).toBe(200);
    expect(
      arrayProp((await api("GET", `/api/tasks/${taskId}/comments`)).body, "comments"),
    ).toHaveLength(1);
    expect(
      arrayProp((await api("GET", `/api/tasks/${taskId}/activity`)).body, "activity")
        .map((item) => stringProp(asObject(item), "eventType")),
    ).toEqual(["task.created", "comment.created", "task.archived"]);
  });

  it("enforces URL-safe unique project and board names", async () => {
    const invalidProject = await api("POST", "/api/projects", {
      name: "Agent Taskboards",
    });
    expect(invalidProject.status).toBe(400);

    const project = objectProp(
      (await api("POST", "/api/projects", { name: "unique-project" })).body,
      "project",
    );
    const projectId = stringProp(project, "id");

    const duplicateProject = await api("POST", "/api/projects", {
      name: "unique-project",
    });
    expect(duplicateProject.status).toBe(409);
    expect(
      stringProp(objectProp(duplicateProject.body, "error"), "code"),
    ).toBe("invalid_state");

    const invalidProjectUpdate = await api("PATCH", `/api/projects/${projectId}`, {
      name: "bug triage",
    });
    expect(invalidProjectUpdate.status).toBe(400);

    const invalidBoard = await api("POST", `/api/projects/${projectId}/boards`, {
      name: "board/one",
    });
    expect(invalidBoard.status).toBe(400);

    const board = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "board-one",
        })
      ).body,
      "board",
    );
    const boardId = stringProp(board, "id");

    const duplicateBoard = await api("POST", `/api/projects/${projectId}/boards`, {
      name: "board-one",
    });
    expect(duplicateBoard.status).toBe(409);
    expect(stringProp(objectProp(duplicateBoard.body, "error"), "code")).toBe(
      "invalid_state",
    );

    const invalidBoardUpdate = await api(
      "PATCH",
      `/api/projects/${projectId}/boards/${boardId}`,
      { name: "bug triage" },
    );
    expect(invalidBoardUpdate.status).toBe(400);
  });

  it("rejects invalid bodies and columns from the wrong board", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const secondBoard = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "other-board",
        })
      ).body,
      "board",
    );
    const secondBoardColumns = arrayProp(secondBoard, "columns").map(asObject);
    const wrongBoardColumnId = stringProp(secondBoardColumns[0], "id");

    const invalidPriority = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Bad priority",
        priority: "critical",
      },
    );
    expect(invalidPriority.status).toBe(400);
    expect(stringProp(objectProp(invalidPriority.body, "error"), "code")).toBe(
      "invalid_request",
    );

    const wrongColumn = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Wrong board column",
        columnId: wrongBoardColumnId,
      },
    );
    expect(wrongColumn.status).toBe(404);
    expect(stringProp(objectProp(wrongColumn.body, "error"), "code")).toBe(
      "not_found",
    );

    const emptyPatch = await api("PATCH", `/api/projects/${projectId}`, {});
    expect(emptyPatch.status).toBe(400);

    const oversizedSearch = await api("POST", "/api/search", {
      query: "x".repeat(1001),
    });
    expect(oversizedSearch.status).toBe(400);
    expect(
      stringProp(objectProp(oversizedSearch.body, "error"), "code"),
    ).toBe("invalid_request");
  });

  it("searches tasks by labels and lists labels in scope", async () => {
    const { projectId, boardId } = await createProjectAndBoard();
    const createTask = async (title: string, labels: string[]) =>
      stringProp(
        objectProp(
          (
            await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
              title,
              labels,
            })
          ).body,
          "task",
        ),
        "id",
      );
    const bothId = await createTask("Both labels", ["api", "ui"]);
    const apiId = await createTask("API label", ["api"]);

    const allSearch = await api("POST", "/api/search", {
      labels: ["api", "ui"],
      projectId,
    });
    expect(allSearch.status).toBe(200);
    expect(
      arrayProp(allSearch.body, "results").map((result) =>
        stringProp(asObject(result), "sourceId"),
      ),
    ).toEqual([bothId]);

    const anySearch = await api("POST", "/api/search", {
      query: "",
      labels: ["api", "ui"],
      labelMatch: "any",
      boardId,
    });
    expect(
      arrayProp(anySearch.body, "results")
        .map((result) => stringProp(asObject(result), "sourceId"))
        .sort(),
    ).toEqual([apiId, bothId].sort());

    const missingQuery = await api("POST", "/api/search", { labels: [] });
    expect(missingQuery.status).toBe(400);
    const badMatch = await api("POST", "/api/search", {
      labels: ["api"],
      labelMatch: "some",
    });
    expect(badMatch.status).toBe(400);

    const labels = await api("GET", `/api/labels?projectId=${projectId}`);
    expect(labels.status).toBe(200);
    expect(labels.body).toEqual({
      labels: [
        { label: "api", count: 2 },
        { label: "ui", count: 1 },
      ],
    });
  });

  async function createProjectAndBoard() {
    const project = objectProp(
      (await api("POST", "/api/projects", { name: "test-project" })).body,
      "project",
    );
    const projectId = stringProp(project, "id");
    const board = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: "test-board",
        })
      ).body,
      "board",
    );

    return {
      projectId,
      boardId: stringProp(board, "id"),
    };
  }

  async function createNamedProjectAndBoard(projectName: string, boardName: string) {
    const project = objectProp(
      (await api("POST", "/api/projects", { name: projectName })).body,
      "project",
    );
    const projectId = stringProp(project, "id");
    const board = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards`, {
          name: boardName,
        })
      ).body,
      "board",
    );

    return {
      projectId,
      boardId: stringProp(board, "id"),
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
      body: (await response.json()) as unknown,
    };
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
      body: (await response.json()) as unknown,
    };
  }

  async function createTaskCommentAndAttachment(
    projectId: string,
    boardId: string,
    title: string,
    fileName: string,
  ) {
    const task = objectProp(
      (
        await api("POST", `/api/projects/${projectId}/boards/${boardId}/tasks`, {
          title,
        })
      ).body,
      "task",
    );
    const taskId = stringProp(task, "id");
    const comment = objectProp(
      (
        await api("POST", `/api/tasks/${taskId}/comments`, {
          authorType: "agent",
          body: `Comment for ${title}`,
        })
      ).body,
      "comment",
    );
    const attachment = objectProp(
      (
        await uploadFile(
          `/api/tasks/${taskId}/attachments`,
          fileName,
          `attachment for ${title}`,
          "text/plain",
        )
      ).body,
      "attachment",
    );

    return {
      taskId,
      commentId: stringProp(comment, "id"),
      attachmentPath: stringProp(attachment, "relativePath"),
    };
  }

  function searchVectorCount() {
    const row = client?.sqlite
      .prepare("SELECT count(*) AS count FROM search_document_vectors")
      .get() as { count: number } | undefined;
    return row?.count ?? 0;
  }

  function setActivityCreatedAt(activityId: string, value: string) {
    if (!client) {
      throw new Error("Expected test database client");
    }
    client.db
      .update(taskActivity)
      .set({ createdAt: new Date(value) })
      .where(eq(taskActivity.id, activityId))
      .run();
  }

  function setCommentCreatedAt(commentId: string, value: string) {
    if (!client) {
      throw new Error("Expected test database client");
    }
    client.db
      .update(taskComments)
      .set({ createdAt: new Date(value) })
      .where(eq(taskComments.id, commentId))
      .run();
  }
});

describe("starter API with indexing errors", () => {
  let tmpDir: string | undefined;
  let client: DatabaseClient | undefined;
  let server: Server | undefined;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "taskboards-api-index-error-"));
    const databasePath = join(tmpDir, "test.sqlite");
    const migrationResult = runMigrations({
      databasePath,
      migrationsDir: resolve(process.cwd(), "drizzle"),
    });

    client = createDatabaseClient(databasePath);
    const app = createApp({
      databaseClient: client,
      migrationResult,
      embeddingModel: {
        async embed() {
          throw new Error("embedding unavailable");
        },
      },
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
  });

  it("keeps write endpoints successful when embedding indexing fails", async () => {
    const project = objectProp(
      (await api("POST", "/api/projects", { name: "project" })).body,
      "project",
    );
    const projectId = stringProp(project, "id");

    const boardResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards`,
      {
        name: "indexing-can-fail",
      },
    );
    expect(boardResponse.status).toBe(201);
    const boardId = stringProp(objectProp(boardResponse.body, "board"), "id");

    const taskResponse = await api(
      "POST",
      `/api/projects/${projectId}/boards/${boardId}/tasks`,
      {
        title: "Still create the task",
      },
    );
    expect(taskResponse.status).toBe(201);
    const taskId = stringProp(objectProp(taskResponse.body, "task"), "id");

    const updateResponse = await api("PATCH", `/api/tasks/${taskId}`, {
      title: "Still update the task",
    });
    expect(updateResponse.status).toBe(200);

    const commentResponse = await api("POST", `/api/tasks/${taskId}/comments`, {
      authorType: "agent",
      body: "The comment write should still succeed.",
    });
    expect(commentResponse.status).toBe(201);

    if (!client) {
      throw new Error("Expected test database client");
    }

    const documents = client.db.select().from(searchDocuments).all();
    expect(documents).toHaveLength(3);
    expect(
      documents.every((document) => document.embeddingStatus === "error"),
    ).toBe(true);
  });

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
      body: (await response.json()) as unknown,
    };
  }
});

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

function numberProp(value: unknown, key: string) {
  const object = asObject(value);
  expect(typeof object[key]).toBe("number");
  return object[key] as number;
}

function booleanProp(value: unknown, key: string) {
  const object = asObject(value);
  expect(typeof object[key]).toBe("boolean");
  return object[key] as boolean;
}
