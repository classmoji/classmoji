/**
 * importContentPlan.ts — which source pages and decks the class-to-class import
 * gives rows to, and the id each row gets, decided BEFORE the content repo is
 * copied.
 *
 * The copy is one pushed commit, and links between a course's own pages and
 * decks have to name the target's rows in it. So the target ids must be known
 * before the push: each copied row's id is DERIVED from the job and the source
 * id (`importedContentId`, a name-based uuid, the same scheme as the media
 * copies' `importCopyId`), and a retry of the same job derives the same ids.
 *
 * One planner (`planContentRows`) decides both the id maps the clone rewrites
 * with and the rows the row loops create, so the two cannot disagree: the
 * free-plan cut-off (oldest first, up to the room left) is applied here once.
 */
import { ClassmojiService } from '@classmoji/services';

/**
 * The namespace `importedContentId` hashes under. Fixed forever: changing it
 * would make a retry of a job started before the change derive other ids.
 */
export const IMPORTED_CONTENT_NAMESPACE = '3b8f2c1e-7a4d-4e5b-9c6f-1d2e3f4a5b6c';

/** What a derived id names: a page, a deck, or a lexicon term. */
export type ImportedContentKind = 'page' | 'slide' | 'term';

/** The id an import job gives its copy of a source page, deck or lexicon term. */
export function importedContentId(
  seed: string,
  kind: ImportedContentKind,
  sourceId: string
): string {
  return ClassmojiService.media.uuidV5(IMPORTED_CONTENT_NAMESPACE, `${seed}:${kind}:${sourceId}`);
}

export interface ContentRowPlan<Row extends { id: string }> {
  /** The source rows, oldest first, exactly as the row loop walks them. */
  sourceRows: readonly Row[];
  /**
   * Every source id that has, or is about to get, a row → that row's id: the
   * job's recorded `id_maps` entries (which win) plus the planned ones. What
   * the clone's link rewrite reads; anything not in it is left as it was.
   */
  ids: ReadonlyMap<string, string>;
  /** Source ids an earlier attempt already gave a row (recorded in `id_maps`). */
  already: ReadonlySet<string>;
  /**
   * Source id → its derived id, for rows an earlier attempt created but never
   * recorded (it died before `id_maps` was saved). They exist already: the row
   * loop records them, creates nothing, and they take no new slot.
   */
  recovered: ReadonlyMap<string, string>;
  /** Source id → the id its row is created with, for the rows to create now. */
  planned: ReadonlyMap<string, string>;
  /** Source rows past the plan limit: no row, one warning. The one count of them. */
  overLimit: number;
  /** The plan limit, null = unlimited (for the warning's wording). */
  limit: number | null;
}

/**
 * Plan the rows for one kind of content. Pure.
 *
 * - A source id already in `existing` (the job's `id_maps`, from an earlier
 *   attempt or a job started before ids were derived) keeps that id and gets
 *   no new row.
 * - A source id in `recovered` (its derived row already exists in the target,
 *   unrecorded) keeps that id and gets no new row either. The target's
 *   allowance already counts that row, so it takes no slot here.
 * - Every other source row, oldest first, gets a derived id while there is
 *   room; a row `counts` says is free of the limit (a file or link slide)
 *   always does. The rest are over the limit.
 */
export function planContentRows<Row extends { id: string }>({
  sourceRows,
  existing,
  recovered = {},
  remaining,
  limit,
  counts = () => true,
  deriveId,
}: {
  sourceRows: readonly Row[];
  existing: Readonly<Record<string, string>>;
  recovered?: Readonly<Record<string, string>>;
  /** Rows the target may still create, null = unlimited. */
  remaining: number | null;
  limit: number | null;
  counts?: (row: Row) => boolean;
  deriveId: (sourceId: string) => string;
}): ContentRowPlan<Row> {
  const ids = new Map<string, string>(Object.entries(existing));
  const already = new Set(Object.keys(existing));
  const recoveredRows = new Map<string, string>();
  const planned = new Map<string, string>();
  let room = remaining;
  let overLimit = 0;

  for (const row of sourceRows) {
    if (already.has(row.id)) continue;
    const found = recovered[row.id];
    if (found) {
      recoveredRows.set(row.id, found);
      ids.set(row.id, found);
      continue;
    }
    const counted = counts(row);
    if (counted && room !== null && room <= 0) {
      overLimit++;
      continue;
    }
    const id = deriveId(row.id);
    planned.set(row.id, id);
    ids.set(row.id, id);
    if (counted && room !== null) room--;
  }

  return { sourceRows, ids, already, recovered: recoveredRows, planned, overLimit, limit };
}

/** A Prisma unique violation (P2002), on any constraint. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002'
  );
}
