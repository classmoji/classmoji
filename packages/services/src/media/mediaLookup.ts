import getPrisma from '@classmoji/database';
import type { MediaKind } from './mediaKinds.ts';
import { origVariant, storedPosterVariant, storedRenditionVariant } from './mediaKeys.ts';
import { RESERVATION_WINDOW_MS } from './mediaQuota.ts';

/**
 * Reading media rows, and the shape everything outside this folder sees them in.
 *
 * Split from `media.service.ts` so the RENDER path can have it without the
 * write path. The resolver in `contentDelivery.service.ts` needs exactly two
 * things — the rows for a batch of refs, and which variant each one serves —
 * and neither of those has any business pulling an S3 client and its transitive
 * AWS packages into a module that every page render imports.
 *
 * ## BigInt at the boundary
 *
 * `size_bytes` and `rendition_bytes` are BIGINT, so Prisma hands back `bigint`,
 * which `JSON.stringify` refuses. `toMediaRecord` converts both to `number`:
 * the per-file ceiling is 2 GB and the quota 10 GiB, both an order of
 * magnitude under `Number.MAX_SAFE_INTEGER`, so nothing is lost. The column
 * keeps the wider type because it outlives this phase's limits.
 */

/** The classroom fields a media operation needs. Narrow on purpose. */
export interface MediaClassroom {
  id: string;
}

export type MediaStatus = 'UPLOADING' | 'READY' | 'DELETED' | 'STAGING';
export type MediaProcessing = 'NONE' | 'PENDING' | 'DONE' | 'FAILED';

/** The raw row shape this folder reads. A Prisma row satisfies it structurally. */
export interface MediaRow {
  id: string;
  classroom_id: string;
  kind: MediaKind;
  filename: string;
  ext: string;
  content_type: string;
  size_bytes: bigint;
  status: MediaStatus;
  upload_id: string | null;
  uploaded_by: string;
  optimise: boolean;
  keep_original: boolean;
  allow_download: boolean;
  processing: MediaProcessing;
  processing_error: string | null;
  rendition_key: string | null;
  rendition_bytes: bigint | null;
  poster_key: string | null;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  created_at: Date;
  ready_at: Date | null;
  original_deleted_at: Date | null;
  /** STAGING rows only — see the schema. Null on every normal upload. */
  destination: string | null;
  stage_target_type: string | null;
  stage_target_id: string | null;
  placed_ref: string | null;
  placement_error: string | null;
}

/** A media row as everything outside this folder sees it. Numbers, not bigints. */
export interface MediaRecord {
  id: string;
  classroomId: string;
  kind: MediaKind;
  filename: string;
  ext: string;
  contentType: string;
  sizeBytes: number;
  status: MediaStatus;
  uploadedBy: string;
  optimise: boolean;
  keepOriginal: boolean;
  allowDownload: boolean;
  processing: MediaProcessing;
  processingError: string | null;
  renditionKey: string | null;
  renditionBytes: number | null;
  posterKey: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  createdAt: Date;
  readyAt: Date | null;
  originalDeletedAt: Date | null;
  /** The reference content stores for this object. */
  ref: string;
}

/** `media://{uuid}` — the reference content.json and deck.json store. */
export function mediaRef(mediaId: string): string {
  return `media://${mediaId}`;
}

export function toMediaRecord(row: MediaRow): MediaRecord {
  return {
    id: row.id,
    classroomId: row.classroom_id,
    kind: row.kind,
    filename: row.filename,
    ext: row.ext,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    status: row.status,
    uploadedBy: row.uploaded_by,
    optimise: row.optimise,
    keepOriginal: row.keep_original,
    allowDownload: row.allow_download,
    processing: row.processing,
    processingError: row.processing_error,
    renditionKey: row.rendition_key,
    renditionBytes: row.rendition_bytes === null ? null : Number(row.rendition_bytes),
    posterKey: row.poster_key,
    durationMs: row.duration_ms,
    width: row.width,
    height: row.height,
    createdAt: row.created_at,
    readyAt: row.ready_at,
    originalDeletedAt: row.original_deleted_at,
    ref: mediaRef(row.id),
  };
}

