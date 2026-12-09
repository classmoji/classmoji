/**
 * templateImport.service.ts — duplicate the assignment TEMPLATE repositories an
 * import just carried over, as PRIVATE repos in the TARGET classroom's org, and
 * repoint the imported Repository rows at the copies.
 *
 * Why: `repositoryImport.cloneModule` copies `Repository.template` verbatim, so
 * an imported term keeps pointing at the previous term's template. Editing or
 * deleting that template then changes the new term, and a CROSS-ORG import
 * leaves a ref the target org cannot even read (student provisioning clones the
 * template with the TARGET org's installation token).
 *
 * Mirrors contentImport.service: ContentService reads (raw base64 through the
 * Git Blobs API, by the sha the directory listing already carries), ONE
 * uploadBatch commit per template, warn() accumulation, and pure helpers kept
 * separable for unit tests.
 *
 * Never touches the SOURCE classroom's rows or repos: every relink is scoped to
 * the caller-supplied imported row ids, and the duplicate is always a NEW repo.
 */

import type { GitHubProvider } from '../git/GitHubProvider.ts';
import type { GitLabProvider } from '../git/GitLabProvider.ts';
import type { GitRepository } from '../git/GitProvider.ts';
import { reportError } from '@classmoji/utils/error-report';
import getPrisma from '@classmoji/database';
import { REPO_REST_MAX_BYTES, formatMegabytes, repoFileSkippedWarning } from '@classmoji/utils';
import { ContentService } from '../content/ContentService.ts';
import { getGitProvider } from '../git/index.ts';

/** Templates are starter code, not monorepos: past this a template is skipped whole. */
const MAX_TEMPLATE_FILES = 200;

/**
 * Past this many bytes in total a template is skipped whole, before any file is
 * read. The duplicate is staged in memory and committed in ONE `uploadBatch`,
 * so this is what bounds both; the per-file cap alone would let 200 files of
 * 35 MB each through.
 */
export const MAX_TEMPLATE_TOTAL_BYTES = 200 * 1024 * 1024;

/** Cap on retained warnings and on per-warning detail length (bounded output). */
const MAX_WARNINGS = 50;
const WARNING_DETAIL_MAX = 200;

/** GitHub repository names are capped at 100 characters. */
const MAX_REPO_NAME_LENGTH = 100;

/** Candidate names tried before giving up on a free name in the target org. */
const MAX_NAME_CANDIDATES = 10;

/**
 * Minimum spacing between repository CREATE calls.
 *
 * GitHub enforces a secondary rate limit on content-creation requests
 * (repo/issue/comment creates) that is far tighter than the 5000/hr primary
 * limit and is not advertised in the rate-limit headers. Creating ~14 template
 * duplicates back-to-back tripped it in production and wedged the next create
 * in octokit's retry/backoff for over half an hour. In a background job with a
 * progress bar, spacing the creates out is free; tripping the limit is not.
 */
const REPO_CREATE_SPACING_MS = 15_000;

/** Retries for a create that trips the secondary limit before the item is given up on. */
const MAX_SECONDARY_LIMIT_RETRIES = 3;

/** Upper bound on an honored Retry-After, so one bad header cannot stall the job. */
const MAX_RETRY_AFTER_MS = 120_000;

/** Wait for a named secondary-limit trip that carries no header — GitHub's own advice. */
const SECONDARY_LIMIT_DEFAULT_WAIT_MS = 60_000;

export interface TemplateDuplicationSummary {
  /** distinct templates duplicated */
  duplicated: number;
  /** imported Repository rows repointed */
  relinked: number;
  /** source template ref (`owner/name`) → new repo name in the target org */
  template_map: Record<string, string>;
  warnings: string[];
}

