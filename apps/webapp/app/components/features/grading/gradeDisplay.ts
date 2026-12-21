/**
 * Shared ordering and comparison for a submission's grades, read off the
 * classroom's emoji scale (`emojiMappings`, emoji → score): used by
 * `EmojisDisplay` (a submission's own badges), `SubmissionGradeSection` (the
 * grade history and picker) and `RegradeRequestedButton` (the "was"/"now"
 * footer), which must all sort the same way for the same scale.
 */

/** An emoji's score on the scale, or 0 for one the scale doesn't name. */
export const scoreOf = (emojiMappings: Record<string, unknown>, emoji: string): number =>
  Number(emojiMappings[emoji] ?? 0);

/** Highest-scoring first — the one order every grade display agrees on. */
export const byScoreDesc =
  (emojiMappings: Record<string, unknown>) =>
  <T extends { emoji: string }>(a: T, b: T): number =>
    scoreOf(emojiMappings, b.emoji) - scoreOf(emojiMappings, a.emoji);

/** `byScoreDesc`, for a plain array of emoji rather than graded rows. */
export const sortByScoreDesc = (
  emojiMappings: Record<string, unknown>,
  emojis: readonly string[]
): string[] => [...emojis].sort((a, b) => scoreOf(emojiMappings, b) - scoreOf(emojiMappings, a));

/** Two emoji sets are the same grade, order and repeats aside. */
export const sameGradeSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');