/**
 * Which variant a row is SERVED as.
 *
 * The rendition's presence is the switch, and there is deliberately no
 * override: a rendition exists only once the job has verified it, so preferring
 * it is always right, and a per-object toggle would be a second source of truth
 * for something the job already knows. A row with no rendition serves what was
 * uploaded.
 *
 * The rendition's name is the one `rendition_key` records — content-derived,
 * `web-{hex12}.mp4` — checked against the grammar (`storedRenditionVariant`).
 * A key that does not parse is served as the original, with a warning, rather
 * than signed into a URL nothing can answer: the original is there unless the
 * job dropped it, and it only drops it after writing a key that does parse.
 */
export function servedVariant(row: {
  id?: string;
  ext: string;
  renditionKey?: string | null;
}): string {
  if (row.renditionKey) {
    const rendition = storedRenditionVariant(row.renditionKey);
    if (rendition) return rendition;
    console.warn(
      `[media] Unrecognised rendition key on ${row.id ?? 'a media row'}; serving the original`
    );
  }
  // The ext was checked against the variant grammar at create time, so the fallback
  // is unreachable for a row this codebase wrote — and if it ever is reached,
  // an unsignable variant is better than one the Worker would 404 on silently.
  return origVariant(row.ext) ?? `orig.${row.ext}`;
}

/**
 * The variant a DOWNLOAD hands over, or null when there is nothing to hand.
 *
 * The original while it is kept — a download is the file the instructor
 * uploaded, not the copy the player uses. Once the job has dropped it, the
 * rendition is all there is. A row whose original is gone and whose rendition
 * key does not parse has nothing downloadable, and null says so rather than
 * signing a URL that 404s.
 */
export function downloadVariant(row: {
  ext: string;
  renditionKey?: string | null;
  originalDeletedAt?: Date | null;
}): string | null {
  if (!row.originalDeletedAt) return origVariant(row.ext) ?? `orig.${row.ext}`;
  return storedRenditionVariant(row.renditionKey);
}

/** The poster frame's variant (`poster-{hex12}.jpg`), or null when there is none. */
export function posterVariantOf(row: { posterKey?: string | null }): string | null {
  return storedPosterVariant(row.posterKey);
}

/**
 * What one row costs against the quota.
 *
 * The original's bytes while it is there; the rendition's once it has been
 * dropped. A row mid-processing still has its original, so it is still billed
 * for it — the job only deletes the original after the rendition is verified,
 * and the swap is a single moment rather than a window where both or neither
 * counts.
 *
 * A rendition-only row with no `rendition_bytes` recorded would read as free,
 * which cannot happen (the job writes both or neither) but falls back to the
 * original's size rather than to zero, because a quota that undercounts is the
 * failure worth avoiding.
 *
 * Here, in the read half, so the upload capability a loader hands the editor
 * can sum a classroom's usage without loading the write half's S3 client.
 */
export function billedBytes(row: {
  size_bytes: bigint;
  rendition_bytes: bigint | null;
  original_deleted_at: Date | null;
}): number {
  if (row.original_deleted_at !== null && row.rendition_bytes !== null) {
    return Number(row.rendition_bytes);
  }
  return Number(row.size_bytes);
}

/** The bytes a classroom's live rows (`liveRows`) cost, summed. */
export async function usedBytesFor(classroomId: string): Promise<number> {
  const rows = await liveRows(classroomId);
  return rows.reduce((total, row) => total + billedBytes(row), 0);
}

