import { toSaveHost, type SaveHost } from '../../utils/collab/collab';

/**
 * The short reason the header's "Not saved to Github yet" line gives (or "Not
 * saved yet" in a git-less classroom), from the checkpoint's stored outcome
 * (`<code or status>: <detail>`, written by the content checkpoint task).
 * Never the raw worker text.
 */
const reasons = (host: SaveHost): ReadonlyArray<readonly [RegExp, string]> => [
  [
    /^outside-edit-pending\b/,
    host ? `The file changed on ${host}` : 'The file changed outside this editor',
  ],
  [
    /^(?:schema-mismatch|empty-render|dropped-content|short-columns|not-a-deck)\b/,
    "The deck couldn't be written as a file",
  ],
  [/^(?:unsafe-path|path-conflict)\b/, "The deck's file path isn't usable"],
  [/^doc-missing\b/, 'The deck was not found'],
  [/^(?:converter-unavailable|unknown-kind|skipped)\b/, `Saving${toSaveHost(host)} is unavailable`],
  [
    /permission denied|\b40[13]\b|forbidden|bad credentials|not authorized|write access/i,
    host ? 'No write access to the repository' : 'No write access to this class',
  ],
];

/** The reason when no pattern matches. */
export const defaultCheckpointReason = (host: SaveHost = 'Github') =>
  `Couldn't save${toSaveHost(host)}`;

export const DEFAULT_CHECKPOINT_REASON = defaultCheckpointReason('Github');

export function checkpointErrorReason(error: string, host: SaveHost = 'Github'): string {
  const text = error.trim();
  for (const [pattern, reason] of reasons(host)) if (pattern.test(text)) return reason;
  return defaultCheckpointReason(host);
}