export interface TemplateImportOptions {
  onProgress?: (update: {
    done: number;
    total: number;
    /** Transient status (e.g. a rate-limit wait). `null` clears it. */
    note?: string | null;
    /** 'warn' only for actual limit waits; routine activity omits it. */
    note_level?: 'info' | 'warn';
  }) => void | Promise<void>;
  /**
   * Templates a PREVIOUS run of this same import already duplicated: source ref
   * (`owner/name`) → the duplicate's name in the target org.
   *
   * Resume support. Duplicating a repo is not idempotent — a second run would
   * mint `lab1-template-2` beside the perfectly good `lab1-template` the first
   * run made, and burn a paced 15s create doing it. A ref listed here is
   * RELINKED ONLY: the rows are repointed if they aren't already (a run that
   * died between the create and the relink left them stale), and no GitHub call
   * is made at all.
   *
   * A row already repointed at one of these copies (`<target owner>/<name>`)
   * is done: it is left alone, never read as a template to copy.
   */
  knownTemplateMap?: Readonly<Record<string, string>>;
  /**
   * Called, and awaited, once a copy is committed and before any row is
   * repointed at it, so the caller can record the pair where a retry reads
   * `knownTemplateMap` from. A failure here is ignored: recording must never
   * cost the copy.
   */
  onCopied?: (sourceRef: string, newName: string) => Promise<void>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers (unit-tested — no DB/GitHub)
// ─────────────────────────────────────────────────────────────────────────────

export interface TemplateRef {
  owner: string;
  name: string;
}

/**
 * Parse a stored `Repository.template`. The canonical form is owner-qualified
 * (`owner/name` — the repo-form autocomplete writes GitHub's `full_name`, and
 * three consumers do `template.split('/')`), but `repo_create` over MCP accepts
 * a bare name, so bare rows exist: those resolve against `fallbackOwner`.
 * Returns null for empty/unusable refs.
 */
export function parseTemplateRef(
  ref: string | null | undefined,
  fallbackOwner: string
): TemplateRef | null {
  const segments = (ref ?? '')
    .split('/')
    .map(segment => segment.trim())
    .filter(Boolean);
  if (segments.length === 1) {
    return fallbackOwner ? { owner: fallbackOwner, name: segments[0]! } : null;
  }
  // A URL (`https://…`) is not a ref.
  if (segments.some(segment => segment.includes(':'))) return null;
  if (segments.length >= 2) {
    // Split on the LAST slash: a GitLab template sits in a (nested) group,
    // `group/templates/name`. Github owners never contain a slash.
    return { owner: segments.slice(0, -1).join('/'), name: segments[segments.length - 1]! };
  }
  // Empty — unusable.
  return null;
}

/** Canonical `owner/name`, the format every `template.split('/')` consumer needs. */
export function formatTemplateRef(ref: TemplateRef): string {
  return `${ref.owner}/${ref.name}`;
}

/** Grouping key for a template ref — GitHub logins and repo names are case-insensitive. */
export function templateRefKey(ref: TemplateRef): string {
  return `${ref.owner.toLowerCase()}/${ref.name.toLowerCase()}`;
}

/** One distinct template plus every raw `template` string that resolved to it. */
export interface TemplateRefGroup {
  ref: TemplateRef;
  /** the exact stored strings — relinks match on these, never on the canonical form */
  rawRefs: string[];
}

/**
 * Collapse the imported rows' `template` values into distinct templates. Bare
 * and owner-qualified spellings of the same repo group together, so a template
 * shared by several rows is duplicated ONCE and every spelling gets relinked.
 */
export function groupTemplateRefs(
  rows: ReadonlyArray<{ template: string | null }>,
  fallbackOwner: string
): TemplateRefGroup[] {
  const groups = new Map<string, TemplateRefGroup>();
  for (const row of rows) {
    const ref = parseTemplateRef(row.template, fallbackOwner);
    if (!ref) continue;
    const key = templateRefKey(ref);
    const existing = groups.get(key);
    const raw = row.template as string;
    if (existing) {
      if (!existing.rawRefs.includes(raw)) existing.rawRefs.push(raw);
      continue;
    }
    groups.set(key, { ref, rawRefs: [raw] });
  }
  return [...groups.values()];
}

/** A copy an earlier attempt of this import made and recorded. */
export interface KnownTemplateCopy {
  /** The key it is recorded under (the source ref as that attempt spelled it). */
  sourceRef: string;
  /** The copy's name in the target org. */
  newName: string;
  /** `ref` names the copy itself: its rows were already repointed at it. */
  relinked: boolean;
}

/**
 * The copy an earlier attempt of this import recorded for `ref`, or null when
 * this template has not been copied yet. `ref` may name the source template,
 * or the copy itself (`<copyOwner>/<name>`) once the rows were repointed.
 *
 * Matched on `templateRefKey`, not on raw string equality: the map is written
 * from `formatTemplateRef` output, but the rows it will be compared against can
 * spell the same template with different casing (GitHub is case-insensitive),
 * and a missed match would duplicate the template a second time. The recorded
 * key comes back with the name, so the caller reuses that spelling.
 */
export function lookupKnownTemplate(
  knownTemplateMap: Readonly<Record<string, string>> | undefined,
  ref: TemplateRef,
  fallbackOwner: string,
  copyOwner: string
): KnownTemplateCopy | null {
  if (!knownTemplateMap) return null;
  const wanted = templateRefKey(ref);
  for (const [knownRef, newName] of Object.entries(knownTemplateMap)) {
    if (!newName) continue;
    const parsed = parseTemplateRef(knownRef, fallbackOwner);
    if (parsed && templateRefKey(parsed) === wanted) {
      return { sourceRef: knownRef, newName, relinked: false };
    }
    if (templateRefKey({ owner: copyOwner, name: newName }) === wanted) {
      return { sourceRef: knownRef, newName, relinked: true };
    }
  }
  return null;
}

/**
 * Names to try, in order, for the duplicate in the target org: the original
 * name, then namespace-qualified, then numbered. Pure — the caller runs the
 * `repositoryExists` probe over these. Each candidate is clamped to GitHub's
 * 100-character repo-name limit.
 */
export function templateNameCandidates(
  name: string,
  targetNamespace: string,
  limit: number = MAX_NAME_CANDIDATES
): string[] {
  const namespaced = targetNamespace ? `${name}-${targetNamespace}` : name;
  const candidates: string[] = [];
  // Clamping can make two candidates collide (a long name and its namespaced
  // form truncate to the same 100 chars), so dedupe as we go — a repeated
  // candidate would waste a repositoryExists probe on a name already rejected.
  const push = (value: string) => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  push(name.slice(0, MAX_REPO_NAME_LENGTH));
  push(namespaced.slice(0, MAX_REPO_NAME_LENGTH));
  for (let n = 2; candidates.length < limit && n < limit + 2; n++) {
    const suffix = `-${n}`;
    push(namespaced.slice(0, MAX_REPO_NAME_LENGTH - suffix.length) + suffix);
  }
  return candidates.slice(0, limit);
}

/** Format one warning with truncated detail: `scope: detail…`. */
export function formatWarning(scope: string, detail: string): string {
  const trimmed =
    detail.length > WARNING_DETAIL_MAX ? `${detail.slice(0, WARNING_DETAIL_MAX)}…` : detail;
  return `${scope}: ${trimmed}`;
}

/** Case-insensitive header read — octokit lowercases, other error shapes may not. */
function readHeader(headers: Record<string, unknown>, name: string): unknown {
  if (name in headers) return headers[name];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/** A numeric header value (octokit hands them back as strings), or null. */
function headerNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Detect GitHub's secondary rate limit and the wait it asks for. Matches the
 * documented shapes: a 403/429 whose message names the secondary limit or the
 * abuse-detection mechanism, and/or a `retry-after` (seconds) or
 * `x-ratelimit-reset` (epoch seconds) header. Returns null when the error is
 * something else, so ordinary failures keep their existing per-item handling.
 */
export function parseSecondaryRateLimit(
  error: unknown,
  nowMs: number = Date.now()
): { retryAfterMs: number } | null {
  if (!error || typeof error !== 'object') return null;
  const { status, message, response } = error as {
    status?: unknown;
    message?: unknown;
    response?: { headers?: Record<string, unknown> | null } | null;
  };
  if (status !== 403 && status !== 429) return null;

  const headers = response?.headers ?? {};
  const retryAfterSeconds = headerNumber(readHeader(headers, 'retry-after'));
  const text = typeof message === 'string' ? message.toLowerCase() : '';
  const named = text.includes('secondary rate limit') || text.includes('abuse detection');

  // `x-ratelimit-reset` rides on nearly every GitHub response, an ordinary
  // permissions 403 included — it may SIZE the wait but must never be what
  // detects one, or every 403 would be retried as if it were a rate limit.
  if (!named && retryAfterSeconds === null) return null;

  let waitMs: number | null = null;
  if (retryAfterSeconds !== null) {
    waitMs = retryAfterSeconds * 1000;
  } else {
    const resetSeconds = headerNumber(readHeader(headers, 'x-ratelimit-reset'));
    if (resetSeconds !== null) waitMs = resetSeconds * 1000 - nowMs;
  }
  // The common shape is a named trip with no header at all: GitHub just says to
  // wait a while, so fall back to the interval its own docs suggest.
  if (waitMs === null) waitMs = SECONDARY_LIMIT_DEFAULT_WAIT_MS;

  // Clamped both ways: a stale reset (already past) must still cost a real
  // pause, and one absurd header must not park the job for an hour.
  return { retryAfterMs: Math.min(Math.max(Math.round(waitMs), 1000), MAX_RETRY_AFTER_MS) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Impl helpers (touch DB/GitHub — not unit-tested)
// ─────────────────────────────────────────────────────────────────────────────

// Structural git-org shape ContentService + the git provider accept.
interface GitOrgRecord {
  id: string;
  provider: string;
  login: string;
  github_installation_id?: string | null;
  access_token?: string | null;
  base_url?: string | null;
  provider_id?: string | null;
  /** GitLab: the connection whose token acts on the group. */
  gitlab_connection_id?: string | null;
}

type WarnFn = (scope: string, detail: string) => void;

type BatchFile = { path: string; content: string; encoding: 'base64' };

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The only timers in this file: create pacing and secondary-limit backoff. */
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Fire-and-forget progress. Progress reporting must never fail (or slow) an
 * import, so the result is deliberately not awaited and every error is
 * swallowed — including a synchronous throw from a bad callback.
 */
function emitProgress<T>(
  onProgress: ((update: T) => void | Promise<void>) | undefined,
  update: T
): void {
  if (!onProgress) return;
  try {
    void Promise.resolve(onProgress(update)).catch(() => {});
  } catch {
    // ignore
  }
}

/**
 * Create the duplicate repo, riding out GitHub's secondary rate limit instead
 * of letting octokit's internal backoff swallow the run: a detected trip is
 * reported as a NOTE on the still-running phase — a visible wait rather than a
 * hang — then slept off and retried, up to MAX_SECONDARY_LIMIT_RETRIES times.
 *
 * Only the create is wrapped. The file reads and the uploadBatch keep their
 * existing single-attempt handling, and once the retries are spent the ORIGINAL
 * error is rethrown untouched so the per-template catch warns and skips exactly
 * as it always has.
 */
async function createRepositoryWithBackoff({
  provider,
  orgLogin,
  name,
  onWait,
}: {
  provider: ReturnType<typeof getGitProvider>;
  orgLogin: string;
  name: string;
  onWait: (note: string | null, level?: 'info' | 'warn') => void;
}): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await provider.createRepository(orgLogin, name, true);
      return;
    } catch (error: unknown) {
      const limit = parseSecondaryRateLimit(error);
      if (!limit || attempt >= MAX_SECONDARY_LIMIT_RETRIES) throw error;
      onWait(`waiting out GitHub rate limit (~${Math.round(limit.retryAfterMs / 1000)}s)`, 'warn');
      await sleep(limit.retryAfterMs);
      onWait(null);
    }
  }
}

/** One file of a template, as its directory listing describes it. */
export interface RepoFileEntry {
  path: string;
  /** Blob sha — what the bytes are read by. */
  sha: string;
  /** Bytes, when the listing reported them. */
  size?: number;
}

/**
 * Every file in a repo's DEFAULT branch. Reads omit `ref` on purpose —
 * templates are not content repos and their default branch is often not `main`;
 * the Contents API resolves the real default when no ref is given. Aborts as
 * soon as the count exceeds `cap` so an oversized template costs a directory
 * walk, not 200 content reads.
 */
export async function listRepoFiles(
  gitOrganization: GitOrgRecord,
  repo: string,
  cap: number
): Promise<{ files: RepoFileEntry[]; exceededCap: boolean }> {
  const files: RepoFileEntry[] = [];

  const walk = async (dirPath: string): Promise<boolean> => {
    const entries = await ContentService.listFolder({
      gitOrganization,
      repo,
      path: dirPath,
      skipCache: true,
    });
    for (const entry of entries) {
      if (entry.type === 'dir') {
        if (await walk(entry.path)) return true;
        continue;
      }
      files.push({
        path: entry.path,
        sha: entry.sha,
        ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
      });
      if (files.length > cap) return true;
    }
    return false;
  };

  const exceededCap = await walk('');
  return { files, exceededCap };
}

/**
 * Read each file as raw base64 through the Git Blobs API, by the sha its
 * listing carried — one request per file, and good to 100 MB where the
 * Contents API's JSON body stops at 1 MB.
 *
 * A file over `REPO_REST_MAX_BYTES` is skipped with a warning rather than read:
 * the duplicate is committed in one `uploadBatch`, and GitHub refusing one
 * file there would refuse the whole template.
 */
export async function readRepoFiles({
  gitOrganization,
  repo,
  files: entries,
  scope,
  warn,
}: {
  gitOrganization: GitOrgRecord;
  repo: string;
  files: RepoFileEntry[];
  scope: string;
  warn: WarnFn;
}): Promise<BatchFile[]> {
  const files: BatchFile[] = [];
  for (const entry of entries) {
    if (typeof entry.size === 'number' && entry.size > REPO_REST_MAX_BYTES) {
      warn(scope, repoFileSkippedWarning(entry.path, entry.size));
      continue;
    }
    const blob = await ContentService.getBlobContent({
      gitOrganization,
      repo,
      sha: entry.sha,
      raw: true,
    });
    if (!blob) {
      warn(scope, `could not read ${entry.path}`);
      continue;
    }
    files.push({ path: entry.path, content: blob.content, encoding: 'base64' });
  }
  return files;
}

/**
 * The files to commit for one template, or null when it is skipped — each
 * reason warned once under `scope`: too many files, none at all, more than
 * `MAX_TEMPLATE_TOTAL_BYTES` in total (summed from the listing, before any byte
 * is read), or nothing readable. Reads are sequential.
 */
export async function collectTemplateFiles({
  gitOrganization,
  repo,
  scope,
  warn,
}: {
  gitOrganization: GitOrgRecord;
  repo: string;
  scope: string;
  warn: WarnFn;
}): Promise<BatchFile[] | null> {
  const { files: listed, exceededCap } = await listRepoFiles(
    gitOrganization,
    repo,
    MAX_TEMPLATE_FILES
  );
  if (exceededCap) {
    warn(scope, `skipped — more than ${MAX_TEMPLATE_FILES} files`);
    return null;
  }
  if (listed.length === 0) {
    warn(scope, 'skipped — no readable files on the default branch');
    return null;
  }

  const totalBytes = listed.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  if (totalBytes > MAX_TEMPLATE_TOTAL_BYTES) {
    warn(
      scope,
      `skipped — ${formatMegabytes(totalBytes)} in total, over the ` +
        `${formatMegabytes(MAX_TEMPLATE_TOTAL_BYTES)} a template may be`
    );
    return null;
  }

  const files = await readRepoFiles({ gitOrganization, repo, files: listed, scope, warn });
  if (files.length === 0) {
    warn(scope, 'skipped — every file was unreadable or oversized');
    return null;
  }
  return files;
}

/**
 * The source template, or null when it no longer exists. One read answers
 * both, and on Github it also carries the template mark (`is_template`). Both
 * providers reject a missing repository with `status: 404`.
 */
async function readSourceRepository(
  provider: ReturnType<typeof getGitProvider>,
  owner: string,
  name: string
): Promise<GitRepository | null> {
  try {
    return await provider.getRepository(owner, name);
  } catch (error: unknown) {
    if ((error as { status?: unknown } | null)?.status === 404) return null;
    throw error;
  }
}

/**
 * Mark a Github copy as a template, as its source is. It only ever sets the
 * mark. A failure costs the mark, never the copy: it is warned under `scope`,
 * and reported too unless it is Github saying no (a 4xx), which is an answer,
 * not a fault.
 */
async function markCopyAsTemplate({
  targetProvider,
  targetOwner,
  newName,
  scope,
  warn,
}: {
  targetProvider: ReturnType<typeof getGitProvider>;
  targetOwner: string;
  newName: string;
  scope: string;
  warn: WarnFn;
}): Promise<void> {
  try {
    await (targetProvider as GitHubProvider).markAsTemplate(targetOwner, newName);
  } catch (error: unknown) {
    warn(scope, `copied as ${newName}, but could not mark it as a template: ${errText(error)}`);
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) return;
    reportError(error, {
      surface: 'template_import.mark',
      tags: { status: typeof status === 'number' ? status : undefined },
    });
  }
}

