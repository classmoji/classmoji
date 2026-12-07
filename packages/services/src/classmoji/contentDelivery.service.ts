import type { FileTypePolicy } from '../content/utils/validateFile.ts';
import getPrisma from '@classmoji/database';
import {
  MAX_FILES_GRANT_LENGTH,
  contentDispositionFor,
  isFilesGrantFolder,
  normalizeDownloadFilename,
  parseContentUrl,
  parseFilesUrl,
  signBlobUrl,
  signFilesBase,
  signMediaUrl,
  signSrcSet,
  signThemeBase,
  type SigningContext,
  type Tier,
  type TransformFormat,
  type TransformWidth,
} from '@classmoji/content-signing';
import {
  downloadVariant,
  lookupReadyMedia,
  mediaRef,
  posterVariantOf,
  servedVariant,
  type MediaRecord,
} from '../media/mediaLookup.ts';
import { ContentService } from '../content/ContentService.ts';
import { isNativeOrg } from '@classmoji/utils';
import {
  ensureContentAssetsOutcome,
  isDeliverableClassroom,
  type DeliverableClassroom,
  lookupContentAsset,
  lookupContentAssetBySha,
  lookupContentAssets,
  lookupContentAssetsBySha,
  lookupContentTree,
  recordFolderTreesAfterCommit,
} from './contentAssets.service.ts';
import { extractOwnRepoPath } from './contentRefs.ts';
import { describeFetchError, fetchWithHedge, formatHedgeReport } from './hedgedFetch.ts';
// Zero-import string rules, shared with the editor.
import {
  encodeRepoPath,
  isRepoDocumentPath,
  normalizeFrameRepoPath,
  type FrameRefOptions,
  type RepoFrameTarget,
} from '../slides/frameRefs.ts';
// The pure slide-source policy — no Prisma, no GitHub, no cycle back to here.
import { slideFileSourceProblem } from '../slides/slideSource.ts';
import { recordForActor, NO_SERVICE_AUDIT, type AuditActor } from './audit.service.ts';

/** Where shared slide themes live in a content repo. Mirrors contentAssets. */
const THEMES_FOLDER = '.slidesthemes';

/**
 * Content delivery controls that are not about the asset map itself.
 *
 * Right now that is one thing: the cache bust.
 */

/**
 * Bump a classroom's content key version — the edge-cache bust.
 *
 * Every signed content URL carries the version, so incrementing it changes ALL
 * of a classroom's URLs at once and the CDN misses on every asset until it
 * refills from origin. That is the entire mechanism, and it is worth being
 * precise about what it is NOT:
 *
 *   - It is not a revocation. A URL minted under version 3 still verifies after
 *     the bump to 4; anyone holding one keeps their access. This changes which
 *     URL the app hands out, nothing more.
 *   - It is not a repair for wrong content. If the map says a path is at the
 *     wrong sha, a fresh URL points at the same wrong sha — that is a sync
 *     problem, and `syncContentAssets` is the fix.
 *
 * What it IS for: a stale or poisoned EDGE cache — the CDN entries keyed by URL.
 * It does NOT reach R2: the Worker keys R2 by content (`blobs/{sha}`), shared
 * across classrooms and independent of the version, and it checks R2 before
 * the origin. A bad object in R2 — a wrong body cached under the right sha —
 * survives a bump; the lever for that layer is deleting the object
 * (`wrangler r2 object delete`), after which the next miss refills it from
 * origin. Two layers, two levers.
 *
 * The write is a relative increment (`{ increment: 1 }`) rather than a
 * read-then-write, so two owners clicking at the same moment produce two bumps
 * instead of one lost update. Both land, which is harmless — the version is
 * only ever compared for equality with itself.
 *
 * Recorded for `actor` after the bump: CONTENT_SETTINGS / UPDATE on the
 * classroom, `fields: ['content_key_version']` with the new and previous
 * version. `actor: null` records nothing.
 */
export async function bumpContentKeyVersion(classroomId: string, actor: AuditActor | null) {
  const updated = await getPrisma().classroom.update({
    where: { id: classroomId },
    data: { content_key_version: { increment: 1 } },
    select: { content_key_version: true },
  });
  const version = updated.content_key_version;

  const audit = actor
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'CONTENT_SETTINGS',
        resourceId: classroomId,
        action: 'UPDATE',
        data: {
          fields: ['content_key_version'],
          values: { content_key_version: version },
          previous: { content_key_version: version - 1 },
        },
      })
    : NO_SERVICE_AUDIT;
  return { content_key_version: version, audit };
}

// ─────────────────────────────────────────────────────────────────────────────
// Render-time URL resolution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The URL is a VIEW, not data.
 *
 * `content.json` and deck HTML store plain references — `pages/lab-1/assets/
 * hero.png`, or a legacy absolute URL into the repo. A signed delivery URL is
 * derived from three things at the moment of rendering: the reference, the
 * file's current SHA (the `ContentAsset` map), and policy (tier +
 * `content_key_version`). None of that is stable enough to store, which is the
 * whole point:
 *
 *   - a signature expires, so a stored one rots into a broken image;
 *   - the SHA changes when the file changes, so a stored URL stops following
 *     its file and a re-upload never shows;
 *   - the tier is per-VIEWER, so one stored URL cannot be right for a student
 *     and for the instructor editing the same page.
 *
 * Everything here is therefore pure derivation, and the save paths run
 * `canonicalizeAssetRef` to make sure the derivation never leaks back into
 * storage.
 *
 * ## Referenced content, and root content
 *
 * Everything above is about REFERENCED content — the images a document points
 * at. The plan's other half is ROOT content: `content.json`, `deck.json`, the
 * generated `index.html`. Nothing points at those, so for a long time nothing
 * could address them by sha and they were read straight from GitHub — the Pages
 * CDN first, the App token's contents API behind it.
 *
 * That is no longer true, and `fetchContentText` below is where it stopped
 * being true. A save records the sha its commit returned (`recordContentAsset`),
 * so the map answers "what is current?" for root files exactly as it does for
 * referenced ones, and a read signs that sha like any other blob. The pointer
 * the reference graph was missing is the map row.
 *
 * What that buys is not bandwidth — these files are small. It is that GitHub is
 * touched once per SAVE instead of once per VIEW, and that a `/present` opened
 * a second after a save shows the deck that was just saved.
 */

/** Signature lifetime a render mints URLs for. See @classmoji/content-signing. */
export type ResolveTier = Tier;

/**
 * The tiers a VIEW can be signed at — every tier but `download`. `tierFor`
 * returns this rather than `ResolveTier` so a surface that renders content
 * (the pages app's asset resolver, the class site) keeps an exhaustive
 * three-way union and never has to say what it would do with a save-to-disk
 * URL it can never be handed. `download` is minted in exactly one place,
 * `resolveSlideDownloadUrl`, and never chosen by visibility.
 */
export type ViewTier = Exclude<Tier, 'download'>;

/** The classroom fields a resolve needs. Narrow on purpose — no secrets. */
export interface ResolveClassroom {
  id: string;
  content_key_version: number;
  content_repo: string;
  git_organization: { login: string };
  /**
   * This classroom's own switch. REQUIRED, and deliberately not optional: a
   * caller that forgets it would otherwise get `undefined`, and the difference
   * between "off" and "the caller did not say" is exactly the difference
   * between a safe deploy and every classroom in production being switched over
   * at once. Typed as required so the compiler names every context builder.
   */
  content_delivery_enabled: boolean;
}

export interface ResolveContext {
  classroom: ResolveClassroom;
  tier: ResolveTier;
}

/** Widths/formats a caller may ask the image pipeline for. */
export interface ResolveTransform {
  w?: TransformWidth;
  fmt?: TransformFormat;
}

/**
 * How stale the asset map may be before a render re-syncs it.
 *
 * A day, not a minute: the push webhook is what keeps the map current, and
 * this is only the backstop for a delivery that never arrived. Making it short
 * would put a GitHub tree call on the render path of every quiet classroom for
 * no gain.
 */
const ENSURE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Is the delivery layer switched on for this deployment?
 *
 * BOTH env vars, because either one alone is useless: no secret means nothing
 * can be signed, no origin means nothing knows where to point. When this is
 * false every function below returns its input unchanged and the app renders
 * through the legacy raw/Pages/proxy URLs exactly as it did before — which is
 * what keeps production safe until the Worker exists there.
 */
export function isContentDeliveryConfigured(): boolean {
  return Boolean(process.env.CONTENT_SIGNING_SECRET && process.env.CONTENT_DELIVERY_ORIGIN);
}

/**
 * Is the delivery layer switched on for THIS classroom?
 *
 * The env check above is about the deployment; this is about the row. Both have
 * to be true, and the two are separate on purpose: production Fly apps already
 * carry `CONTENT_SIGNING_SECRET` and `CONTENT_DELIVERY_ORIGIN`, so a gate made
 * of env alone would have flipped every classroom the moment this deployed. The
 * column shipped false so that deploy was a no-op, which made rollout a
 * decision per classroom; it is `@default(true)` now, so a NEW classroom is on
 * and only the classrooms left behind by that rollout are off.
 *
 * Strict `=== true` rather than truthiness: a caller that selected the row
 * without the column gets `undefined`, and "I did not ask" must read as off.
 */
export function isContentDeliveryEnabled(
  classroom: { content_delivery_enabled?: boolean | null } | null | undefined
): boolean {
  return classroom?.content_delivery_enabled === true;
}

/**
 * Should a NEW content repo for this classroom be created private?
 *
 * Yes exactly when this layer will serve the classroom: the deployment can sign
 * and the classroom is enabled — the same two halves `signUploadedAsset` checks
 * before it stores a signable path. Anything else is the legacy path, where an
 * upload is stored as its raw.githubusercontent.com URL; a private repo there
 * would turn every image into a broken link. (Legacy CONTENT may also reference
 * `{org}.github.io` on an old repo that already has a GitHub Pages site — a
 * new repo never gets one.) Content repos are created in one place
 * (page.service), which asks this function.
 *
 * Asked ONLY at creation: flipping the flag later does not revisit an existing
 * repo's visibility.
 *
 * The parameter is STRICT where `isContentDeliveryEnabled`'s is lenient — the
 * column is required and the classroom cannot be null — because the two
 * failures are not the same size. A partial `select` that forgot the column
 * degrades a RENDER to a legacy URL, which the next read can undo; here it
 * would quietly create a PUBLIC repo, and visibility at creation time is not
 * something a later read takes back.
 */
export function shouldCreatePrivateContentRepo(classroom: {
  content_delivery_enabled: boolean | null;
}): boolean {
  return isContentDeliveryConfigured() && isContentDeliveryEnabled(classroom);
}

/**
 * Will this classroom's references actually come back SIGNED?
 *
 * The flag above answers "was this classroom opted in", which used to be the
 * same question and is not any more. Since `content_delivery_enabled` defaults
 * to true, a classroom can be gated ON and still be one the layer cannot serve
 * — an org with no App installation cannot mint a content token, so the map
 * stays empty, `mapIsTrustworthy` is false, and every resolver hands back the
 * STORED reference instead of a signed URL. That fallback is deliberate and it
 * works; what breaks is a caller that read the flag as a promise and arranged
 * the rest of the render around signatures that never arrive.
 *
 * So: `isContentDeliveryEnabled` to decide whether the layer is ALLOWED to act
 * on a classroom (the rollout gate — the resolvers' own first line), and this
 * to decide what the OUTPUT of that act is going to look like. A caller picking
 * between the delivery path and a legacy one wants this one.
 */
export function canDeliverContent(
  classroom:
    | ({ content_delivery_enabled?: boolean | null } & DeliverableClassroom)
    | null
    | undefined
): boolean {
  return isContentDeliveryEnabled(classroom) && isDeliverableClassroom(classroom);
}

/**
 * Will this classroom's content actually be served SIGNED, on this deployment?
 *
 * Both halves: the deployment can sign (`isContentDeliveryConfigured` — the
 * secret and the origin) AND the classroom is one the layer delivers
 * (`canDeliverContent`). The classroom half alone says yes on a deployment
 * that cannot mint a single URL. Anything that is only ever served signed —
 * media above all, which has no legacy path — asks this, so an upload is never
 * offered where `createUpload` would refuse it.
 */
export function canServeSignedContent(classroom: Parameters<typeof canDeliverContent>[0]): boolean {
  return isContentDeliveryConfigured() && canDeliverContent(classroom);
}

/**
 * Which file types an upload into this classroom's content repo may be.
 *
 * `'any'` exactly when this layer serves the classroom: the deployment can sign
 * (`isContentDeliveryConfigured`) AND the classroom is one it delivers
 * (`canDeliverContent`). The classroom half alone is not enough — a deployment
 * with no signing secret or origin serves every file straight from GitHub,
 * however the row is set. What makes an arbitrary file safe to host is the
 * Worker — it types a blob from its signed extension
 * alone, serves an unknown one as `application/octet-stream`, and sends
 * `nosniff` and a sandboxing CSP on every response. A classroom it does not
 * serve has its files read straight from GitHub, so it keeps the image/PDF
 * allowlist. Every upload surface (page assets and covers, deck images, the MCP
 * asset tool) asks this one function, so the policy cannot drift between them.
 */
export function uploadFileTypes(
  classroom: Parameters<typeof canDeliverContent>[0]
): FileTypePolicy {
  return canServeSignedContent(classroom) ? 'any' : 'allowlist';
}

/**
 * The env + classroom pair, or null when either half says no.
 *
 * Every resolver's first line. Returning null is what produces the legacy
 * result — the reference back unchanged, or `null` for the entry points whose
 * "no" is an absence — and it is byte-identical whether the deployment cannot
 * sign or this classroom has not been opted in.
 */
function deliveryEnvFor(ctx: ResolveContext): { origin: string; master: string } | null {
  if (!isContentDeliveryEnabled(ctx.classroom)) return null;
  return deliveryEnv();
}

function deliveryEnv(): { origin: string; master: string } | null {
  const origin = process.env.CONTENT_DELIVERY_ORIGIN;
  const master = process.env.CONTENT_SIGNING_SECRET;
  if (!origin || !master) return null;
  return { origin, master };
}

/**
 * Which LIFETIME this render mints URLs for.
 *
 * Not a permission, however the names used to read: what a viewer is allowed
 * to fetch is decided by the signature, and by the authorization the caller
 * did before it got here. A tier only picks how long the URL lives and whether
 * it may be cached.
 *
 *   - `edit` for anyone who can edit and for an explicit staff preview. Both
 *     are looking at bytes that may be about to change, and both depend on the
 *     403-and-revalidate flow, which is what the exact 4h TTL and `no-store`
 *     are for.
 *   - `month` for content that is PUBLIC. Its readers are anonymous by
 *     definition, so there is nothing a shorter lifetime would buy.
 *   - `week` for everything else.
 *
 * Order matters: an instructor previewing their own public page is editing,
 * not browsing, so the edit check comes first.
 *
 * `isPublic` is the CONTENT's own visibility — `Page.is_public`, a deck's
 * `is_public` — and never "is this the class-site surface". Keying off the
 * SURFACE is what this replaces, and what it got wrong: the same public page
 * was minted `p=enrolled` inside the pages app and `p=public` on the class
 * site, so one public file had two lifetimes and two cache entries depending
 * on which door a reader came through. Visibility is a property of the file;
 * the surface is not.
 */
export function tierFor({
  canEdit,
  preview,
  isPublic,
}: {
  canEdit: boolean;
  preview?: boolean;
  isPublic?: boolean;
}): ViewTier {
  if (canEdit || preview) return 'edit';
  if (isPublic) return 'month';
  return 'week';
}

/** Unix seconds — the one clock read a batched pass pins itself to. */
function passClock(): number {
  return Math.floor(Date.now() / 1000);
}

