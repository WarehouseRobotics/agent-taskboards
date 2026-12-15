import type { SearchResult } from "../../domain/types";

// What the search view shows in a result row's score slot. Deterministic
// matches (a title or task ID hit) carry a placeholder distance from the API, so
// they get a marker instead; tag-only listings are unranked and get nothing.
export type SearchResultScore =
  | { kind: "distance"; text: string }
  | { kind: "marker"; text: string }
  | { kind: "none" };

export function searchResultScore(result: SearchResult): SearchResultScore {
  const matchType = metadataMatchType(result.metadata);
  if (matchType === "labels") {
    return { kind: "none" };
  }
  if (matchType === "title") {
    return { kind: "marker", text: "Title match" };
  }
  if (matchType === "exact" || matchType === "partial") {
    return { kind: "marker", text: "ID match" };
  }
  return { kind: "distance", text: formatDistance(result.distance) };
}

function metadataMatchType(metadata: unknown) {
  if (typeof metadata !== "object" || metadata === null) {
    return undefined;
  }
  const matchType = (metadata as { matchType?: unknown }).matchType;
  return typeof matchType === "string" ? matchType : undefined;
}

function formatDistance(distance: number) {
  if (!Number.isFinite(distance)) {
    return "—";
  }
  return distance.toFixed(3);
}
