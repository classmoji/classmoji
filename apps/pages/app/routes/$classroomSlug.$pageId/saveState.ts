/**
 * saveState.ts — pure decision helpers for the page editor's save/conflict
 * state machine.
 *
 * No React imports: the route component wires these in, and the Playwright
 * runner unit-tests them directly (tests/unit/save-state.spec.ts) without a
 * browser. Extracting the load-bearing decisions here keeps the review
 * findings' fixes (P1 pairing guard, P4 per-page stamping, P9 status race)
 * verifiable in isolation.
 */

import type { ConflictUnit } from '~/components/preview/conflictChooser.ts';

/**
 * The document the editor's next diff-at-save is computed against, bound to the
 * conflict-token sha it represents. Keeping the two together is the P1 fix: a
 * cover write (or any path) that advances the token WITHOUT re-basing this
 * document would otherwise let the ops replay onto the wrong base and silently
 * clobber concurrent edits.
 */
export interface SaveBaseline {
  /** content.json's blob sha this baseline document corresponds to. */
  sha: string | null;
  /** The normalized editor document (JSON string) at that sha. */
  content: string;
}

/**
 * P1 pairing guard: the diff-at-save (ops) path is only trustworthy when the
 * baseline we diff against is EXACTLY the document the conflict token names —
 * the server replays the ops onto `base_sha`, so a mismatch replays onto the
 * wrong base. Any desync forces the whole-document save (always correct).
 */
export function opsPathEligible(
  baseline: SaveBaseline | null,
  token: string | null
): baseline is SaveBaseline & { sha: string } {
  return Boolean(token) && baseline != null && baseline.sha === token;
}

/** The save fetcher's JSON payload shapes this module reasons about. */
export interface SaveFetcherData {
  success?: boolean;
  conflict?: boolean;
  units?: ConflictUnit[];
  autoMerged?: number;
  oursSha?: string | null;
  error?: string;
  code?: string;
  sha?: string;
  merged_content?: unknown;
  merged_with_concurrent?: number;
  /** The page is now edited live: the save was refused for good (no merge). */
  live?: boolean;
  /** The refusal's sentence, when it has one. */
  message?: string;
  /** The save was refused for its size; `error` is the sentence to show. */
  tooLarge?: boolean;
  /**
   * The save was refused for what the document carries (a lexicon term mark
   * the stored page does not hold); `error` is the sentence to show. Never
   * sent with a `code`.
   */
  notWritable?: boolean;
  /** The save was refused for a code exercise; `error` is the sentence to show. */
  badExercise?: boolean;
}

export interface SaveMergeReport {
  units: ConflictUnit[];
  autoMerged: number;
  oursSha: string | null;
}

/**
 * P4: a save exchange belongs to the page whose editor produced it. `fetcher`
 * state survives same-route param navigation, so its data must be read only
 * when the page it was stamped for still matches — otherwise page A's conflict
 * chooser ghosts onto page B and Apply fires a wrong-page save chain.
 */
export function fetcherMatchesPage(stampedPageId: string | null, currentPageId: string): boolean {
  return stampedPageId === currentPageId;
}

/**
 * The save-merge chooser report — derived from the fetcher ONLY when the data
 * was stamped for the current page (P4). A stale cross-page report returns null.
 */
export function deriveSaveMergeReport(
  data: SaveFetcherData | undefined,
  matchesPage: boolean
): SaveMergeReport | null {
  if (!matchesPage) return null;
  if (data?.conflict && data?.units) {
    return {
      units: data.units,
      autoMerged: data.autoMerged ?? 0,
      oursSha: data.oursSha ?? null,
    };
  }
  return null;
}

/**
 * The plain "page changed — reload" banner state: a 409 with NO mergeable
 * report, and only for a fetcher exchange stamped for the current page (P4).
 */
export function deriveSaveConflict(
  data: SaveFetcherData | undefined,
  matchesPage: boolean,
  mergeReport: SaveMergeReport | null
): boolean {
  return matchesPage && Boolean(data?.conflict) && !mergeReport;
}

/**
 * P9: a `code`-bearing refusal that is NOT a conflict (e.g. OPS_BASE_MISMATCH,
 * OPS_MALFORMED) is being auto-recovered by the whole-document fallback effect.
 * The completion effect must keep showing 'saving' for it, not flash 'error'
 * for the multi-second recovery round-trip.
 */
export function isCodeFallbackRefusal(data: SaveFetcherData | undefined): boolean {
  return Boolean(data?.code) && !data?.conflict;
}

/**
 * A save refused for a term mark (`notWritable`): the editor first looks for
 * words marked with a term no longer in the class's lexicon and offers to
 * unmark them; the server's sentence shows only when it finds none.
 */
export function isTermMarkRefusal(data: SaveFetcherData | undefined): boolean {
  return data?.notWritable === true && !data.code;
}

/**
 * The sentence to show beside the failed status when a save was refused for
 * its size (`tooLarge`) or for what it carries (`notWritable`, `badExercise`):
 * the server's own. Null for any other answer, whose text comes from wherever
 * the save failed, so the header's status is all it shows.
 */
export function saveRefusalNotice(data: SaveFetcherData | undefined): string | null {
  const says = data?.tooLarge || data?.notWritable || data?.badExercise;
  return says && typeof data.error === 'string' && data.error ? data.error : null;
}

/**
 * What a save does first, given the save baseline, the document the editor
 * holds now (as a JSON string) and whether a save is still on its way:
 * - `post`: the document differs from the baseline (or there is none); send it.
 * - `saved`: it is the saved document again (its changes undone, or the marks
 *   a refused save added taken off): nothing to post, and the page reads as
 *   saved.
 * - `wait`: the saved document again while a save is on its way: nothing to
 *   post, and that save's answer sets the status.
 */
export type SaveStart = 'post' | 'saved' | 'wait';

export function saveStart(
  baseline: SaveBaseline | null,
  current: string,
  saveInFlight: boolean
): SaveStart {
  if (!baseline || baseline.content !== current) return 'post';
  return saveInFlight ? 'wait' : 'saved';
}

/**
 * The document a term-mark recovery compares the editor's against: the save
 * baseline's blocks, or null when there is none yet.
 */
export function termRecoveryBaseline(baseline: SaveBaseline | null): unknown {
  return baseline ? JSON.parse(baseline.content) : null;
}
