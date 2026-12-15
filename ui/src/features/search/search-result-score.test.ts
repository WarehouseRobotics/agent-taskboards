import { describe, expect, it } from "vitest";
import type { SearchResult } from "../../domain/types";
import { searchResultScore } from "./search-result-score";

describe("searchResultScore", () => {
  it("marks title matches instead of showing their placeholder distance", () => {
    const title = result({ distance: 0, metadata: { sourceTextField: "title", matchType: "title" } });
    expect(searchResultScore(title)).toEqual({ kind: "marker", text: "Title match" });
  });

  it("marks exact and partial task ID matches", () => {
    const exact = result({ distance: 0, metadata: { sourceTextField: "taskId", matchType: "exact" } });
    const partial = result({ distance: 0.001, metadata: { sourceTextField: "taskId", matchType: "partial" } });
    expect(searchResultScore(exact)).toEqual({ kind: "marker", text: "ID match" });
    expect(searchResultScore(partial)).toEqual({ kind: "marker", text: "ID match" });
  });

  it("shows nothing for tag-only listings", () => {
    expect(searchResultScore(result({ distance: 0, metadata: { matchType: "labels" } }))).toEqual({ kind: "none" });
  });

  it("formats semantic distances to three places", () => {
    expect(searchResultScore(result({ distance: 0.12345, metadata: { chunkIndex: 0 } }))).toEqual({
      kind: "distance",
      text: "0.123",
    });
    expect(searchResultScore(result({ distance: Number.POSITIVE_INFINITY }))).toEqual({ kind: "distance", text: "—" });
  });

  it("falls back to the distance for missing or unexpected metadata", () => {
    for (const metadata of [null, undefined, "title", ["title"], { matchType: 1 }, { matchType: "vector" }]) {
      expect(searchResultScore(result({ distance: 0.5, metadata }))).toEqual({ kind: "distance", text: "0.500" });
    }
  });
});

function result(overrides: Partial<SearchResult>): SearchResult {
  return {
    searchDocumentId: "doc-1",
    sourceType: "task",
    sourceId: "task-1",
    projectId: "project-1",
    boardId: "board-1",
    taskId: "task-1",
    title: "Task",
    snippet: "Task",
    distance: 0,
    metadata: {},
    ...overrides,
  };
}