// ─────────────────────────────────────────────────────────────────────────────
// The signing invariant
// ─────────────────────────────────────────────────────────────────────────────

/**
 * THE INVARIANT: the app only ever signs a sha that is in THAT classroom's map.
 *
 * ## Why the signer is where this has to live
 *
 * The Worker caches blobs by CONTENT — `blobs/{sha}` in R2, one object shared
 * by every classroom that happens to hold the same bytes. That sharing is the
 * whole reason the cache is worth having, and it is safe for exactly one
 * reason: the signature is the proof of entitlement. The Worker does not know
 * which files a classroom owns and is not the place to teach it; it knows only
 * that a URL naming `{classroomId, sha}` carries a signature made with that
 * classroom's derived key.
 *
 * So a signature over a sha that is NOT in the classroom's map is the single
 * thing that would let classroom A read classroom B's cached private bytes.
 * Not a Worker bug — a correctly verified signature over a claim the app
 * should never have made. The control therefore belongs here, at the mint, and
 * nowhere else.
 *
 * ## What counts as proof
 *
 * A `MappedAsset`: a row read out of ONE classroom's `content_assets`, carrying
 * the classroom it was read for. The brand is a module-private symbol, so it
 * cannot be produced by writing an object literal — only by a deliberate cast
 * that a reader can see. That is what makes "I have a sha" insufficient at the
 * type level: a caller holding a bare 40-hex string has nothing the signer will
 * accept, and has to go get a row first.
 *
 * Three walls, none of them load-bearing alone:
 *
 *   1. the brand, which turns "pass a sha" into "write a cast" — a speed bump
 *      that shows up in a diff, not a proof;
 *   2. the runtime check, which is the one that actually holds: the brand
 *      cannot say WHICH classroom, so every mint asserts
 *      `asset.classroom_id === classroom.id`. A row genuinely read from
 *      classroom B, handed to a mint for classroom A, is refused there — and a
 *      cast cannot talk its way past it, because a forged row still has to name
 *      a classroom;
 *   3. a `no-restricted-imports` rule in the root `.oxlintrc.json`, which stops
 *      a module from skipping all of the above by importing
 *      `@classmoji/content-signing` and calling `signBlobUrl` itself. The
 *      allowlist is this file, `deckRenderToken.service.ts`, the Worker's
 *      verify seam, and tests.
 *
 * ## What a refusal does
 *
 * Never throws, never signs. It returns null, and each caller falls back to
 * exactly what it already does when the map has no row: the stored reference,
 * a `/missing/` placeholder, or a legacy URL. A refusal is a rendering
 * degradation, never a 500 and never a silent success.
 */
declare const MAPPED_ASSET: unique symbol;

/**
 * A `content_assets` row, bound to the classroom it was read for.
 *
 * The brand is phantom — nothing carries it at runtime — so its only job is to
 * stop an object literal, a request parameter or another service's DTO from
 * being passed where a map row is required. It is NOMINAL, not unforgeable: a
 * cast defeats it. That is on purpose and it is enough, because the cast is
 * visible in review and the thing that actually refuses a wrong sha is the
 * runtime `classroom_id` assertion in `mintSigned`, which no cast can satisfy
 * without naming a classroom. Mint one with `mappedAsset`, which is private to
 * this module and is only ever called on the result of a classroom-scoped
 * lookup.
 */
export interface MappedAsset {
  readonly [MAPPED_ASSET]: true;
  /** The classroom whose map this row came out of. Asserted at every mint. */
  readonly classroom_id: string;
  readonly path: string;
  readonly sha: string;
  /** `blob` or `tree`. A directory is not a file and cannot be signed as one. */
  readonly type: string;
}

/** The ONE place a proof is created. Private on purpose. */
function mappedAsset(
  classroomId: string,
  path: string,
  row: { sha: string; type: string }
): MappedAsset {
  return {
    classroom_id: classroomId,
    path,
    sha: row.sha,
    type: row.type,
  } as unknown as MappedAsset;
}

/** One path → the proof for it, or null when this classroom's map has no row. */
async function mappedAssetByPath(classroomId: string, path: string): Promise<MappedAsset | null> {
  const row = await lookupContentAsset(classroomId, path);
  return row ? mappedAsset(classroomId, path, row) : null;
}

/** Many paths → proofs, in the one query `lookupContentAssets` already batches. */
async function mappedAssetsByPath(
  classroomId: string,
  paths: string[]
): Promise<Map<string, MappedAsset>> {
  const rows = await lookupContentAssets(classroomId, paths);
  const proofs = new Map<string, MappedAsset>();
  for (const [path, row] of rows) proofs.set(path, mappedAsset(classroomId, path, row));
  return proofs;
}

/** One directory → the proof for its tree object, for the folders served whole. */
async function mappedTreeByPath(classroomId: string, dirPath: string): Promise<MappedAsset | null> {
  const row = await lookupContentTree(classroomId, dirPath);
  return row ? mappedAsset(classroomId, dirPath, row) : null;
}

/**
 * Many SHAs → proofs, for the callers that only ever have a sha.
 *
 * A path lookup is free for the resolvers — they are already reading the row
 * they need. This is the extra query, and it exists for the paths where the sha
 * arrives from somewhere that is not the map: a commit response, a task
 * payload, a URL somebody pasted. Batched, because the alternative is a round
 * trip per image on a save that rewrites a whole document.
 *
 * Filtered to blobs: a tree sha is 40 hex characters like any other, and
 * "the map has this sha somewhere" is not a licence to address it as a file.
 *
 * A sha with no row is simply absent from the result — and logged, because on
 * these paths that absence IS the refusal. Nothing downstream ever sees a
 * proof for it, so the mint that would have happened cannot.
 */
export async function mappedAssetsBySha(
  classroomId: string,
  shas: string[]
): Promise<Map<string, MappedAsset>> {
  const wanted = [...new Set(shas.filter(sha => typeof sha === 'string' && sha.length > 0))];
  if (wanted.length === 0) return new Map();

  const bySha = await lookupContentAssetsBySha(classroomId, wanted, { type: 'blob' });
  const proofs = new Map<string, MappedAsset>();
  for (const [sha, path] of bySha) {
    proofs.set(sha, mappedAsset(classroomId, path, { sha, type: 'blob' }));
  }
  for (const sha of wanted) {
    if (!proofs.has(sha)) refuseToSign(classroomId, sha, 'no blob row for this sha');
  }
  return proofs;
}

/**
 * A refusal, logged once per render rather than once per reference.
 *
 * A document whose refs all point at one absent sha would otherwise write a
 * line per image. Folded on `{classroom, sha}` and flushed on the next
 * microtask, the same shape `logTextRead` uses and for the same reason: a
 * render is a handful of awaits, so the window always closes inside the
 * request.
 *
 * `warn`, not `debug`: unlike a cold cache or a missing row, this one should
 * never happen. The sha is safe to log — it is a public content address — and
 * the signing secret is never anywhere near this line.
 */
const refusedThisTick = new Set<string>();

function refuseToSign(classroomId: string, sha: string, why: string): null {
  const key = `${classroomId}|${sha}`;
  if (!refusedThisTick.has(key)) {
    if (refusedThisTick.size === 0) queueMicrotask(() => refusedThisTick.clear());
    refusedThisTick.add(key);
    console.warn(
      `[contentDelivery] refused to sign sha outside classroom map: ` +
        `classroom=${classroomId} sha=${sha} (${why})`
    );
  }
  return null;
}

/**
 * The choke point. Every signature this app mints is made inside this function.
 *
 * The proof is checked, the signing context is built from the classroom the
 * proof is bound to, and only then is the caller's `mint` given an origin and a
 * context to sign with. A caller cannot reach `signBlobUrl`, `signSrcSet` or
 * `signThemeBase` with a sha of its own choosing, because it never holds a
 * signing context at all.
 *
 * Null on refusal AND on a signer validation error — the two are the same to
 * every caller, which already renders a legacy ref or a placeholder for a miss.
 *
 * ## `now`
 *
 * It matters more than it looks. Expiries are BUCKETED, so two signatures
 * minted a tick apart usually land in the same bucket and come out identical —
 * usually. Straddle a bucket boundary and they do not, and a caller that pairs
 * a `src` with its `srcset` by string equality (which is the whole contract
 * between `resolveMany` and `resolveSrcSets`) silently drops every set. So a
 * pass that mints more than one URL pins its own clock (`passClock`) and hands
 * the same one to every mint in the batch.
 */
async function mintSigned<T>(
  classroom: { id: string; content_key_version: number },
  env: { origin: string; master: string },
  asset: MappedAsset,
  tier: ResolveTier,
  expect: 'blob' | 'tree',
  now: number | undefined,
  mint: (origin: string, signing: SigningContext) => Promise<T>
): Promise<T | null> {
  return mintSignedAll(classroom, env, [asset], tier, expect, now, mint);
}

/**
 * `mintSigned` over several proofs at once — a files grant names one tree per
 * folder, and every one of them is asserted before anything is signed. One
 * refused proof refuses the whole signature.
 */