/** First candidate name free in the target org, or null when all are taken. */
async function resolveFreeRepoName(
  provider: ReturnType<typeof getGitProvider>,
  orgLogin: string,
  candidates: string[]
): Promise<string | null> {
  for (const candidate of candidates) {
    if (!(await provider.repositoryExists(orgLogin, candidate))) return candidate;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Orchestrator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Duplicate the distinct template repos referenced by `importedRepositoryIds`
 * into the target classroom's org as PRIVATE repos, then repoint those rows.
 * A copy of a source marked as a template on Github is marked too.
 *
 * Resilience: every failure mode is a warning that KEEPS the original ref —
 * an unreadable template, an oversized one, a name-collision exhaustion, a
 * failed create or commit. A template whose owner is neither the target org nor
 * the source classroom's org is not readable with any installation this flow
 * holds, so it is warned and left linked.
 */
export const duplicateImportedTemplates = async (
  sourceClassroomId: string,
  targetClassroomId: string,
  importedRepositoryIds: string[],
  opts: TemplateImportOptions = {}
): Promise<TemplateDuplicationSummary> => {
  const warnings: string[] = [];
  const warn: WarnFn = (scope, detail) => {
    if (warnings.length >= MAX_WARNINGS) return;
    warnings.push(formatWarning(scope, detail));
  };

  const summary: TemplateDuplicationSummary = {
    duplicated: 0,
    relinked: 0,
    template_map: {},
    warnings,
  };

  if (importedRepositoryIds.length === 0) return summary;

  const [sourceClassroom, targetClassroom] = await Promise.all([
    getPrisma().classroom.findUnique({
      where: { id: sourceClassroomId },
      include: { git_organization: true },
    }),
    getPrisma().classroom.findUnique({
      where: { id: targetClassroomId },
      include: { git_organization: true },
    }),
  ]);

  const targetOrg = targetClassroom?.git_organization as GitOrgRecord | null | undefined;
  if (!targetClassroom || !targetOrg?.login) {
    warn('templates', 'target classroom has no git organization');
    return summary;
  }
  if (targetOrg.provider !== 'GITHUB' && targetOrg.provider !== 'GITLAB') {
    warn(
      'templates',
      `template duplication supports Github and Gitlab only (target is ${targetOrg.provider})`
    );
    return summary;
  }
  const targetIsGitLab = targetOrg.provider === 'GITLAB';
  // Where the copies go: the org on Github, the top group's `templates`
  // subgroup on GitLab (where every GitLab classroom's templates live).
  const targetOwner = targetIsGitLab ? `${targetOrg.login}/templates` : targetOrg.login;
  const targetWriter: GitOrgRecord = { ...targetOrg, login: targetOwner };
  const sourceOrg = sourceClassroom?.git_organization as GitOrgRecord | null | undefined;

  /**
   * The org record that can read `owner`'s repos: the target's or the source
   * classroom's connection, `login` set to the owner itself (a GitLab
   * template's owner is a group path under the top group). Null for anything
   * else (a third org, a personal account).
   */
  const readerFor = (owner: string): GitOrgRecord | null => {
    const lower = owner.toLowerCase();
    for (const org of [targetOrg, sourceOrg]) {
      if (!org?.login || (org.provider !== 'GITHUB' && org.provider !== 'GITLAB')) continue;
      const login = org.login.toLowerCase();
      if (lower === login) return org;
      if (org.provider === 'GITLAB' && lower.startsWith(`${login}/`))
        return { ...org, login: owner };
    }
    return null;
  };

  // Scope to the target classroom as well as the id list — the relink queries
  // below inherit this scope, which is what keeps SOURCE rows untouched.
  const importedRows = await getPrisma().repository.findMany({
    where: { id: { in: importedRepositoryIds }, classroom_id: targetClassroomId },
    select: { id: true, template: true },
    // The first row of a template decides which spelling names a new copy
    // and its warnings, and the rows' order is the warnings' order: a fixed
    // order keeps both the same from one attempt to the next.
    orderBy: { id: 'asc' },
  });
  const scopedIds = importedRows.map(row => row.id);
  if (scopedIds.length === 0) return summary;

  const groups = groupTemplateRefs(importedRows, sourceOrg?.login ?? targetOrg.login);

  /**
   * Repoint every imported row that spells this template one of `rawRefs` at the
   * duplicate `newName`, returning how many rows actually changed. Scoped to
   * `scopedIds` (target-classroom rows only) — that scope is what keeps SOURCE
   * rows untouched. A row already pointing at the new ref reports 0, which is
   * what makes a resumed relink a no-op rather than a double count.
   */
  const relinkRows = async (rawRefs: string[], newName: string): Promise<number> => {
    const newRef = `${targetOwner}/${newName}`;
    let relinked = 0;
    for (const rawRef of rawRefs) {
      const { count } = await getPrisma().repository.updateMany({
        where: { id: { in: scopedIds }, template: rawRef },
        data: { template: newRef },
      });
      relinked += count;
    }
    return relinked;
  };

  // The real total lands before the empty-set return, so the bar sizes itself
  // the moment the phase starts even when there is nothing to duplicate.
  const total = groups.length;
  let consumed = 0;
  /**
   * Count/note emit for this phase. An omitted `note` LEAVES the current one
   * alone (the progress reducer's convention); `null` clears it.
   */
  const emit = (note?: string | null, noteLevel?: 'info' | 'warn') =>
    emitProgress(opts.onProgress, { done: consumed, total, note, note_level: noteLevel });
  emit();

  if (groups.length === 0) return summary;

  const targetProvider = getGitProvider(targetOrg);
  const targetNamespace = targetClassroom.content_namespace ?? '';

  // Pacing is per RUN, not per template: the first create pays nothing, every
  // later one waits out REPO_CREATE_SPACING_MS first.
  let attemptedAnyCreate = false;

  for (const group of groups) {
    // `finally` owns the count, not the end of the body: every skip below is a
    // `continue`, and `done` tracks source templates CONSUMED, not duplicated.
    try {
      const sourceRef = formatTemplateRef(group.ref);
      const scope = `template ${sourceRef}`;

      // Resume: a previous attempt of THIS import already copied this
      // template. Repoint anything still stale (a run can die between the
      // record and the relink) and move on: no Github call, no second copy,
      // and none of the 15s create pacing. Rows already pointing at the copy
      // need nothing. Counted as consumed by the `finally`, and reported in
      // `template_map` under the key it was recorded with, so the caller's
      // total stays right, but NOT as `duplicated`: this run did not copy it.
      const known = lookupKnownTemplate(
        opts.knownTemplateMap,
        group.ref,
        targetOrg.login,
        targetOwner
      );
      if (known) {
        try {
          if (!known.relinked) {
            summary.relinked += await relinkRows(group.rawRefs, known.newName);
          }
          summary.template_map[known.sourceRef] = known.newName;
        } catch (error: unknown) {
          warn(scope, `relink of the existing duplicate failed: ${errText(error)}`);
        }
        continue;
      }

      // Readable only through an installation this flow holds: the target org's,
      // or the source classroom's. Anything else (a third org, a personal
      // account) stays linked to the original.
      const readerOrg = readerFor(group.ref.owner);
      if (!readerOrg) {
        warn(scope, `not readable from ${targetOrg.login} — keeping the original link`);
        continue;
      }

      try {
        // Distinguish a DELETED template from an empty one — a dangling ref is
        // the exact failure this feature exists to stop repeating, so say so.
        const source = await readSourceRepository(
          getGitProvider(readerOrg),
          group.ref.owner,
          group.ref.name
        );
        if (!source) {
          warn(scope, 'skipped — template repository no longer exists');
          continue;
        }

        const files = await collectTemplateFiles({
          gitOrganization: readerOrg,
          repo: group.ref.name,
          scope,
          warn,
        });
        if (!files) continue;

        const newName = await resolveFreeRepoName(
          targetProvider,
          targetOwner,
          templateNameCandidates(
            targetIsGitLab ? group.ref.name.toLowerCase() : group.ref.name,
            targetNamespace
          )
        );
        if (!newName) {
          warn(scope, `skipped — no free repository name in ${targetOwner}`);
          continue;
        }

        // Pace BEFORE the retry loop, so a create that just slept off a
        // rate-limit backoff is not made to wait all over again. GitLab has
        // no such content-creation limit.
        if (attemptedAnyCreate && !targetIsGitLab) {
          emit('pacing repository creation to stay under GitHub limits');
          await sleep(REPO_CREATE_SPACING_MS);
          emit(null);
        }
        // Marked on ATTEMPT, not on success: a failed create still spends
        // GitHub's content-creation budget, so the next one still gets paced.
        attemptedAnyCreate = true;
        await createRepositoryWithBackoff({
          provider: targetProvider,
          orgLogin: targetOwner,
          name: newName,
          onWait: emit,
        });
        try {
          // The new repo has no commits: allowRootCommit seeds the initial commit
          // (Contents API — the Git Data API 409s on an empty repo) and creates
          // `main`, which becomes the default branch.
          await ContentService.uploadBatch({
            gitOrganization: targetWriter,
            repo: newName,
            files,
            branch: 'main',
            message: `Duplicated from ${sourceRef} for ${targetClassroom.slug}`,
            allowRootCommit: true,
          });
        } catch (uploadError: unknown) {
          // Drop the repo we just made rather than leave an empty shell behind —
          // it has no commits, and the rows still point at the original template.
          try {
            await targetProvider.deleteRepository(targetOwner, newName);
          } catch (cleanupError: unknown) {
            warn(scope, `left an empty ${newName} behind: ${errText(cleanupError)}`);
          }
          throw uploadError;
        }

        // Recorded before the relink: a retry finds a recorded copy whether
        // or not its rows were repointed yet, and resumes either way.
        if (opts.onCopied) {
          try {
            await opts.onCopied(sourceRef, newName);
          } catch {
            // ignore
          }
        }

        summary.duplicated++;
        summary.template_map[sourceRef] = newName;
        try {
          summary.relinked += await relinkRows(group.rawRefs, newName);
        } catch (relinkError: unknown) {
          // The copy exists and is recorded; only the repointing failed, and
          // the phase still ends done, so nothing repoints them later.
          warn(
            scope,
            `copied as ${newName}, but this class's repositories still use the original ` +
              `template; choose ${targetOwner}/${newName} as their template to use the copy`
          );
          reportError(relinkError, { surface: 'template_import.relink' });
          continue;
        }

        // Last, once the copy is relinked and recorded: a mark that waits out a
        // rate limit must not hold up that bookkeeping. Only Github reports
        // the mark (a Gitlab source has none) or takes it (a Gitlab copy).
        if (source.is_template === true && !targetIsGitLab) {
          await markCopyAsTemplate({ targetProvider, targetOwner, newName, scope, warn });
        }
      } catch (error: unknown) {
        warn(scope, `duplication failed: ${errText(error)}`);
        reportError(error, { surface: 'template_import.duplicate' });
      }
    } finally {
      consumed++;
      emit();
    }
  }

  return summary;
};

/**
 * A blank template repository, made on demand in the classroom's own org when
 * an instructor adds a repository assignment without picking a template. The
 * repo is private, named `<slug>-template`, and seeded with a README so it has
 * a root commit (student copies are made from `main`, and a repo with no
 * commits would fall back to classmoji/empty-template). Returns the
 * `owner/name` reference the Repository row stores as its template.
 */
export async function createBlankTemplateRepository({
  gitOrganization,
  slug,
  assignmentTitle,
  classroomName,
}: {
  gitOrganization: GitOrgRecord;
  slug: string;
  assignmentTitle: string;
  classroomName: string;
}): Promise<{ fullName: string; name: string }> {
  const provider = getGitProvider(gitOrganization);
  const orgLogin = gitOrganization.login;
  const name = `${slug}-template`;

  // GitLab: templates live in the group's `templates` subgroup, apart from the
  // class subgroups full of student projects. The README is committed through
  // GitLab's API (ContentService below speaks Github's).
  if (gitOrganization.provider === 'GITLAB') {
    const gitlab = provider as GitLabProvider;
    const { full_path: namespace } = await gitlab.createSubgroup(
      orgLogin,
      'Templates',
      'templates'
    );
    const project = await gitlab.createProjectWithReadme(
      namespace,
      name,
      `# ${assignmentTitle}\n\n` +
        `Starter code for **${assignmentTitle}** in ${classroomName}. ` +
        'Anything committed here is what each student starts from.\n',
      `Blank template for ${assignmentTitle}`
    );
    return { fullName: `${namespace}/${project.name}`, name: project.name };
  }

  await createRepositoryWithBackoff({ provider, orgLogin, name, onWait: () => {} });
  try {
    await ContentService.uploadBatch({
      gitOrganization,
      repo: name,
      files: [
        {
          path: 'README.md',
          content:
            `# ${assignmentTitle}\n\n` +
            `Starter code for **${assignmentTitle}** in ${classroomName}. ` +
            'Anything committed here is what each student starts from.\n',
        },
      ],
      branch: 'main',
      message: `Blank template for ${assignmentTitle}`,
      allowRootCommit: true,
    });
  } catch (error: unknown) {
    // Do not leave an empty shell behind: it would be picked up by the
    // template search and produce student repos with no commits.
    try {
      await provider.deleteRepository(orgLogin, name);
    } catch {
      /* the create already failed loudly enough */
    }
    throw error;
  }
  return { fullName: `${orgLogin}/${name}`, name };
}
