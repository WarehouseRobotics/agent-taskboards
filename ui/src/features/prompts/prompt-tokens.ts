export const promptTokenNames = [
  "TASK",
  "PARENT_TASK",
  "EPIC_TASK",
  "BOARD",
  "PROJECT",
] as const;

export type PromptTokenName = (typeof promptTokenNames)[number];

export type PromptTokenValues = Partial<Record<PromptTokenName, string>>;

// Tokens resolved on a best-effort basis that predate being tokens: seeded
// prompts shipped them as placeholders for the user to fill in, so an
// unresolved one keeps its braces exactly as the user would have seen before.
const keptWhenUnresolved: ReadonlySet<PromptTokenName> = new Set(["EPIC_TASK"]);

// Built from the registry so adding a token means touching one list. Token
// names are bare `[A-Z_]` words, so they need no regex escaping.
const knownTokenPattern = new RegExp(
  `\\{\\{(${promptTokenNames.join("|")})\\}\\}`,
  "g",
);

// Tokens are exact and case-sensitive. A token with no value is replaced by
// its bare name (braces stripped) so it stays easy to spot and fill in by
// hand after pasting, except for the placeholders in `keptWhenUnresolved`,
// which pass through as written. Unknown {{...}} sequences pass through
// untouched.
export function renderPromptBody(body: string, values: PromptTokenValues) {
  return body.replace(
    knownTokenPattern,
    (match, name: PromptTokenName) =>
      values[name] ?? (keptWhenUnresolved.has(name) ? match : name),
  );
}

export function promptBodyTokens(body: string): PromptTokenName[] {
  const found = new Set<PromptTokenName>();
  for (const match of body.matchAll(knownTokenPattern)) {
    found.add(match[1] as PromptTokenName);
  }
  return promptTokenNames.filter((name) => found.has(name));
}