async function mintSignedAll<T>(
  classroom: { id: string; content_key_version: number },
  env: { origin: string; master: string },
  assets: readonly MappedAsset[],
  tier: ResolveTier,
  expect: 'blob' | 'tree',
  now: number | undefined,
  mint: (origin: string, signing: SigningContext) => Promise<T>
): Promise<T | null> {
  if (assets.length === 0) return null;
  for (const asset of assets) {
    // The invariant, in one line. A row read for another classroom names bytes
    // this classroom has no claim on, and the Worker would honour the signature.
    if (asset.classroom_id !== classroom.id) {
      return refuseToSign(
        classroom.id,
        asset.sha,
        `row belongs to classroom ${asset.classroom_id}`
      );
    }
    // A tree is not a file. Signing a directory's sha as a blob mints a
    // confidently-wrong URL the Worker cannot serve; signing a blob as a theme
    // folder is the same mistake mirrored.
    if (asset.type !== expect) {
      return refuseToSign(classroom.id, asset.sha, `row is a ${asset.type}, not a ${expect}`);
    }
  }
  const asset = assets[0];

  const signing: SigningContext = {
    master: env.master,
    classroomId: classroom.id,
    keyVersion: classroom.content_key_version,
    tier,
    ...(now === undefined ? {} : { now }),
  };

  try {
    return await mint(env.origin, signing);
  } catch (error) {
    // A validation error — an ext the signer will not take, a classroom id that
    // is not a UUID. Never a reason to break the render.
    console.warn(
      `[contentDelivery] Could not sign ${asset.path} for classroom ${classroom.id}:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * Sign one blob URL, given proof that its sha is in the classroom's map.
 *
 * The exported face of `mintSigned`, for the one caller outside this file that
 * mints a URL — `pageContent.uploadPageAsset`, which has a sha from a commit
 * response rather than from a resolve. It gets its proof from
 * `mappedAssetsBySha` like anything else with only a sha.
 */
export async function signBlobUrlForClassroom(
  classroom: { id: string; content_key_version: number },
  env: { origin: string; master: string },
  req: { asset: MappedAsset; ext: string; tier: ResolveTier; transform?: ResolveTransform }
): Promise<string | null> {
  return mintSigned(classroom, env, req.asset, req.tier, 'blob', undefined, (origin, signing) =>
    signBlobUrl(origin, signing, {
      sha: req.asset.sha,
      ext: req.ext,
      ...(req.transform ? { transform: req.transform } : {}),
    })
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Downloads — the FILE slide's URL
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The two filename primitives, re-exported from the signer.
 *
 * `no-restricted-imports` allows exactly this file to reach
 * `@classmoji/content-signing`, and that rule is about MINTING — it exists so a
 * signature can only be made where the asset-map proof is checked. Neither of
 * these signs anything: one validates a display name before it is stored, the
 * other formats a `Content-Disposition` header. They are re-exported rather
 * than duplicated because the alternative is a second copy of "which filenames
 * are legal" in the services package, and the Worker and the app MUST agree on
 * that byte for byte — the Worker replays the name the app signed.
 *
 * `contentDispositionFor` is here for the legacy path in particular: a
 * classroom the delivery layer does not serve has its file streamed by the app
 * itself, and that response has to carry the same header the Worker would have.
 */
export { contentDispositionFor, normalizeDownloadFilename };

/**
 * The lifetime a download URL is minted for. Ten minutes, `no-store`, and no
 * edge bucket — see `TIER_POLICY` in @classmoji/content-signing.
 */
const DOWNLOAD_TIER: ResolveTier = 'download';

/** Why a FILE slide has no signed download URL. Each maps to a different fallback. */
export type SlideDownloadRefusal =
  /** Not a FILE slide at all — a deck or a link. Nothing to download. */
  | 'not_a_file'
  /** A FILE row with no `source_path`. Broken data, not a delivery problem. */
  | 'no_source'
  /**
   * `source_path` is outside the slide's own folder, or `source_size` is past
   * the upload cap. A row no write path in this codebase could have produced,
   * so it is refused rather than signed — see `slideFileSourceProblem`.
   */
  | 'source_rejected'
  /** The layer is off for this deployment or this classroom. Stream it instead. */
  | 'delivery_off'
  /**
   * A required classroom field was missing at runtime — a `select` that left
   * out `content_key_version` or `content_delivery_enabled`. Distinct from
   * `delivery_off` on purpose: "the caller did not say" is a bug in the
   * caller, and defaulting it would sign with the wrong key or skip the gate.
   */
  | 'incomplete_classroom'
  /** The map has no blob row for the path — an unsynced or unreadable repo. */
  | 'not_in_map'
  /** The signer refused (wrong classroom, a tree row, an ext it will not take). */
  | 'unsignable';

export type SlideDownloadResult =
  | { ok: true; url: string; filename: string }
  | { ok: false; reason: SlideDownloadRefusal };

/** The slide fields a download needs. A row satisfies it; so does a narrow select. */
export interface DownloadableSlide {
  kind?: string | null;
  /**
   * The slide's own folder. Required, because it is what `source_path` is
   * checked AGAINST: a download is this slide handing out its own document,
   * and a path that is not under this folder is not that.
   */
  content_path: string;
  source_path?: string | null;
  source_filename?: string | null;
  source_size?: number | null;
}

/**
 * A FILE slide → the signed URL its viewer should be redirected to.
 *
 * ## The tier
 *
 * Always `'download'`, never `tierFor`. The other tiers pick a cache lifetime
 * for a subresource a page embeds; this one names a whole response a human
 * asked for, and its policy (ten minutes, `no-store`, `sandbox
 * allow-downloads`) is about the browser that is about to save a file, not
 * about how long an image may sit at the edge. A download URL that lived a week
 * would be a week-long unauthenticated handle to a document, passed on in a
 * chat window long after the student who was handed it dropped the course.
 *
 * ## The filename
 *
 * `dl` is the ORIGINAL name, signed INTO the URL, so the Worker can answer
 * `Content-Disposition` from it per request without ever storing a name beside
 * the bytes — R2 keys are sha-only and shared across classrooms, so a stored
 * filename would be one classroom's name on another classroom's download. A
 * name the signer will not take is dropped rather than refused: a download
 * whose file arrives under its sha is worse than one under a tidy name, and
 * both are better than no download at all.
 *
 * ## When it says no
 *
 * `delivery_off` is the answer that matters, and it is a normal state rather
 * than an error: a classroom whose gate is off (or a deployment with no signing
 * secret) has no Worker to redirect to. Decks handle exactly this by reading
 * their bytes through GitHub and serving them from the app
 * (`fetchContentText`'s API/CDN ladder); the equivalent for a FILE is
 * `slideFile.readSlideFileBytes`, which the slides route streams with the same
 * `Content-Disposition` this URL would have carried. Every other refusal is a
 * fault worth a 404, not a fallback.
 */
export async function resolveSlideDownloadUrl(
  classroom: ResolveClassroom,
  slide: DownloadableSlide
): Promise<SlideDownloadResult> {
  if (slide.kind !== 'FILE') return { ok: false, reason: 'not_a_file' };

  // Self-defence before anything is looked up, let alone signed: the row's
  // `source_path` must be the slide's OWN document and the size it claims must
  // be one the upload policy would have taken. Neither can be false for a row
  // this codebase wrote — which is exactly why a row where it IS false is not
  // one to sign a ten-minute public URL for. See `slideFileSourceProblem`.
  const problem = slideFileSourceProblem(slide);
  if (problem)
    return { ok: false, reason: problem === 'no_source' ? 'no_source' : 'source_rejected' };

  const path = slide.source_path ? normalizeRepoRelative(slide.source_path) : null;
  if (!path) return { ok: false, reason: 'no_source' };

  const env = deliveryEnvFor({ classroom, tier: DOWNLOAD_TIER });
  if (!env) return { ok: false, reason: 'delivery_off' };

  // Same backstop every resolver uses: a map nobody has refreshed in a day is
  // refreshed here rather than left to answer from memory. The verdict is not
  // read — unlike an image reference there is no placeholder to degrade to, so
  // a miss below is a refusal either way.
  await ensureMapBounded(classroom.id);

  const asset = await mappedAssetByPath(classroom.id, path);
  if (!asset || asset.type !== 'blob') return { ok: false, reason: 'not_in_map' };

  const ext = extensionOf(asset.path);
  if (!ext) return { ok: false, reason: 'unsignable' };

  const filename = slide.source_filename ? normalizeDownloadFilename(slide.source_filename) : null;

  const url = await mintSigned(
    classroom,
    env,
    asset,
    DOWNLOAD_TIER,
    'blob',
    undefined,
    (origin, signing) =>
      signBlobUrl(origin, signing, {
        sha: asset.sha,
        ext,
        ...(filename ? { dl: filename } : {}),
      })
  );
  if (!url) return { ok: false, reason: 'unsignable' };

  return { ok: true, url, filename: filename ?? `${asset.sha}.${ext}` };
}

/** Why a repo file has no signed download URL. */
export type RepoFileDownloadRefusal =
  /** The path is not a plain repo path inside the folder it was asked for under. */
  | 'bad_path'
  /** The layer is off for this deployment or this classroom: nothing can be signed. */
  | 'delivery_off'
  /** The map has no blob row for the path (no such file, or a folder). */
  | 'not_in_map'
  /** The signer refused (no extension, an ext it will not take, a wrong-classroom row). */
  | 'unsignable';

export type RepoFileDownloadResult =
  | {
      ok: true;
      url: string;
      /** The repo path that was signed, in the map's normalized form. */
      path: string;
      filename: string;
      /** Bytes, from the asset map; null when the map does not know. */
      sizeBytes: number | null;
      /** Unix seconds after which the URL stops verifying. */
      expiresAt: number;
    }
  | { ok: false; reason: RepoFileDownloadRefusal };

/**
 * `path` as a normalized repo path strictly inside `folder`, or null.
 *
 * Refuses rather than repairs anything that is not a plain relative path: a
 * leading `/`, a backslash, a scheme, a query or fragment, a control
 * character, a `..` segment. `./` and doubled slashes are cosmetic and are
 * collapsed, as `normalizeRepoRelative` does for every other reference.
 */
export function repoPathInFolder(folder: string, path: string): string | null {
  if (typeof folder !== 'string' || typeof path !== 'string') return null;
  const base = normalizeRepoRelative(folder);
  if (!base) return null;
  if (path.length === 0 || path.length > 1024) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\?#\u0000-\u001f\u007f]/.test(path)) return null;
  if (path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  const normalized = normalizeRepoRelative(path);
  if (!normalized || !normalized.startsWith(`${base}/`)) return null;
  return normalized;
}

/**
 * A file in a page's or deck's folder of the content repo → a ten-minute
 * save-to-disk URL for it.
 *
 * `resolveSlideDownloadUrl` for any file under a folder the caller has already
 * authorized (the page's `assets/`, a deck's own folder): the same `download`
 * tier, the same map proof, the same `dl` filename inside the signature. The
 * folder is the caller's statement of what this viewer may take; `path` must
 * lie strictly inside it (`repoPathInFolder`), so a request cannot climb out
 * into another page's folder or the repo root.
 *
 * `delivery_off` is a real answer, not a fault: a classroom the layer does not
 * serve has no Worker and no signer, so there is no URL to hand out.
 */
export async function resolveRepoFileDownloadUrl(
  classroom: ResolveClassroom,
  req: { folder: string; path: string }
): Promise<RepoFileDownloadResult> {
  const path = repoPathInFolder(req.folder, req.path);
  if (!path) return { ok: false, reason: 'bad_path' };

  const env = deliveryEnvFor({ classroom, tier: DOWNLOAD_TIER });
  if (!env) return { ok: false, reason: 'delivery_off' };

  await ensureMapBounded(classroom.id);

  // The row read directly rather than through `mappedAssetByPath`, because its
  // `size` is part of the answer; the proof is still made by `mappedAsset`.
  const row = await lookupContentAsset(classroom.id, path);
  if (!row || row.type !== 'blob') return { ok: false, reason: 'not_in_map' };
  const asset = mappedAsset(classroom.id, path, row);

  const ext = extensionOf(asset.path);
  if (!ext) return { ok: false, reason: 'unsignable' };

  const filename = normalizeDownloadFilename(path.slice(path.lastIndexOf('/') + 1));

  const url = await mintSigned(
    classroom,
    env,
    asset,
    DOWNLOAD_TIER,
    'blob',
    undefined,
    (origin, signing) =>
      signBlobUrl(origin, signing, {
        sha: asset.sha,
        ext,
        ...(filename ? { dl: filename } : {}),
      })
  );
  if (!url) return { ok: false, reason: 'unsignable' };

  const exp = Number(new URL(url).searchParams.get('exp'));
  const size = row.size;

  return {
    ok: true,
    url,
    path,
    filename: filename ?? `${asset.sha}.${ext}`,
    sizeBytes: typeof size === 'number' && size > 0 ? size : null,
    expiresAt: exp,
  };
}

/**
 * A stored reference → the repo path it names, or null when it is not ours.
 *
 * Case 1 (a repo-relative reference) is the shape everything new writes, and
 * it passes through untouched. Case 2 (an absolute URL into THIS classroom's
 * content repo, in any of the three shapes the app has ever emitted) is
 * reduced to its path by `extractOwnRepoPath`. Case 3 — external URLs, another
 * classroom's repo, `data:` — is null, and the caller leaves it alone.
 *
 * A protocol-bearing reference that is not one of ours is rejected before the
 * relative branch can claim it; without that check `https://example.com/a.png`
 * would be looked up as the repo path `https://example.com/a.png`.
 *
 * NOT an answer to "may this be STORED": the own-repo-URL branch returns
 * `extractOwnRepoPath`'s path without the segment checks the relative branch
 * gets, so a `..` inside an own-repo URL passes. A caller deciding what to
 * write down wants `canonicalizePageCoverRef`'s rule, which holds both shapes
 * to the same one.
 */
function toRepoPath(ctx: ResolveContext, ref: string): string | null {
  if (typeof ref !== 'string' || ref.length === 0) return null;

  const own = extractOwnRepoPath(
    ref,
    ctx.classroom.git_organization.login,
    ctx.classroom.content_repo
  );
  if (own) return own;

  // Anything with a scheme, a protocol-relative prefix, or a root-relative
  // path that `extractOwnRepoPath` did not claim belongs to somebody else.
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//') || ref.startsWith('/')) return null;
  if (ref.startsWith('#') || ref.startsWith('?')) return null;

  return normalizeRepoRelative(ref);
}

/**
 * Collapse a relative reference to the repo-root form the asset map is keyed by.
 *
 * `./` segments and duplicate slashes are cosmetic; a leading `../` is not
 * resolvable without knowing which page the reference came from, so those are
 * refused rather than guessed at. Uploads write the folder-qualified path
 * (`pages/lab-1/assets/x.png` — see `uploadPageAsset`, which uploads into
 * `${content_path}/assets`), so a bare `assets/x.png` is already the exception
 * rather than the rule.
 *
 * Exported because the slides content proxy decides access on the same form it
 * reads: a requested path whose spelling differs from this is refused there.
 */
export function normalizeRepoRelative(ref: string): string | null {
  const parts = ref.split('/').filter(part => part.length > 0 && part !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  return parts.join('/');
}

/**
 * Extensions a responsive set is worth emitting for.
 *
 * Deliberately narrow. `gif` is excluded because the pipeline's resize would
 * flatten an animation to a still; `svg` because it is already resolution
 * independent and rasterizing it is a downgrade; everything non-image because
 * a `w=` on a PDF is meaningless. A file that is not on this list gets the
 * plain signed URL and no `srcset`, which is the correct answer, not a
 * degradation.
 */
const RASTER_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif']);

/**
 * The `sizes` hint a page or deck image ships with.
 *
 * One constant, shared by the pages viewer, the class site and the deck
 * rewrite, because the three must not drift into three different answers for
 * the same image. An image block is laid out at the full width of the article
 * column, and the widest column the editor offers is `max-w-7xl`; below a
 * desktop breakpoint it is the viewport. 1024px is the middle of the column
 * range and errs one rung low rather than high, which costs a slightly softer
 * image on the widest setting and saves a 2560px download on every other one.
 */
export const IMAGE_SIZES = '(max-width: 1024px) 100vw, 1024px';

/** Is this path one the image pipeline should produce a responsive set for? */
export function isRasterImagePath(path: string): boolean {
  const ext = extensionOf(path);
  return ext !== null && RASTER_IMAGE_EXTENSIONS.has(ext);
}

/** Lowercased extension, or null when the path has none. */
function extensionOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;
  return name.slice(dot + 1).toLowerCase();
}

/**
 * The deterministic 404 for a reference the map has never heard of.
 *
 * A URL rather than a thrown error or a silent passthrough: the page still
 * renders, the broken image is visibly broken in exactly one recognizable
 * shape, and the same missing reference always produces the same URL so an
 * edge cache does not fill with variants of one mistake.
 */
function missingUrl(origin: string, classroomId: string, ref: string): string {
  return `${origin.replace(/\/+$/, '')}/c/${classroomId}/missing/${encodeURIComponent(ref)}`;
}

/**
 * A `/missing/` placeholder of ours → the reference it was minted for.
 *
 * The placeholder is a URL we hand a render when the map has never heard of a
 * reference, and it is the one derived URL that is NOT a signature — so
 * `parseContentUrl` does not see it and, until this existed, neither did the
 * save path. A render that produced one, a browser that handed it back, and a
 * save that stored it turned a temporarily-unresolvable reference into a
 * permanently broken one: the placeholder does not name a file, so no later
 * sync can ever repair it.
 *
 * Matched by shape rather than by parsing, and scoped to THIS classroom: another
 * classroom's placeholder decodes to a path that means nothing here.
 *
 * Null when the string is not one of ours, which is every ordinary reference.
 */
const MISSING_URL =
  /^https?:\/\/[^/]+\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/missing\/([^/?#]+)$/i;

export function parseMissingUrl(ctx: ResolveContext, ref: string): string | null {
  const match = MISSING_URL.exec(ref);
  if (!match || match[1].toLowerCase() !== ctx.classroom.id.toLowerCase()) return null;
  try {
    const decoded = decodeURIComponent(match[2]);
    return decoded.length > 0 ? decoded : null;
  } catch {
    // A placeholder we did not mint, or one mangled in transit. Not ours to
    // rewrite — leave the caller's string alone.
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Media references — the content that is not in git
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `media://{uuid}` — a reference to a `MediaObject` row rather than to a repo
 * path.
 *
 * The same UUID shape the signer will take: lowercase, hyphenated, 36
 * characters. A ref that is not exactly that is not one of ours and falls
 * through to the repo-path branch, where it resolves to itself — better than
 * being claimed here and turned into a placeholder.
 */
const MEDIA_REF = /^media:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The media id a reference names, or null when it is not a media reference. */
export function parseMediaRef(ref: string): string | null {
  if (typeof ref !== 'string') return null;
  const match = MEDIA_REF.exec(ref);
  return match ? match[1] : null;
}

/**
 * A signed media URL of OURS → the media id in it.
 *
 * Matched by SHAPE, like `parseMissingUrl`, and scoped to this classroom.
 * `parseContentUrl` would answer this too, but this is also the check
 * `canonicalizeAssetRef` needs before it has decided anything, and keeping it
 * here means the save path does not depend on the verifier's parse succeeding.
 */
const MEDIA_URL =
  /^https?:\/\/[^/]+\/c\/([0-9a-f-]{36})\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[^/?#]+(?:\?|$)/i;

/**
 * Is this host the one this deployment mints delivery URLs on?
 *
 * "Ours" has to mean the HOST as well as the path: the shape above is a public
 * URL grammar and any site can serve a path that matches it. A save that
 * accepted `https://somewhere-else.example/c/{thisClassroom}/media/{id}/…`
 * would rewrite an author's external link into a reference to one of this
 * classroom's own objects — a silent edit of their content, driven by a string
 * somebody else chose.
 *
 * Env rather than `deliveryEnvFor`, for `canonicalizeAssetRef`'s reason: this
 * path only ever REMOVES a derived URL, so it has to keep working for a
 * classroom whose flag has since been switched off. A deployment with no origin
 * at all mints nothing, so no host is ours and every string is left alone.
 */
function isOwnDeliveryHost(host: string | null | undefined): boolean {
  const origin = process.env.CONTENT_DELIVERY_ORIGIN;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * A signed media URL of OURS — this deployment's delivery host, this
 * classroom — → the media id in it, lowercased; null for anything else. The
 * one definition of "ours" for a media URL: `canonicalizeAssetRef` asks it, and
 * so does the deck save's no-lookup fallback.
 */
export function parseMediaUrl(ctx: ResolveContext, ref: string): string | null {
  if (typeof ref !== 'string') return null;
  const match = MEDIA_URL.exec(ref);
  if (!match || match[1].toLowerCase() !== ctx.classroom.id.toLowerCase()) return null;

  let host: string;
  try {
    host = new URL(ref).host;
  } catch {
    return null;
  }
  if (!isOwnDeliveryHost(host)) return null;

  return match[2].toLowerCase();
}

/**
 * A signed media URL anywhere in a text — a candidate only: whether it is OURS
 * is `parseMediaUrl`'s call, per match.
 *
 * Needs a scheme and host (ours are always absolute). The query stops at a
 * comma (a `srcset` or `data-background-video` list), at a backslash (a `\"`
 * inside JSON) and before an HTML-escaped quote (`&quot;`, `&#34;`, `&#39;`);
 * signed query values are base64url and numbers, so none of those occur inside
 * one. It runs through `&` and `;`, so an `&amp;`-escaped query is taken whole.
 */
const SIGNED_MEDIA_URL_IN_TEXT = new RegExp(
  String.raw`https?:\/\/[^\s"'()<>\/\\]+\/c\/[0-9a-fA-F-]{36}\/media\/[0-9a-fA-F-]{36}\/[A-Za-z0-9._-]+` +
    String.raw`(?:\?(?:(?!&(?:quot|#34|#39);)[^\s"'()<>,\\])*)?`,
  'g'
);

/**
 * Every signed media URL of OURS in `text` → `media://{id}`; everything else
 * untouched. For a whole serialized document (a deck's JSON) when the
 * structured pass could not run: it never inserts a quote or a backslash, so a
 * JSON text stays JSON.
 */
export function stripSignedMediaUrls(ctx: ResolveContext, text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  return text.replace(SIGNED_MEDIA_URL_IN_TEXT, url => {
    // The anchored parse wants the URL alone; an `&amp;` in its query is
    // still one URL.
    const mediaId = parseMediaUrl(ctx, url.replace(/&amp;/g, '&'));
    return mediaId !== null ? mediaRef(mediaId) : url;
  });
}

/**
 * THE INVARIANT, media edition.
 *
 * `mintSigned`'s proof is a row read out of one classroom's asset map. Here it
 * is a row read out of `media_objects` WHERE `classroom_id` — and the proof is
 * the query, not a check after the fact: `lookupReadyMedia` filters on the
 * classroom and on READY in SQL, so a record in hand is already one this
 * classroom owns. The assertion below is the belt to that: it can only fire if
 * a caller built a record some other way, and a signature over another
 * classroom's media id is the one thing the Worker would honour and should not.
 *
 * Null on refusal and on a signer validation error, exactly like `mintSigned` —
 * every caller degrades to the placeholder rather than failing the render.
 */
async function mintMedia(
  ctx: ResolveContext,
  env: { origin: string; master: string },
  record: MediaRecord,
  variant: string,
  tier: ResolveTier,
  now: number | undefined,
  dl?: string
): Promise<string | null> {
  if (record.classroomId !== ctx.classroom.id) {
    console.warn(
      `[contentDelivery] refused to sign media outside the classroom: ` +
        `classroom=${ctx.classroom.id} media=${record.id} (row belongs to ${record.classroomId})`
    );
    return null;
  }

  const signing: SigningContext = {
    master: env.master,
    classroomId: ctx.classroom.id,
    keyVersion: ctx.classroom.content_key_version,
    tier,
    ...(now === undefined ? {} : { now }),
  };

  try {
    return await signMediaUrl(env.origin, signing, {
      mediaId: record.id,
      variant,
      ...(dl ? { dl } : {}),
    });
  } catch (error) {
    console.warn(
      `[contentDelivery] Could not sign media ${record.id} for classroom ${ctx.classroom.id}:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * Media refs → signed URLs, in ONE query for the whole batch.
 *
 * Every input ref appears in the result. A ref whose row is missing, deleted or
 * owned by another classroom gets the same `/missing/` placeholder a repo path
 * with no row gets — those three are indistinguishable by design, because the
 * lookup is scoped in SQL and never has a foreign row to tell apart.
 *
 * No `ensureMapBounded`: the asset map is the git tree's index and has nothing
 * to say about media. A page of nothing but media refs costs one query and no
 * GitHub call at all.
 */
/**
 * What a `media://` reference resolves to when the layer is NOT acting.
 *
 * Every other kind of reference has an answer without the delivery layer: a
 * repo path is a path, a legacy absolute URL is a URL, and handing either back
 * unchanged renders the same file it always did. A media reference has no such
 * fallback — the bytes are in R2, reachable only through a signed URL, and
 * there is no proxy, no legacy route and no public object. So echoing the
 * `media://…` string puts a scheme no browser understands into `src`, and a
 * save that does not canonicalize would commit that back into the document.
 *
 * The placeholder is the honest answer: the same deterministic `/missing/` URL
 * a deleted or unknown object gets, which `parseMissingUrl` turns back into the
 * reference on the way to storage, so nothing is lost and a later render — once
 * the flag is on again — resolves it properly.
 *
 * A deployment with no origin at all can form no URL, so there the reference
 * does come back unchanged; there is nothing better, and nothing is being
 * served on that deployment either way.
 */
function unresolvedMediaUrl(ctx: ResolveContext, ref: string): string {
  const origin = process.env.CONTENT_DELIVERY_ORIGIN;
  if (!origin) return ref;
  return missingUrl(origin, ctx.classroom.id, ref);
}

async function resolveMediaRefs(
  ctx: ResolveContext,
  env: { origin: string; master: string },
  refs: Map<string, string>,
  now?: number
): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  if (refs.size === 0) return urls;

  const records = await lookupReadyMedia(ctx.classroom.id, [...refs.values()]);

  await Promise.all(
    [...refs].map(async ([ref, mediaId]) => {
      const record = records.get(mediaId);
      if (!record) {
        console.warn(
          `[contentDelivery] No READY media row for "${ref}" in classroom ${ctx.classroom.id}`
        );
        urls.set(ref, missingUrl(env.origin, ctx.classroom.id, ref));
        return;
      }
      const url = await mintMedia(ctx, env, record, servedVariant(record), ctx.tier, now);
      urls.set(ref, url ?? missingUrl(env.origin, ctx.classroom.id, ref));
    })
  );

  return urls;
}

/**
 * The poster frame for a media reference, or null when there is not one.
 *
 * Null rather than a placeholder: a `<video poster>` with a broken URL shows a
 * broken image where the first frame should be, and no attribute at all shows
 * the browser's own first-frame behaviour. Only rows the phase-2 job has
 * produced a poster for have one, so null is the answer for most of them.
 */
export async function resolveMediaPoster(ctx: ResolveContext, ref: string): Promise<string | null> {
  const mediaId = parseMediaRef(ref);
  if (!mediaId) return null;

  const env = deliveryEnvFor(ctx);
  if (!env) return null;

  const records = await lookupReadyMedia(ctx.classroom.id, [mediaId]);
  const record = records.get(mediaId);
  if (!record) return null;
  const poster = posterVariantOf(record);
  if (!poster) return null;

  return mintMedia(ctx, env, record, poster, ctx.tier, undefined);
}

/**
 * The poster frame's URL for a media row already in hand, or null when it has
 * none (the video job has not produced one) or the layer cannot sign.
 *
 * For a list that already READ its rows scoped to the classroom — Settings →
 * Media — so there is nothing to look up again; `mintMedia` still refuses a
 * record from another classroom. `resolveMediaPoster` is the same answer for a
 * `media://` reference. The `edit` tier by default: the list is a staff view.
 */
export async function mediaPosterUrl({
  classroom,
  record,
  tier = 'edit',
}: {
  classroom: ResolveClassroom;
  record: MediaRecord;
  tier?: ResolveTier;
}): Promise<string | null> {
  const poster = posterVariantOf(record);
  if (!poster || record.status !== 'READY') return null;

  const ctx: ResolveContext = { classroom, tier };
  const env = deliveryEnvFor(ctx);
  if (!env) return null;

  return mintMedia(ctx, env, record, poster, tier, undefined);
}

/**
 * The save-to-disk URL for one media object, or null when there is not one.
 *
 * Two separate reasons for null, and they are not the same thing:
 *
 *   - `forStudent` on a VIDEO whose uploader did not tick "Allow download". The
 *     video still plays; there is simply no button, and minting the URL anyway
 *     would make the refusal cosmetic — a ten-minute unauthenticated handle to
 *     the file is exactly what the setting is about. Teaching staff always get
 *     one, which is why the caller says which it is asking for rather than the
 *     row deciding alone;
 *   - the layer is off, or the signer refused. The same degradation every other
 *     entry point has.
 *
 * Always the `download` tier — ten minutes, `no-store`, no edge bucket — and
 * always the ORIGINAL rather than the served variant: a download is the file
 * the instructor uploaded, not the copy the player happens to use.
 */
export async function mediaDownloadUrl({
  classroom,
  record,
  forStudent,
}: {
  classroom: ResolveClassroom;
  record: MediaRecord;
  forStudent: boolean;
}): Promise<string | null> {
  // `allowDownload` is a VIDEO setting. Every other kind is the file itself —
  // a PDF, a zip, a deck — with no player to fall back on, so a student always
  // gets it; that holds for rows written before the flag was fixed true for
  // them, too, which is why the kind is checked here rather than only the flag.
  if (forStudent && record.kind === 'VIDEO' && !record.allowDownload) return null;

  const ctx: ResolveContext = { classroom, tier: DOWNLOAD_TIER };
  const env = deliveryEnvFor(ctx);
  if (!env) return null;

  // The original is gone once the rendition replaced it, so that is what there
  // is to hand over — named by the row's rendition key (`downloadVariant`). A
  // row with neither has nothing to download.
  const variant = downloadVariant(record);
  if (!variant) return null;

  // A name that does not survive normalization (all-bidi, all-separator, far
  // too long) must not cost the URL its `dl` — without it the response carries
  // no `Content-Disposition: attachment`, so the browser NAVIGATES to the file
  // and a click on Download plays a video instead of saving it. The id and the
  // extension are both already validated, so this fallback always normalizes.
  //
  // The rendition is an MP4 whatever was uploaded, so a `lecture.mov` whose
  // original was dropped is saved as `lecture.mp4`: the name has to say what
  // the bytes are, or the file opens in the wrong player or not at all.
  const isOriginal = variant.startsWith('orig.');
  const stem = record.filename.replace(/\.[^./\\]*$/, '');
  const named = isOriginal ? record.filename : `${stem || record.id}.mp4`;
  const filename =
    normalizeDownloadFilename(named) ?? `${record.id}.${isOriginal ? record.ext : 'mp4'}`;

  return mintMedia(ctx, env, record, variant, DOWNLOAD_TIER, undefined, filename);
}

/**
 * Sign one already-resolved asset, degrading to the legacy ref on refusal.
 *
 * Takes the map ROW, not a sha: the proof is what the signer requires, and
 * handing this function a bare sha is not something a caller can express.
 */
async function signAsset(
  ctx: ResolveContext,
  env: { origin: string; master: string },
  ref: string,
  asset: MappedAsset,
  transform?: ResolveTransform,
  now?: number
): Promise<string> {
  const ext = extensionOf(asset.path);
  if (!ext) {
    console.warn(`[contentDelivery] No extension on ${asset.path} (classroom ${ctx.classroom.id})`);
    return ref;
  }

  const url = await mintSigned(
    ctx.classroom,
    env,
    asset,
    ctx.tier,
    'blob',
    now,
    (origin, signing) =>
      signBlobUrl(origin, signing, { sha: asset.sha, ext, ...(transform ? { transform } : {}) })
  );
  // A refusal degrades exactly as a signer validation error always has: the
  // stored reference, which is a legacy URL for the classrooms that have one.
  return url ?? ref;
}

/**
 * The map lookup shared by every single-ref entry point.
 *
 * `mapIsCurrent` is the caller's `ensureMapBounded` verdict. See that function:
 * a miss against a map whose refresh gave up is "we do not know", and answering
 * it with a placeholder would turn a cold classroom's whole page into
 * `/missing/` URLs no later sync can repair.
 */
async function resolveOne(
  ctx: ResolveContext,
  env: { origin: string; master: string },
  ref: string,
  transform?: ResolveTransform,
  now?: number,
  mapIsCurrent: boolean = true
): Promise<string> {
  const path = toRepoPath(ctx, ref);
  if (!path) return ref;

  const asset = await mappedAssetByPath(ctx.classroom.id, path);
  // A tree row is not a file. `lookupContentAsset` is keyed by path alone, so a
  // reference naming a DIRECTORY comes back with the folder's tree sha — and
  // signing that as a blob would mint a confidently-wrong URL the Worker cannot
  // serve. There is no blob at that path, which is what `/missing/` means.
  if (!asset || asset.type !== 'blob') {
    console.warn(
      `[contentDelivery] No blob row for "${ref}" (path ${path}) in classroom ${ctx.classroom.id}`
    );
    return mapIsCurrent ? missingUrl(env.origin, ctx.classroom.id, ref) : ref;
  }

  return signAsset(ctx, env, ref, asset, transform, now);
}

/**
 * One stored reference → the signed URL this viewer should load it from.
 *
 * Unconfigured, external, or unresolvable → the reference comes back exactly as
 * it went in, so a caller can always assign the result straight into `src`.
 */
export async function resolveAssetUrl(
  ctx: ResolveContext,
  ref: string,
  opts: { transform?: ResolveTransform } = {}
): Promise<string> {
  const env = deliveryEnvFor(ctx);
  // A media reference has no legacy form to fall back to. See
  // `unresolvedMediaUrl`.
  if (!env) return parseMediaRef(ref) ? unresolvedMediaUrl(ctx, ref) : ref;

  // Media first, and BEFORE the map check: a media reference has nothing to do
  // with the content repo's tree, so resolving one must not pull a GitHub sync
  // onto the render path.
  const mediaId = parseMediaRef(ref);
  if (mediaId) {
    const urls = await resolveMediaRefs(ctx, env, new Map([[ref, mediaId]]));
    return urls.get(ref) ?? ref;
  }

  const mapIsCurrent = await ensureMapBounded(ctx.classroom.id);
  return resolveOne(ctx, env, ref, opts.transform, undefined, mapIsCurrent);
}

/**
 * Sign one already-resolved raster image as `{ src, srcset }`.
 *
 * `src` is the PLAIN signed URL — no `w=`, no `fmt=` — deliberately, and this
 * is the one place it matters. It is the untransformed original, so it is
 * byte-identical to what `resolveAssetUrl` and `resolveMany` hand back for the
 * same reference; a caller can therefore pair a resolved `src` with its set by
 * string equality, which is exactly what the render-time passes do. It is also
 * the safe fallback for a browser that ignores `srcset` entirely.
 *
 * The ladder carries `fmt=auto`, so each rung is served as WebP or AVIF to the
 * browsers that accept them and as the original format to the ones that do not.
 *
 * No `sourceWidth` is passed: the asset map stores a file's size in BYTES, not
 * its pixel width, so all three rungs are emitted and the Worker's `scale-down`
 * fit is what keeps a 900px source from being upscaled to 2560 — it caps at the
 * source and stops. The cost of not knowing the width is a slightly wasteful
 * candidate list, never a blurry image.
 */
async function signResponsive(
  ctx: ResolveContext,
  env: { origin: string; master: string },
  asset: MappedAsset,
  now?: number
): Promise<{ src: string; srcset: string } | null> {
  const ext = extensionOf(asset.path);
  if (!ext || !RASTER_IMAGE_EXTENSIONS.has(ext)) return null;

  // ONE gate for the whole set. `src` and the ladder are minted inside it under
  // a single signing context, which is what keeps the plain URL byte-identical
  // to the one `resolveDelivery` hands back for the same reference.
  return mintSigned(ctx.classroom, env, asset, ctx.tier, 'blob', now, async (origin, signing) => {
    const [src, ladder] = await Promise.all([
      signBlobUrl(origin, signing, { sha: asset.sha, ext }),
      signSrcSet(origin, signing, { sha: asset.sha, ext, fmt: 'auto' }),
    ]);
    return { src, srcset: ladder.srcset };
  });
}

/**
 * A responsive `{ src, srcset }` for one image reference.
 *
 * Null — not a passthrough string — whenever a responsive set cannot or should
 * not be built: the layer is off for this classroom or deployment, the
 * reference is not ours, the map has never heard of it, it is not a raster
 * image, or it cannot be signed. The caller needs to tell "here is a srcset"
 * from "there is no srcset", and an unsigned legacy URL is a `src`, not a set.
 */
export async function resolveAssetSrcSet(
  ctx: ResolveContext,
  ref: string
): Promise<{ src: string; srcset: string } | null> {
  const env = deliveryEnvFor(ctx);
  if (!env) return null;

  const path = toRepoPath(ctx, ref);
  if (!path || !isRasterImagePath(path)) return null;

  // Bounded, but the verdict is not needed: this function's miss answer is
  // already `null` — "there is no srcset" — and the caller renders a plain
  // `src`. Nothing here can assert a placeholder into content.
  await ensureMapBounded(ctx.classroom.id);
  const asset = await mappedAssetByPath(ctx.classroom.id, path);
  if (!asset || asset.type !== 'blob') {
    console.warn(
      `[contentDelivery] No blob row for "${ref}" (path ${path}) in classroom ${ctx.classroom.id}`
    );
    return null;
  }

  return signResponsive(ctx, env, asset);
}

/**
 * Responsive sets for a whole page's images, in one pass.
 *
 * Keyed by the STORED reference — never by the signed URL. A consumer that had
 * to reproduce a signature to find its own entry would be reproducing a clock,
 * an expiry bucket and a tier, and would get it wrong the moment any of the
 * three moved. The stored ref is the one part of an image that does not move.
 *
 * Only references that actually GOT a set appear. A caller looks up
 * unconditionally and treats a miss as "render this one with a plain `src`",
 * which covers the gif, the svg, the external image and the file that is not an
 * image at all — all correct outcomes rather than failures.
 *
 * Prefer `resolveDelivery` when you also need the URLs: this discards them, and
 * resolving twice pays two map reads and risks two clocks.
 */
export async function resolveSrcSets(
  ctx: ResolveContext,
  refs: string[]
): Promise<Map<string, { src: string; srcset: string }>> {
  // Reduced BEFORE the map is touched: a gif, an svg, a PDF and an external
  // image all drop out on the shape of the reference alone, so a document full
  // of them costs no query at all.
  const raster = refs.filter(ref => {
    if (typeof ref !== 'string' || ref.length === 0) return false;
    const path = toRepoPath(ctx, ref);
    return path !== null && isRasterImagePath(path);
  });
  if (raster.length === 0) return new Map();

  const { srcSets } = await resolveDelivery(ctx, raster, { srcSets: true });
  return srcSets;
}

/**
 * The signed base URL of a shared slide theme's folder, ending in `/`.
 *
 * A theme is served as a FOLDER because its CSS uses relative `url()` for
 * fonts and images; the signature lives in the path so those relative
 * references inherit it. Addressed by the folder's TREE sha, which is why the
 * map escalates any `.slidesthemes/` change to a full sync.
 *
 * Null whenever the base cannot be built — the caller renders without theme
 * links rather than failing the read.
 */
export async function resolveThemeBase(
  ctx: ResolveContext,
  themeName: string
): Promise<string | null> {
  const env = deliveryEnvFor(ctx);
  if (!env || !themeName) return null;

  // Bounded, verdict unused for the same reason as `resolveAssetSrcSet`: a miss
  // here is `null`, and the caller renders the deck without theme links rather
  // than pointing it at a URL that names no file.
  await ensureMapBounded(ctx.classroom.id);
  const tree = await mappedTreeByPath(ctx.classroom.id, `${THEMES_FOLDER}/${themeName}`);
  if (!tree) {
    console.warn(
      `[contentDelivery] No tree row for theme "${themeName}" in classroom ${ctx.classroom.id}`
    );
    return null;
  }

  // Through the same gate as a blob. A theme base is a signature over a sha
  // exactly as a blob URL is — the only differences are where in the URL the
  // policy sits and that the object is a tree.
  return mintSigned(ctx.classroom, env, tree, ctx.tier, 'tree', undefined, (origin, signing) =>
    signThemeBase(origin, signing, { theme: themeName, treeSha: tree.sha })
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Frames — folder grants for the repo files a deck embeds
// ─────────────────────────────────────────────────────────────────────────────

/** At most this many of the deck folder's own subfolders go into one grant. */
const FRAME_GRANT_MAX_SUBFOLDERS = 10;

/** Top-level folders a frame grant never opens, nor anything under them. */
const FRAME_DENIED_TREES: ReadonlySet<string> = new Set([
  '.classmoji',
  '.github',
  'bot-context',
  THEMES_FOLDER,
]);

/** Top-level folders a frame grant never opens WHOLE; their item folders are judged one by one. */
const FRAME_DENIED_ROOTS: ReadonlySet<string> = new Set(['slides', 'pages']);

/** How long reading one folder the map does not have may hold a render. */
const FRAME_TREE_READ_TIMEOUT_MS = 3000;

/**
 * `{classroom}|{commit}|{folder}` for every folder already read from the
 * provider. A folder the map lacks is read once per synced commit: at the same
 * commit the answer cannot change, so a deck whose frame names a folder that
 * is not there costs one read, not one per viewer. Cleared past a bound.
 */
const frameTreeReads = new Set<string>();
const FRAME_TREE_READS_MAX = 2000;

export interface FrameSignerRequest {
  classroom: ResolveClassroom;
  /** The deck's folder (`slides/<seg>`): the slide row's own `content_path`. */
  deckFolder: string;
  /**
   * The DECK's visibility. Frames are signed `month` for a public deck and
   * `week` otherwise, whoever is looking: a frame stays open as long as the
   * slide does, and the short `edit` lifetime would expire under it.
   */
  isPublic: boolean;
  /** One clock for a pass that signs several frames (see `mintSigned`). */
  now?: number;
}

export interface FrameSigner {
  /**
   * A file in this classroom's content repo → its signed files URL
   * (`<grant base><repoPath><query>`), or null when it cannot be framed.
   */
  sign(repoPath: string, query?: string): Promise<string | null>;
}

export interface FrameLayout {
  /** The deck folder's immediate subfolders the map has, with their tree shas (sorted by path). */
  subfolders: Map<string, string>;
  /** The folder of every slide and page in the classroom. */
  itemFolders: string[];
  /** Every FILE slide's document. */
  sourcePaths: string[];
}

/** What a frame grant may not open. A reason, or null when the folder is fine. */
function frameFolderRefusal(
  folder: string,
  deckFolder: string,
  layout: FrameLayout
): string | null {
  if (!folder) return 'repo root';
  if (FRAME_DENIED_TREES.has(folder.split('/')[0])) return 'reserved folder';
  if (FRAME_DENIED_ROOTS.has(folder)) return 'reserved folder';
  const holds = (path: string) => path === folder || path.startsWith(`${folder}/`);
  // The deck's own folder is the one item folder a grant may name, and only
  // when the frame sits in it directly; the Worker still refuses its documents.
  if (
    layout.itemFolders.some(path => holds(path) && !(path === deckFolder && folder === deckFolder))
  ) {
    return 'holds a slide or page';
  }
  if (layout.sourcePaths.some(path => path.startsWith(`${folder}/`))) return 'holds a file slide';
  return null;
}

async function readFrameLayout(classroomId: string, deckFolder: string): Promise<FrameLayout> {
  // The 24h backstop every resolver applies; a no-op when the map is fresh.
  await ensureMapBounded(classroomId);
  const prisma = getPrisma();
  const prefix = `${deckFolder}/`;
  const [trees, slides, pages] = await Promise.all([
    prisma.contentAsset.findMany({
      where: { classroom_id: classroomId, type: 'tree', path: { startsWith: prefix } },
      select: { path: true, sha: true },
    }),
    prisma.slide.findMany({
      where: { classroom_id: classroomId },
      select: { content_path: true, source_path: true },
    }),
    prisma.page.findMany({ where: { classroom_id: classroomId }, select: { content_path: true } }),
  ]);

  const subfolders = new Map<string, string>();
  for (const row of [...(trees as { path: string; sha: string }[])].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  )) {
    const rest = row.path.startsWith(prefix) ? row.path.slice(prefix.length) : '';
    if (rest && !rest.includes('/')) subfolders.set(row.path, row.sha);
  }
  const normalized = (paths: (string | null | undefined)[]) =>
    paths
      .map(path => (path ? normalizeFrameRepoPath(path) : null))
      .filter((path): path is string => path !== null);

  return {
    subfolders,
    itemFolders: normalized([
      ...(slides as { content_path: string }[]).map(slide => slide.content_path),
      ...(pages as { content_path: string }[]).map(page => page.content_path),
    ]),
    sourcePaths: normalized(
      (slides as { source_path: string | null }[]).map(slide => slide.source_path)
    ),
  };
}

/**
 * A folder the map has no tree row for, read once from the provider at the
 * commit the map was last synced at (written through to the map). Null when it
 * is not there, the read fails or runs out of time, or it was already tried at
 * this commit.
 */
async function readMissingFrameTree(classroomId: string, folder: string): Promise<string | null> {
  try {
    const row = await getPrisma().classroom.findUnique({
      where: { id: classroomId },
      select: { content_assets_synced_commit: true },
    });
    const commit = row?.content_assets_synced_commit;
    if (!commit) return null;
    const key = `${classroomId}|${commit}|${folder}`;
    if (frameTreeReads.has(key)) return null;
    if (frameTreeReads.size >= FRAME_TREE_READS_MAX) frameTreeReads.clear();
    frameTreeReads.add(key);
    const found = await withDeadline(
      // `fill`: a read, not a write — it must not hold back a sync in flight.
      recordFolderTreesAfterCommit({ classroomId, commit, folders: [folder], fill: true }),
      FRAME_TREE_READ_TIMEOUT_MS,
      'frame folder read'
    );
    return found.get(folder) ?? null;
  } catch (error) {
    console.warn(
      `[contentDelivery] Could not read folder ${folder} for classroom ${classroomId}:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/** Drop every folder that sits inside another one in the list; sorted. */
function outermostFolders(folders: string[]): string[] {
  const unique = [...new Set(folders)].sort();
  return unique.filter(
    folder => !unique.some(other => other !== folder && folder.startsWith(`${other}/`))
  );
}

const GIT_SHA = /^[0-9a-f]{40}$/;
const utf8Encoder = new TextEncoder();

/** The length of the grant segment `folders` encode to (base64url of `path\tsha` lines). */
function grantSegmentLength(folders: string[]): number {
  const bytes = folders.reduce(
    (sum, folder, index) => sum + utf8Encoder.encode(folder).length + 1 + 40 + (index > 0 ? 1 : 0),
    0
  );
  return Math.ceil((bytes * 4) / 3);
}

export type FrameGrantChoice =
  | { folders: string[]; targetFolder: string }
  | { refusal: string; folders?: never };

/**
 * The folders a grant for one frame target names — the rule in
 * `createFrameSigner`'s comment, with no database: `target` is a normalized
 * repo path, `layout` what the map holds for the deck.
 *
 * A subfolder a grant cannot carry (a name `isFilesGrantFolder` refuses, one
 * the folder rules refuse) is left out rather than refusing the target, so one
 * odd folder name never costs the deck its other frames; the target's own
 * folder is refused for the same reasons. Folders other than the target's are
 * dropped from the end until the grant fits its length limit.
 */
export function chooseFrameGrantFolders(
  target: string,
  deckFolder: string,
  layout: FrameLayout
): FrameGrantChoice {
  if (isRepoDocumentPath(target)) return { refusal: 'a stored document' };
  const slash = target.lastIndexOf('/');
  if (slash <= 0) return { refusal: 'repo root' };

  const prefix = `${deckFolder}/`;
  const inDeck = target.startsWith(prefix);
  let targetFolder: string;
  if (inDeck) {
    const rest = target.slice(prefix.length);
    const cut = rest.indexOf('/');
    targetFolder = cut === -1 ? deckFolder : `${deckFolder}/${rest.slice(0, cut)}`;
  } else {
    targetFolder = target.slice(0, slash);
  }

  if (!isFilesGrantFolder(targetFolder)) return { refusal: 'a folder name a grant cannot carry' };
  const refusal = frameFolderRefusal(targetFolder, deckFolder, layout);
  if (refusal) return { refusal };
  if (targetFolder === deckFolder) return { folders: [deckFolder], targetFolder };

  const usable = [...layout.subfolders]
    .filter(
      ([folder, sha]) =>
        GIT_SHA.test(sha) &&
        isFilesGrantFolder(folder) &&
        frameFolderRefusal(folder, deckFolder, layout) === null
    )
    .map(([folder]) => folder);
  let chosen = usable.slice(0, FRAME_GRANT_MAX_SUBFOLDERS);
  if (!chosen.includes(targetFolder)) {
    if (inDeck) chosen = chosen.slice(0, FRAME_GRANT_MAX_SUBFOLDERS - 1);
    chosen.push(targetFolder);
  }
  let folders = outermostFolders(chosen);
  while (folders.length > 1 && grantSegmentLength(folders) > MAX_FILES_GRANT_LENGTH) {
    const drop = folders.filter(folder => folder !== targetFolder).pop();
    folders = folders.filter(folder => folder !== drop);
  }
  if (grantSegmentLength(folders) > MAX_FILES_GRANT_LENGTH) {
    return { refusal: 'a folder name a grant cannot carry' };
  }
  return { folders, targetFolder };
}

/**
 * The signer for one pass over one deck's frames.
 *
 * A frame target T opens a grant over:
 *   - the deck folder's immediate subfolders the map has (at most ten), never
 *     the deck folder itself — so the deck's own documents are outside every
 *     grant, and a deck save does not change its frames' URLs;
 *   - plus T's own folder when T is outside the deck folder
 *     (`games/sketchkit` for `games/sketchkit/draw.html`), or the deck folder
 *     itself when T sits directly in it (then that one folder is the grant).
 *
 * Refused (null): the repo root; `.github`, `.classmoji`, `bot-context` and
 * the theme folder, and anything under them; `slides` or `pages` whole; any
 * folder that is or holds another slide's or page's folder, or holds a FILE
 * slide's document; a deck or page document as the target; a folder with no
 * tree row of THIS classroom (after one read from the provider). A subfolder
 * other than the target's that a grant cannot carry (refused by those rules,
 * a name the grant format refuses, a bad tree sha) is left out of the grant
 * instead (`chooseFrameGrantFolders`).
 *
 * Every folder's tree row is a `MappedAsset` of this classroom, asserted at
 * the mint like every other signature. Bases are memoized per folder set, and
 * the layout (subfolders, item folders) is read once per signer.
 */
export function createFrameSigner(req: FrameSignerRequest): FrameSigner {
  const env = deliveryEnvFor({ classroom: req.classroom, tier: 'week' });
  const deckFolder = normalizeFrameRepoPath(req.deckFolder);
  const classroomId = req.classroom.id;
  const tier: ResolveTier = req.isPublic ? 'month' : 'week';
  const now = req.now ?? passClock();

  let layout: Promise<FrameLayout> | null = null;
  const trees = new Map<string, Promise<string | null>>();
  const bases = new Map<string, Promise<string | null>>();

  const treeShaOf = (folder: string, known: Map<string, string>): Promise<string | null> => {
    const fromLayout = known.get(folder);
    if (fromLayout) return Promise.resolve(fromLayout);
    let pending = trees.get(folder);
    if (!pending) {
      pending = (async () => {
        const row = await lookupContentTree(classroomId, folder);
        if (row) return row.sha;
        return readMissingFrameTree(classroomId, folder);
      })();
      trees.set(folder, pending);
    }
    return pending;
  };

  const refuse = (target: string, why: string): null => {
    console.warn(
      `[contentDelivery] Not signing frame ${target} for classroom ${classroomId}: ${why}`
    );
    return null;
  };

  return {
    async sign(repoPath: string, query = ''): Promise<string | null> {
      if (!env || !deckFolder) return null;
      const target = normalizeFrameRepoPath(repoPath);
      if (!target) return null;
      if (isRepoDocumentPath(target)) return refuse(target, 'a stored document');
      if (target.lastIndexOf('/') <= 0) return refuse(target, 'repo root');

      const known = await (layout ??= readFrameLayout(classroomId, deckFolder));
      const choice = chooseFrameGrantFolders(target, deckFolder, known);
      if (choice.folders === undefined) return refuse(target, choice.refusal);
      const { folders, targetFolder } = choice;

      const shas = await Promise.all(folders.map(folder => treeShaOf(folder, known.subfolders)));
      const proofs: MappedAsset[] = [];
      for (const [index, folder] of folders.entries()) {
        const sha = shas[index];
        // A sha a grant cannot carry is no proof either: left out like a missing row.
        if (!sha || !GIT_SHA.test(sha)) {
          if (folder === targetFolder || folders.length === 1) {
            return refuse(target, `no tree row for ${folder}`);
          }
          continue;
        }
        proofs.push(mappedAsset(classroomId, folder, { sha, type: 'tree' }));
      }

      const key = proofs.map(proof => `${proof.path}\t${proof.sha}`).join('\n');
      let base = bases.get(key);
      if (!base) {
        base = mintSignedAll(req.classroom, env, proofs, tier, 'tree', now, (origin, signing) =>
          signFilesBase(origin, signing, {
            folders: proofs.map(proof => ({ path: proof.path, treeSha: proof.sha })),
          })
        );
        bases.set(key, base);
      }
      const signed = await base;
      return signed ? `${signed}${encodeRepoPath(target)}${query}` : null;
    },
  };
}

/** One frame target → its signed files URL, or null. See `createFrameSigner`. */
export async function signFrameGrant(
  req: FrameSignerRequest & { repoPath: string; query?: string }
): Promise<string | null> {
  return createFrameSigner(req).sign(req.repoPath, req.query ?? '');
}

/**
 * A files URL of OURS — this deployment's delivery host, this classroom — →
 * the repo path and query (and hash) it was minted for; null for anything
 * else. Structural: says nothing about whether the signature is valid, so it
 * is only ever used to turn a URL back into the reference behind it.
 */
export function parseOwnFilesUrl(classroomId: string, url: string): RepoFrameTarget | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  const parts = parseFilesUrl(url);
  if (!parts || !isOwnDeliveryHost(parts.host)) return null;
  if (parts.classroomId.toLowerCase() !== classroomId.toLowerCase()) return null;
  const repoPath = normalizeFrameRepoPath(parts.repoPath);
  if (!repoPath) return null;
  let hash = '';
  try {
    hash = new URL(url).hash;
  } catch {
    // parseFilesUrl already parsed it.
  }
  return { repoPath, query: `${parts.query}${hash}` };
}

/**
 * The frame rule's inputs for one deck of one classroom: its repo's URL
 * shapes, the content origin, and this classroom's files URLs. `ourHosts` is
 * the caller's (the app knows its own hosts and cookie domain).
 */
export function frameRefOptions(
  classroom: Pick<ResolveClassroom, 'id' | 'content_repo' | 'git_organization'>,
  opts: { deckFolder: string; slideId?: string | null; ourHosts: readonly string[] }
): FrameRefOptions {
  return {
    deckFolder: opts.deckFolder,
    ownRepoPath: value =>
      extractOwnRepoPath(value, classroom.git_organization.login, classroom.content_repo),
    ourHosts: opts.ourHosts,
    contentOrigin: process.env.CONTENT_DELIVERY_ORIGIN ?? null,
    slideId: opts.slideId ?? null,
    filesRef: url => parseOwnFilesUrl(classroom.id, url),
  };
}

/**
 * Resolve a whole page's references — URLs and responsive sets — in one pass.
 *
 * This is the entry point a render should use. Three things happen exactly
 * once for the batch rather than once per image: the map freshness check (a DB
 * read, and possibly a GitHub tree call), the map lookup, and — the one that
 * bites — the CLOCK.
 *
 * Expiries are bucketed, so two signatures minted a tick apart are normally
 * identical. Normally. Straddle a bucket boundary and they are not, and a
 * caller pairing a `src` with its `srcset` by string equality silently drops
 * every set it just paid to compute. One `now`, read here, goes into every
 * signature below.
 *
 * Every input ref appears in `urls`, including the ones that resolve to
 * themselves, so a caller can look up unconditionally. `srcSets` holds only the
 * refs that earned one, keyed by the stored reference.
 */
export async function resolveDelivery(
  ctx: ResolveContext,
  refs: string[],
  opts: { srcSets?: boolean } = {}
): Promise<{ urls: Map<string, string>; srcSets: Map<string, { src: string; srcset: string }> }> {
  const unique = [...new Set(refs.filter(ref => typeof ref === 'string' && ref.length > 0))];
  const urls = new Map<string, string>();
  const srcSets = new Map<string, { src: string; srcset: string }>();

  const env = deliveryEnvFor(ctx);
  if (!env) {
    // Same rule as `resolveAssetUrl`: everything else resolves to itself, and a
    // media reference resolves to the placeholder. See `unresolvedMediaUrl`.
    for (const ref of unique) {
      urls.set(ref, parseMediaRef(ref) ? unresolvedMediaUrl(ctx, ref) : ref);
    }
    return { urls, srcSets };
  }

  // Reduce first, look up once. A reference that is not ours resolves to
  // itself without ever reaching the map, and the ones that remain share a
  // single `findMany` — the difference between a forty-image deck costing one
  // query per view and costing forty.
  //
  // Media refs are split off here rather than folded in: they are answered by a
  // different table, they never get a `srcset`, and they must not drag the
  // asset-map freshness check (and its GitHub call) onto a page that has no
  // repo references at all.
  const wanted = new Map<string, string>();
  const media = new Map<string, string>();
  for (const ref of unique) {
    const mediaId = parseMediaRef(ref);
    if (mediaId) {
      media.set(ref, mediaId);
      continue;
    }
    const path = toRepoPath(ctx, ref);
    if (path) wanted.set(ref, path);
    else urls.set(ref, ref);
  }

  // One query for every media ref in the batch, on the same clock as the rest.
  if (media.size > 0) {
    const mediaNow = passClock();
    for (const [ref, url] of await resolveMediaRefs(ctx, env, media, mediaNow)) {
      urls.set(ref, url);
    }
  }

  if (wanted.size === 0) return { urls, srcSets };

  const mapIsCurrent = await ensureMapBounded(ctx.classroom.id);
  const assets = await mappedAssetsByPath(ctx.classroom.id, [...new Set(wanted.values())]);
  const now = passClock();

  await Promise.all(
    [...wanted].map(async ([ref, path]) => {
      const asset = assets.get(path);
      // Identical branching to `resolveOne`: a path the map has never heard of
      // and a TREE row both mean "there is no blob here", and both get the
      // deterministic /missing/ URL rather than a confidently-wrong signature.
      if (!asset || asset.type !== 'blob') {
        console.warn(
          `[contentDelivery] No blob row for "${ref}" (path ${path}) in classroom ${ctx.classroom.id}`
        );
        // Unless the refresh gave up, in which case the map cannot be trusted
        // to have said "no" — a never-synced classroom would otherwise render
        // every single reference as a placeholder. See `ensureMapBounded`.
        urls.set(ref, mapIsCurrent ? missingUrl(env.origin, ctx.classroom.id, ref) : ref);
        return;
      }

      if (opts.srcSets && isRasterImagePath(path)) {
        const set = await signResponsive(ctx, env, asset, now);
        if (set) {
          // The set's `src` IS the plain signed URL under the same clock — so
          // this is not a second signature for the same file, it is the one.
          urls.set(ref, set.src);
          srcSets.set(ref, set);
          return;
        }
      }

      urls.set(ref, await signAsset(ctx, env, ref, asset, undefined, now));
    })
  );

  return { urls, srcSets };
}

/**
 * Resolve a whole page's references in one pass.
 *
 * The URL-only form of `resolveDelivery`, kept because most callers want
 * exactly this and a `.urls` at every call site would be noise.
 */
export async function resolveMany(
  ctx: ResolveContext,
  refs: string[]
): Promise<Map<string, string>> {
  const { urls } = await resolveDelivery(ctx, refs);
  return urls;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading a repo's TEXT
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Where a repo file's bytes actually came from. Logged, and returned so a
 * caller (and a staging log) can see the mix rather than guess at it.
 */
export type ContentTextSource = 'worker' | 'api' | 'cdn';

export interface ContentText {
  text: string;
  /**
   * The git blob sha the bytes came from, or null.
   *
   * Null is only ever the CDN's answer: GitHub Pages serves a path and reports
   * no object id, so there is nothing honest to put here. The Worker path takes
   * the sha it signed and the API path takes the one the contents API returned,
   * both of which name the exact object.
   */
  sha: string | null;
  source: ContentTextSource;
}

/**
 * What a text read needs to know. A `ResolveContext` satisfies it structurally,
 * so a caller that already built one for images can pass it straight through;
 * the tier on it is ignored (see below).
 */
export interface TextReadContext {
  classroom: ResolveClassroom;
}

/**
 * Which fallbacks a text read may use when the map cannot answer.
 *
 *   - `api-then-cdn` — the default, and the only ordering that is right for a
 *     single document a person is waiting on: the authenticated read always
 *     sees the current commit, and the case that reaches it (a map briefly
 *     behind a save) is exactly when the CDN is stalest.
 *   - `cdn-only` — for a FAN-OUT: one screen that reads many files at once, and
 *     where a rate limit is a worse answer than one three minutes stale. No
 *     production caller today — the one there was, the slides index reading ~20
 *     decks to draw ~20 iframes, draws stored images now and reads none of
 *     them. Kept because the amplification it guards against is a property of
 *     fan-out screens rather than of that one, and the next one will want it.
 *   - `none` — the map answers or it does not. For a caller that must tell "no
 *     such file" from "GitHub is down", because swallowing failures makes both
 *     of them `null`. The class site is the one that must: the first is an
 *     empty page, the second a 503, and a blank page cached for a minute in
 *     front of anonymous readers is the worse outcome.
 */
export type TextFallback = 'api-then-cdn' | 'cdn-only' | 'none';

/**
 * One render's worth of probes, and whether the Worker has already failed.
 *
 * Not a rate limiter — a circuit breaker with a lifetime of one render. A read
 * that probes several paths (a page tries `content.json`, then `index.html`)
 * would otherwise pay the full timeout on EVERY probe when the Worker is
 * unreachable, turning one stalled render into several. A transport failure is
 * about the origin, not the file, so the first one answers for all of them.
 *
 * A MISS is not a failure and never trips this: the map genuinely not having a
 * row for `content.json` says nothing about `index.html`.
 */
export interface TextReadBudget {
  workerUnavailable: boolean;
}

export function textReadBudget(): TextReadBudget {
  return { workerUnavailable: false };
}

/**
 * A hung origin must not hold a render open.
 *
 * The Worker answers an R2 hit in milliseconds and a cold miss in the time
 * GitHub takes, so anything past this is a network that has stopped rather than
 * a slow file — and the fallbacks below are still a correct answer. Short
 * enough that the fallback is not itself a timeout, long enough that a cold
 * blob on a bad day still wins.
 *
 * ## Why six seconds is a LATENCY CEILING and not a failure budget
 *
 * A cold pull through the Worker is genuinely slow — the origin leg has to mint
 * an installation token against the webapp and then pull the blob from GitHub,
 * and on a save-fresh sha both of those are cold. Measured on staging that is
 * seconds, not milliseconds, and it is why this number matters at all.
 *
 * Two things keep it from mattering often:
 *
 *   - `warmContentText` runs on every text SAVE, so the reader who opens a deck
 *     a second after it was written is usually hitting a sha the Worker has
 *     already pulled and put in R2. The cold pull is paid once, by a background
 *     fetch nobody is waiting on, instead of by the first person to look.
 *   - When a read DOES land cold and outruns this, nothing fails: the ladder in
 *     `readTextFromGitHub` answers from the contents API, and the Pages CDN
 *     behind that. So exceeding this budget costs a slower path to the same
 *     bytes, not an error — which is exactly what makes six seconds a ceiling
 *     on latency rather than a deadline the render can miss.
 *
 * Raising it would make a stalled Worker hold the render open for longer with
 * nothing gained; lowering it would start losing races the Worker was going to
 * win. It is per-tier (Worker, contents API, CDN) rather than a bound on the
 * read as a whole, for the reason above: a ceiling on how long any single tier
 * may stall, with the fallbacks behind it still a correct answer worth waiting
 * for. The Worker tier may send two requests (see `HEDGE_DELAY_MS`), and they
 * share this one ceiling, measured from the first. Every text read is one a
 * person is waiting on, so nobody asks for less — the one caller that did was
 * the slides index's per-deck thumbnail, and that is a stored image now.
 */
const TEXT_FETCH_TIMEOUT_MS = 6000;

/**
 * How long the Worker read waits for response headers before it asks again on
 * another connection (`fetchWithHedge`).
 *
 * A healthy read is an edge or R2 hit and has its headers in tens to hundreds
 * of milliseconds, so 1.5 s is well past anything a working connection takes;
 * it is also well inside `TEXT_FETCH_TIMEOUT_MS`, so a second request started
 * here still has four and a half seconds to answer before the read gives up.
 * The case it is for is a request that sits on a connection that never
 * answers while other reads to the same origin succeed: without the second
 * request, that reader waits out the whole ceiling and is then served the
 * slower GitHub path.
 *
 * The price: a genuinely cold pull (see above, seconds) also crosses 1.5 s,
 * so it sends one duplicate request, which the Worker answers with a second
 * origin pull. Whichever answers first is used and the other is aborted. Warm
 * on save keeps cold reads rare, and it is one request, never more.
 */
const HEDGE_DELAY_MS = 1500;

/**
 * A Worker read slower than this, end to end, logs one line with its timings
 * (`formatHedgeReport`), as does every read that fails, is refused, or sent a
 * second request (however quickly that one answered: it is the only trace a
 * reset or stalled connection leaves). A fast read on one request logs nothing
 * beyond the per-render `source=worker` line.
 */
const SLOW_TEXT_READ_LOG_MS = 1000;

/**
 * The bound on the map refresh a read may trigger.
 *
 * `ensureMap` can reach GitHub for a default branch, a head commit and a whole
 * tree — three round trips, on the render path, for a classroom whose map has
 * gone stale. It already degrades to "serve what the map has" on failure, but
 * only after GitHub has finished being slow. This puts a ceiling on that.
 */
const ENSURE_MAP_TIMEOUT_MS = 4000;

/**
 * Reject after `ms`, so a call with no cancellation of its own cannot hold a
 * render open.
 *
 * The losing promise is NOT cancelled — `ContentService.getContent` takes no
 * `AbortSignal`, so the underlying request keeps running to completion and its
 * result is discarded. That is the honest trade: the render stops waiting, the
 * socket does not. Its rejection is swallowed so a late failure cannot surface
 * as an unhandled rejection after the caller has moved on.
 */
function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  work.catch(() => {});
  return Promise.race([
    work,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${what} exceeded ${ms}ms`)), ms).unref?.()
    ),
  ]);
}

/**
 * One repo file's TEXT, through the delivery layer when it can be.
 *
 * ## The problem this exists for
 *
 * Images have gone through the Worker by blob sha for a while; text had not.
 * A deck's `index.html` was read CDN-first from `{org}.github.io`, which lags a
 * push by minutes (a rapid second save can ERROR the Pages build and stretch
 * that further) — so an instructor saved a deck, opened `/present`, and was
 * shown the previous version of their own slides.
 *
 * Reading it by SHA removes the question. The asset map holds the sha the last
 * write produced, the Worker is keyed by content, and a URL naming a sha can
 * only ever return that sha's bytes. Freshness stops being a cache policy and
 * becomes a property of the address — which is why the save paths write the
 * returned sha into the map (`recordContentAsset`) the moment a commit lands.
 *
 * ## The tier
 *
 * Always `week`, whoever is reading. This is a server-to-server fetch: the
 * bytes are handed to a loader that has already done its own authorization, and
 * they are never given to a browser as a URL. The tier here therefore decides
 * nothing about access — it only picks an expiry bucket and a `Cache-Control`,
 * and a week is the right middle: long enough that one signature serves a
 * lecture hall's worth of `/follow` reads out of the edge, short enough not to
 * mint the 30-day bucket for content nobody published.
 *
 * ## When the map cannot answer
 *
 * See `TextFallback`. The default inverts the order this replaces; a caller
 * that needs its own error semantics asks for `none`.
 *
 * ## Never throws
 *
 * This sits on the render path of every deck and page. Every failure — a 502
 * from the Worker, a GitHub rate limit, a DNS blip, a timeout — degrades to the
 * next tier and finally to `null`, which callers already render as "content
 * unavailable". An exception here would be a 500 on a page whose bytes are one
 * tier away.
 */
export async function fetchContentText(
  ctx: TextReadContext,
  repoPath: string,
  opts: {
    label?: string;
    skipCache?: boolean;
    fallback?: TextFallback;
    budget?: TextReadBudget;
    /**
     * Whether the Worker read may send a second request when the first stalls
     * (`HEDGE_DELAY_MS`). On by default, because nearly every read is one a
     * person is waiting on. A caller nobody waits on (a background sweep over
     * every classroom) passes `false`: it can afford the ceiling, and a hedge
     * there only doubles the requests a slow Worker is already struggling with.
     */
    hedge?: boolean;
  } = {}
): Promise<ContentText | null> {
  const path = normalizeRepoRelative(repoPath);
  if (!path) return null;

  const fallback = opts.fallback ?? 'api-then-cdn';
  const viaWorker = await readTextThroughWorker(ctx, path, opts.budget, opts.hedge ?? true);
  const result =
    viaWorker ?? (fallback === 'none' ? null : await readTextFromGitHub(ctx, path, fallback, opts));

  logTextRead(opts.label, path, ctx.classroom.id, result?.source ?? 'none');
  return result;
}

/**
 * The signed URL one repo file's TEXT is read at — the ONE place that shape is
 * decided.
 *
 * Extracted rather than inlined because two callers now have to agree on it
 * byte for byte. The read (`readTextThroughWorker`) mints it to fetch the file;
 * the warm (`warmContentText`) mints it to fill the cache the read will hit.
 * The Worker's R2 key is content-addressed and its edge entry is keyed by URL,
 * so a warm that differed by so much as a tier would fill an entry no reader
 * ever asks for — a cache warmed for nobody, and no way to tell from either
 * side that it had happened.
 *
 * Always `week`, and always the classroom's current key version: a
 * server-to-server read hands its bytes to a loader that has already done its
 * own authorization, so the tier picks an expiry bucket and a `Cache-Control`
 * and decides nothing about access. See `fetchContentText`.
 */
async function signTextUrl(
  // Narrowed to what a signature is actually made of. Both callers hand over a
  // wider object; naming only these two is what lets the warm carry its own
  // context type rather than a read's.
  classroom: { id: string; content_key_version: number },
  env: { origin: string; master: string },
  asset: MappedAsset,
  ext: string
): Promise<string | null> {
  // Server-to-server: `week` names the cache bucket, not the reader.
  return signBlobUrlForClassroom(classroom, env, { asset, ext, tier: 'week' });
}

/**
 * How long a warm may run before it is abandoned.
 *
 * Far longer than a read's budget, and for the opposite reason: nobody is
 * waiting on this. A cold pull is a token mint against the webapp plus a GitHub
 * blob read, and on staging — where the webapp autostops and the token endpoint
 * can be a cold start — that has been measured in the tens of seconds. A warm
 * that gave up at the read's six seconds would abandon precisely the pulls that
 * are slow enough to be worth warming.
 *
 * It is a bound rather than an absence of one so a hung origin cannot leave a
 * socket open behind every save for as long as the process lives.
 */
const WARM_FETCH_TIMEOUT_MS = 30_000;

/**
 * What a WARM needs to know about the classroom it is filling the cache for.
 *
 * ## Why this is not a `ResolveContext`
 *
 * The save paths reach for a resolve context because they already build one for
 * canonicalization, and the comments there say the fields beyond the id do not
 * matter. For canonicalization that is true: it only ever REMOVES a signature
 * and never mints one, so a placeholder key version changes nothing.
 *
 * A warm MINTS one. `content_key_version` goes into the signature, and the
 * Worker's edge entry is keyed by URL — so a warm at a version the readers are
 * not using fills an entry nobody will ever ask for. It succeeds, it logs a
 * 200, and the reader it was meant to help still pays the cold pull. There is
 * no signal anywhere that it happened. `content_delivery_enabled` is the other
 * half: it decides whether there is a Worker cache to fill at all.
 *
 * So both are REQUIRED here, and a builder must produce them rather than
 * default them. A `select:` that stops fetching one cannot silently become
 * `?? 0` on the way in: the builder has to decide, in the open, whether to
 * carry a real value or decline the warm.
 */
export interface WarmContext {
  classroom: {
    id: string;
    content_key_version: number;
    content_delivery_enabled: boolean;
  };
}

/**
 * Pull each just-saved text file through the Worker, so the next reader does
 * not have to.
 *
 * ## Why this exists
 *
 * Every save mints new shas, and a sha the Worker has never seen is a cold
 * pull: R2 misses, the Worker asks the webapp for an installation token, then
 * asks GitHub for the blob. Measured on staging that is 4–25 seconds of Worker
 * wall time (about 5ms of CPU — it is all waiting), against 100–300ms for an
 * image that is already in R2. The app gives the Worker `TEXT_FETCH_TIMEOUT_MS`
 * and then falls back, so the person who opens a deck right after saving it
 * waits out the budget and is then served through GitHub — a save that appears
 * to hang for six seconds, every time, for the FIRST reader only.
 *
 * The first reader is the wrong person to pay that. The save already knows
 * exactly which shas are new, and it is already talking to the network, so this
 * moves the cold pull onto the save's own tail where nobody is waiting: by the
 * time a reader arrives the bytes are in R2 and the read is an edge hit.
 *
 * ## What it does NOT do
 *
 * It is not correctness. Every warm is allowed to fail — a 502, a timeout, a
 * classroom whose row the map has not caught up on — and the read path is
 * unchanged when it does: Worker, then contents API, then the CDN. Nothing
 * downstream may be written to assume a warm ran.
 *
 * Which is why it never rejects and never throws. It is called WITHOUT `await`
 * from the save paths, so a rejection would surface as an unhandled rejection
 * some time after the save had already returned successfully — a save reported
 * as broken because a cache fill was slow.
 *
 * @param ctx      the classroom being saved into. `WarmContext`, not a read's
 *                 context — see that type for why the difference matters.
 * @param paths    the repo-relative TEXT files the save just committed and
 *                 recorded (`deck.json`, `index.html`, `content.json`). Binary
 *                 uploads are not warmed: nobody blocks a render on them, and
 *                 they are megabytes rather than kilobytes.
 */
export async function warmContentText(ctx: WarmContext, paths: string[]): Promise<void> {
  // The same two gates the read path opens with. A classroom that is not on the
  // delivery layer has no Worker cache to warm, and a deployment that cannot
  // sign has no URL to warm it at.
  if (!isContentDeliveryEnabled(ctx.classroom)) return;
  const env = deliveryEnv();
  if (!env) return;

  // Deduped: `saveDeck` writes `deck.json` and `index.html` in one commit, and
  // a caller that passed the same path twice should not pull it twice.
  const unique = [
    ...new Set(
      paths.map(path => normalizeRepoRelative(path)).filter((path): path is string => path !== null)
    ),
  ];
  if (unique.length === 0) return;

  await Promise.all(unique.map(path => warmOneTextFile(ctx.classroom, env, path)));
}

/**
 * One file's warm. Swallows everything, by design — see `warmContentText`.
 *
 * The body is READ rather than cancelled. The Worker streams the origin body to
 * its caller while a tee'd copy goes into R2, and dropping our half early is a
 * needless race against the write this whole function exists to cause. These
 * are kilobyte documents, so reading them costs nothing worth saving.
 */
async function warmOneTextFile(
  classroom: WarmContext['classroom'],
  env: { origin: string; master: string },
  path: string
): Promise<void> {
  try {
    const ext = extensionOf(path);
    if (!ext) return;

    // The row the save just wrote. No `ensureMap` here: a warm that had to
    // refresh the map would be warming a sha the save did not produce, and the
    // save awaited its own `recordContentAsset` before calling us.
    const asset = await mappedAssetByPath(classroom.id, path);
    if (!asset || asset.type !== 'blob') return;

    const url = await signTextUrl(classroom, env, asset, ext);
    // Refused, or unsignable. Nothing to warm — and the read path is unchanged.
    if (!url) return;
    const response = await fetch(url, { signal: AbortSignal.timeout(WARM_FETCH_TIMEOUT_MS) });
    await response.arrayBuffer();

    // eslint-disable-next-line no-console
    console.debug(
      `[contentDelivery] warm ${path} sha=${asset.sha} status=${response.status} ` +
        `classroom=${classroom.id}`
    );
  } catch (error) {
    // Debug, not warn: a failed warm is a cache that stayed cold, which the
    // read path already handles. Logging it at a level operators are told to
    // search would turn a latency optimization into a source of alarms.
    // eslint-disable-next-line no-console
    console.debug(
      `[contentDelivery] warm failed for ${path} (classroom ${classroom.id}):`,
      error instanceof Error ? error.message : error
    );
  }
}

/**
 * Pull a just-committed BINARY file through the Worker, at the tier its readers
 * will ask for.
 *
 * ## Why text's warm could not just be widened
 *
 * `warmContentText` signs at `week`, always, and says so in `signTextUrl`: a
 * server-to-server text read hands its bytes to a loader that has already done
 * its own authorization, so the tier only names a cache bucket. That reasoning
 * does not survive the jump to a file a BROWSER fetches. A deck thumbnail is
 * loaded by the reader's own browser from the URL the index signed, and the
 * index signs it at `tierFor({ canEdit: false, isPublic })` — `month` for a
 * public deck, `week` for everything else. The Worker's edge entry is keyed by
 * URL, so a warm at the wrong tier fills an entry nobody ever asks for: it
 * succeeds, it logs a 200, and every reader still pays the cold pull. Nothing
 * anywhere would report that.
 *
 * So the tier is an argument, and the caller is expected to pass exactly what
 * the reader's `resolveDelivery` will compute. A test asserts the two URLs are
 * byte-identical, because that equality is the entire point and it is invisible
 * from either side alone.
 *
 * ## Why binary is worth warming at all
 *
 * `warmContentText` refuses binaries deliberately — nobody blocks a render on a
 * megabyte image, and warming every upload would be a lot of bytes moved for
 * nothing. A deck thumbnail is the exception the rule was not written for: the
 * slides index asks for up to twenty of them AT ONCE, all cold, all freshly
 * committed, on the one page whose whole purpose is to show them. That is
 * precisely the "many cold images at once" case the warm exists for.
 *
 * ## Contract
 *
 * Identical to `warmContentText`'s and for identical reasons: it NEVER REJECTS
 * and is called WITHOUT `await`. A rejection would surface long after the
 * commit that provoked it had returned successfully.
 *
 * @param ctx      the classroom whose Worker cache is being filled.
 * @param paths    repo-relative paths that were just committed and recorded.
 * @param opts     `isPublic` is the CONTENT's own visibility — a deck's
 *                 `is_public` — and picks the tier exactly as the reader's does.
 */
export async function warmContentBlob(
  ctx: WarmContext,
  paths: string[],
  opts: { isPublic?: boolean } = {}
): Promise<void> {
  if (!isContentDeliveryEnabled(ctx.classroom)) return;
  const env = deliveryEnv();
  if (!env) return;

  const unique = [
    ...new Set(
      paths.map(path => normalizeRepoRelative(path)).filter((path): path is string => path !== null)
    ),
  ];
  if (unique.length === 0) return;

  // Never `edit`: that tier answers `Cache-Control: no-store`, which is exactly
  // wrong for a cache fill, and would warm an entry the Worker refuses to keep.
  const tier = tierFor({ canEdit: false, isPublic: opts.isPublic });

  await Promise.all(unique.map(path => warmOneBlob(ctx.classroom, env, tier, path)));
}

/**
 * One binary file's warm. Swallows everything, by design.
 *
 * The body is READ rather than cancelled, same as the text warm: the Worker
 * tees its origin response into R2 while streaming to us, and abandoning our
 * half early races the write this exists to cause. A thumbnail is tens of
 * kilobytes, so reading it costs nothing worth saving.
 */
async function warmOneBlob(
  classroom: WarmContext['classroom'],
  env: { origin: string; master: string },
  tier: ResolveTier,
  path: string
): Promise<void> {
  try {
    const ext = extensionOf(path);
    if (!ext) return;

    // The row the commit just wrote. No `ensureMap`, for the text warm's
    // reason: a refresh could only move us off the sha the caller just
    // recorded, and the caller awaited that write before calling here.
    const asset = await mappedAssetByPath(classroom.id, path);
    if (!asset || asset.type !== 'blob') return;

    // The same gate, and the same signing inputs, `signAsset` uses on the read
    // side, and no transform — the index renders the untransformed original,
    // so a `w=` or `fmt=` here would warm a URL it never asks for.
    const url = await signBlobUrlForClassroom(classroom, env, { asset, ext, tier });
    // Refused, or unsignable. A warm that cannot mint the reader's URL has
    // nothing to fill, and the reader's own path is untouched either way.
    if (!url) return;
    const response = await fetch(url, { signal: AbortSignal.timeout(WARM_FETCH_TIMEOUT_MS) });
    await response.arrayBuffer();

    // eslint-disable-next-line no-console
    console.debug(
      `[contentDelivery] warm blob ${path} sha=${asset.sha} tier=${tier} ` +
        `status=${response.status} classroom=${classroom.id}`
    );
  } catch (error) {
    // Debug, not warn — a cold cache is not an incident. See `warmOneTextFile`.
    // eslint-disable-next-line no-console
    console.debug(
      `[contentDelivery] warm blob failed for ${path} (classroom ${classroom.id}):`,
      error instanceof Error ? error.message : error
    );
  }
}

/** The map lookup + signed fetch. Null means "not through the Worker" — never an error. */
async function readTextThroughWorker(
  ctx: TextReadContext,
  path: string,
  budget: TextReadBudget | undefined,
  hedge: boolean
): Promise<ContentText | null> {
  if (!isContentDeliveryEnabled(ctx.classroom)) return null;
  // A previous probe in this render already found the Worker unreachable.
  // Paying the timeout again would only make one stalled render into several.
  if (budget?.workerUnavailable) return null;
  const env = deliveryEnv();
  if (!env) return null;

  const ext = extensionOf(path);
  if (!ext) return null;

  let asset: MappedAsset | null;
  try {
    // Bounded: a stale map turns this into three GitHub calls, and a slow
    // GitHub must cost a fallback rather than a held-open render. The refresh
    // is OPTIONAL — the row the map already has is a perfectly good answer — so
    // giving up on it costs freshness, not the read.
    await withDeadline(ensureMap(ctx.classroom.id), ENSURE_MAP_TIMEOUT_MS, 'map refresh').catch(
      error => {
        console.warn(
          `[contentDelivery] Map refresh gave up for classroom ${ctx.classroom.id}:`,
          error instanceof Error ? error.message : error
        );
      }
    );
    asset = await mappedAssetByPath(ctx.classroom.id, path);
  } catch (error) {
    // The map itself is unreachable, which is not the Worker's fault — do not
    // trip the circuit, just fall back for this path.
    console.warn(
      `[contentDelivery] Map lookup failed for ${path} (classroom ${ctx.classroom.id}):`,
      error instanceof Error ? error.message : error
    );
    return null;
  }

  // No row, or a TREE row — a directory is not a file. Either way there is no
  // blob to sign. A MISS, deliberately not a circuit trip: this path having no
  // row says nothing about the next path the caller probes.
  if (!asset || asset.type !== 'blob') return null;

  // The transport-failure line. Its prefix is what operators search for; the
  // fields after it are numbers and public values only, never the signed URL.
  const failed = (fields: string): null => {
    // A failure here is transport — a timeout, a DNS failure, a refused or
    // reset socket, on both requests when two ran — and it is about the ORIGIN
    // rather than this file. Trip the circuit so the rest of this render does
    // not queue up behind the same dead connection. Our own ceiling expiring
    // trips it too: a render that has already outrun it will not do better on
    // the next path. A first request that stalled and was rescued by the
    // second is a success and never reaches this.
    if (budget) budget.workerUnavailable = true;
    console.warn(
      `[contentDelivery] Worker text read failed for ${path} (classroom ${ctx.classroom.id}); ` +
        `skipping the Worker for the rest of this read: ${fields}`
    );
    return null;
  };

  let url: string | null;
  try {
    url = await signTextUrl(ctx.classroom, env, asset, ext);
  } catch (error) {
    return failed(`error=${describeFetchError(error)}`);
  }
  // A refusal is a MISS, not a dead origin: fall back for this path and leave
  // the per-render circuit closed, exactly as a map miss above does.
  if (!url) return null;

  // Hedged unless the caller said otherwise: see `HEDGE_DELAY_MS`. A non-OK
  // answer is still an answer, so the body is read only for a 2xx and a
  // refusal comes back as `null`. The reader owns the winning response: a
  // refusal's body is cancelled so its connection goes back to the pool.
  const outcome = await fetchWithHedge(
    url,
    async response => {
      if (response.ok) return await response.text();
      response.body?.cancel().catch(() => {});
      return null;
    },
    { ceilingMs: TEXT_FETCH_TIMEOUT_MS, hedgeDelayMs: HEDGE_DELAY_MS, hedge }
  );
  const fields = formatHedgeReport(outcome.report);
  if (!outcome.ok) return failed(`error=${outcome.error} ${fields}`);

  if (outcome.value === null) {
    // A refusal is an ANSWER, not a dead origin: the Worker is up and said
    // no. Fall back for this path and leave the per-render circuit closed.
    console.warn(
      `[contentDelivery] Worker returned ${outcome.report.status} for ${path} ` +
        `(classroom ${ctx.classroom.id}); falling back ${fields}`
    );
    return null;
  }

  // A read the second request rescued is evidence too, however quickly it
  // finished: it is the only trace a reset or stalled connection leaves.
  if (outcome.report.totalMs > SLOW_TEXT_READ_LOG_MS || outcome.report.hedge !== 'none') {
    console.warn(
      `[contentDelivery] Worker text read slow for ${path} (classroom ${ctx.classroom.id}): ${fields}`
    );
  }
  return { text: outcome.value, sha: asset.sha, source: 'worker' };
}

/**
 * The fallbacks, in the order that favours freshness: contents API, then the
 * Pages CDN.
 *
 * The API read is authenticated and always sees the current commit; the CDN is
 * a build artifact minutes behind it. `cdn-only` skips the API leg entirely —
 * see `TextFallback`.
 *
 * The CDN tier is marked for deletion with the rest of Phase 4: by then every
 * classroom is on the layer, and a repo that has gone private serves nothing
 * from `github.io` anyway.
 */
async function readTextFromGitHub(
  ctx: TextReadContext,
  path: string,
  fallback: TextFallback,
  opts: { skipCache?: boolean }
): Promise<ContentText | null> {
  const orgLogin = ctx.classroom.git_organization.login;
  const repo = ctx.classroom.content_repo;
  if (!orgLogin || !repo) return null;

  // A git-less classroom: its own store, by its own organization row (a login
  // alone could name another host's org), and never a Pages CDN, where a
  // site of the same name would belong to someone else.
  const own = await getPrisma().classroom.findUnique({
    where: { id: ctx.classroom.id },
    select: { git_organization: true },
  });
  if (own?.git_organization && isNativeOrg(own.git_organization)) {
    const file = await ContentService.getContent({
      gitOrganization: own.git_organization,
      repo,
      path,
      ...(opts.skipCache ? { skipCache: true } : {}),
    });
    return file?.content ? { text: file.content, sha: file.sha ?? null, source: 'api' } : null;
  }

  if (fallback !== 'cdn-only') {
    try {
      const file = await withDeadline(
        ContentService.getContent({
          orgLogin,
          repo,
          path,
          ...(opts.skipCache ? { skipCache: true } : {}),
        }),
        TEXT_FETCH_TIMEOUT_MS,
        'contents API read'
      );
      if (file?.content) return { text: file.content, sha: file.sha ?? null, source: 'api' };
    } catch (error) {
      // A 403 (no access), a 5xx, or our own deadline. Not an answer.
      console.warn(
        `[contentDelivery] API text read failed for ${repo}/${path}:`,
        error instanceof Error ? error.message : error
      );
    }
  }

  // DEPRECATED — Phase 4 removes this tier entirely. It is last rather than
  // first (which is how this read used to be ordered) because GitHub Pages lags
  // a push by minutes, and the whole point of the map-first path above is that
  // a save is visible the instant it returns.
  try {
    const response = await fetch(`https://${orgLogin}.github.io/${repo}/${path}`, {
      signal: AbortSignal.timeout(TEXT_FETCH_TIMEOUT_MS),
    });
    if (response.ok) return { text: await response.text(), sha: null, source: 'cdn' };
  } catch (error) {
    console.warn(
      `[contentDelivery] CDN text read failed for ${repo}/${path}:`,
      error instanceof Error ? error.message : error
    );
  }

  return null;
}

/**
 * Where a render's text came from, one line per render rather than per file.
 *
 * The question these answer — "is this deployment actually serving text from
 * the Worker, and for which classrooms?" — is asked of a rollout, not of a
 * file, and a page that probes three paths should not write three lines to
 * answer it once. Consecutive reads carrying the same label, classroom and
 * source are folded into one line with a count, flushed when any of the three
 * changes.
 *
 * Debug, not warn: the repo's `no-console` rule allows only warn and error
 * precisely so that ordinary chatter does not land at a level an operator is
 * told to search. This stays below that line on purpose.
 */
let pendingLog: {
  key: string;
  label: string;
  classroomId: string;
  source: string;
  n: number;
} | null = null;

function logTextRead(
  label: string | undefined,
  path: string,
  classroomId: string,
  source: string
): void {
  const name = label ?? 'read';
  const key = `${name}|${classroomId}|${source}`;
  if (pendingLog && pendingLog.key === key) {
    pendingLog.n += 1;
    return;
  }
  flushTextReadLog();
  pendingLog = { key, label: name, classroomId, source, n: 1 };
  // Emitted on the next tick so a render's remaining probes can fold into it;
  // a render is a handful of awaits, so this always lands within the request.
  queueMicrotask(flushTextReadLog);
  void path;
}

function flushTextReadLog(): void {
  if (!pendingLog) return;
  const { label, classroomId, source, n } = pendingLog;
  pendingLog = null;
  // eslint-disable-next-line no-console
  console.debug(
    `[contentDelivery] text ${label} source=${source} files=${n} classroom=${classroomId}`
  );
}

/**
 * A signed URL of OURS → the repo path behind it; anything else unchanged.
 *
 * This is what keeps the derivation from leaking back into storage. The editor
 * renders a signed URL, the browser hands that same string back on save, and
 * without this pass it would be committed into `content.json` — freezing
 * today's signature and this viewer's tier into the document forever.
 *
 * Scoped to THIS classroom's own URLs: a signed URL for another classroom is
 * left alone, because its sha means nothing in this classroom's map and
 * "resolving" it would silently retarget the reference.
 *
 * Deliberately NOT behind the per-classroom gate. Every other entry point is,
 * because they MINT URLs and the flag decides whether this classroom's URLs
 * should be minted at all. This one only ever removes one — so it has to keep
 * working after the flag is switched back off, or the signed URLs already
 * sitting in an open editor would be committed on the next save. A reference
 * that is not a signed URL of ours costs one cheap parse and returns unchanged.
 */
export async function canonicalizeAssetRef(ctx: ResolveContext, urlOrRef: string): Promise<string> {
  if (typeof urlOrRef !== 'string' || urlOrRef.length === 0) return urlOrRef;

  // A `/missing/` placeholder carries its own reference — no map read needed,
  // and none possible: the placeholder exists precisely because the map had no
  // row. Undoing it restores the reference a later sync can still repair.
  const missing = parseMissingUrl(ctx, urlOrRef);
  if (missing !== null) return missing;

  // A signed MEDIA url undoes to `media://{id}` with no lookup at all: the id
  // IS the reference, where a blob url has to be traced back through the map to
  // find a path. Matched by shape and checked before the parse, so a save keeps
  // working even for a URL shape the verifier has not learned yet.
  const mediaId = parseMediaUrl(ctx, urlOrRef);
  if (mediaId !== null) return mediaRef(mediaId);

  const parsed = parseContentUrl(urlOrRef);
  if (!parsed) return urlOrRef;
  if (parsed.classroomId !== ctx.classroom.id) return urlOrRef;

  // Belt to the shape match above. Only reachable for one of OUR media URLs the
  // regex did not claim, and it must not fall through to the blob branch, which
  // would read `parsed.sha` off a shape that has none. The host check is the
  // same one `parseMediaUrl` makes: this parse is structural and would accept
  // the shape from any host at all.
  if (parsed.kind === 'media') {
    return isOwnDeliveryHost(parsed.host) ? mediaRef(parsed.mediaId) : urlOrRef;
  }

  // A signed THEME url reaches storage through a deck's `<link href>` or an
  // inline `url()`, and it expires exactly like a blob url does. Its repo path
  // is fully determined by the URL — theme name plus relative path — so it
  // needs no map read at all.
  if (parsed.kind === 'theme') {
    return parsed.relPath
      ? `${THEMES_FOLDER}/${parsed.theme}/${parsed.relPath}`
      : `${THEMES_FOLDER}/${parsed.theme}`;
  }

  const asset = await lookupContentAssetBySha(ctx.classroom.id, parsed.sha);
  if (!asset) {
    // The sha is gone from the map (the file was deleted, or the map re-synced
    // mid-edit). Leaving the signed URL in place would store it; there is no
    // path to store instead, so keep the caller's string and let the missing
    // asset surface as a broken image rather than as a silent content change.
    console.warn(
      `[contentDelivery] No path for sha ${parsed.sha} in classroom ${ctx.classroom.id}`
    );
    return urlOrRef;
  }

  return asset.path;
}

/**
 * Batched `canonicalizeAssetRef`.
 *
 * The save paths canonicalize a whole document at once, and doing that one
 * `await` at a time would serialize a lookup per image. Every input ref appears
 * in the result, including the ones that come back unchanged, so a caller can
 * look up unconditionally.
 */
export async function canonicalizeMany(
  ctx: ResolveContext,
  refs: string[]
): Promise<Map<string, string>> {
  const unique = [...new Set(refs.filter(ref => typeof ref === 'string' && ref.length > 0))];
  const canonical = new Map<string, string>();

  await Promise.all(
    unique.map(async ref => {
      canonical.set(ref, await canonicalizeAssetRef(ctx, ref));
    })
  );

  return canonical;
}

/**
 * Does this reference name something in THIS classroom's content repo?
 *
 * Synchronous and map-free — it answers from the shape of the string alone,
 * which is all a caller deciding "is this ours to rewrite" needs. Three shapes
 * count: a repo-relative path, one of the legacy absolute URLs into this
 * classroom's repo, and a signed delivery URL minted for this classroom.
 *
 * The save paths use it to decide whose `srcset` they may strip. An author's
 * own responsive `<img srcset>` pointing at some external CDN is content, and
 * removing it would be a silent edit of their slide.
 */
export function isOwnAssetRef(ctx: ResolveContext, ref: string): boolean {
  if (typeof ref !== 'string' || ref.length === 0) return false;
  // A `media://` reference is ours by construction — it names a row, and a row
  // only ever belongs to one classroom. Whether that row is this classroom's is
  // the RESOLVER's question, and its answer to "no" is a placeholder rather
  // than a passthrough.
  if (parseMediaRef(ref) !== null) return true;
  if (toRepoPath(ctx, ref) !== null) return true;
  // The placeholder is derived from one of ours and belongs to the same set —
  // leaving it out here would let a stale `srcset` survive around one.
  if (parseMissingUrl(ctx, ref) !== null) return true;
  const parsed = parseContentUrl(ref);
  return parsed !== null && parsed.classroomId === ctx.classroom.id;
}

/**
 * Refresh the asset map if it is stale, and never let that fail a render.
 *
 * `ensureContentAssets` reaches GitHub on a miss, and GitHub is allowed to be
 * down. A failed sync means the map stays as it is — stale, or empty — and the
 * refs that cannot be resolved fall back on their own.
 *
 * @returns whether a MISS in the map may be believed. See
 *          `ensureContentAssetsOutcome`, and `ensureMapBounded` for why the
 *          answer is load-bearing rather than informational.
 */
async function ensureMap(classroomId: string): Promise<boolean> {
  try {
    const { mapIsTrustworthy } = await ensureContentAssetsOutcome(classroomId, {
      maxAgeMs: ENSURE_MAX_AGE_MS,
    });
    return mapIsTrustworthy;
  } catch (error) {
    console.warn(
      `[contentDelivery] Asset map refresh failed for classroom ${classroomId}:`,
      error instanceof Error ? error.message : error
    );
    return false;
  }
}

/**
 * `ensureMap`, but it cannot hold a render open — and it SAYS whether it
 * finished.
 *
 * ## The bound
 *
 * A stale map turns `ensureMap` into three GitHub round trips (default branch,
 * head commit, whole tree) on the render path. It already degrades to "serve
 * what the map has" when GitHub fails, but only after GitHub has finished being
 * slow, and a page resolving forty images pays that once for the batch and once
 * for every unbatched single-ref call. This is the same `ENSURE_MAP_TIMEOUT_MS`
 * the text read path applies at `readTextThroughWorker`.
 *
 * ## Why the return value is the whole point
 *
 * Bounding the refresh is a one-liner. Bounding it CORRECTLY is not, because
 * the resolvers' miss branch is not neutral: a ref the map has no row for gets
 * the deterministic `/missing/` placeholder, which is the right answer for a
 * classroom whose map is known-good and genuinely does not have the file.
 *
 * For a classroom that has never fully synced, the map is empty — every ref
 * misses. Add a timeout without adding this flag and the cold classroom becomes
 * the WORST case rather than a degraded one: the refresh gives up, the empty
 * map answers "no" to everything, and the whole page renders `/missing/`
 * placeholders that no later sync can repair — strictly worse than the legacy
 * URLs it used to show.
 *
 * The refresh running to completion is NOT enough to rule that out, which is
 * why `ensureMap` now answers the question rather than the deadline answering
 * it by proxy. `ensureContentAssets` never throws, so a classroom the layer
 * cannot serve at all — no content repo, not GitHub, or an org with no App
 * installation — "completes" instantly with an empty map. That is the common
 * shape, not a corner: a GitHub Classroom import leaves
 * `github_installation_id` null, and every example classroom is backed by a
 * mock org that has none by design. Since `content_delivery_enabled` defaults
 * to true, those classrooms are gated ON, and before this flag carried the
 * cold-map case they rendered a 404 placeholder for every single image.
 *
 * So `false` means "we do not know", and every caller reads it as such: fall
 * back to the stored reference, which is a legacy URL that still works for the
 * classrooms that have one and a broken image for the ones that do not —
 * exactly the pre-delivery behaviour, and never a placeholder baked into
 * content by a later save.
 *
 * `false` covers a timed-out refresh on a WARM classroom too, where the row
 * really might be absent. That is deliberate: the honest answer there is also
 * "we do not know", and a stored ref degrades where a placeholder asserts.
 *
 * @returns `true` when the map is as fresh as this render is going to get it
 *          AND a miss in it may be believed. `false` when the refresh ran out
 *          of time, or when the map is one no sync has ever filled.
 */
async function ensureMapBounded(classroomId: string): Promise<boolean> {
  try {
    // `ensureMap` swallows its own failures, so the only thing that can REJECT
    // here is the deadline — but it also returns false for the cold classroom
    // no sync will ever fill, which is the other half of "we do not know".
    return await withDeadline(ensureMap(classroomId), ENSURE_MAP_TIMEOUT_MS, 'map refresh');
  } catch (error) {
    console.warn(
      `[contentDelivery] Map refresh gave up for classroom ${classroomId}:`,
      error instanceof Error ? error.message : error
    );
    return false;
  }
}