/**
 * `usedBytesFor` as ONE aggregate in the database, on the client given (a
 * transaction's, holding the classroom's lock): the same rows
 * (`liveRowsWhere`), each billed as `billedBytes` bills it, summed in SQL
 * rather than loaded and summed here. For a reservation, which runs once per
 * file and should not read every row the classroom holds to do it.
 *
 * The cutoff is passed as a UTC instant and compared in UTC, the way Prisma
 * stores `created_at` (a `timestamp` without zone holding UTC), so the answer
 * does not depend on the session's time zone.
 */
export async function usedBytesInDatabase(
  client: Pick<ReturnType<typeof getPrisma>, '$queryRaw'>,
  classroomId: string
): Promise<number> {
  const cutoff = reservationCutoff().toISOString();
  const [row] = (await client.$queryRaw`
    SELECT COALESCE(SUM(
      CASE WHEN original_deleted_at IS NOT NULL AND rendition_bytes IS NOT NULL
        THEN rendition_bytes ELSE size_bytes END
    ), 0)::text AS used
    FROM media_objects
    WHERE classroom_id = ${classroomId}
      AND (
        status = 'READY'
        OR (
          status IN ('UPLOADING', 'STAGING')
          AND created_at >= (${cutoff}::timestamptz AT TIME ZONE 'UTC')
        )
      )
  `) as { used: string }[];
  return Number(row?.used ?? 0);
}

/**
 * The cutoff a reservation (an UPLOADING or STAGING row) must be newer than to
 * count, and to be listed.
 */
export function reservationCutoff(now: number = Date.now()): Date {
  return new Date(now - RESERVATION_WINDOW_MS);
}

/**
 * Every row that currently costs the classroom something: READY, plus the
 * reservations still inside their window — UPLOADING (a browser multipart) and
 * STAGING (an agent upload waiting to be placed) alike.
 *
 * ONE query — the usage sum and the media list want the same set, and splitting
 * them into per-status aggregates would be three round trips for arithmetic
 * over a few hundred small rows. It also means the meter and the list can never
 * disagree about what a classroom is holding.
 */
export async function liveRows(classroomId: string): Promise<MediaRow[]> {
  return (await getPrisma().mediaObject.findMany({
    where: liveRowsWhere(classroomId),
    orderBy: { created_at: 'desc' },
  })) as MediaRow[];
}

/**
 * The WHERE clause behind `liveRows`, on its own.
 *
 * Exported because the quota's check-and-insert runs the same read inside a
 * transaction, against the transaction's client rather than the global one —
 * and "which rows cost a classroom something" must be one definition, not two
 * that drift. The cutoff is read per call, so each one is relative to its own
 * `now`.
 */
export function liveRowsWhere(classroomId: string) {
  return {
    classroom_id: classroomId,
    OR: [
      { status: 'READY' as const },
      {
        status: { in: ['UPLOADING' as const, 'STAGING' as const] },
        created_at: { gte: reservationCutoff() },
      },
    ],
  };
}

/**
 * A classroom's media library: the files its media page lists and its content
 * can reference — what an import copies from it (`copyLibrary` in
 * `mediaImportCopy.ts`). Scoped to the classroom and to READY in the query,
 * like every other media read.
 *
 * READY is the whole rule. A browser upload is READY once complete; an agent
 * upload whose destination was the media store is READY once placed (a library
 * file like any other, its `placed_ref` its own `media://` ref); one committed
 * to the content repo is tombstoned (DELETED) as it is committed, so its bytes
 * travel with the repository, not here. UPLOADING and STAGING rows are files
 * still arriving, DELETED rows are gone. `deleted_at: null` says the same thing
 * twice (a tombstone sets both), so a row with one and not the other is never
 * taken for a live file.
 */
export function libraryRowsWhere(classroomId: string) {
  return { classroom_id: classroomId, status: 'READY' as const, deleted_at: null };
}

/**
 * One row, scoped to the classroom asking for it.
 *
 * `classroom_id` is in the WHERE clause rather than checked afterwards, so a
 * foreign id and an unknown id produce the same absence. That equivalence is
 * the point: a caller cannot tell "this exists somewhere else" from "this does
 * not exist", and there is nothing to probe for.
 */
