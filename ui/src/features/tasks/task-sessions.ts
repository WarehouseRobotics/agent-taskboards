import type { TaskSession } from "../../domain/types";

function timestamp(value: string | null) {
  if (!value) {
    return Number.NEGATIVE_INFINITY;
  }

  const time = Date.parse(value);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

// Newest `lastSeenAt` first, whether the session is open or ended. The API
// lists sessions in registration order, so the panel sorts them itself.
// `startedAt` and then the row id break ties so the order is stable.
export function sortTaskSessions(sessions: readonly TaskSession[]) {
  return [...sessions].sort(
    (left, right) =>
      timestamp(right.lastSeenAt) - timestamp(left.lastSeenAt)
      || timestamp(right.startedAt) - timestamp(left.startedAt)
      || left.id.localeCompare(right.id),
  );
}

export interface TaskSessionLocation {
  label: string;
  value: string;
}

// The second line of a session row: branch, working directory, repository
// (only when it is not the working directory itself), and harness home.
export function taskSessionLocations(session: TaskSession): TaskSessionLocation[] {
  const locations: TaskSessionLocation[] = [];

  if (session.branch) {
    locations.push({ label: "branch", value: session.branch });
  }
  if (session.cwd) {
    locations.push({ label: "cwd", value: session.cwd });
  }
  if (session.repositoryPath && session.repositoryPath !== session.cwd) {
    locations.push({ label: "repo", value: session.repositoryPath });
  }
  locations.push({ label: "home", value: session.harnessHomeDir });

  return locations;
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

// A compact "how long ago" for dense rows. Past a week it falls back to a
// short calendar date; the absolute time lives in the row's tooltip.
export function formatRelativeTime(value: string | null, now = Date.now()) {
  if (!value) {
    return "never";
  }

  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    return "unknown";
  }

  const elapsed = Math.max(0, now - time);
  if (elapsed < minute) {
    return "just now";
  }
  if (elapsed < hour) {
    return `${Math.floor(elapsed / minute)}m ago`;
  }
  if (elapsed < day) {
    return `${Math.floor(elapsed / hour)}h ago`;
  }
  if (elapsed < 7 * day) {
    return `${Math.floor(elapsed / day)}d ago`;
  }

  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(new Date(time).getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
  }).format(new Date(time));
}