export async function findMediaRow(classroomId: string, mediaId: string): Promise<MediaRow | null> {
  if (typeof mediaId !== 'string' || mediaId.length === 0) return null;
  return (await getPrisma().mediaObject.findFirst({
    where: { id: mediaId, classroom_id: classroomId },
  })) as MediaRow | null;
}

/**
 * READY rows for a batch of ids, in ONE query, keyed by id.
 *
 * The render-time resolver's read, and the reason this module exists. Scoped to
 * the classroom and filtered to READY in the query itself, for the same reason
 * as `findMediaRow`: a ref naming another classroom's object simply is not in
 * the result, and the resolver turns that absence into the same `/missing/`
 * placeholder a deleted or unknown id gets. There is no branch where a foreign
 * row is in hand and then rejected, so there is no branch to get wrong.
 */
export async function lookupReadyMedia(
  classroomId: string,
  mediaIds: string[]
): Promise<Map<string, MediaRecord>> {
  const wanted = [...new Set(mediaIds.filter(id => typeof id === 'string' && id.length > 0))];
  if (wanted.length === 0) return new Map();

  const rows = (await getPrisma().mediaObject.findMany({
    where: { classroom_id: classroomId, status: 'READY', id: { in: wanted } },
  })) as MediaRow[];

  return new Map(rows.map(row => [row.id, toMediaRecord(row)]));
}

/** One row of the "choose from media" picker — what it shows and what it stores. */
export interface MediaListItem {
  id: string;
  filename: string;
  kind: MediaKind;
  /**
   * What the file costs the classroom (`billedBytes`): the original while it is
   * kept, the streaming copy's bytes once the original has been dropped.
   */
  sizeBytes: number;
  /** `media://{id}` — the reference the picker puts into content. */
  ref: string;
  createdAt: Date;
  /** The video job's state (NONE for everything it never ran on). Read-only. */
  processing: MediaProcessing;
  /** Why it FAILED, in a sentence; null otherwise. */
  processingError: string | null;
}

/** The most rows one picker read returns — the newest ones. */
export const MEDIA_LIST_LIMIT = 200;

/**
 * A classroom's finished media, newest first, optionally of one kind — the
 * "choose from media" picker's read (`GET /api/media/list`). At most
 * `MEDIA_LIST_LIMIT` rows: a picker is for choosing something recent, and a
 * term of media is far under that; an unbounded read would grow with every
 * upload a classroom ever kept.
 *
 * READY only: an upload still in flight, or an agent upload not yet placed,
 * cannot be referenced. Scoped to the classroom in the WHERE clause, for the
 * same reason as `findMediaRow` — another classroom's object is never in hand.
 */
export async function listReadyMedia(
  classroomId: string,
  { kind }: { kind?: MediaKind } = {}
): Promise<MediaListItem[]> {
  const rows = (await getPrisma().mediaObject.findMany({
    where: { classroom_id: classroomId, status: 'READY', ...(kind ? { kind } : {}) },
    orderBy: { created_at: 'desc' },
    take: MEDIA_LIST_LIMIT,
    select: {
      id: true,
      filename: true,
      kind: true,
      size_bytes: true,
      rendition_bytes: true,
      original_deleted_at: true,
      created_at: true,
      processing: true,
      processing_error: true,
    },
  })) as {
    id: string;
    filename: string;
    kind: MediaKind;
    size_bytes: bigint;
    rendition_bytes: bigint | null;
    original_deleted_at: Date | null;
    created_at: Date;
    processing: MediaProcessing;
    processing_error: string | null;
  }[];

  return rows.map(row => ({
    id: row.id,
    filename: row.filename,
    kind: row.kind,
    sizeBytes: billedBytes(row),
    ref: mediaRef(row.id),
    createdAt: row.created_at,
    processing: row.processing,
    processingError: row.processing === 'FAILED' ? row.processing_error : null,
  }));
}
